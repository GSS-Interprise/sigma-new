import { useEffect } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

// Dados da tela Conversas (só números oficiais, Chakra). Funções em
// supabase/migrations/20261108170000_conversas_oficiais.sql.

export type NumeroConversa = {
  instance_id: string;
  phone_e164: string;
  display_name: string | null;
  uso: string;
  disponibilidade: string | null;
  responsavel_nome: string | null;
  nao_lidas: number;
};

export type ConversaItem = {
  id: string;
  instance_id: string;
  lead_id: string | null;
  last_message_text: string | null;
  last_message_at: string | null;
  unread_count: number;
  assigned_user_id: string | null;
  service_window_expires_at: string | null;
  contact: { contact_name: string | null; contact_phone: string | null; profile_picture_url: string | null } | null;
  lead: { nome: string | null } | null;
};

export type Mensagem = {
  id: string;
  from_me: boolean;
  /** quem enviou pela tela ou pelo Claude; origem "claude_mcp" = enviada pelo Claude dos sócios (01/12/2026) */
  sent_by_user_id?: string | null;
  origem?: string | null;
  message_text: string | null;
  message_type: string | null;
  message_status: string | null;
  media_url: string | null;
  media_mime_type: string | null;
  media_filename: string | null;
  media_caption: string | null;
  /** áudio do médico transcrito pela IA (edge audio-transcrever, 01/12/2026) */
  transcricao?: string | null;
  quoted_message_text: string | null;
  provider_error_message: string | null;
  sent_at: string;
  /** conversa unificada: de qual conversa/número veio a mensagem ("Eduarda (3490)", "Zenvia") */
  conversation_id?: string;
  numero?: string | null;
  numero_nome?: string | null;
};

export type ModeloConversa = {
  template_id: string;
  friendly_name: string;
  body: string;
  variables: Record<string, string> | null;
  category: string | null;
};

export type FiltroConversa = "precisa_resposta" | "sem_resposta" | "nao_lidas" | "todas";
/** De quem é a conversa (03/12): combina com a situação, em vez de ser mais um filtro que exclui os outros. */
export type DonoConversa = "todos" | "minhas" | "sem_dono";

const PAGINA = 60;
const rpc = (nome: string, args?: Record<string, unknown>) => (supabase as any).rpc(nome, args);

export function useNumerosConversa() {
  return useQuery({
    queryKey: ["conversas-numeros"],
    queryFn: async () => {
      const { data, error } = await rpc("conversas_numeros");
      if (error) throw error;
      return (data || []) as NumeroConversa[];
    },
    refetchInterval: 60_000,
  });
}

export function useListaConversas(instanceIds: string[], filtro: FiltroConversa, busca: string, userId: string | null, dono: DonoConversa = "todos") {
  return useInfiniteQuery({
    queryKey: ["conversas-lista", instanceIds.join(","), filtro, busca, userId, dono],
    enabled: instanceIds.length > 0,
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      let contatoIds: string[] | null = null;
      const termo = busca.trim();
      if (termo.length >= 2) {
        const digitos = termo.replace(/\D/g, "");
        const { data: contatos, error: erroContatos } = await supabase
          .from("sigzap_contacts")
          .select("id")
          .in("instance_id", instanceIds)
          .or(digitos.length >= 4 ? `contact_phone.ilike.%${digitos}%,contact_name.ilike.%${termo}%` : `contact_name.ilike.%${termo}%`)
          .limit(200);
        if (erroContatos) throw erroContatos;
        // Também pelo nome do médico no cadastro (01/12): a lista mostra o nome do lead, mas o contato do WhatsApp pode
        // estar salvo com outro nome ("Gratidão💎" era a Dra. Maria Gerislania) e a busca não achava.
        const { data: porLead, error: erroLead } = digitos.length >= 4 ? { data: [], error: null } : await supabase
          .from("sigzap_conversations")
          .select("contact_id, lead:leads!inner(nome)")
          .in("instance_id", instanceIds)
          .ilike("lead.nome", `%${termo}%`)
          .limit(200);
        if (erroLead) throw erroLead;
        contatoIds = [...new Set([...(contatos || []).map((c) => c.id), ...((porLead || []) as { contact_id: string }[]).map((c) => c.contact_id)])];
        if (contatoIds.length === 0) return [] as ConversaItem[];
      }
      const colunas = "id, instance_id, lead_id, last_message_text, last_message_at, unread_count, assigned_user_id, service_window_expires_at, contact:sigzap_contacts(contact_name, contact_phone, profile_picture_url), lead:leads(nome)";
      // "Precisa de resposta": última mensagem do médico, sem descadastro, resposta automática nem recusa
      // (regras na RPC, supabase/migrations/20261112110000_conversas_precisa_resposta.sql).
      // "Sem resposta" (Heron, 01/12): o médico escreveu e ninguém nunca respondeu depois da primeira mensagem dele
      // (supabase/migrations/20261201220000_conversas_sem_resposta_transcricao.sql).
      if (filtro === "precisa_resposta" || filtro === "sem_resposta") {
        const funcao = filtro === "sem_resposta" ? "conversas_sem_resposta" : "conversas_precisa_resposta";
        let r = rpc(funcao, { p_instance_ids: instanceIds, p_contact_ids: contatoIds }).select(colunas);
        if (dono === "minhas" && userId) r = r.eq("assigned_user_id", userId);
        if (dono === "sem_dono") r = r.is("assigned_user_id", null);
        const { data, error } = await r.range(Number(pageParam), Number(pageParam) + PAGINA - 1);
        if (error) throw error;
        return (data || []) as unknown as ConversaItem[];
      }
      let q = supabase
        .from("sigzap_conversations")
        .select(colunas)
        .in("instance_id", instanceIds)
        .not("last_message_at", "is", null)
        .order("last_message_at", { ascending: false })
        .range(Number(pageParam), Number(pageParam) + PAGINA - 1);
      if (contatoIds) q = q.in("contact_id", contatoIds);
      if (filtro === "nao_lidas") q = q.gt("unread_count", 0);
      if (dono === "minhas" && userId) q = q.eq("assigned_user_id", userId);
      if (dono === "sem_dono") q = q.is("assigned_user_id", null);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []) as unknown as ConversaItem[];
    },
    getNextPageParam: (ultima, todas) => (ultima.length === PAGINA ? todas.length * PAGINA : undefined),
  });
}

export type AchadoMensagem = { conversa: ConversaItem; texto: string; sent_at: string; from_me: boolean };

// Busca por palavra dentro das mensagens (Ramone, 03/12): a mensagem mais recente com o termo, uma por conversa.
// supabase/migrations/20261203090000_conversas_busca_texto.sql (índice trigram; ~60 ms em 300 mil mensagens).
export function useBuscaNasMensagens(instanceIds: string[], busca: string) {
  const termo = busca.trim();
  return useQuery({
    queryKey: ["conversas-busca-texto", instanceIds.join(","), termo],
    enabled: instanceIds.length > 0 && termo.length >= 3,
    queryFn: async (): Promise<AchadoMensagem[]> => {
      const { data, error } = await rpc("conversas_busca_texto", { p_instance_ids: instanceIds, p_termo: termo });
      if (error) throw error;
      const achados = (data || []) as { conversation_id: string; texto: string; sent_at: string; from_me: boolean }[];
      if (achados.length === 0) return [];
      const { data: convs, error: erroConvs } = await supabase.from("sigzap_conversations")
        .select("id, instance_id, lead_id, last_message_text, last_message_at, unread_count, assigned_user_id, service_window_expires_at, contact:sigzap_contacts(contact_name, contact_phone, profile_picture_url), lead:leads(nome)")
        .in("id", achados.map((a) => a.conversation_id));
      if (erroConvs) throw erroConvs;
      const porId = new Map(((convs || []) as unknown as ConversaItem[]).map((c) => [c.id, c]));
      return achados.flatMap((a) => {
        const conversa = porId.get(a.conversation_id);
        return conversa ? [{ conversa, texto: a.texto, sent_at: a.sent_at, from_me: a.from_me }] : [];
      });
    },
  });
}

export function useMensagens(conversaId: string | null) {
  return useInfiniteQuery({
    queryKey: ["conversas-mensagens", conversaId],
    enabled: !!conversaId,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      // Conversa unificada (Heron, 01/12): todas as mensagens do mesmo telefone, de todos os números da GSS (campanha,
      // Duda, Vini, Zenvia...), numa linha do tempo só. Cada mensagem diz por qual número passou.
      // supabase/migrations/20261201280000_conversa_unificada.sql
      const { data, error } = await rpc("conversa_unificada", { p_conversation_id: conversaId, p_antes: pageParam, p_limite: PAGINA });
      if (error) throw error;
      return (data || []) as unknown as Mensagem[];
    },
    getNextPageParam: (ultima) => (ultima.length === PAGINA ? ultima[ultima.length - 1].sent_at : undefined),
  });
}

export function useModelosConversa(conversaId: string | null, ativo: boolean) {
  return useQuery({
    queryKey: ["conversas-modelos", conversaId],
    enabled: !!conversaId && ativo,
    queryFn: async () => {
      const { data, error } = await rpc("conversa_modelos", { p_conversation_id: conversaId });
      if (error) throw error;
      return (data || []) as ModeloConversa[];
    },
  });
}

/**
 * Tipos de número em que o "Sugerir resposta" está liberado (supabase_config.sugestao_resposta_usos, array JSON).
 * Portão de LGPD: começa só em prospecção. A edge conversa-sugerir-resposta confere de novo e recusa com 403.
 */
export function useUsosSugestao() {
  return useQuery({
    queryKey: ["conversas-usos-sugestao"],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data } = await (supabase as any).from("supabase_config").select("valor").eq("chave", "sugestao_resposta_usos").maybeSingle();
      try {
        const v = JSON.parse(data?.valor ?? '["prospeccao"]');
        return Array.isArray(v) ? v.map(String) : ["prospeccao"];
      } catch {
        return ["prospeccao"];
      }
    },
  });
}

export type SugestaoResposta = {
  texto?: string;
  fora_janela?: boolean;
  modelo_sugerido?: { template_id: string; friendly_name: string; motivo: string | null; valores?: Record<string, string> } | null;
  motor?: "claude" | "gemini" | null;
  sugestao_id: string | null;
  /** o que a IA entendeu da conversa e o próximo passo (02/12); "nao_responder" vem com texto vazio */
  entendimento?: string | null;
  intencao?: string | null;
  proximo_passo?: string | null;
  /** fora das 24 h com o médico esperando e sem o modelo de retomada aprovado: só a leitura da IA, sem modelo */
  so_entendimento?: boolean;
  retomada_pendente?: boolean;
  /** Zenvia fora das 24 h (02/12): texto pronto para copiar e mandar pela Zenvia */
  zenvia?: boolean;
};

/** Rótulo do próximo passo que a IA propõe (playbook_prospeccao.ts). */
export const PASSO_ROTULO: Record<string, string> = {
  passar_para_equipe: "Passar para a equipe", convidar_video: "Chamar para vídeo", encerrar_com_agradecimento: "Agradecer e encerrar",
  nao_responder: "Nada a responder", responder: "Responder",
};

/** Mede a sugestão: o que foi enviado e se saiu igual ao sugerido. Falha aqui não pode atrapalhar o envio. */
export async function registrarEnvioSugestao(sugestaoId: string, enviado: string, semEdicao: boolean) {
  await (supabase as any).from("conversa_sugestoes")
    // user_id: a sugestão automática (Painel de conversas) nasce sem pessoa; quem envia passa a ser o dono dela
    .update({ texto_enviado: enviado, enviado_sem_edicao: semEdicao, sent_at: new Date().toISOString(), user_id: (await supabase.auth.getUser()).data.user?.id })
    .eq("id", sugestaoId)
    .then(() => null, () => null);
}

/** Mensagem nova, tique e "lida" chegam sem recarregar (lacuna de 05/11: a caixa não atualizava). */
export function useTempoRealConversas(conversaId: string | null) {
  const qc = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const atualizarLista = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        qc.invalidateQueries({ queryKey: ["conversas-lista"] });
        qc.invalidateQueries({ queryKey: ["conversas-numeros"] });
      }, 1500);
    };
    const canal = supabase
      .channel(`conversas-oficiais-${conversaId || "lista"}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "sigzap_conversations" }, atualizarLista);
    if (conversaId) {
      canal.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "sigzap_messages", filter: `conversation_id=eq.${conversaId}` },
        () => qc.invalidateQueries({ queryKey: ["conversas-mensagens", conversaId] }),
      );
    }
    canal.subscribe();
    return () => {
      if (timer) clearTimeout(timer);
      supabase.removeChannel(canal);
    };
  }, [conversaId, qc]);
}

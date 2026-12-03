// "Sugerir resposta" da tela Conversas (pedido do Heron, reunião 24/11/2026): a IA lê a conversa e devolve o texto
// para a caixa de mensagem. Nunca envia nada: quem envia é a pessoa, pela whatsapp-oficial-send, como sempre.
//
// Entrada: { conversation_id }. Saída:
//   janela de 24 h aberta  -> { texto, sugestao_id }
//   janela fechada         -> { fora_janela: true, modelo_sugerido: { template_id, friendly_name, motivo } | null, sugestao_id }
// Quem pode: usuário logado que vê a tela Conversas (módulo "disparos", o mesmo da rota) — o envio só exige login.
// Portão de LGPD: só números cujo tipo (whatsapp_chakra_connections.uso) está em supabase_config.sugestao_resposta_usos
// (começa em ["prospeccao"]: essas conversas já são lidas pela IA da campanha). Fora da lista: 403.
// Motor (Raul, 25/11): primeiro o Claude da GSS (Hermes na VPS, rotina ia_claude_sugerir_resposta,
// docs/arquitetura/motor-ia-hermes-claude.md), no mesmo molde de campanha-assistente-ia; sem login, erro ou mais de
// 25 s, o Gemini da IA das campanhas responde (GEMINI_API_KEY, flash e reserva flash-lite). As mesmas instruções
// servem aos dois. A resposta diz qual motor respondeu ("claude" ou "gemini") e conversa_sugestoes.motor guarda.
// Medição: cada sugestão vira linha em conversa_sugestoes; a tela marca o envio (texto enviado, se saiu sem edição).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { briefingPublico, regrasDaCampanha } from "../_shared/sigilo.ts";
import { transcreverEGravar } from "../_shared/transcrever_audio.ts";
import { REGIAO_SEM_VALOR } from "../_shared/playbook_prospeccao.ts";
import {
  type Contexto, escolhaDoModelo, janelaAberta, lerSugestao, lerUsosLiberados, limparSugestao, type MensagemConversa, type ModeloAprovado,
  modeloDeRetomada, oportunidadeDoBriefing, PREFIXO_RETOMADA, promptModelo, promptRetomada, promptTexto, textoParaVariavel, transcricao, usoDoNumero,
} from "./logica.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
const MODELOS_IA = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
const ULTIMAS = 40;

// Mesma troca de modelo das outras edges de IA: 404/429/503 passa para a reserva; outro erro para na hora.
// 20 s por modelo: o flash às vezes passa de 40 s no primeiro pedido (17/11) e a tela não pode ficar presa.
async function gemini(sistema: string, pedido: string, jsonOut: boolean): Promise<{ texto: string; modelo: string }> {
  const chave = Deno.env.get("GEMINI_API_KEY");
  if (!chave) throw new Error("GEMINI_API_KEY ausente");
  let ultimoErro = "";
  for (const modelo of MODELOS_IA) {
    let r: Response;
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": chave, "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sistema }] },
          contents: [{ role: "user", parts: [{ text: pedido }] }],
          generationConfig: { temperature: 0.4, ...(jsonOut ? { responseMimeType: "application/json" } : {}) },
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      ultimoErro = `${modelo}: ${(e as Error).message}`;
      continue;
    }
    const corpo = await r.json().catch(() => ({}));
    if (r.ok) {
      // deno-lint-ignore no-explicit-any
      const texto = corpo.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("") || "";
      if (texto.trim()) return { texto, modelo };
      ultimoErro = `${modelo}: resposta vazia (${corpo.candidates?.[0]?.finishReason || "?"})`;
      continue;
    }
    ultimoErro = `${modelo}: ${corpo?.error?.status || r.status} ${String(corpo?.error?.message || "").slice(0, 120)}`;
    if (![404, 429, 503].includes(r.status)) break;
  }
  throw new Error(ultimoErro || "sem resposta da IA");
}

// deno-lint-ignore no-explicit-any
type Svc = any;
const TIPO_CLAUDE = "ia_claude_sugerir_resposta";
// 02/12: a sugestão passou para o Sonnet (o Haiku "não entendia a conversa"). O Sonnet leva uns 15-30 s com o
// contexto novo: o botão espera 45 s e a rotina automática (ninguém olhando) 70 s antes de cair no Gemini.
const ESPERA_CLAUDE_MS = 45_000;
const ESPERA_CLAUDE_AUTO_MS = 70_000;

// O Claude está ligado? Mesma leitura de campanha-assistente-ia: vale o último pedido do motor que terminou. Sem
// login nenhum a edge vai direto ao Gemini, sem esperar a VPS.
async function claudeLigado(svc: Svc): Promise<boolean> {
  const { data } = await svc.from("rotina_pedidos").select("tipo, status, resultado, erro")
    .in("tipo", ["ia_claude_situacao", "ia_claude_codigo", "ia_claude_teste", "ia_claude_sair", "ia_claude_assistente_campanha", TIPO_CLAUDE])
    .in("status", ["feito", "erro"]).order("concluido_em", { ascending: false }).limit(10);
  for (const p of data || []) {
    if (p.tipo === "ia_claude_sair" && p.status === "feito") return false;
    if (p.tipo === "ia_claude_codigo" && p.status === "feito") return true;
    if (p.tipo === "ia_claude_situacao" && p.status === "feito") return !!p.resultado?.conectado;
    if (p.tipo === "ia_claude_teste" && p.status === "feito") return !!p.resultado?.ok;
    if (p.tipo === "ia_claude_assistente_campanha" || p.tipo === TIPO_CLAUDE) return !String(p.erro || "").includes("sem-login");
  }
  return false;
}

// Pede ao worker da VPS (laço rápido) e espera até 25 s: a pessoa está olhando a tela. null = cai no Gemini.
// O pedido leva a conversa com o médico: a fila esconde este tipo da tela, o worker apaga o payload ao concluir e
// aqui o resultado é apagado logo depois de lido (LGPD; migração 20261125110000).
async function pedirAoClaude(svc: Svc, sistema: string, pedido: string, jsonOut: boolean, esperaMs = ESPERA_CLAUDE_MS): Promise<string | null> {
  const { data: id, error } = await svc.rpc("rotina_pedir", {
    // prioridade (03/12): quem está olhando a tela (espera curta) passa na frente da rotina automática na fila da VPS
    p_tipo: TIPO_CLAUDE, p_payload: { instrucoes: sistema, pedido, formato: jsonOut ? "json" : "texto", prioridade: esperaMs === ESPERA_CLAUDE_MS ? 10 : 0 },
  });
  if (error || !id) return null;
  const limpar = () => svc.from("rotina_pedidos").update({ payload: {}, resultado: null }).eq("id", id).then(() => null, () => null);
  const limite = Date.now() + esperaMs;
  while (Date.now() < limite) {
    await new Promise((r) => setTimeout(r, 1500));
    const { data: p } = await svc.from("rotina_pedidos").select("status, resultado").eq("id", id).single();
    if (p?.status === "feito") {
      await limpar();
      const r = p.resultado || {};
      return jsonOut ? (r.json ? JSON.stringify(r.json) : null) : (typeof r.texto === "string" ? r.texto : null);
    }
    if (p?.status === "erro") { await limpar(); return null; }
  }
  // Desistiu: se a VPS ainda não pegou, tira da fila para não gastar a cota com resposta que ninguém vai ler.
  await svc.from("rotina_pedidos").update({ status: "erro", erro: "a edge desistiu de esperar", concluido_em: new Date().toISOString(), payload: {} })
    .eq("id", id).eq("status", "pendente");
  // Se já estava executando, o worker ainda conclui; o payload some na conclusão (rotina_concluir).
  return null;
}

type Resposta = { texto: string; motor: "claude" | "gemini"; modelo: string | null };

/** Claude primeiro (quando há login), Gemini de reserva. */
async function gerar(svc: Svc, sistema: string, pedido: string, jsonOut: boolean, esperaMs = ESPERA_CLAUDE_MS): Promise<Resposta> {
  if (await claudeLigado(svc).catch(() => false)) {
    const t = await pedirAoClaude(svc, sistema, pedido, jsonOut, esperaMs).catch(() => null);
    if (t && t.trim()) return { texto: t, motor: "claude", modelo: jsonOut ? "claude-sonnet-5-5 (hermes)" : "claude-haiku-5-5 (hermes)" };
  }
  const g = await gemini(sistema, pedido, jsonOut);
  return { texto: g.texto, motor: "gemini", modelo: g.modelo };
}

const primeiroNome = (s: string | null | undefined) => String(s || "").trim().split(/\s+/)[0] || null;
const MINUSCULAS = new Set(["de", "da", "do", "das", "dos", "e"]);
// Nome vem do CRM em caixa alta ("LARA COSTA"); a IA copiaria assim para a mensagem.
const nomeProprio = (s: string | null | undefined) => !s ? null : s === s.toUpperCase()
  ? s.toLowerCase().split(/\s+/).map((p, i) => (i > 0 && MINUSCULAS.has(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join(" ")
  : s;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const svc = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const body = await req.json().catch(() => ({}));
  // Modo automático (01/12, Painel de conversas: a sugestão já vem no cartão): só a rotina conversas-sugestoes-auto, com a
  // chave de serviço. Gera só texto com a janela aberta e grava sem pessoa (automatica = true); quem envia continua
  // sendo a pessoa, pela tela.
  const automatico = body.automatico === true && jwt === Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  let userId: string | null = null;
  if (!automatico) {
    const { data: u } = await svc.auth.getUser(jwt);
    if (!u?.user) return json({ error: "Entre no Sigma de novo." }, 401);
    userId = u.user.id;
    const { data: podeVer } = await svc.rpc("pode_modulo", { p_uid: userId, p_modulo: "disparos", p_acao: "visualizar" });
    if (!podeVer) return json({ error: "Você não tem acesso às Conversas." }, 403);
  }

  const conversaId = String(body.conversation_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(conversaId)) return json({ error: "Conversa inválida." }, 400);

  const { data: conv } = await svc.from("sigzap_conversations")
    .select("id, instance_id, lead_id, service_window_expires_at, contact:sigzap_contacts(contact_name)")
    .eq("id", conversaId).maybeSingle();
  if (!conv) return json({ error: "Conversa não encontrada." }, 404);
  const { data: inst } = await svc.from("sigzap_instances").select("phone_number, provider").eq("id", conv.instance_id).maybeSingle();
  // Zenvia (25/11): número de disparo de prospecção, sem linha em whatsapp_chakra_connections, conta como prospecção.
  if (!inst || !["chakra", "zenvia"].includes(inst.provider)) return json({ error: "Só conversas dos números oficiais." }, 409);

  const [{ data: conexao }, { data: cfg }] = await Promise.all([
    svc.from("whatsapp_chakra_connections").select("uso").eq("phone_e164", inst.phone_number).limit(1).maybeSingle(),
    svc.from("supabase_config").select("valor").eq("chave", "sugestao_resposta_usos").maybeSingle(),
  ]);
  const uso = usoDoNumero(conexao?.uso);
  if (!lerUsosLiberados(cfg?.valor).includes(uso)) {
    return json({ error: "Sugestão de resposta liberada só para números de prospecção até o ok de LGPD.", codigo: "uso_nao_liberado", uso }, 403);
  }

  // Conversa unificada (02/12): o mesmo telefone em todos os números da GSS (campanha, Duda, Vini, Zenvia). A IA lia só
  // o número aberto e sugeria coisa já respondida em outro. Cada linha diz quem falou: pessoa, IA da campanha ou celular.
  const { data: unif } = await svc.rpc("conversa_unificada", { p_conversation_id: conversaId, p_antes: null, p_limite: ULTIMAS });
  type Linha = MensagemConversa & { id: string; conversation_id: string; numero_nome: string | null; sent_by_user_id: string | null; origem: string | null; media_url: string | null; media_mime_type: string | null };
  const msgs = ((unif || []) as Linha[]).slice().reverse();
  const autores = [...new Set(msgs.map((m) => m.sent_by_user_id).filter(Boolean))] as string[];
  const { data: perfis } = autores.length ? await svc.from("profiles").select("id, nome_completo").in("id", autores) : { data: [] };
  const nomeDe = new Map(((perfis || []) as { id: string; nome_completo: string | null }[]).map((x) => [x.id, primeiroNome(x.nome_completo)]));
  const varios = new Set(msgs.map((m) => m.conversation_id)).size > 1;
  for (const m of msgs) {
    const numero = varios && m.numero_nome ? `, pelo número ${m.numero_nome}` : "";
    if (!m.from_me) m.quem = `Médico${numero}`;
    else {
      const quem = m.sent_by_user_id ? nomeDe.get(m.sent_by_user_id) || "equipe"
        : m.origem === "claude_mcp" ? "Claude dos sócios" : ["ia", "campanha", "cadencia"].includes(String(m.origem || "")) ? "IA da campanha" : "equipe";
      m.quem = `GSS (${quem}${numero})`;
    }
  }
  // Áudio do médico ainda sem transcrição (a fila do cron roda a cada 2 min): transcreve agora, para a IA não sugerir às cegas.
  await Promise.all(msgs.filter((m) => !m.from_me && m.message_type === "audio" && m.media_url && !m.transcricao).slice(-3)
    .map(async (m) => { m.transcricao = await transcreverEGravar(svc, { id: m.id, media_url: m.media_url!, media_mime_type: m.media_mime_type }); }));
  // Janela de 24 h é por número (regra da Meta): vale a última fala do médico NESTA conversa.
  const ultimaDoContato = [...msgs].reverse().find((m) => !m.from_me && m.conversation_id === conversaId)?.sent_at || null;
  const aberta = janelaAberta(conv.service_window_expires_at, ultimaDoContato);
  if (aberta && !msgs.length) return json({ error: "A conversa ainda não tem mensagens para a IA ler." }, 422);
  // Automático fora da janela só segue se o número tiver o modelo de retomada aprovado (decidido mais abaixo).

  // Contexto: cadastro do contato, campanha mais recente dele (briefing sem o que é sigiloso) e quem vai enviar.
  let contato: Contexto["contato"] = null;
  let campanha: Contexto["campanha"] = null;
  const situacao: string[] = [];
  const convIds = [...new Set(msgs.map((m) => m.conversation_id).concat(conversaId))];
  if (conv.lead_id) {
    // A campanha DESTA conversa (campanha_leads.conversa_id); sem ela, a mais recente do lead.
    const sel = "status, assumido_por, humano_assumiu, conversa_id, campanhas(nome, status, briefing_ia)";
    const [{ data: lead }, { data: daConversa }, { data: recente }] = await Promise.all([
      svc.from("leads").select("nome, especialidade, cidade, uf").eq("id", conv.lead_id).maybeSingle(),
      svc.from("campanha_leads").select(sel).eq("lead_id", conv.lead_id).in("conversa_id", convIds)
        .order("updated_at", { ascending: false }).order("id").limit(1).maybeSingle(),
      svc.from("campanha_leads").select(sel).eq("lead_id", conv.lead_id)
        .order("updated_at", { ascending: false }).order("id").limit(1).maybeSingle(),
    ]);
    if (lead) contato = { nome: nomeProprio(lead.nome), especialidade: lead.especialidade, cidade: lead.cidade, uf: lead.uf };
    // deno-lint-ignore no-explicit-any
    const cl = (daConversa || recente) as any;
    const camp = cl?.campanhas;
    if (camp?.nome) {
      const b = briefingPublico((camp.briefing_ia || {}) as Record<string, unknown>);
      const handoffNome = String(b.handoff_nome || "").replace(/\[A_CONFIGURAR\]/g, "").trim() || null;
      let regras = regrasDaCampanha(b, handoffNome || "a equipe");
      // Regra do Maikon (01/12) também por nome/cidade, para campanha antiga sem a instrução gravada.
      if (REGIAO_SEM_VALOR.test(`${camp.nome} ${b.cidade || ""}`) && !/vídeo chamada/i.test(regras)) {
        regras += "\n<regras_da_campanha>Sobreaviso desta região: não passe valor nem lista de detalhes por mensagem; convide para vídeo chamada com o Vinícius.</regras_da_campanha>";
      }
      campanha = { nome: camp.nome, oportunidade: oportunidadeDoBriefing(b), regras, handoff: handoffNome };
      const etapa: Record<string, string> = {
        frio: "ainda não respondeu", contatado: "recebeu a 1ª mensagem", em_conversa: "em conversa", aquecido: "aquecido",
        quente: "lead quente (interessado)", convertido: "convertido (foi para contratos)", descartado: "descartado nesta campanha",
        sem_resposta: "não respondeu", sem_whatsapp: "sem WhatsApp",
      };
      situacao.push(`Etapa na campanha "${camp.nome}": ${etapa[cl.status] || cl.status}${camp.status !== "ativa" ? ` (campanha ${camp.status})` : ""}.`);
      if (cl.assumido_por) {
        const { data: dono } = await svc.from("profiles").select("nome_completo").eq("id", cl.assumido_por).maybeSingle();
        situacao.push(`Quem assumiu este médico na equipe: ${primeiroNome(dono?.nome_completo) || "alguém da equipe"}.`);
      } else if (cl.humano_assumiu) situacao.push("Alguém da equipe já assumiu a conversa (a IA da campanha parou).");
    }
  }
  // Corpo clínico (lead convertido ou com ficha) e última fala da GSS por outro número, pelas mesmas tabelas do Painel.
  const { data: contatoTel } = await svc.from("sigzap_conversations").select("contact:sigzap_contacts(contact_phone, contact_jid)").eq("id", conversaId).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const ct = (contatoTel as any)?.contact;
  const { data: chave } = await svc.rpc("fone_chave", { p: ct?.contact_phone || String(ct?.contact_jid || "").split("@")[0] || "" }).then((r: Svc) => r, () => ({ data: null }));
  if (chave) {
    const [{ data: cc }, { data: outro }] = await Promise.all([
      svc.from("fone_corpo_clinico").select("fone").eq("fone", chave).limit(1).maybeSingle(),
      svc.from("contato_ultima_nossa").select("numero_nome, ultima_em").eq("fone", chave).maybeSingle(),
    ]);
    if (cc) situacao.push("Este médico JÁ ESTÁ no corpo clínico da GSS (trabalha ou tem ficha conosco). Não ofereça a vaga como se fosse a primeira vez.");
    if (outro?.numero_nome && varios) situacao.push(`A última mensagem da GSS a ele saiu pelo número ${outro.numero_nome}.`);
  }
  const { data: extraCfg } = await svc.from("supabase_config").select("valor").eq("chave", "sugestao_playbook_extra").maybeSingle();
  // deno-lint-ignore no-explicit-any
  const nomeContato = (conv as any).contact?.contact_name as string | null;
  if (!contato && nomeContato) contato = { nome: nomeContato, especialidade: null, cidade: null, uf: null };
  // remetente: quem pediu; no automático, o dono do número (quem vai responder por ele)
  const { data: dono } = automatico ? await svc.from("whatsapp_chakra_connections").select("responsavel_id").eq("phone_e164", inst.phone_number).limit(1).maybeSingle() : { data: null };
  const { data: perfil } = await svc.from("profiles").select("nome_completo").eq("id", userId ?? dono?.responsavel_id ?? "00000000-0000-0000-0000-000000000000").maybeSingle();
  // repertório da equipe (ia-repertorio-equipe): o último pronto; sem ele, a sugestão segue como antes
  const { data: rep } = await svc.from("ia_repertorio_equipe").select("conteudo").eq("status", "pronto")
    .order("concluido_em", { ascending: false }).limit(1).maybeSingle();
  const ctx: Contexto = { uso, remetente: primeiroNome(perfil?.nome_completo), contato, campanha, situacao, extra: extraCfg?.valor || null, repertorio: rep?.conteudo || null };
  const espera = automatico ? ESPERA_CLAUDE_AUTO_MS : ESPERA_CLAUDE_MS;
  const conversa = transcricao(msgs);

  try {
    if (aberta) {
      const p = promptTexto(ctx, conversa);
      const g = await gerar(svc, p.sistema, p.pedido, true, espera);
      const e = lerSugestao(g.texto);
      if (!e.texto && e.proximo_passo !== "nao_responder") throw new Error("resposta vazia");
      // "nao_responder" também vira linha (texto vazio): o Painel mostra o entendimento e a rotina não pede de novo.
      const { data: s } = await svc.from("conversa_sugestoes")
        .insert({
          conversation_id: conversaId, user_id: userId, tipo: "texto", texto_sugerido: e.texto, modelo_ia: g.modelo, motor: g.motor,
          automatica: automatico, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo,
        })
        .select("id").single();
      return json({ texto: e.texto, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo, motor: g.motor, sugestao_id: s?.id ?? null });
    }

    // Zenvia fora das 24 h (02/12, Heron: "não interessa se é API oficial ou não, quer a mensagem sugerida"): os modelos
    // da Zenvia não estão no Sigma, então a IA escreve o texto e a tela mostra para copiar e mandar pela Zenvia.
    if (inst.provider === "zenvia") {
      if (!msgs.some((m) => !m.from_me)) return json({ fora_janela: true, modelo_sugerido: null, sugestao_id: null });
      const p = promptTexto(ctx, conversa);
      const g = await gerar(svc, p.sistema, p.pedido, true, espera);
      const e = lerSugestao(g.texto);
      const { data: s } = await svc.from("conversa_sugestoes").insert({
        conversation_id: conversaId, user_id: userId, tipo: "texto", texto_sugerido: e.texto || "", modelo_ia: g.modelo, motor: g.motor,
        automatica: automatico, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo,
      }).select("id").single();
      return json({ fora_janela: true, zenvia: true, texto: e.texto, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo, motor: g.motor, sugestao_id: s?.id ?? null });
    }

    // Janela fechada: a Meta só aceita modelo aprovado. Mesma lista que a tela mostra (RPC conversa_modelos), chamada
    // com o JWT da pessoa porque a RPC exige auth.uid().
    const usr = automatico ? svc : createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: `Bearer ${jwt}` } }, auth: { persistSession: false } });
    const { data: lista, error: erroLista } = await usr.rpc("conversa_modelos", { p_conversation_id: conversaId });
    if (erroLista) throw new Error(erroLista.message);
    const modelos = (lista || []) as ModeloAprovado[];
    // Rotina, fora da janela e sem modelo de retomada (02/12: 124 de 144 cartões do Painel): nenhuma mensagem pode sair, mas
    // a IA lê e diz o que entendeu. Recusa, resposta automática e "nada a responder" saem da espera do Painel.
    const soEntender = async () => {
      const p = promptTexto(ctx, conversa);
      const g = await gerar(svc, p.sistema, `${p.pedido}
<formato>A janela de 24 h da Meta fechou e não há modelo para responder com texto livre: devolva "texto" vazio. Só o
entendimento, a intenção e o próximo passo.</formato>`, true, espera);
      const e = lerSugestao(g.texto);
      const { data: s } = await svc.from("conversa_sugestoes").insert({
        conversation_id: conversaId, user_id: automatico ? null : userId, tipo: "texto", texto_sugerido: "", modelo_ia: g.modelo, motor: g.motor, automatica: automatico,
        entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo,
      }).select("id").single();
      return json({ fora_janela: true, so_entendimento: true, retomada_pendente: true, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo, motor: g.motor, sugestao_id: s?.id ?? null });
    };
    if (!modelos.length) return automatico && msgs.some((m) => !m.from_me) ? await soEntender() : json({ fora_janela: true, modelo_sugerido: null, sugestao_id: null });
    // Retomada (01/12): com o modelo gss_retomada_* aprovado, a IA escreve a resposta de verdade e ela vai no {{2}}.
    // contato com cadastro de médico (lead) recebe o texto com "Dr(a)."; sem cadastro, o genérico
    const retomada = msgs.some((m) => !m.from_me) ? modeloDeRetomada(modelos, !!conv.lead_id) : null;
    // O cron só sugere fora da janela quando há retomada: o modelo de vaga não responde o que o médico disse.
    if (automatico && !retomada) return msgs.some((m) => !m.from_me) ? await soEntender() : json({ fora_janela: true, pulado: true });
    // Raul (02/12, Hedicleber): o médico respondeu ao convite e o botão sugeria o MESMO convite de novo. Se a última fala
    // é dele, o modelo de vaga não responde o que ele disse: sem a retomada aprovada, a IA só diz o que entendeu e o
    // próximo passo. O convite continua à mão em "Enviar modelo".
    if (!retomada && msgs.length && !msgs[msgs.length - 1].from_me) return await soEntender();
    if (retomada) {
      const p = promptRetomada(ctx, conversa, retomada);
      const g = await gerar(svc, p.sistema, p.pedido, true, espera);
      const e = lerSugestao(g.texto);
      const texto = textoParaVariavel(e.texto);
      if (texto) {
        const valores = { "1": ctx.contato?.nome?.split(" ")[0] || "", "2": texto };
        const corpo = retomada.body.replace(/\{\{(\d+)\}\}/g, (_x, n) => (valores as Record<string, string>)[n] ?? "");
        const { data: s } = await svc.from("conversa_sugestoes")
          .insert({
            conversation_id: conversaId, user_id: userId, tipo: "modelo", texto_sugerido: corpo, template_id: retomada.template_id, modelo_ia: g.modelo,
            motor: g.motor, automatica: automatico, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo,
          })
          .select("id").single();
        return json({
          fora_janela: true,
          entendimento: e.entendimento,
          proximo_passo: e.proximo_passo,
          motor: g.motor,
          modelo_sugerido: { template_id: retomada.template_id, friendly_name: retomada.friendly_name, motivo: "Resposta da IA dentro do modelo de retomada.", valores },
          sugestao_id: s?.id ?? null,
        });
      }
      // Sem texto (a IA decidiu não responder ou encerrar): fica só o entendimento. Antes caía no caminho do modelo de
      // vaga, que escolhia o próprio modelo de retomada e cortava o {{2}} em 60 caracteres (Sabrina, 03/12).
      const { data: s } = await svc.from("conversa_sugestoes").insert({
        conversation_id: conversaId, user_id: automatico ? null : userId, tipo: "texto", texto_sugerido: "", modelo_ia: g.modelo, motor: g.motor, automatica: automatico,
        entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo,
      }).select("id").single();
      return json({ fora_janela: true, so_entendimento: true, entendimento: e.entendimento, intencao: e.intencao, proximo_passo: e.proximo_passo, motor: g.motor, sugestao_id: s?.id ?? null });
    }
    // O modelo de retomada só serve com a resposta da IA no {{2}}: fora da escolha de modelo de vaga.
    const deVaga = modelos.filter((m) => !m.friendly_name.startsWith(PREFIXO_RETOMADA));
    if (!deVaga.length) return json({ fora_janela: true, modelo_sugerido: null, sugestao_id: null });
    let escolha = { modelo: deVaga[0], motivo: null as string | null, valores: {} as Record<string, string> };
    let modeloIa: string | null = null;
    let motor: "claude" | "gemini" | null = null; // um modelo só e sem campo além do nome: escolha direta, sem IA
    // Heron (01/12): "a pessoa só manda enviar" — a IA também preenche os campos do modelo (especialidade, cidade...).
    if (deVaga.length > 1 || /\{\{[2-9]\}\}/.test(deVaga[0].body)) {
      const p = promptModelo(ctx, conversa, deVaga);
      const g = await gerar(svc, p.sistema, p.pedido, true);
      modeloIa = g.modelo;
      motor = g.motor;
      escolha = escolhaDoModelo(g.texto, deVaga) || escolha;
    }
    // Guarda o modelo como o médico vai ler (Raul, 02/12: o Painel mostrava "Olá, Dr(a). {{1}}..."). O nome vem do
    // cadastro quando a IA não preencheu; campo que ninguém preencheu fica com {{n}} e o Painel não mostra como sugestão.
    const valoresTexto: Record<string, string> = { "1": ctx.contato?.nome?.split(" ")[0] || "", ...escolha.valores };
    const corpoPreenchido = escolha.modelo.body.replace(/\{\{(\d+)\}\}/g, (x, n) => valoresTexto[n]?.trim() || x);
    const { data: s } = await svc.from("conversa_sugestoes")
      .insert({ conversation_id: conversaId, user_id: userId, tipo: "modelo", texto_sugerido: corpoPreenchido, template_id: escolha.modelo.template_id, modelo_ia: modeloIa, motor })
      .select("id").single();
    return json({
      fora_janela: true,
      motor,
      modelo_sugerido: { template_id: escolha.modelo.template_id, friendly_name: escolha.modelo.friendly_name, motivo: escolha.motivo, valores: escolha.valores },
      sugestao_id: s?.id ?? null,
    });
  } catch (e) {
    console.error("[conversa-sugerir-resposta]", conversaId, (e as Error).message);
    return json({ error: "A IA não conseguiu sugerir agora. Tente de novo em alguns segundos." }, 502);
  }
});

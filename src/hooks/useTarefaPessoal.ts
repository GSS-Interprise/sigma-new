import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { parseLocalDate } from "@/lib/dateUtils";

// Criação de tarefa pessoal, usada em "Minhas tarefas pessoais" (Home e Minha área) e no "Virar tarefa" da nota e
// da pauta (Ramone, 04/12/2026: "tem a Minha área e tem essa parte no Home, qual eu devo usar? elas não se
// conversam"). Tudo vira a mesma tarefa pessoal (worklist_tarefas, escopo 'pessoal'), então aparece nos dois lugares.

export type Repete = "nao" | "diaria" | "uteis" | "semanal";
export const REPETE: Record<Repete, string> = { nao: "Não repete", diaria: "Todo dia", uteis: "Dias úteis", semanal: "Toda semana" };

export const CHAVE_TAREFAS_PESSOAIS = ["tarefas-pessoais"];

export function hojeLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ate: último dia da repetição (Ramone, 08/12: "quero que me alerte todos os dias até tal dia").
// para: outra pessoa marcada na tarefa (vira tarefa dela; os dois veem e conversam pelos comentários).
export type NovaTarefaPessoal = { titulo: string; data?: string; hora?: string; repete: Repete; ate?: string; para?: string | null };

/** Frase curta do que o aviso vai fazer, para a pessoa entender antes de criar e na confirmação. */
export function explicarAviso({ data, hora, repete, ate }: Omit<NovaTarefaPessoal, "titulo" | "para">): string | null {
  const h = (hora || "09:00").slice(0, 5);
  if (repete !== "nao") {
    const fim = ate ? ` até ${format(parseLocalDate(ate) ?? new Date(ate), "dd/MM")}` : "";
    return `${REPETE[repete]}${fim}, o Sigma avisa às ${h}.`;
  }
  if (!data) return null;
  const dia = format(parseLocalDate(data) ?? new Date(data), "dd/MM");
  return hora ? `O Sigma avisa em ${dia} às ${h}.` : `Para ${dia}, sem aviso de hora.`;
}

export type Membro = { id: string; nome_completo: string | null };

/** Equipe ativa para marcar numa tarefa pessoal (lista de tarefas e "Virar tarefa" da nota e da pauta). */
export function useEquipeAtiva() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["tarefas-pessoais-equipe"],
    enabled: !!user?.id,
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const { data, error } = await supabase.from("profiles").select("id, nome_completo")
        .eq("status", "ativo").order("nome_completo").order("id");
      if (error) throw error;
      return (data ?? []) as Membro[];
    },
  });
}

/** "Ana Paula Souza" vira "Ana Paula"; sem nome, "Alguém". */
export function nomeCurto(nome: string | null | undefined): string {
  const n = (nome ?? "").trim();
  return n ? n.split(/\s+/).slice(0, 2).map((x) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase()).join(" ") : "Alguém";
}

export function useCriarTarefaPessoal() {
  const { user } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ titulo, data, hora, repete, ate, para }: NovaTarefaPessoal) => {
      const t = titulo.replace(/\s+/g, " ").trim().slice(0, 200);
      if (t.length < 2) throw new Error("Escreva a tarefa.");
      const outro = para && para !== user!.id ? para : null;
      if (repete !== "nao") {
        // Repetir sempre tem hora (é o lembrete); sem data começa hoje. A edge cria uma tarefa por dia (30 dias).
        const inicio = data || hojeLocal();
        const dow = (parseLocalDate(inicio) ?? new Date()).getDay();
        const { data: rec, error } = await supabase.from("worklist_tarefa_recorrencias" as never).insert({
          titulo: t, tipo: "tarefa", urgencia: "media", escopo: "pessoal", setor_destino_id: null, created_by: user!.id,
          frequencia: repete === "diaria" ? "diaria" : "semanal",
          // dias_semana é NOT NULL; na diária vai vazio.
          dias_semana: repete === "uteis" ? [1, 2, 3, 4, 5] : repete === "semanal" ? [dow] : [],
          proxima_geracao: inicio, hora: hora || "09:00", duracao_min: 15, ativo: true, checklist_template: [],
          // A edge põe participantes[0] como responsável de cada cópia.
          participantes: outro ? [outro] : [], data_fim: ate && ate >= inicio ? ate : null,
        } as never).select("id").single();
        if (error) throw error;
        const { error: eGer } = await supabase.functions.invoke("gerar-tarefas-recorrentes", { body: { recorrencia_id: (rec as { id: string }).id } });
        if (eGer) throw eGer;
        return;
      }
      const { error } = await supabase.from("worklist_tarefas").insert({
        modulo: "demandas", titulo: t, status: "aberta", tipo: "tarefa", escopo: "pessoal", urgencia: "media",
        prioridade: "media", created_by: user!.id, responsavel_id: outro ?? user!.id, data_limite: data || null,
        // Com hora, o aviso de "tarefa chegando" (AlertaTarefasHoraModal) abre 15 min antes; hora sem data não avisa.
        data_limite_hora: data && hora ? hora : null,
      } as never);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: CHAVE_TAREFAS_PESSOAIS });
      qc.invalidateQueries({ queryKey: ["demandas"] });
    },
  });
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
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

export type NovaTarefaPessoal = { titulo: string; data?: string; hora?: string; repete: Repete };

/** Frase curta do que o aviso vai fazer, para a pessoa entender antes de criar e na confirmação. */
export function explicarAviso({ data, hora, repete }: Omit<NovaTarefaPessoal, "titulo">): string | null {
  const h = (hora || "09:00").slice(0, 5);
  if (repete !== "nao") return `${REPETE[repete]}, o Sigma te avisa às ${h}.`;
  if (!data) return null;
  const dia = format(parseLocalDate(data) ?? new Date(data), "dd/MM");
  return hora ? `O Sigma te avisa em ${dia} às ${h}.` : `Para ${dia}, sem aviso de hora.`;
}

export function useCriarTarefaPessoal() {
  const { user } = useAuth();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ titulo, data, hora, repete }: NovaTarefaPessoal) => {
      const t = titulo.replace(/\s+/g, " ").trim().slice(0, 200);
      if (t.length < 2) throw new Error("Escreva a tarefa.");
      if (repete !== "nao") {
        // Repetir sempre tem hora (é o lembrete); sem data começa hoje. A edge cria uma tarefa por dia (30 dias).
        const inicio = data || hojeLocal();
        const dow = (parseLocalDate(inicio) ?? new Date()).getDay();
        const { data: rec, error } = await supabase.from("worklist_tarefa_recorrencias" as never).insert({
          titulo: t, tipo: "tarefa", urgencia: "media", escopo: "pessoal", setor_destino_id: null, created_by: user!.id,
          frequencia: repete === "diaria" ? "diaria" : "semanal",
          // dias_semana é NOT NULL; na diária vai vazio.
          dias_semana: repete === "uteis" ? [1, 2, 3, 4, 5] : repete === "semanal" ? [dow] : [],
          proxima_geracao: inicio, hora: hora || "09:00", duracao_min: 15, participantes: [], checklist_template: [], ativo: true,
        } as never).select("id").single();
        if (error) throw error;
        const { error: eGer } = await supabase.functions.invoke("gerar-tarefas-recorrentes", { body: { recorrencia_id: (rec as { id: string }).id } });
        if (eGer) throw eGer;
        return;
      }
      const { error } = await supabase.from("worklist_tarefas").insert({
        modulo: "demandas", titulo: t, status: "aberta", tipo: "tarefa", escopo: "pessoal", urgencia: "media",
        prioridade: "media", created_by: user!.id, responsavel_id: user!.id, data_limite: data || null,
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

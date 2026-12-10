// Alerta de contrato de médico vencendo ou renovando sozinho (Projeto Ramone 5, 10/12/2026).
// Pergunta da tela: "que contrato de médico vence (ou renova sozinho) e até quando preciso avisar para não renovar?".
// Pedido da Ramone (08/12): "alerta desses contratos que estão vencendo" e "cada um é uma negociação diferente em relação
// à rescisão" — por isso cada linha abre a cláusula de prazo e rescisão do próprio contrato.
// Dados: vw_medico_contratos_prazo (security_invoker: o gestor de radiologia não vê nada, pela RLS do contrato).
// O sino avisa 60, 30 e 7 dias antes (fn_avisar_contratos_medicos_vencendo) e o link do aviso abre esta lista
// (/medicos?contratos=vencendo).
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { format, differenceInCalendarDays } from "date-fns";
import { ptBR } from "date-fns/locale";
import { CalendarClock, ChevronDown } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- view nova fora dos tipos gerados
const db = supabase as any;

export type ContratoPrazo = {
  id: string;
  medico_id: string;
  medico_nome: string;
  arquivo_nome: string;
  contrato_codigo: string | null;
  contrato_inicio: string | null;
  fim_prazo: string | null;
  proximo_fim: string | null;
  renova_auto: boolean | null;
  aviso_previo: string | null;
  aviso_dias: number | null;
  clausula_prazo: string | null;
  situacao: "vigente" | "vence_logo" | "renova_logo" | "terminou" | "encerrado" | "substituido" | "sem_prazo";
};

export const dataBr = (d: string) => format(new Date(`${d}T12:00:00`), "dd/MM/yyyy", { locale: ptBR });

// Data limite para avisar o médico (fim menos o aviso prévio). Já passou = não dá mais para evitar a renovação.
export function avisarAte(c: Pick<ContratoPrazo, "proximo_fim" | "aviso_dias">): string | null {
  if (!c.proximo_fim || c.aviso_dias == null) return null;
  const d = new Date(`${c.proximo_fim}T12:00:00`);
  d.setDate(d.getDate() - c.aviso_dias);
  return d.toISOString().slice(0, 10);
}

/** Uma linha que diz, em português, o estado do prazo do contrato. */
export function frasePrazo(c: ContratoPrazo): string {
  const aviso = c.aviso_previo ? ` · aviso prévio de ${c.aviso_previo}` : "";
  switch (c.situacao) {
    case "encerrado": return "Encerrado por distrato ou rescisão";
    case "substituido": return "Substituído por um contrato mais novo";
    case "sem_prazo": return `Prazo não encontrado no texto${aviso}`;
    case "terminou": return `Terminou em ${dataBr(c.fim_prazo!)}`;
    default:
      return c.renova_auto
        ? `Renova sozinho em ${dataBr(c.proximo_fim!)}${aviso}`
        : `Vence em ${dataBr(c.proximo_fim!)}${aviso}`;
  }
}

/** Cláusula de prazo e rescisão do contrato, recolhida. */
export function ClausulaPrazo({ texto }: { texto: string | null }) {
  if (!texto) return null;
  return (
    <details className="group mt-1">
      <summary className="flex cursor-pointer list-none items-center gap-1 text-xs font-medium text-primary hover:underline">
        <ChevronDown className="h-3 w-3 transition-transform group-open:rotate-180" />
        Cláusula de prazo e rescisão
      </summary>
      <p className="mt-1.5 whitespace-pre-line rounded-md bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">{texto}</p>
    </details>
  );
}

export function ContratosVencendo({ onAbrirMedico }: { onAbrirMedico: (medicoId: string) => void }) {
  const [params, setParams] = useSearchParams();
  const [aberto, setAberto] = useState(params.get("contratos") === "vencendo");

  const q = useQuery({
    queryKey: ["medico-contratos-vencendo"],
    queryFn: async () => {
      const { data, error } = await db.from("vw_medico_contratos_prazo")
        .select("id, medico_id, medico_nome, arquivo_nome, contrato_codigo, contrato_inicio, fim_prazo, proximo_fim, renova_auto, aviso_previo, aviso_dias, clausula_prazo, situacao")
        .in("situacao", ["vence_logo", "renova_logo"])
        .order("proximo_fim").order("id");
      if (error) throw error;
      return (data ?? []) as ContratoPrazo[];
    },
    staleTime: 5 * 60_000,
  });

  // Link do sino: abre a lista e limpa o parâmetro, para fechar e não reabrir no próximo render.
  useEffect(() => {
    if (params.get("contratos") === "vencendo") {
      setAberto(true);
      const p = new URLSearchParams(params);
      p.delete("contratos");
      setParams(p, { replace: true });
    }
  }, [params, setParams]);

  const lista = q.data ?? [];
  if (!lista.length) return null;
  const vencem = lista.filter((c) => c.situacao === "vence_logo").length;
  const renovam = lista.length - vencem;
  const partes = [vencem && `${vencem} ${vencem === 1 ? "vence" : "vencem"}`, renovam && `${renovam} ${renovam === 1 ? "renova" : "renovam"} sozinho${renovam === 1 ? "" : "s"}`].filter(Boolean);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
        <p className="flex items-center gap-2 text-sm">
          <CalendarClock className="h-4 w-4 shrink-0" />
          <span><strong>Contratos de médicos nos próximos 60 dias:</strong> {partes.join(" e ")}.</span>
        </p>
        <Button size="sm" variant="outline" className="border-amber-400 bg-white text-amber-900 hover:bg-amber-100 dark:bg-transparent dark:text-amber-100" onClick={() => setAberto(true)}>
          Ver contratos
        </Button>
      </div>

      <Dialog open={aberto} onOpenChange={setAberto}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Contratos que vencem ou renovam nos próximos 60 dias</DialogTitle>
            <DialogDescription>Os que renovam sozinhos só param se o médico for avisado dentro do aviso prévio do contrato.</DialogDescription>
          </DialogHeader>
          <ul className="divide-y rounded-md border">
            {lista.map((c) => {
              const dias = differenceInCalendarDays(new Date(`${c.proximo_fim}T12:00:00`), new Date());
              const limite = avisarAte(c);
              const limitePassou = limite ? limite < new Date().toISOString().slice(0, 10) : false;
              return (
                <li key={c.id} className="px-3 py-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium" title={c.medico_nome}>{c.medico_nome}</p>
                      <p className="text-xs text-muted-foreground">
                        {c.renova_auto ? "Renova sozinho" : "Vence"} em <strong className="text-foreground">{dataBr(c.proximo_fim!)}</strong>
                        {" "}({dias === 0 ? "hoje" : `${dias} dia${dias === 1 ? "" : "s"}`})
                        {c.aviso_previo && <> · aviso prévio de {c.aviso_previo}</>}
                      </p>
                      {/* Renova sozinho: a decisão é avisar a tempo. Vence: a decisão é fazer aditivo ou contrato novo. */}
                      {c.renova_auto ? (
                        limite && (
                          <p className={`text-xs ${limitePassou ? "text-muted-foreground" : "font-medium text-amber-800 dark:text-amber-200"}`}>
                            {limitePassou
                              ? `O prazo para avisar que não vai renovar passou em ${dataBr(limite)}.`
                              : `Para não renovar, avisar o médico até ${dataBr(limite)}.`}
                          </p>
                        )
                      ) : (
                        <p className="text-xs font-medium text-amber-800 dark:text-amber-200">Para continuar, precisa de aditivo ou contrato novo.</p>
                      )}
                    </div>
                    <Button variant="ghost" size="sm" className="shrink-0" onClick={() => { setAberto(false); onAbrirMedico(c.medico_id); }}>
                      Abrir ficha
                    </Button>
                  </div>
                  <ClausulaPrazo texto={c.clausula_prazo} />
                </li>
              );
            })}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  );
}

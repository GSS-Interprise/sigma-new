// Indicadores do topo do quadro de licitações (01/12/2026, pedido do Raul e da Ramone: a equipe perdia edital por prazo e
// por não ver que era presencial). Cada número é um filtro: clicar mostra só esses cards; clicar de novo tira o filtro.
// Contagem no banco (licitacoes_indicadores), com o mesmo recorte do filtroIndicador do quadro.
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Indicador } from "./LicitacoesKanban";

const ITENS: { id: Indicador; rotulo: string; alerta?: boolean }[] = [
  { id: "disputa_3_dias", rotulo: "Disputa em 3 dias", alerta: true },
  { id: "disputa_semana", rotulo: "Disputas da semana" },
  { id: "esclarecimento_vencendo", rotulo: "Esclarecimento vencendo", alerta: true },
  { id: "presenciais", rotulo: "Presenciais" },
  { id: "sem_analise", rotulo: "Sem análise" },
  { id: "sem_responsavel", rotulo: "Sem responsável" },
];

export function LicitacoesIndicadores({ empresa, ativo, onChange }: { empresa: string; ativo: Indicador | null; onChange: (i: Indicador | null) => void }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["licitacoes-indicadores", empresa],
    queryFn: async () => {
      const { data, error } = await (supabase.rpc as unknown as (n: string, a: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>)(
        "licitacoes_indicadores", { p_empresa: empresa });
      if (error) throw new Error(error.message);
      return (data || {}) as Record<Indicador, number>;
    },
    refetchInterval: 120_000,
  });
  if (isError) return null; // o quadro funciona sem os números; o erro não pode tapar a tela
  return (
    <div className="mb-3 grid grid-cols-3 gap-2 xl:grid-cols-6" role="group" aria-label="Indicadores do quadro">
      {ITENS.map((it) => {
        const n = data?.[it.id] ?? 0;
        const on = ativo === it.id;
        return (
          <button key={it.id} type="button" onClick={() => onChange(on ? null : it.id)} aria-pressed={on}
            className={cn("flex flex-col rounded-lg border bg-card px-3 py-2 text-left transition-colors hover:border-primary/50",
              on && "border-primary ring-1 ring-primary")}>
            {isLoading ? <Skeleton className="h-7 w-8" /> : (
              <span className={cn("font-display text-2xl font-semibold tabular-nums", it.alerta && n > 0 ? "text-red-700" : "text-foreground")}>{n}</span>
            )}
            <span className="text-sm leading-tight text-muted-foreground">{it.rotulo}</span>
          </button>
        );
      })}
    </div>
  );
}

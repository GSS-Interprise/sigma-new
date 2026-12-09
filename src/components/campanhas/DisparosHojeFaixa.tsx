import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Send, AlertTriangle, ChevronRight } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Skeleton } from "@/components/ui/skeleton";

// Faixa de disparos (Home e aba Campanhas), pedida pelo Raul em 16/11/2026 para os sócios verem de longe quanto a
// máquina de prospecção dispara por dia.
// Pergunta da tela: "Quantos disparos por dia estamos fazendo, e hoje está no ritmo?"
// Número principal = ESTIMATIVA por dia no ritmo atual (RPC campanhas_disparos_painel: limite, intervalo entre
// mensagens e fila de cada campanha ativa pelo número oficial). Hoje, 7 dias e campanhas vêm abaixo.
// Disparo = 1ª mensagem de campanha enviada a um médico (conta também a que a Meta não entregou).
// Máquina (fórmula, fonte) fica fora; o único aviso é "nada saiu" dentro do horário de envio.
// Zenvia (25/11): o que sai pela Zenvia aparece na barra ciano empilhada e em "Hoje por campanha" (Zenvia · especialidade).
// 26/11 (Raul): a estimativa, o "Hoje" e o "fecha perto de" passam a contar a Zenvia também. A estimativa da Zenvia é a
// média dos dias úteis dos últimos 7 em que ela disparou; a Zenvia sai em lote, então entra inteira, sem projeção.
// A fila (dias úteis) continua só a das campanhas do Sigma, que é a única que o Sigma conhece. Fora da linha "Hoje":
// em 1024 px ela empurrava o "fecha perto de" para fora.
// À mão (09/12, Vinicius e Ramone): a equipe também dispara pelo app do WhatsApp nos números oficiais de prospecção.
// Conta a conversa em que a 1ª mensagem do dia é nossa e sem campanha (RPC disparos_manuais_dia). Entra no "Hoje", na
// estimativa (média dos dias úteis, como a Zenvia), na barra violeta e na lista como "À mão · <pessoa>".

type Painel = {
  hoje: number;
  estimativa_dia: number;
  fila: number;
  ultimo_envio: string | null;
  // medicos = 1º contato enviado (o mesmo número do BI e do Claude dos sócios); falharam = não chegou (18/11).
  serie: { dia: string; medicos: number; falharam?: number; zenvia?: number; manual?: number }[];
  campanhas: { id: string; campanha: string; hoje: number; estimativa: number; fila: number }[];
  zenvia_hoje?: number;
  zenvia_campanhas?: { id: string; campanha: string; hoje: number; dias7: number }[];
  manual_hoje?: number;
  manual_pessoas?: { rotulo: string; hoje: number }[];
};

/** Mesma consulta (e mesmo cache) para a faixa geral e para a linha de cada campanha. */
function usePainelDisparos() {
  return useQuery({
    queryKey: ["campanhas-disparos-painel"],
    refetchInterval: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("campanhas_disparos_painel" as never, { p_dias: 7 } as never);
      if (error) throw error;
      return data as unknown as Painel;
    },
  });
}

const DIA = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const fmt = (n: number) => n.toLocaleString("pt-BR");

/** Minutos desde o último envio, só quando o silêncio importa: dia útil, 8h–17h em Brasília (janela das campanhas). */
function silencioMin(ultimo: string | null, agora = new Date()): number | null {
  const brt = new Date(agora.toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  const dia = brt.getDay();
  const hora = brt.getHours();
  if (dia === 0 || dia === 6 || hora < 8 || hora >= 17) return null; // 7h–8h: a primeira leva ainda está saindo
  if (!ultimo) return null;
  const min = Math.floor((agora.getTime() - new Date(ultimo).getTime()) / 60000);
  return min >= 20 ? min : null;
}

/**
 * Onde o dia fecha no ritmo de agora (proposta do redesenho, aprovada pelo Raul em 16/11): disparos de hoje divididos
 * pelas horas já passadas da janela 7h–17h, vezes 10, limitado à estimativa. Só em dia útil, de 8h a 17h: antes de
 * 1 h de janela a conta é ruído; depois das 17h o número de hoje já é o do dia.
 */
function projecaoDia(hoje: number, estimativa: number, agora = new Date()): number | null {
  const brt = new Date(agora.toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  const dia = brt.getDay();
  if (dia === 0 || dia === 6) return null;
  const horas = brt.getHours() + brt.getMinutes() / 60 - 7;
  if (horas < 1 || horas >= 10) return null;
  const n = Math.round((hoje / horas) * 10);
  return estimativa > 0 ? Math.min(n, estimativa) : n;
}

export function DisparosHojeFaixa({ className = "" }: { className?: string }) {
  const navigate = useNavigate();
  const { data, isLoading, isError } = usePainelDisparos();

  if (isLoading) return <Skeleton className={`h-[112px] w-full rounded-xl ${className}`} />;
  if (isError || !data) {
    return (
      <div className={`flex h-[112px] items-center rounded-xl border bg-card px-5 text-sm text-muted-foreground ${className}`}>
        Não foi possível carregar os disparos. A página tenta de novo sozinha a cada minuto.
      </div>
    );
  }

  const estSigma = data.estimativa_dia;
  const zenHoje = data.zenvia_hoje ?? 0;
  const diasZen = data.serie.filter((d) => (d.zenvia ?? 0) > 0 && ![0, 6].includes(new Date(`${d.dia}T12:00:00`).getDay()));
  const estZen = diasZen.length ? Math.round(diasZen.reduce((s, d) => s + (d.zenvia ?? 0), 0) / diasZen.length) : 0;
  const manHoje = data.manual_hoje ?? 0;
  const diasMan = data.serie.filter((d) => (d.manual ?? 0) > 0 && ![0, 6].includes(new Date(`${d.dia}T12:00:00`).getDay()));
  const estMan = diasMan.length ? Math.round(diasMan.reduce((s, d) => s + (d.manual ?? 0), 0) / diasMan.length) : 0;
  const est = estSigma + estZen + estMan;
  const hoje = data.hoje + zenHoje + manHoje;
  const pct = est > 0 ? Math.min(100, Math.round((hoje / est) * 100)) : 0;
  const diasFila = estSigma > 0 ? Math.ceil(data.fila / estSigma) : null;
  const maxSerie = Math.max(1, est, ...data.serie.map((d) => d.medicos + (d.zenvia ?? 0) + (d.manual ?? 0)));
  const temZenvia = data.serie.some((d) => (d.zenvia ?? 0) > 0);
  const temManual = data.serie.some((d) => (d.manual ?? 0) > 0);
  // Lista "Hoje por campanha": as do Sigma e, depois, as da Zenvia que dispararam hoje (sem estimativa: é fora do Sigma).
  const linhas = [
    ...data.campanhas.map((c) => ({ chave: c.id, nome: c.campanha, hoje: c.hoje, est: c.estimativa as number | null })),
    ...(data.zenvia_campanhas ?? []).filter((z) => z.hoje > 0).map((z) => ({ chave: z.id, nome: z.campanha, hoje: z.hoje, est: null })),
    ...(data.manual_pessoas ?? []).map((m) => ({ chave: `mao-${m.rotulo}`, nome: `À mão · ${m.rotulo}`, hoje: m.hoje, est: null })),
  ].sort((a, b) => b.hoje - a.hoje || (b.est ?? 0) - (a.est ?? 0)); // quem mais disparou hoje primeiro (só 3 cabem)
  const silencio = silencioMin(data.ultimo_envio);
  const projSigma = projecaoDia(data.hoje, estSigma);
  const projecao = projSigma === null ? null : projSigma + zenHoje + manHoje;
  const detalhe = zenHoje || estZen || manHoje || estMan
    ? `Sigma ${fmt(data.hoje)} + Zenvia ${fmt(zenHoje)} + à mão ${fmt(manHoje)} hoje; estimativa Sigma ~${fmt(estSigma)} + Zenvia ~${fmt(estZen)} + à mão ~${fmt(estMan)}`
    : undefined;

  return (
    <button
      type="button"
      onClick={() => navigate("/prospeccao")}
      className={`group grid h-auto w-full grid-cols-1 items-center gap-4 rounded-xl border bg-card px-5 py-4 text-left shadow-sm transition-colors hover:border-primary/40 lg:h-[112px] lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1.1fr)_auto] lg:gap-6 lg:py-0 ${className}`}
      aria-label={`Estimativa de ${est} disparos por dia; ${hoje} hoje${zenHoje ? `, ${zenHoje} pela Zenvia` : ""}${manHoje ? `, ${manHoje} à mão` : ""}. Abrir campanhas.`}
    >
      {/* 1. A estimativa por dia e o andamento de hoje contra ela */}
      <div className="min-w-0">
        <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Send className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate">Disparos por dia (estimativa)</span>
        </p>
        <div className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2">
          <p className="shrink-0 text-4xl font-bold leading-none tabular-nums text-foreground">
            {est > 0 ? `~${fmt(est)}` : "0"}
          </p>
          {est > 0 && (
            <p className="min-w-0 text-xs text-muted-foreground" title={detalhe}>
              Hoje <strong className="font-semibold text-foreground tabular-nums">{fmt(hoje)}</strong>
              {projecao !== null && (
                <span title="No ritmo de agora, o dia fecha perto deste número">
                  {" "}· fecha perto de <strong className="font-semibold text-foreground tabular-nums">{fmt(projecao)}</strong>
                </span>
              )}
            </p>
          )}
        </div>
        {est > 0 ? (
          <div className="mt-2 h-1.5 w-full max-w-[260px] overflow-hidden rounded-full bg-muted" aria-hidden>
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
          </div>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">Nenhuma campanha ativa disparando.</p>
        )}
        {estSigma > 0 && diasFila !== null && data.fila > 0 && (
          <p className="mt-1 truncate text-xs text-muted-foreground">
            Fila de {fmt(data.fila)} médicos ≈ {diasFila} {diasFila === 1 ? "dia útil" : "dias úteis"}
          </p>
        )}
      </div>

      {/* 2. Os últimos 7 dias (uma série: sem legenda; hoje em destaque; tracejado = estimativa) */}
      <div className="min-w-0">
        {/* Legenda só da Zenvia: a barra verde é a de sempre (Sigma). Com as duas, o título quebrava em 1024 px. */}
        {/* Com Zenvia e À mão a legenda passava 20 px da coluna em 1024 px (09/12): título curto e espaço menor. */}
        <p className="flex items-center gap-2 whitespace-nowrap text-xs font-medium text-muted-foreground">
          7 dias
          {temZenvia && (
            <span className="flex items-center gap-1 font-normal"><span className="h-2 w-2 rounded-sm bg-cyan-500" aria-hidden />Zenvia</span>
          )}
          {temManual && (
            <span className="flex items-center gap-1 font-normal"><span className="h-2 w-2 rounded-sm bg-violet-500" aria-hidden />À mão</span>
          )}
        </p>
        <div className="relative mt-1.5 flex h-12 items-end gap-1.5" role="img" aria-label={data.serie.map((d) => `${d.dia}: ${d.medicos}${d.zenvia ? ` + ${d.zenvia} Zenvia` : ""}${d.manual ? ` + ${d.manual} à mão` : ""}`).join(", ")}>
          {est > 0 && (
            <div
              className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted-foreground/40"
              style={{ bottom: `${12 + Math.round((est / maxSerie) * 34)}px` }}
              title={`Estimativa: ${fmt(est)} por dia`}
            />
          )}
          {data.serie.map((d, i) => {
            const hoje = i === data.serie.length - 1;
            const dt = new Date(`${d.dia}T12:00:00`);
            return (
              <div key={d.dia} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-0.5" title={`${DIA[dt.getDay()]} ${dt.getDate()}: ${fmt(d.medicos)} disparos${d.falharam ? ` (+${fmt(d.falharam)} não entregues)` : ""}${d.zenvia ? ` · Zenvia ${fmt(d.zenvia)}` : ""}${d.manual ? ` · à mão ${fmt(d.manual)}` : ""}`}>
                {(d.manual ?? 0) > 0 && (
                  <div
                    className={`w-full max-w-[18px] rounded-t ${hoje ? "bg-violet-500" : "bg-violet-500/40"}`}
                    style={{ height: `${Math.max(3, Math.round(((d.manual ?? 0) / maxSerie) * 34))}px` }}
                  />
                )}
                {(d.zenvia ?? 0) > 0 && (
                  <div
                    className={`w-full max-w-[18px] ${(d.manual ?? 0) > 0 ? "" : "rounded-t"} ${hoje ? "bg-cyan-500" : "bg-cyan-500/40"}`}
                    style={{ height: `${Math.max(3, Math.round(((d.zenvia ?? 0) / maxSerie) * 34))}px` }}
                  />
                )}
                <div
                  className={`w-full max-w-[18px] ${(d.zenvia ?? 0) > 0 ? "" : "rounded-t"} ${hoje ? "bg-primary" : "bg-primary/30"}`}
                  style={{ height: `${Math.max(d.medicos > 0 ? 4 : 2, Math.round((d.medicos / maxSerie) * 34))}px` }}
                />
                <span className={`text-[10px] leading-none ${hoje ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
                  {hoje ? "Hoje" : DIA[dt.getDay()]}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Cada campanha ativa: hoje / estimativa do dia */}
      <div className="min-w-0">
        <p className="text-xs font-medium text-muted-foreground">Hoje por campanha e pessoa</p>
        {linhas.length === 0 ? (
          <p className="mt-1.5 text-sm text-muted-foreground">Nenhuma campanha ativa.</p>
        ) : (
          <ul className="mt-1 space-y-0.5">
            {linhas.slice(0, 3).map((c) => (
              <li key={c.chave} className="flex items-center justify-between gap-3 text-sm">
                <span className="truncate" title={c.nome}>{c.nome}</span>
                <span className="shrink-0 tabular-nums">
                  <strong className="font-semibold">{fmt(c.hoje)}</strong>
                  {c.est !== null && <span className="text-muted-foreground"> / ~{fmt(c.est)}</span>}
                </span>
              </li>
            ))}
            {linhas.length > 3 && (
              <li className="text-xs text-muted-foreground">+{linhas.length - 3} linhas</li>
            )}
          </ul>
        )}
      </div>

      {/* 4. Só aparece quando quebra: nada saiu dentro do horário de envio */}
      <div className="flex items-center justify-end gap-2">
        {silencio !== null && (
          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 ring-1 ring-amber-200">
            <AlertTriangle className="h-3.5 w-3.5" />
            Nada saiu há {silencio >= 60 ? `${Math.floor(silencio / 60)} h` : `${silencio} min`}
          </span>
        )}
        <ChevronRight className="hidden h-5 w-5 text-muted-foreground transition-transform group-hover:translate-x-0.5 lg:block" />
      </div>
    </button>
  );
}

/**
 * Estimativa do dia dentro de uma campanha (pedido do Raul em 16/11: o sócio abre a campanha e vê quanto ela dispara
 * por dia). Mesma conta da faixa geral, só desta campanha. Campanha que não dispara hoje (pausada, rascunho, e-mail,
 * modelo antigo por chip) não aparece na estimativa: a linha diz isso em vez de mostrar zero.
 */
export function DisparosCampanhaHoje({ campanhaId, className = "" }: { campanhaId: string; className?: string }) {
  const { data, isLoading } = usePainelDisparos();
  if (isLoading) return <Skeleton className={`h-[52px] w-full rounded-xl ${className}`} />;
  const c = data?.campanhas.find((x) => x.id === campanhaId);
  if (!c) {
    return (
      <div className={`flex items-center gap-2 rounded-xl border bg-card px-4 py-3 text-sm text-muted-foreground ${className}`}>
        <Send className="h-4 w-4 shrink-0" />
        Esta campanha não está disparando hoje (só campanhas ativas pelo número oficial disparam).
      </div>
    );
  }
  const pct = c.estimativa > 0 ? Math.min(100, Math.round((c.hoje / c.estimativa) * 100)) : 0;
  const projecao = projecaoDia(c.hoje, c.estimativa);
  const dias = c.estimativa > 0 ? Math.ceil(c.fila / c.estimativa) : null;
  // Uma linha só (~52px): dentro da campanha ela fica acima do Kanban, e cada pixel aqui sai da altura das colunas.
  return (
    <div className={`flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border bg-card px-4 py-2.5 ${className}`}>
      <p className="flex shrink-0 items-baseline gap-2">
        <Send className="h-3.5 w-3.5 shrink-0 self-center text-primary" />
        <span className="text-xs font-medium text-muted-foreground">Disparos por dia</span>
        <span className="text-2xl font-bold leading-none tabular-nums">~{fmt(c.estimativa)}</span>
      </p>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="h-1.5 w-full max-w-[220px] shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden>
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
        </div>
        <p className="min-w-0 truncate text-sm">
          Hoje <strong className="font-semibold tabular-nums">{fmt(c.hoje)}</strong>
          {projecao !== null && <span className="text-muted-foreground"> · fecha perto de <strong className="font-semibold text-foreground tabular-nums">{fmt(projecao)}</strong></span>}
        </p>
      </div>
      {dias !== null && c.fila > 0 && (
        <p className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
          Fila de <strong className="font-semibold text-foreground tabular-nums">{fmt(c.fila)}</strong> ≈ {dias} {dias === 1 ? "dia útil" : "dias úteis"}
        </p>
      )}
    </div>
  );
}

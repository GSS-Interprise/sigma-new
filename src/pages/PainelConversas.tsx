// Painel de conversas (01/12/2026), pedido do Heron com o print do painel do Stay Home.
// Pergunta da tela (sócios e coordenação): "quais médicos da prospecção estão esperando a equipe agora, e de quem?".
// Só prospecção (Raul, 01/12): os números oficiais de prospecção do Sigma e a Zenvia (webhook), na mesma visão.
// Decisão: cobrar a pessoa ou abrir a conversa. Topo: urgentes, esperando, lead quente sem dono e fechados em 30 dias;
// filtros de espera (parados 24 h / 48 h / 7 dias); colunas por etapa com um cartão por conversa (nome, última
// mensagem, tempo e selo, resumo da IA). Dados: conversas_painel() — as mesmas regras de "esperando" do Tempo de resposta.
// 02/12 (críticas do Heron na reunião de 01/12): o cartão mostra o que a IA entendeu da conversa e o próximo passo; recusa
// que a IA encerrou sai da espera; quem assumiu aparece como quem está devendo a resposta.
import { type ReactNode, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Bot, Flame, Loader2, MessageCircle, Search, Sparkles, UserCheck } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { supabase } from "@/integrations/supabase/client";
import { minutosDesde, tempoCurto, useAgora } from "@/components/atendimento/useAtendimento";
import { PASSO_ROTULO } from "@/components/conversas/useConversas";

type Conversa = {
  conversation_id: string; contato_nome: string; contato_telefone: string; lead_id: string | null;
  numero: string; numero_nome: string | null; uso: string | null; dono_numero: string | null; assumido_por: string | null;
  ultima_em: string; ultima_texto: string | null; ultima_nossa: boolean;
  esperando_desde: string | null; pendentes: number;
  ia_atuando: boolean; campanha: string | null; etapa_lead: string | null;
  resultado: string | null; resumo: string | null; objecao: string | null;
  categoria: string | null; meta_min: number; fonte: "sigma" | "zenvia";
  sugestao_id: string | null; sugestao_texto: string | null;
};

type Coluna = "ia" | "quente" | "esperando" | "contato";
const COLUNAS: { id: Coluna; titulo: string; sub: string; icone: typeof Bot; cor: string }[] = [
  { id: "ia", titulo: "IA atendendo", sub: "A IA está conversando", icone: Bot, cor: "border-t-sky-500" },
  // Raul (02/12): "qual a diferença?". Quente = quer a vaga e ninguém assumiu (prioridade); Esperando = escreveu outra
  // coisa (dúvida, pergunta) e ninguém respondeu. Recusa e resposta automática não ficam em nenhuma das duas.
  { id: "quente", titulo: "Lead quente", sub: "Quer a vaga e espera a nossa resposta", icone: Flame, cor: "border-t-red-500" },
  { id: "esperando", titulo: "Esperando a equipe", sub: "Perguntou algo e ninguém respondeu", icone: MessageCircle, cor: "border-t-amber-500" },
  { id: "contato", titulo: "Em contato", sub: "Última mensagem foi nossa, ou a IA encerrou", icone: UserCheck, cor: "border-t-emerald-600" },
];

type Filtro = "todas" | "urgentes" | "esperando" | "24h" | "48h" | "7d" | "sem_campanha";
const FILTROS: { id: Filtro; rotulo: string }[] = [
  { id: "todas", rotulo: "Todas" }, { id: "urgentes", rotulo: "Urgentes" }, { id: "esperando", rotulo: "Esperando resposta" },
  { id: "24h", rotulo: "Parados 24 h" }, { id: "48h", rotulo: "Parados 48 h" }, { id: "7d", rotulo: "Parados +7 dias" },
  { id: "sem_campanha", rotulo: "Sem campanha" },
];

const RESULTADO: Record<string, string> = {
  interessado: "Interessado", indicacao: "Indicou um colega", objecao: "Tem uma objeção", sem_interesse: "Sem interesse",
  fora_do_perfil: "Fora do perfil", contato_errado: "Número errado", filtro_secretaria: "Resposta automática", desconfianca: "Desconfiou",
};

// assumido_por também carrega situações que não são pessoa (ver conversas_painel_base_bruto)
const encerrada = (c: Conversa) => !!c.assumido_por?.startsWith("Encerrada pela IA");
// "IA atendendo" (02/12): a IA da campanha vai responder; não é pessoa nem fila da equipe.
const situacao = (c: Conversa) => !!c.assumido_por && (encerrada(c) || c.assumido_por.startsWith("Respondido por") || c.assumido_por.startsWith("Nada a responder") || c.assumido_por === "Médico do quadro" || c.assumido_por === "IA atendendo");
// "Médico do quadro" (Ramone, 02/12): contratado ou na escala do Dr. Escala. Espera como conversa normal (meta 2 h,
// categoria medico_quadro) e nunca vira "Lead quente" — quente() exige assumido_por vazio.

type Entendimento = { entendimento: string | null; proximo_passo: string | null; created_at?: string };
const PASSO = PASSO_ROTULO;

/**
 * A última leitura da IA de cada conversa (conversa_sugestoes com próximo passo), pela conversa e não pela última
 * sugestão: um clique em "Sugerir modelo" grava uma linha sem leitura e escondia a da rotina (Raul, 02/12, Hedicleber:
 * o cartão mostrava "Sugerir resposta" e a IA rodava de novo o que já tinha lido). Falha aqui não derruba o Painel.
 */
function useEntendimentos(ids: string[]) {
  return useQuery({
    queryKey: ["conversas-painel-entendimentos", ids.join(",")],
    enabled: ids.length > 0,
    queryFn: async () => {
      const mapa = new Map<string, Entendimento>();
      for (let i = 0; i < ids.length; i += 150) {
        const { data } = await (supabase as any).from("conversa_sugestoes")
          .select("conversation_id, entendimento, proximo_passo, created_at").in("conversation_id", ids.slice(i, i + 150))
          .not("proximo_passo", "is", null).order("created_at", { ascending: false }).limit(1000);
        for (const r of (data || []) as ({ conversation_id: string } & Entendimento)[]) if (!mapa.has(r.conversation_id)) mapa.set(r.conversation_id, r);
      }
      return mapa;
    },
    staleTime: 55_000,
  });
}

// Ramone (02/12): toda prospecção precisa de campanha. Médico do quadro não entra em campanha (conversa normal).
// A Zenvia não tem campanha no Sigma: a marca só aparece nos números do Sigma; o filtro mostra os dois.
const semCampanha = (c: Conversa) => !c.campanha && c.assumido_por !== "Médico do quadro";
// Quente = interessado ESPERANDO a nossa resposta e sem dono (09/12, Raul: "não podem ter 225 leads quentes"). Antes contava
// todo "interessado" de 14 dias sem "assumir", e 200 deles a equipe já tinha respondido (quase todos "Tenho interesse" da
// Zenvia). Respondido, ele volta para a coluna do andamento.
const quente = (c: Conversa) =>
  !c.assumido_por && !!c.esperando_desde && (c.etapa_lead === "quente" || c.resultado === "interessado");
const colunaDe = (c: Conversa): Coluna => (quente(c) ? "quente" : c.ia_atuando ? "ia" : c.esperando_desde ? "esperando" : "contato");

function usePainel() {
  return useQuery({
    queryKey: ["conversas-painel"],
    queryFn: async () => {
      // em páginas: a API devolve no máximo 1.000 linhas por chamada (eram 1.575 em 01/12 e a tela mostrava só 1.000)
      const todas: Conversa[] = [];
      for (let de = 0; ; de += 1000) {
        const { data, error } = await (supabase as any).rpc("conversas_painel", { p_dias: 14 }).range(de, de + 999);
        if (error) throw new Error(error.message);
        todas.push(...((data || []) as Conversa[]));
        if (!data || data.length < 1000) break;
      }
      return todas;
    },
    refetchInterval: 60_000,
  });
}

function useFechadosNoMes() {
  return useQuery({
    queryKey: ["conversas-painel-fechados"],
    queryFn: async () => {
      const agora = new Date();
      const inicio = new Date(agora.getTime() - 30 * 86_400_000).toISOString();
      const { count, error } = await (supabase as any).from("campanha_leads").select("id", { count: "exact", head: true })
        .eq("status", "convertido").gte("data_status", inicio);
      if (error) throw new Error(error.message);
      return count ?? 0;
    },
    staleTime: 300_000,
  });
}

export default function PainelConversas() {
  const agora = useAgora(30_000);
  const painel = usePainel();
  const fechados = useFechadosNoMes();
  const [filtro, setFiltro] = useState<Filtro>("todas");
  const [fonte, setFonte] = useState<"todas" | "sigma" | "zenvia">("todas");
  const [dono, setDono] = useState("todos");
  const [busca, setBusca] = useState("");

  const todas = painel.data ?? [];
  const espera = (c: Conversa) => (c.esperando_desde ? minutosDesde(c.esperando_desde, agora) : 0);
  // Urgente = passou de 6× a meta do contato (o mesmo vermelho do Tempo de resposta quando a regra não tem aviso de coordenação).
  const urgente = (c: Conversa) => !!c.esperando_desde && !c.ia_atuando && espera(c) >= c.meta_min * 6;
  const donoDe = (c: Conversa) => (!situacao(c) && c.assumido_por) || c.dono_numero || (c.fonte === "zenvia" ? "Zenvia" : "Sem dono");
  // só quem espera resposta tem leitura a mostrar; só Sigma (o id da Zenvia não é uuid e a consulta inteira volta 400)
  const idsLeitura = useMemo(() => todas.filter((c) => c.esperando_desde && c.fonte === "sigma").map((c) => c.conversation_id).sort(), [todas]);
  const entendimentos = useEntendimentos(idsLeitura);
  // leitura de antes da última fala do médico não vale: ele disse coisa nova
  const leituraDe = (c: Conversa) => {
    const e = entendimentos.data?.get(c.conversation_id);
    return e && (!c.esperando_desde || !e.created_at || new Date(e.created_at).getTime() >= new Date(c.esperando_desde).getTime()) ? e : null;
  };

  const donos = useMemo(() => [...new Set(todas.map(donoDe))].sort((a, b) => a.localeCompare(b)), [todas]);
  const visiveis = useMemo(() => {
    const q = busca.trim().toLowerCase();
    return todas.filter((c) => {
      if (fonte !== "todas" && c.fonte !== fonte) return false;
      if (dono !== "todos" && donoDe(c) !== dono) return false;
      if (q && !`${c.contato_nome} ${c.contato_telefone} ${c.campanha ?? ""}`.toLowerCase().includes(q)) return false;
      const m = espera(c);
      if (filtro === "urgentes") return urgente(c);
      if (filtro === "esperando") return !!c.esperando_desde;
      if (filtro === "24h") return !!c.esperando_desde && m >= 24 * 60;
      if (filtro === "48h") return !!c.esperando_desde && m >= 48 * 60;
      if (filtro === "7d") return !!c.esperando_desde && m >= 7 * 24 * 60;
      if (filtro === "sem_campanha") return semCampanha(c);
      return true;
    });
  }, [todas, filtro, fonte, dono, busca, agora]);

  const porColuna = useMemo(() => {
    const g: Record<Coluna, Conversa[]> = { ia: [], quente: [], esperando: [], contato: [] };
    for (const c of visiveis) g[colunaDe(c)].push(c);
    // Quem espera há mais tempo primeiro; nas outras colunas, a conversa mais recente primeiro.
    g.esperando.sort((a, b) => espera(b) - espera(a));
    g.quente.sort((a, b) => espera(b) - espera(a) || b.ultima_em.localeCompare(a.ultima_em));
    g.contato.sort((a, b) => Number(encerrada(a)) - Number(encerrada(b))); // encerradas pela IA vão para o fim
    return g;
  }, [visiveis, agora]);

  // Heron (01/12): "se o Danilo demorar 6 h, tem que aparecer". Por pessoa: conversas que passaram da meta do contato
  // esperando por ela, e a espera mais longa. Só gente (Zenvia, "Sem dono" e situações como "Médico do quadro" ficam fora;
  // lead sem dono já aparece em "Quente esperando resposta").
  const devendo = useMemo(() => {
    const m = new Map<string, { qtd: number; maior: number }>();
    for (const c of todas) {
      if (!c.esperando_desde || c.ia_atuando) continue;
      const e = espera(c);
      if (e < c.meta_min) continue;
      const quem = donoDe(c);
      if (quem === "Zenvia" || quem === "Sem dono") continue;
      const v = m.get(quem) ?? { qtd: 0, maior: 0 };
      m.set(quem, { qtd: v.qtd + 1, maior: Math.max(v.maior, e) });
    }
    return [...m.entries()].map(([quem, v]) => ({ quem, ...v })).sort((a, b) => b.maior - a.maior || a.quem.localeCompare(b.quem));
  }, [todas, agora]);

  const kpis = [
    { rotulo: "Urgentes", valor: todas.filter(urgente).length, cor: "text-red-700", filtro: "urgentes" as Filtro },
    { rotulo: "Esperando resposta", valor: todas.filter((c) => c.esperando_desde).length, cor: "text-amber-700", filtro: "esperando" as Filtro },
    { rotulo: "Quente esperando resposta", valor: todas.filter(quente).length, cor: "text-foreground", filtro: null },
    { rotulo: "Fechados em 30 dias", valor: fechados.data ?? null, cor: "text-emerald-700", filtro: null },
  ];

  return (
    <AppLayout headerActions={(
      <div className="min-w-0">
        <h1 className="font-display text-2xl font-bold">Painel de conversas</h1>
        <p className="truncate text-sm text-muted-foreground">Prospecção pelo Sigma e pela Zenvia: quem está esperando a equipe agora (últimos 14 dias)</p>
      </div>
    )}>
      <div className="flex w-full flex-col gap-4 p-4 md:p-6">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {kpis.map((k) => (
            <button key={k.rotulo} type="button" disabled={!k.filtro}
              onClick={() => k.filtro && setFiltro(filtro === k.filtro ? "todas" : k.filtro)}
              className={cn("rounded-lg border bg-card px-4 py-3 text-left transition-colors",
                k.filtro && "hover:border-primary/50", k.filtro && filtro === k.filtro && "border-primary ring-1 ring-primary")}>
              <span className={cn("block font-display text-3xl font-semibold tabular-nums", k.cor)}>
                {painel.isLoading || k.valor === null ? <Skeleton className="h-9 w-14" /> : k.valor}
              </span>
              <span className="text-sm text-muted-foreground">{k.rotulo}</span>
            </button>
          ))}
        </div>

        {!painel.isLoading && devendo.length > 0 && (
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-sm font-medium">Devendo resposta</span>
            <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto pb-0.5">
              {devendo.map((d) => {
                const ativo = dono === d.quem && filtro === "esperando";
                return (
                  <button key={d.quem} type="button" title={`${d.quem}: ${d.qtd} ${d.qtd === 1 ? "conversa passou" : "conversas passaram"} da meta. Clique para ver.`}
                    onClick={() => { if (ativo) { setDono("todos"); setFiltro("todas"); } else { setDono(d.quem); setFiltro("esperando"); } }}
                    className={cn("flex h-8 shrink-0 items-center gap-1.5 rounded-full border bg-card px-3 text-sm transition-colors hover:bg-muted",
                      ativo && "border-primary ring-1 ring-primary")}>
                    <span className="font-medium capitalize">{d.quem.split(" ")[0]}</span>
                    <span className="tabular-nums text-muted-foreground">{d.qtd}</span>
                    <span className={cn("tabular-nums", d.maior >= 6 * 60 ? "font-semibold text-red-700" : "text-amber-700")}>{tempoCurto(d.maior)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {FILTROS.map((f) => (
            <button key={f.id} type="button" onClick={() => setFiltro(f.id)}
              className={cn("h-8 rounded-full border px-3 text-sm transition-colors",
                filtro === f.id ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted")}>
              {f.rotulo}
            </button>
          ))}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Select value={fonte} onValueChange={(v) => setFonte(v as typeof fonte)}>
              <SelectTrigger className="h-8 w-44" aria-label="Origem"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todas">Sigma e Zenvia</SelectItem>
                <SelectItem value="sigma">Só Sigma</SelectItem>
                <SelectItem value="zenvia">Só Zenvia</SelectItem>
              </SelectContent>
            </Select>
            <Select value={dono} onValueChange={setDono}>
              <SelectTrigger className="h-8 w-44" aria-label="Responsável"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Todas as pessoas</SelectItem>
                {donos.map((d) => <SelectItem key={d} value={d}>{d}</SelectItem>)}
              </SelectContent>
            </Select>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" />
              <Input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar contato" className="h-8 w-48 pl-8" aria-label="Buscar contato" />
            </div>
          </div>
        </div>

        {painel.isError ? (
          <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            Não foi possível carregar as conversas: {(painel.error as Error).message}. Atualize a página; se continuar, avise o Raul.
          </p>
        ) : (
          <div className="grid min-w-0 grid-cols-4 gap-3 overflow-x-auto pb-2" style={{ gridTemplateColumns: "repeat(4, minmax(240px, 1fr))" }}>
            {COLUNAS.map((col) => {
              const itens = porColuna[col.id];
              return (
                <section key={col.id} className={cn("flex min-w-0 flex-col rounded-lg border border-t-4 bg-muted/30", col.cor)}>
                  <header className="flex items-start justify-between gap-2 px-3 py-2.5">
                    <div className="min-w-0">
                      <h2 className="flex items-center gap-1.5 font-semibold"><col.icone className="h-4 w-4 shrink-0" />{col.titulo}</h2>
                      <p className="truncate text-xs text-muted-foreground" title={col.sub}>{col.sub}</p>
                    </div>
                    <span className="shrink-0 rounded-full bg-background px-2 py-0.5 text-xs font-semibold tabular-nums">{painel.isLoading ? "…" : itens.length}</span>
                  </header>
                  <div className="flex max-h-[calc(100vh-320px)] min-h-[200px] flex-col gap-2 overflow-y-auto px-2 pb-2">
                    {painel.isLoading
                      ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-28 w-full" />)
                      : itens.length === 0
                        ? <p className="px-2 py-6 text-center text-sm text-muted-foreground">Nenhuma conversa aqui com estes filtros.</p>
                        : itens.slice(0, 150).map((c) => (
                          <Cartao key={c.conversation_id ?? `z-${c.contato_telefone}`} c={c} agora={agora} urgente={urgente(c)} quente={quente(c)} dono={donoDe(c)}
                            ent={leituraDe(c)} />
                        ))}
                    {!painel.isLoading && itens.length > 150 && (
                      <p className="px-2 py-2 text-center text-xs text-muted-foreground">Mostrando 150 de {itens.length}. Use os filtros para achar o resto.</p>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </AppLayout>
  );
}

function Cartao({ c, agora, urgente, quente, dono, ent }: { c: Conversa; agora: Date; urgente: boolean; quente: boolean; dono: string; ent: Entendimento | null }) {
  const esperaMin = c.esperando_desde ? minutosDesde(c.esperando_desde, agora) : null;
  const tempo = esperaMin !== null ? `espera há ${tempoCurto(esperaMin)}` : tempoCurto(minutosDesde(c.ultima_em, agora));
  // Heron: "se o Danilo demorar 6 horas, tem que aparecer que o Danilo está demorando 6 horas"
  const devendo = esperaMin !== null && c.assumido_por && !situacao(c) ? c.assumido_por.split(" ")[0] : null;
  const resumo = c.resumo || (c.objecao ? `Objeção: ${c.objecao}` : null);
  // Zenvia também abre (02/12, Raul: "por que não vemos a conversa da Zenvia?"): o Painel devolve a conversa espelhada
  // em Conversas. Sem ela (médico que ainda não tem conversa espelhada), o cartão só informa.
  const abre = !!c.conversation_id;
  const classe = cn("rounded-lg border bg-card p-3 text-sm shadow-sm transition-colors", abre && "hover:border-primary/60",
    urgente && "border-l-4 border-l-red-500");
  const Corpo = ({ children }: { children: ReactNode }) => abre
    ? <Link to={`/conversas?conversa=${c.conversation_id}&de=painel`} className="block">{children}</Link>
    : <div>{children}</div>;
  return (
    <div className={classe}>
    <Corpo>
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 truncate font-semibold" title={c.contato_nome}>{c.contato_nome}</span>
        <span className={cn("shrink-0 text-xs tabular-nums", esperaMin !== null ? "font-medium text-amber-800" : "text-muted-foreground")}>{tempo}</span>
      </div>
      <p className="mt-1 line-clamp-2 text-muted-foreground">
        <span className="font-medium text-foreground">{c.ultima_nossa ? "Nós: " : "Contato: "}</span>{c.ultima_texto || "—"}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
        {urgente && <span className="rounded-full bg-red-600 px-2 py-0.5 font-medium text-white">Urgente</span>}
        {quente && <span className="rounded-full bg-orange-100 px-2 py-0.5 font-medium text-orange-800">Quente</span>}
        {c.fonte === "sigma" && semCampanha(c) && <span className="rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-900 ring-1 ring-amber-200">Sem campanha</span>}
        {devendo && <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-900">{devendo} deve a resposta</span>}
        {situacao(c) && <span className="rounded-full bg-muted px-2 py-0.5 font-medium">{c.assumido_por}</span>}
        {c.resultado && !quente && !encerrada(c) && <span className="rounded-full bg-muted px-2 py-0.5">{RESULTADO[c.resultado] ?? c.resultado}</span>}
        {c.fonte === "zenvia"
          ? <span className="rounded-full bg-violet-100 px-2 py-0.5 font-medium text-violet-800">Zenvia</span>
          : <span className="truncate text-muted-foreground" title={`Número final ${c.numero.slice(-4)}`}>{dono}{c.campanha ? ` · ${c.campanha}` : ""}</span>}
      </div>
      {resumo && <p className="mt-2 line-clamp-2 border-t pt-2 text-xs italic text-muted-foreground">{resumo}</p>}
    </Corpo>
    {c.fonte === "sigma" && c.esperando_desde && <Sugestao c={c} ent={ent} />}
    </div>
  );
}

/**
 * Sugestão de resposta da IA no cartão (Ramone, 01/12: "tem que ter"). A rotina conversas-sugestoes-auto gera sozinha a
 * cada 5 min; sem sugestão ainda, o botão gera na hora (a mesma edge do botão de Conversas). Nada é enviado daqui:
 * "Abrir e enviar" leva o texto para a caixa da conversa, onde a pessoa revisa e manda.
 */
function Sugestao({ c, ent }: { c: Conversa; ent: Entendimento | null }) {
  const gerar = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.functions.invoke("conversa-sugerir-resposta", { body: { conversation_id: c.conversation_id } });
      if (error) throw new Error("Não consegui sugerir agora. Tente de novo.");
      if (data?.fora_janela && !data?.modelo_sugerido && !data?.so_entendimento) throw new Error("Fora da janela de 24 h: abra a conversa para escolher um modelo.");
      return {
        id: data?.sugestao_id as string | null,
        texto: String(data?.texto ?? data?.modelo_sugerido?.valores?.["2"] ?? "").trim(),
        ent: { entendimento: data?.entendimento ?? null, proximo_passo: data?.proximo_passo ?? null } as Entendimento,
      };
    },
  });
  // Modelo da Meta guardado sem os campos preenchidos ("Olá, Dr(a). {{1}}...") não é resposta: vale como sem sugestão.
  const salvo = c.sugestao_texto && !/\{\{\d+\}\}/.test(c.sugestao_texto) ? c.sugestao_texto : null;
  const texto = gerar.data ? gerar.data.texto : salvo;
  const id = gerar.data?.id || c.sugestao_id;
  const e = gerar.data?.ent ?? ent;
  const entendeu = e?.entendimento ? (
    <p className="mt-1 line-clamp-3 text-xs text-muted-foreground" title={e.entendimento}>
      <span className="font-medium text-foreground">A IA entendeu: </span>{e.entendimento}
    </p>
  ) : null;
  // A IA leu e concluiu que não há o que responder (resposta automática, "ok", a GSS já perguntou e espera o médico)
  if (id && !texto && e?.proximo_passo === "nao_responder") {
    return (
      <div className="mt-2 rounded-md bg-muted/60 p-2">
        <p className="flex items-center gap-1 text-xs font-medium text-muted-foreground"><Sparkles className="h-3.5 w-3.5" /> Nada a responder agora</p>
        {entendeu}
      </div>
    );
  }
  // Fora das 24 h da Meta só sai modelo aprovado: a IA não escreve texto, mas diz o que entendeu e o próximo passo.
  if (!texto && e?.entendimento) {
    return (
      <div className="mt-2 rounded-md bg-muted/60 p-2">
        <p className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
          <span className="flex shrink-0 items-center gap-1"><Sparkles className="h-3.5 w-3.5" /> Fora das 24 h</span>
          {e.proximo_passo && <span className="min-w-0 truncate rounded-full bg-background px-2 py-0.5 text-[11px] text-foreground">{PASSO[e.proximo_passo] ?? e.proximo_passo}</span>}
        </p>
        {entendeu}
        <Link to={`/conversas?conversa=${c.conversation_id}&de=painel`}
          className="mt-1.5 inline-flex h-8 items-center rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted">
          Abrir e mandar modelo
        </Link>
      </div>
    );
  }
  if (!texto) {
    return (
      <div className="mt-2 border-t pt-2">
        <button type="button" onClick={() => gerar.mutate()} disabled={gerar.isPending}
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-primary hover:bg-primary/10 disabled:opacity-60">
          {gerar.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {gerar.isPending ? "A IA está lendo a conversa…" : "Sugerir resposta"}
        </button>
        {gerar.isError && <p className="mt-1 text-xs text-red-700">{(gerar.error as Error).message}</p>}
      </div>
    );
  }
  return (
    <div className="mt-2 rounded-md bg-primary/5 p-2">
      <p className="flex items-center justify-between gap-2 text-xs font-medium text-primary">
        <span className="flex shrink-0 items-center gap-1"><Sparkles className="h-3.5 w-3.5" /> Sugestão da IA</span>
        {e?.proximo_passo && e.proximo_passo !== "responder" && (
          <span className="min-w-0 truncate rounded-full bg-background px-2 py-0.5 text-[11px] text-foreground">{PASSO[e.proximo_passo] ?? e.proximo_passo}</span>
        )}
      </p>
      {entendeu}
      <p className="mt-1 line-clamp-3 text-xs text-foreground">{texto}</p>
      <Link to={`/conversas?conversa=${c.conversation_id}&de=painel${id ? `&sugestao=${id}` : ""}`}
        className="mt-1.5 inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90">
        Abrir e enviar
      </Link>
    </div>
  );
}

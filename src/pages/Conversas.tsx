import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, isToday, isYesterday } from "date-fns";
import { ptBR } from "date-fns/locale";
import { AlertTriangle, ArrowLeft, Check, CheckCheck, Clock, FileText, Loader2, MessageSquareText, Search, Send, Sparkles, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SigZapAudioPlayer, SigZapVideoPlayer } from "@/components/sigzap/SigZapMediaPlayer";
import { SigZapDocumentCard } from "@/components/sigzap/SigZapDocumentCard";
import { cn } from "@/lib/utils";
import { RegistrarContato } from "@/components/conversas/RegistrarContato";
import { motivoLegivel, nomeModelo, nomeProprio, trechoModelo } from "@/lib/textoDono";
import {
  PASSO_ROTULO, registrarEnvioSugestao, useBuscaNasMensagens, useListaConversas, useMensagens, useModelosConversa, useNumerosConversa, useTempoRealConversas, useUsosSugestao,
  type AchadoMensagem, type ConversaItem, type DonoConversa, type FiltroConversa, type Mensagem, type ModeloConversa, type NumeroConversa, type SugestaoResposta,
} from "@/components/conversas/useConversas";

/**
 * Conversas — formato WhatsApp Web para todos os números oficiais (Chakra). Plano GSS dono no comando, Fase 3.
 * Pergunta da tela: "quem está esperando resposta e o que eu respondo?". Por cima do layout do WhatsApp fica a
 * barra de números (todos ou um) e os filtros. Fora da janela de 24 h a Meta só aceita modelo aprovado.
 */

// Raul (03/12): os 6 filtros quebravam em duas linhas e "Precisa de resposta" x "Sem resposta" confundia. A situação
// fica numa linha só (um botão por situação, com a explicação no title) e "de quem" vira um seletor que combina com ela.
const FILTROS: { valor: FiltroConversa; rotulo: string; dica: string }[] = [
  { valor: "precisa_resposta", rotulo: "Aguardando", dica: "A última mensagem é do médico: ele espera a GSS responder" },
  // Heron (01/12): médico que respondeu e nunca teve retorno, como a Ana Paula (18 dias sem resposta ao "pode mandar").
  { valor: "sem_resposta", rotulo: "Sem retorno", dica: "O médico escreveu e ninguém da GSS respondeu nenhuma vez (30 dias)" },
  { valor: "nao_lidas", rotulo: "Não lidas", dica: "Conversas com mensagem que ninguém abriu" },
  { valor: "todas", rotulo: "Todas", dica: "Todas as conversas, da mais recente para a mais antiga" },
];
const DONOS: { valor: DonoConversa; rotulo: string }[] = [
  { valor: "todos", rotulo: "De todos" },
  { valor: "minhas", rotulo: "Minhas" },
  { valor: "sem_dono", rotulo: "Sem dono" },
];

type GrupoNumeros = "prospeccao" | "outros";
const GRUPOS: { valor: GrupoNumeros; rotulo: string }[] = [
  { valor: "prospeccao", rotulo: "Prospecção" },
  { valor: "outros", rotulo: "Outros números" },
];
// conversas_numeros já devolve uso "prospeccao" para número sem tipo e para a Zenvia
const grupoDoNumero = (n: NumeroConversa): GrupoNumeros => ((n.uso || "prospeccao") === "prospeccao" ? "prospeccao" : "outros");

// Mesma regra de public.fone_chave: 11 dígitos sem o 55, com o 9 do celular.
const chaveFone = (v: string | null | undefined) => {
  let d = (v || "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  if (d.length === 10 && /[6-9]/.test(d[2])) d = d.slice(0, 2) + "9" + d.slice(2);
  return d.length >= 10 ? d : "";
};
const fone = (v: string | null | undefined) => {
  const d = String(v || "").replace(/\D/g, "").replace(/^55/, "");
  return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : d.length === 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}` : String(v || "");
};
// Modelo de retomada (gss_retomada_*, com {{2}} para o texto livre): o de médico ("Dr(a).") para quem tem cadastro de
// lead, o geral para os demais. Mesma regra de modeloDeRetomada em conversa-sugerir-resposta/logica.ts.
const ehRetomada = (m: ModeloConversa) => m.friendly_name.startsWith("gss_retomada_") && m.body.includes("{{2}}");
function modeloDeRetomadaTela(modelos: ModeloConversa[], medico: boolean): ModeloConversa | null {
  const validos = modelos.filter(ehRetomada).sort((a, b) => a.friendly_name.localeCompare(b.friendly_name));
  const deMedico = (m: ModeloConversa) => /dr\(a\)/i.test(m.body);
  return validos.find((m) => deMedico(m) === medico) ?? validos[0] ?? null;
}
// A sugestão guarda o modelo já preenchido (texto que o médico lê); aqui volta para os valores de cada {{n}}.
function valoresDoCorpo(body: string, corpo: string): Record<string, string> {
  const nomes: string[] = [];
  const re = body.replace(/\s+/g, " ").trim().split(/(\{\{\d+\}\})/).map((parte) => {
    const n = parte.match(/^\{\{(\d+)\}\}$/)?.[1];
    if (n) { nomes.push(n); return n === "2" ? "(.*)" : "(.*?)"; }
    return parte.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("");
  const m = String(corpo || "").replace(/\s+/g, " ").trim().match(new RegExp(`^${re}$`, "s"));
  return m ? Object.fromEntries(nomes.map((n, i) => [n, m[i + 1]])) : {};
}
const primeiroNomeDe = (nome: string) => nome.replace(/^(dr\.?|dra\.?)\s+/i, "").split(/\s+/)[0] || "";

const nomeConversa = (c: ConversaItem) => (c.lead?.nome ? nomeProprio(c.lead.nome) : c.contact?.contact_name || fone(c.contact?.contact_phone));
// Verde do WhatsApp escurecido: o #25d366 original com texto branco fica em 2:1 de contraste.
const BADGE = "rounded-full bg-[#008069] px-1.5 py-0.5 text-[11px] font-semibold leading-none text-white tabular-nums";
const iniciais = (nome: string) => nome.replace(/^(dr\.?|dra\.?)\s+/i, "").split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join("").toUpperCase() || "?";
const horaLista = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (isToday(d)) return format(d, "HH:mm");
  if (isYesterday(d)) return "Ontem";
  return format(d, "dd/MM/yy");
};
const rotuloDia = (d: Date) => (isToday(d) ? "Hoje" : isYesterday(d) ? "Ontem" : format(d, "d 'de' MMMM 'de' yyyy", { locale: ptBR }));

async function erroDaFuncao(error: unknown, padrao = "Falha no envio."): Promise<string> {
  const response = (error as { context?: unknown })?.context;
  if (response instanceof Response) {
    try {
      const body = await response.clone().json();
      if (body?.error === "approved_template_required_outside_service_window") return "A janela de 24 h fechou. Envie um modelo aprovado.";
      return body?.provider_message || body?.error || padrao;
    } catch {
      return padrao;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export default function Conversas() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [numeroSel, setNumeroSel] = useState<string | null>(null);
  const [filtro, setFiltro] = useState<FiltroConversa>("precisa_resposta");
  const [dono, setDono] = useState<DonoConversa>("todos");
  const [busca, setBusca] = useState("");
  const [buscaAplicada, setBuscaAplicada] = useState("");
  const [params] = useSearchParams();
  const [conversaId, setConversaId] = useState<string | null>(params.get("conversa"));

  useEffect(() => {
    const t = setTimeout(() => setBuscaAplicada(busca), 350);
    return () => clearTimeout(t);
  }, [busca]);

  const { data: todosNumeros = [], isLoading: carregandoNumeros } = useNumerosConversa();
  // Vinicius (01/12): prospecção numa aba e os outros números (financeiro, radiologia, ambulatório) em outra, para ver
  // como a equipe conversa com os médicos e quem está sem resposta sem misturar com o resto.
  const [grupo, setGrupo] = useState<GrupoNumeros>("prospeccao");
  const numeros = useMemo(() => todosNumeros.filter((n) => grupoDoNumero(n) === grupo), [todosNumeros, grupo]);
  const totais = useMemo(() => ({
    prospeccao: todosNumeros.filter((n) => grupoDoNumero(n) === "prospeccao").reduce((s, n) => s + Number(n.nao_lidas || 0), 0),
    outros: todosNumeros.filter((n) => grupoDoNumero(n) === "outros").reduce((s, n) => s + Number(n.nao_lidas || 0), 0),
  }), [todosNumeros]);
  // Ramone (03/12): buscar um médico procura em todas as conversas, não só no filtro ativo (antes ficava presa em
  // "Precisa de resposta", o padrão). Sem número escolhido, a busca passa por cima da aba Prospecção/Outros: o número
  // do Danilo fica em "Outros números" e a busca na aba Prospecção não achava nada.
  const buscando = buscaAplicada.trim().length >= 2;
  const filtroEfetivo: FiltroConversa = buscando ? "todas" : filtro;
  const instanceIds = useMemo(
    () => (numeroSel ? [numeroSel] : (buscando ? todosNumeros : numeros).map((n) => n.instance_id)),
    [numeroSel, numeros, todosNumeros, buscando],
  );
  const lista = useListaConversas(instanceIds, filtroEfetivo, buscaAplicada, user?.id || null, buscando ? "todos" : dono);
  const nasMensagens = useBuscaNasMensagens(buscando ? instanceIds : [], buscaAplicada);
  // Um médico, uma linha (Heron, 01/12): o mesmo telefone em vários números da GSS aparece uma vez só, na conversa
  // mais recente; ao abrir, a linha do tempo junta todos os números (conversa_unificada).
  const { conversas, outrosNumeros } = useMemo(() => {
    const vistos = new Map<string, number>();
    const unicas: ConversaItem[] = [];
    for (const c of (lista.data?.pages || []).flat()) {
      const k = chaveFone(c.contact?.contact_phone) || c.id;
      if (vistos.has(k)) { vistos.set(k, (vistos.get(k) || 0) + 1); continue; }
      vistos.set(k, 0);
      unicas.push(c);
    }
    const outros = new Map(unicas.map((c) => [c.id, vistos.get(chaveFone(c.contact?.contact_phone) || c.id) || 0]));
    return { conversas: unicas, outrosNumeros: outros };
  }, [lista.data]);
  const numeroPorInstancia = useMemo(() => new Map(todosNumeros.map((n) => [n.instance_id, n])), [todosNumeros]);
  // Conversa aberta por link pode não estar na página carregada da lista: busca a linha dela.
  const naLista = conversas.find((c) => c.id === conversaId);
  const { data: avulsa } = useQuery({
    queryKey: ["conversa-avulsa", conversaId],
    enabled: !!conversaId && !naLista && !lista.isLoading,
    queryFn: async () => {
      const { data } = await supabase.from("sigzap_conversations")
        .select("id, instance_id, lead_id, last_message_text, last_message_at, unread_count, assigned_user_id, service_window_expires_at, contact:sigzap_contacts(contact_name, contact_phone, profile_picture_url), lead:leads(nome)")
        .eq("id", conversaId as string).maybeSingle();
      return (data || null) as unknown as ConversaItem | null;
    },
  });
  const conversa = naLista || (avulsa?.id === conversaId ? avulsa : null);
  // Conversa aberta por link (Painel, Claude) de um número do outro grupo: a aba acompanha a conversa.
  const numeroDaAvulsa = avulsa ? numeroPorInstancia.get(avulsa.instance_id) : undefined;
  useEffect(() => {
    if (numeroDaAvulsa && !numeroSel) setGrupo(grupoDoNumero(numeroDaAvulsa));
  }, [numeroDaAvulsa, numeroSel]);
  useTempoRealConversas(conversaId);

  const abrir = async (c: ConversaItem) => {
    setConversaId(c.id);
    if (c.unread_count > 0) {
      await supabase.from("sigzap_conversations").update({ unread_count: 0 }).eq("id", c.id);
      qc.invalidateQueries({ queryKey: ["conversas-numeros"] });
    }
  };

  const totalNaoLidas = numeros.reduce((s, n) => s + Number(n.nao_lidas || 0), 0);

  return (
    <AppLayout
      hideFooter
      headerActions={
        <div className="flex items-center gap-3">
          {/* Veio de um cartão do Painel: volta com um clique (Raul, 02/12) */}
          {params.get("de") === "painel" && (
            <Button asChild variant="outline" size="sm">
              <Link to="/painel-de-conversas"><ArrowLeft className="mr-1 h-4 w-4" />Painel</Link>
            </Button>
          )}
          <div><h1 className="text-2xl font-bold">Conversas</h1><p className="text-sm text-muted-foreground">Todos os números oficiais da GSS</p></div>
        </div>
      }
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center gap-1 px-4 pt-2.5">
          <div className="flex items-center gap-1" role="tablist" aria-label="Tipo de número">
          {GRUPOS.map((g) => (
            <button key={g.valor} type="button" role="tab" aria-selected={grupo === g.valor}
              onClick={() => { setGrupo(g.valor); setNumeroSel(null); setConversaId(null); }}
              className={cn("flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                grupo === g.valor ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>
              {g.rotulo}
              {totais[g.valor] > 0 && <span className={cn(BADGE, grupo === g.valor && "bg-white/25")}>{totais[g.valor] > 999 ? "999+" : totais[g.valor]}</span>}
            </button>
          ))}
          </div>
          {/* Ramone (03/12): achar o número de uma pessoa (o do Danilo) pelo nome, sem saber em que aba ele está */}
          <SeletorNumero numeros={todosNumeros} selecionado={numeroSel ? numeroPorInstancia.get(numeroSel) : undefined}
            onSelecionar={(n) => { setGrupo(grupoDoNumero(n)); setNumeroSel(n.instance_id); setConversaId(null); }} />
        </div>
        <BarraNumeros numeros={numeros} carregando={carregandoNumeros} selecionado={numeroSel} total={totalNaoLidas}
          onSelecionar={(id) => { setNumeroSel(id); setConversaId(null); }} />
        <div className="grid min-h-0 flex-1 grid-cols-[320px_minmax(0,1fr)] border-t xl:grid-cols-[380px_minmax(0,1fr)]">
          <aside className="flex min-h-0 flex-col border-r bg-background">
            <div className="space-y-2 border-b p-3">
              <div className="flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar" title="Busca por nome, telefone ou palavra da conversa" aria-label="Buscar nome, telefone ou palavra da conversa" className="h-9 pl-9" />
                </div>
                <select value={dono} onChange={(e) => setDono(e.target.value as DonoConversa)} aria-label="De quem é a conversa"
                  disabled={buscando} title={buscando ? "A busca procura em todas as conversas" : "De quem é a conversa"}
                  className="h-9 shrink-0 rounded-md border bg-background px-2 text-xs font-medium disabled:opacity-50">
                  {DONOS.map((d) => <option key={d.valor} value={d.valor}>{d.rotulo}</option>)}
                </select>
              </div>
              {buscando && (
                <p className="text-xs text-muted-foreground">
                  {numeroSel ? `Buscando só no número ${fone(numeroPorInstancia.get(numeroSel)?.phone_e164)}.` : "Buscando em todos os números da GSS."}
                  {numeroSel && <button type="button" onClick={() => setNumeroSel(null)} className="ml-1 font-medium text-primary hover:underline">Buscar em todos</button>}
                </p>
              )}
              <div className="flex gap-0.5 rounded-md bg-muted p-0.5" role="tablist" aria-label="Situação da conversa">
                {FILTROS.map((f) => (
                  <button key={f.valor} type="button" role="tab" aria-selected={filtroEfetivo === f.valor} title={f.dica}
                    onClick={() => { setFiltro(f.valor); setBusca(""); setBuscaAplicada(""); }}
                    className={cn("flex-auto whitespace-nowrap rounded px-1.5 py-1.5 text-xs font-medium transition-colors",
                      filtroEfetivo === f.valor ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                    {f.rotulo}
                  </button>
                ))}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {lista.isLoading ? (
                <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Carregando conversas…</div>
              ) : buscando ? (
                <ResultadoBusca contatos={conversas} achados={nasMensagens.data || []} carregandoMensagens={nasMensagens.isLoading}
                  termo={buscaAplicada.trim()} conversaId={conversaId} mostrarNumero={!numeroSel} outrosNumeros={outrosNumeros}
                  numeroPorInstancia={numeroPorInstancia} onAbrir={abrir} />
              ) : conversas.length === 0 ? (
                <p className="p-6 text-center text-sm text-muted-foreground">
                  {filtro === "precisa_resposta" ? "Ninguém esperando resposta agora." : filtro === "sem_resposta" ? "Nenhum médico ficou sem retorno nos últimos 30 dias." : filtro === "nao_lidas" ? "Nenhuma conversa não lida." : "Nenhuma conversa aqui."}
                  {dono !== "todos" && <button type="button" onClick={() => setDono("todos")} className="mt-1 block w-full font-medium text-primary hover:underline">Ver as de todos</button>}
                </p>
              ) : (
                <ul>
                  {conversas.map((c) => (
                    <LinhaConversa key={c.id} conversa={c} ativa={c.id === conversaId} mostrarNumero={!numeroSel} outros={outrosNumeros.get(c.id) || 0}
                      numero={numeroPorInstancia.get(c.instance_id)} onClick={() => abrir(c)} />
                  ))}
                </ul>
              )}
              {lista.hasNextPage && !buscando && (
                <div className="p-3 text-center">
                  <Button variant="ghost" size="sm" onClick={() => lista.fetchNextPage()} disabled={lista.isFetchingNextPage}>
                    {lista.isFetchingNextPage ? "Carregando…" : "Carregar mais"}
                  </Button>
                </div>
              )}
            </div>
          </aside>
          {conversa ? (
            <JanelaConversa key={conversa.id} conversa={conversa} numero={numeroPorInstancia.get(conversa.instance_id)} userId={user?.id || null}
              onAbrirConversa={setConversaId}
              sugestaoInicial={conversa.id === params.get("conversa") ? params.get("sugestao") : null} />
          ) : (
            <div className="flex min-h-0 flex-col items-center justify-center gap-2 bg-[#f0f2f5] p-6 text-center text-muted-foreground dark:bg-[#0b141a]">
              <MessageSquareText className="h-10 w-10 opacity-40" />
              <p className="text-sm">Escolha uma conversa à esquerda.</p>
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  );
}

// Trecho da mensagem em volta do termo achado, com o termo em destaque.
function TrechoAchado({ texto, termo }: { texto: string; termo: string }) {
  const i = semAcento(texto).indexOf(semAcento(termo));
  if (i < 0) return <>{texto.slice(0, 120)}</>;
  const ini = Math.max(0, i - 40);
  const fim = i + termo.length;
  return (
    <>
      {ini > 0 && "…"}{texto.slice(ini, i)}
      <mark className="rounded-sm bg-amber-200 px-0.5 text-foreground dark:bg-amber-500/40">{texto.slice(i, fim)}</mark>
      {texto.slice(fim, fim + 80)}{fim + 80 < texto.length && "…"}
    </>
  );
}

function ResultadoBusca({ contatos, achados, carregandoMensagens, termo, conversaId, mostrarNumero, outrosNumeros, numeroPorInstancia, onAbrir }: {
  contatos: ConversaItem[]; achados: AchadoMensagem[]; carregandoMensagens: boolean; termo: string; conversaId: string | null;
  mostrarNumero: boolean; outrosNumeros: Map<string, number>; numeroPorInstancia: Map<string, NumeroConversa>;
  onAbrir: (c: ConversaItem) => void;
}) {
  const titulo = "px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground";
  if (contatos.length === 0 && achados.length === 0 && !carregandoMensagens) {
    return (
      <p className="p-6 text-center text-sm text-muted-foreground">
        Nada com “{termo}” {mostrarNumero ? "em nenhum número" : "neste número"}: nem no nome, nem no telefone, nem nas mensagens.
      </p>
    );
  }
  return (
    <>
      {contatos.length > 0 && (
        <>
          <p className={titulo}>Contatos</p>
          <ul>
            {contatos.map((c) => (
              <LinhaConversa key={c.id} conversa={c} ativa={c.id === conversaId} mostrarNumero={mostrarNumero} outros={outrosNumeros.get(c.id) || 0}
                numero={numeroPorInstancia.get(c.instance_id)} onClick={() => onAbrir(c)} />
            ))}
          </ul>
        </>
      )}
      <p className={titulo}>Nas mensagens</p>
      {termo.length < 3 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">Digite 3 letras ou mais para procurar nas mensagens.</p>
      ) : carregandoMensagens ? (
        <div className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Procurando nas mensagens…</div>
      ) : achados.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">Nenhuma mensagem com “{termo}”.</p>
      ) : (
        <ul>
          {achados.map((a) => {
            const nome = nomeConversa(a.conversa);
            const numero = numeroPorInstancia.get(a.conversa.instance_id);
            return (
              <li key={a.conversa.id}>
                <button type="button" onClick={() => onAbrir(a.conversa)}
                  className={cn("flex w-full items-start gap-3 border-b px-3 py-2.5 text-left transition-colors hover:bg-muted/50", a.conversa.id === conversaId && "bg-muted")}>
                  <Avatar nome={nome} foto={a.conversa.contact?.profile_picture_url} className="mt-0.5 h-9 w-9" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium">{nome}</span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">{horaLista(a.sent_at)}</span>
                    </span>
                    <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                      <span className="font-medium">{a.from_me ? "GSS: " : "Médico: "}</span>
                      <TrechoAchado texto={a.texto} termo={termo} />
                    </span>
                    {mostrarNumero && numero && <span className="block truncate text-[11px] text-muted-foreground">{rotuloNumero(numero)} · {fone(numero.phone_e164)}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

// Ramone (02/12): "não quero que ele comece nenhuma conversa sem estar em alguma campanha". A conversa sem campanha fica
// marcada e liga o médico a uma campanha ativa (conversa_vincular_campanha: entra como conversa já assumida, sem disparo
// nem IA da campanha). supabase/migrations/20261203150000_conversa_vincular_campanha.sql
function VincularCampanha({ conversaId, onVinculou }: { conversaId: string; onVinculou: () => void }) {
  const [aberto, setAberto] = useState(false);
  const { data: campanhas = [], isLoading } = useQuery({
    queryKey: ["campanhas-ativas-nomes"],
    enabled: aberto,
    staleTime: 300_000,
    queryFn: async () => {
      const { data, error } = await supabase.from("campanhas").select("id, nome").eq("status", "ativa").order("nome").order("id");
      if (error) throw error;
      return (data || []) as { id: string; nome: string }[];
    },
  });
  const vincular = useMutation({
    mutationFn: async (campanhaId: string) => {
      const { data, error } = await (supabase as any).rpc("conversa_vincular_campanha", { p_conversation_id: conversaId, p_campanha_id: campanhaId });
      if (error) throw new Error(error.message);
      return data as { campanha: string };
    },
    onSuccess: (r) => { toast.success(`Médico vinculado à campanha ${r.campanha.trim()}.`); setAberto(false); onVinculou(); },
    onError: (e: Error) => toast.error(e.message || "Não deu para vincular."),
  });
  return (
    <Popover open={aberto} onOpenChange={setAberto}>
      <PopoverTrigger asChild>
        <button type="button" className="shrink-0 rounded bg-amber-100 px-1.5 py-px text-[11px] font-medium text-amber-900 hover:bg-amber-200 dark:bg-amber-500/20 dark:text-amber-200">
          Sem campanha · Vincular
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <p className="border-b px-3 py-2 text-xs text-muted-foreground">Toda prospecção precisa de campanha. Escolha a campanha deste médico:</p>
        <ul className="max-h-64 overflow-y-auto py-1">
          {isLoading && <li className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Carregando…</li>}
          {!isLoading && campanhas.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">Nenhuma campanha ativa.</li>}
          {campanhas.map((c) => (
            <li key={c.id}>
              <button type="button" disabled={vincular.isPending} onClick={() => vincular.mutate(c.id)}
                className="w-full truncate px-3 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-50">{c.nome.trim()}</button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

const rotuloNumero = (n: NumeroConversa) => (n.uso === "financeiro" ? "Financeiro" : n.responsavel_nome || n.display_name || "Sem responsável");
const semAcento = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function SeletorNumero({ numeros, selecionado, onSelecionar }: {
  numeros: NumeroConversa[]; selecionado?: NumeroConversa; onSelecionar: (n: NumeroConversa) => void;
}) {
  const [aberto, setAberto] = useState(false);
  const [termo, setTermo] = useState("");
  const t = semAcento(termo.trim());
  const dig = termo.replace(/\D/g, "");
  const lista = numeros
    .filter((n) => !t || semAcento(rotuloNumero(n)).includes(t) || (dig.length >= 2 && n.phone_e164.replace(/\D/g, "").includes(dig)))
    .sort((a, b) => rotuloNumero(a).localeCompare(rotuloNumero(b), "pt-BR"));
  return (
    <Popover open={aberto} onOpenChange={(v) => { setAberto(v); if (!v) setTermo(""); }}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="ml-auto h-8 max-w-[260px] gap-1.5">
          <Search className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{selecionado ? `${rotuloNumero(selecionado)} · ${fone(selecionado.phone_e164)}` : "Achar número por pessoa"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="border-b p-2">
          <Input autoFocus value={termo} onChange={(e) => setTermo(e.target.value)} placeholder="Nome da pessoa ou telefone" className="h-8" />
        </div>
        <ul className="max-h-72 overflow-y-auto py-1">
          {lista.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">Nenhum número com esse nome.</li>}
          {lista.map((n) => (
            <li key={n.instance_id}>
              <button type="button" onClick={() => { onSelecionar(n); setAberto(false); setTermo(""); }}
                className={cn("flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm hover:bg-muted",
                  selecionado?.instance_id === n.instance_id && "bg-primary/10")}>
                <span className="min-w-0">
                  <span className="block truncate font-medium">{rotuloNumero(n)}</span>
                  <span className="block text-xs tabular-nums text-muted-foreground">
                    {fone(n.phone_e164)} · {grupoDoNumero(n) === "prospeccao" ? "Prospecção" : "Outros números"}
                  </span>
                </span>
                {Number(n.nao_lidas || 0) > 0 && <span className={BADGE}>{Number(n.nao_lidas) > 999 ? "999+" : n.nao_lidas}</span>}
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function BarraNumeros({ numeros, carregando, selecionado, total, onSelecionar }: {
  numeros: NumeroConversa[]; carregando: boolean; selecionado: string | null; total: number; onSelecionar: (id: string | null) => void;
}) {
  return (
    <div className="flex gap-2 overflow-x-auto px-4 py-2.5" role="tablist" aria-label="Números">
      <ChipNumero ativo={selecionado === null} onClick={() => onSelecionar(null)} titulo="Todos os números" naoLidas={total} />
      {carregando && <span className="flex items-center text-xs text-muted-foreground"><Loader2 className="mr-1 h-3 w-3 animate-spin" /> Números…</span>}
      {numeros.map((n) => (
        <ChipNumero key={n.instance_id} ativo={selecionado === n.instance_id} onClick={() => onSelecionar(n.instance_id)}
          titulo={fone(n.phone_e164)} subtitulo={n.uso === "financeiro" ? "Financeiro" : n.responsavel_nome || n.display_name || ""}
          naoLidas={Number(n.nao_lidas || 0)} alerta={n.disponibilidade === "indisponivel"} />
      ))}
    </div>
  );
}

function ChipNumero({ ativo, onClick, titulo, subtitulo, naoLidas, alerta }: {
  ativo: boolean; onClick: () => void; titulo: string; subtitulo?: string; naoLidas: number; alerta?: boolean;
}) {
  return (
    <button type="button" role="tab" aria-selected={ativo} onClick={onClick}
      className={cn("flex shrink-0 items-center gap-2 rounded-lg border px-3 py-1.5 text-left transition-colors",
        ativo ? "border-primary bg-primary/10" : "bg-background hover:bg-muted/60")}>
      <span className="min-w-0">
        <span className="flex items-center gap-1 text-sm font-medium tabular-nums">
          {titulo}
          {alerta && <AlertTriangle className="h-3.5 w-3.5 text-red-600" aria-label="Número com problema" />}
        </span>
        {subtitulo && <span className="block max-w-[150px] truncate text-[11px] text-muted-foreground">{subtitulo}</span>}
      </span>
      {naoLidas > 0 && (
        <span className={BADGE}>
          {naoLidas > 999 ? "999+" : naoLidas}
        </span>
      )}
    </button>
  );
}

function Avatar({ nome, foto, className }: { nome: string; foto?: string | null; className?: string }) {
  const [erro, setErro] = useState(false);
  return foto && !erro ? (
    <img src={foto} alt="" onError={() => setErro(true)} className={cn("shrink-0 rounded-full object-cover", className)} />
  ) : (
    <span className={cn("flex shrink-0 items-center justify-center rounded-full bg-[#dfe5e7] text-xs font-semibold text-[#54656f] dark:bg-[#374248] dark:text-[#aebac1]", className)}>
      {iniciais(nome)}
    </span>
  );
}

function LinhaConversa({ conversa, ativa, numero, mostrarNumero, outros, onClick }: {
  conversa: ConversaItem; ativa: boolean; numero?: NumeroConversa; mostrarNumero: boolean; outros: number; onClick: () => void;
}) {
  const nome = nomeConversa(conversa);
  return (
    <li>
      <button type="button" onClick={onClick}
        className={cn("flex w-full items-center gap-3 border-b px-3 py-2.5 text-left transition-colors hover:bg-muted/50", ativa && "bg-muted")}>
        <Avatar nome={nome} foto={conversa.contact?.profile_picture_url} className="h-11 w-11" />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate text-sm font-medium">{nome}</span>
            <span className={cn("shrink-0 text-[11px] tabular-nums", conversa.unread_count > 0 ? "font-semibold text-[#1fa855]" : "text-muted-foreground")}>
              {horaLista(conversa.last_message_at)}
            </span>
          </span>
          <span className="mt-0.5 flex items-center justify-between gap-2">
            <span className="truncate text-xs text-muted-foreground">{conversa.last_message_text || "—"}</span>
            {conversa.unread_count > 0 && (
              <span className={cn("shrink-0", BADGE)}>{conversa.unread_count}</span>
            )}
          </span>
          {mostrarNumero && numero && (
            <span className="mt-0.5 block truncate text-[11px] text-muted-foreground/80">pelo {fone(numero.phone_e164)}{outros > 0 ? ` e mais ${outros} ${outros === 1 ? "número" : "números"}` : ""}</span>
          )}
        </span>
      </button>
    </li>
  );
}

function JanelaConversa({ conversa, numero, userId, sugestaoInicial, onAbrirConversa }: { conversa: ConversaItem; numero?: NumeroConversa; userId: string | null; sugestaoInicial?: string | null; onAbrirConversa?: (id: string) => void }) {
  const qc = useQueryClient();
  const msgs = useMensagens(conversa.id);
  const mensagens = useMemo(() => (msgs.data?.pages || []).flat().slice().reverse(), [msgs.data]);
  // Nome de quem mandou cada mensagem nossa (Heron, 01/12: "quem está falando com ele?"), uma consulta por conversa.
  const idsClaude = useMemo(() => [...new Set(mensagens.filter((m) => m.from_me && m.sent_by_user_id).map((m) => m.sent_by_user_id as string))].sort(), [mensagens]);
  const { data: autores } = useQuery({
    queryKey: ["conversas-autores-claude", idsClaude],
    enabled: idsClaude.length > 0,
    queryFn: async () => {
      const { data } = await supabase.from("profiles").select("id, nome_completo").in("id", idsClaude);
      return new Map((data || []).map((p: { id: string; nome_completo: string | null }) => [p.id, p.nome_completo || ""]));
    },
    staleTime: 600_000,
  });
  const rolagemRef = useRef<HTMLDivElement | null>(null);
  const [texto, setTexto] = useState("");
  const caixaRef = useRef<HTMLTextAreaElement | null>(null);
  // Sugestão que está na caixa: no envio, a medição compara o texto enviado com o sugerido (conversa_sugestoes).
  // rascunhoIa: o texto é o rascunho da IA da campanha (modo rascunho); enviá-lo não tira a IA da conversa
  // entendimento (02/12): o que a IA entendeu da conversa; vem junto da sugestão e aparece acima da caixa
  const [sugestao, setSugestao] = useState<{ id: string | null; texto: string; rascunhoIa?: boolean; entendimento?: string | null; passo?: string | null } | null>(null);
  const [modeloSugerido, setModeloSugerido] = useState<{ id: string | null; template_id: string; motivo: string | null; valores?: Record<string, string> } | null>(null);
  const [modeloAberto, setModeloAberto] = useState(false);
  // Fora das 24 h com o modelo de retomada aprovado (02/12, Heron: "a mensagem sugerida já aparece ali dentro"): o texto
  // da IA vai na caixa, igual dentro da janela, e sai no lugar do {{2}} do modelo gss_retomada_*.
  const [retomada, setRetomada] = useState<{ id: string | null; template_id: string; valores: Record<string, string> } | null>(null);
  const nome = nomeConversa(conversa);
  // conversas_numeros devolve "Zenvia" como nome do número da Zenvia (20261125235000_zenvia_conversas.sql)
  const ehZenvia = numero?.display_name === "Zenvia";
  const entrarRetomada = (modelo: ModeloConversa, id: string | null, valores: Record<string, string>, entendimento?: string | null, passo?: string | null) => {
    const t = (valores["2"] || "").trim();
    if (!t) return false;
    setRetomada({ id, template_id: modelo.template_id, valores: { "1": valores["1"] || primeiroNomeDe(nome), "2": t } });
    setTexto(t);
    setSugestao({ id, texto: t, entendimento, passo });
    return true;
  };
  // Vindo do Painel de conversas ("Abrir e enviar", 01/12): a sugestão da IA já entra na caixa, para revisar e mandar.
  const sugestaoInicialRow = useQuery({
    queryKey: ["conversa-sugestao-inicial", sugestaoInicial, conversa.id],
    enabled: !!sugestaoInicial,
    queryFn: async () => {
      const { data } = await (supabase as any).from("conversa_sugestoes").select("id, texto_sugerido, tipo, template_id, sent_at, entendimento, proximo_passo")
        .eq("id", sugestaoInicial).eq("conversation_id", conversa.id).maybeSingle();
      return data as { id: string; texto_sugerido: string; tipo: string; template_id: string | null; sent_at: string | null; entendimento: string | null; proximo_passo: string | null } | null;
    },
  });
  const { data: usosLiberados = ["prospeccao"] } = useUsosSugestao();
  // Portão de LGPD (supabase_config.sugestao_resposta_usos): número sem tipo conta como prospecção, igual à edge.
  const sugestaoLiberada = usosLiberados.includes(numero?.uso || "prospeccao");

  // A janela de 24 h é por número: conta só o que o médico escreveu NESTA conversa, não nos outros números da linha unificada.
  const ultimaDoMedico = [...mensagens].reverse().find((m) => !m.from_me && (!m.conversation_id || m.conversation_id === conversa.id))?.sent_at;
  // Conversa unificada: quantos números da GSS aparecem na linha do tempo deste médico.
  const qtdNumeros = new Set(mensagens.map((m) => m.numero_nome || m.numero || "")).size;
  // Médico que respondeu à Zenvia e escreveu nas últimas 24 h para o número de alguém da equipe (Raul, 08/12, Dr. Fernando:
  // respondeu ao disparo e falava com o Danilo na mesma hora). A resposta deve sair pelo número de quem já conversa com ele.
  // Cada número recebe só a mensagem mandada para ele (não há webhook duplicado): abrir a outra conversa é o caminho.
  const outroNumeroAtivo = useMemo(() => {
    if (!ehZenvia) return null;
    const limite = Date.now() - 24 * 3600 * 1000;
    const m = [...mensagens].reverse().find((x) => !x.from_me && !!x.conversation_id && x.conversation_id !== conversa.id
      && x.numero_nome !== "Zenvia" && new Date(x.sent_at).getTime() > limite);
    return m ? { id: m.conversation_id as string, nome: m.numero_nome || m.numero || "outro número" } : null;
  }, [mensagens, ehZenvia, conversa.id]);
  const janelaAberta = (conversa.service_window_expires_at && new Date(conversa.service_window_expires_at).getTime() > Date.now())
    || (!!ultimaDoMedico && Date.now() - new Date(ultimaDoMedico).getTime() < 24 * 3600 * 1000);
  const minha = conversa.assigned_user_id === userId;
  const { data: modelos = [] } = useModelosConversa(conversa.id, !janelaAberta && !ehZenvia);
  const modeloRetomada = useMemo(() => modeloDeRetomadaTela(modelos, !!conversa.lead_id), [modelos, conversa.lead_id]);
  useEffect(() => {
    const data = sugestaoInicialRow.data;
    if (!data || data.sent_at) return;
    if (["texto", "ia_campanha"].includes(data.tipo) && data.texto_sugerido) {
      setTexto(data.texto_sugerido);
      setSugestao({ id: data.id, texto: data.texto_sugerido, rascunhoIa: data.tipo === "ia_campanha", entendimento: data.entendimento, passo: data.proximo_passo });
      return;
    }
    const m = data.tipo === "modelo" ? modelos.find((x) => x.template_id === data.template_id && ehRetomada(x)) : undefined;
    if (m) entrarRetomada(m, data.id, valoresDoCorpo(m.body, data.texto_sugerido), data.entendimento, data.proximo_passo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sugestaoInicialRow.data, modelos]);
  // Campanha deste médico (a da conversa; sem ela, a mais recente) para o cabeçalho: de onde veio o contato.
  const { data: campanhaConversa, isLoading: carregandoCampanha } = useQuery({
    queryKey: ["conversa-campanha", conversa.id, conversa.lead_id],
    enabled: !!conversa.lead_id,
    staleTime: 300_000,
    queryFn: async () => {
      const sel = "conversa_id, campanha_id, campanhas(nome, tipo_envio)";
      const { data } = await (supabase as any).from("campanha_leads").select(sel).eq("lead_id", conversa.lead_id)
        .order("updated_at", { ascending: false }).order("id").limit(10);
      const linhas = (data || []) as { conversa_id: string | null; campanha_id: string; campanhas: { nome: string; tipo_envio: string | null } | null }[];
      const escolhida = linhas.find((l) => l.conversa_id === conversa.id) || linhas[0];
      const c = escolhida?.campanhas;
      return c ? { nome: c.nome, manual: c.tipo_envio === "manual", id: escolhida?.campanha_id ?? null } : null;
    },
  });
  // Campanha da Zenvia (03/12): as campanhas de lá não estão em campanha_leads; vêm do último disparo para o médico.
  const { data: campanhaZenvia } = useQuery({
    queryKey: ["conversa-campanha-zenvia", conversa.lead_id],
    enabled: ehZenvia && !!conversa.lead_id,
    staleTime: 300_000,
    queryFn: async () => {
      // zenvia_disparos é view (sem chave estrangeira para embutir a especialidade): duas leituras
      const { data } = await (supabase as any).from("zenvia_disparos").select("especialidade_id")
        .eq("lead_id", conversa.lead_id).order("primeiro_em", { ascending: false }).order("message_id").limit(1).maybeSingle();
      if (!data?.especialidade_id) return null;
      const { data: esp } = await supabase.from("especialidades").select("nome").eq("id", data.especialidade_id).maybeSingle();
      return (esp?.nome as string | undefined) ?? null;
    },
  });
  // Quem da GSS falou por último com ele: a pessoa (pelo Sigma), o Claude, o celular do número, a Zenvia ou a IA/campanha.
  const ultimaNossa = [...mensagens].reverse().find((m) => m.from_me);
  const quemFalou = !ultimaNossa ? null
    : ultimaNossa.sent_by_user_id ? `${ultimaNossa.origem === "claude_mcp" ? "Claude de " : ""}${autores?.get(ultimaNossa.sent_by_user_id)?.split(" ")[0] || "alguém da equipe"}`
    : ultimaNossa.origem === "celular" ? "celular do número"
    : ultimaNossa.numero_nome === "Zenvia" ? "Zenvia"
    : campanhaConversa?.manual ? "disparo da campanha" : "IA da campanha";

  const ultimoId = mensagens[mensagens.length - 1]?.id;
  // Heron (01/12): "a IA já sugere a resposta, a pessoa só manda enviar". Ao abrir uma conversa em que o médico
  // espera, a caixa já vem com a sugestão: a pendente (do cron ou do rascunho da IA) ou uma nova, pedida uma vez.
  const autoSugestao = useRef(false);
  const ultimaMsg = mensagens[mensagens.length - 1];
  useEffect(() => {
    // Zenvia também (02/12, Heron: "não interessa se é API oficial ou não"): a edge sugere para os dois provedores.
    if (autoSugestao.current || sugestaoInicial || msgs.isLoading || !ultimaMsg || ultimaMsg.from_me || !sugestaoLiberada) return;
    if (!janelaAberta && !ehZenvia && modelos.length === 0) return;
    autoSugestao.current = true;
    let vivo = true;
    (async () => {
      if (janelaAberta) {
        const { data } = await (supabase as any).from("conversa_sugestoes").select("id, texto_sugerido, tipo, entendimento, proximo_passo")
          .eq("conversation_id", conversa.id).is("sent_at", null).in("tipo", ["texto", "ia_campanha"])
          .gt("created_at", ultimaMsg.sent_at).order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (!vivo) return;
        if (data?.texto_sugerido) {
          setTexto((atual) => atual || data.texto_sugerido);
          setSugestao({ id: data.id, texto: data.texto_sugerido, rascunhoIa: data.tipo === "ia_campanha", entendimento: data.entendimento, passo: data.proximo_passo });
          return;
        }
        // A IA já leu e concluiu que não há o que responder: mostra o porquê e não pede de novo.
        if (data?.proximo_passo === "nao_responder") {
          setSugestao({ id: data.id, texto: "", entendimento: data.entendimento, passo: data.proximo_passo });
          return;
        }
      }
      if (!janelaAberta && modeloRetomada) {
        // fora das 24 h com retomada aprovada: a mensagem pronta da rotina entra na caixa; sem ela, pede uma agora
        const { data } = await (supabase as any).from("conversa_sugestoes").select("id, texto_sugerido, entendimento, proximo_passo")
          .eq("conversation_id", conversa.id).eq("tipo", "modelo").eq("template_id", modeloRetomada.template_id).is("sent_at", null)
          .gt("created_at", ultimaMsg.sent_at).order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (!vivo) return;
        if (data && entrarRetomada(modeloRetomada, data.id, valoresDoCorpo(modeloRetomada.body, data.texto_sugerido), data.entendimento, data.proximo_passo)) return;
      } else if (!janelaAberta) {
        // sem retomada: a rotina já deixou a leitura da IA; mostra sem pedir de novo (e sem abrir o convite).
        // Na Zenvia a leitura vem com texto: a pessoa copia e manda pela Zenvia.
        const { data } = await (supabase as any).from("conversa_sugestoes").select("id, texto_sugerido, entendimento, proximo_passo")
          .eq("conversation_id", conversa.id).eq("tipo", "texto").not("proximo_passo", "is", null)
          .gt("created_at", ultimaMsg.sent_at).order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (!vivo) return;
        if (data && (!ehZenvia || data.texto_sugerido)) {
          const t = ehZenvia ? data.texto_sugerido : "";
          setTexto(t);
          setSugestao({ id: data.id, texto: t, entendimento: data.entendimento, passo: data.proximo_passo });
          return;
        }
      }
      if (vivo) sugerir.mutate();
    })();
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversa.id, ultimaMsg?.id, msgs.isLoading, janelaAberta, modelos.length, modeloRetomada?.template_id, sugestaoLiberada, ehZenvia]);
  useEffect(() => {
    // Só o painel de mensagens rola: scrollIntoView também rolava a página de lado (Raul, 03/12, tela cortada à esquerda).
    const el = rolagemRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [ultimoId]);

  const posEnvio = async () => {
    // Quem responde pela tela assume a conversa: a IA da campanha para de falar com esse médico.
    if (!minha && !sugestao?.rascunhoIa) await (supabase as any).rpc("conversa_assumir", { p_conversation_id: conversa.id });
    qc.invalidateQueries({ queryKey: ["conversas-mensagens", conversa.id] });
    qc.invalidateQueries({ queryKey: ["conversas-lista"] });
  };

  const enviarTexto = useMutation({
    mutationFn: async () => {
      const enviado = texto.trim();
      const { data, error } = await supabase.functions.invoke("whatsapp-oficial-send", { body: { conversation_id: conversa.id, body: enviado } });
      if (error) throw new Error(await erroDaFuncao(error));
      if ((data as { ok?: boolean; error?: string })?.ok === false) throw new Error((data as { error?: string }).error);
      return enviado;
    },
    onSuccess: async (enviado) => {
      if (sugestao?.id) void registrarEnvioSugestao(sugestao.id, enviado, enviado === sugestao.texto.trim());
      setSugestao(null);
      setTexto("");
      await posEnvio();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // A IA lê a conversa e devolve o texto para a caixa (ou o modelo, fora da janela). Nunca envia: a pessoa revisa.
  const sugerir = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.functions.invoke("conversa-sugerir-resposta", { body: { conversation_id: conversa.id } });
      if (error) throw new Error(await erroDaFuncao(error, "Não consegui sugerir agora. Tente de novo."));
      return data as SugestaoResposta;
    },
    onSuccess: (r) => {
      if (r.fora_janela) {
        // Zenvia fora das 24 h: o texto vem para copiar e mandar pela Zenvia (os modelos de lá não estão no Sigma)
        if (r.zenvia && r.texto) { setTexto(r.texto); setSugestao({ id: r.sugestao_id, texto: r.texto, entendimento: r.entendimento, passo: r.proximo_passo }); return; }
        // o médico respondeu e o modelo de retomada ainda não foi aprovado: a IA só diz o que entendeu (não repete o convite)
        if (r.so_entendimento) { setSugestao({ id: r.sugestao_id, texto: "", entendimento: r.entendimento, passo: r.proximo_passo }); return; }
        if (!r.modelo_sugerido) { toast.info("Este número não tem modelo aprovado para retomar a conversa."); return; }
        const mr = modelos.find((x) => x.template_id === r.modelo_sugerido!.template_id && ehRetomada(x));
        if (mr && entrarRetomada(mr, r.sugestao_id, r.modelo_sugerido.valores || {}, r.entendimento, r.proximo_passo)) {
          requestAnimationFrame(() => caixaRef.current?.focus());
          return;
        }
        setModeloSugerido({ id: r.sugestao_id, template_id: r.modelo_sugerido.template_id, motivo: r.modelo_sugerido.motivo, valores: r.modelo_sugerido.valores });
        setModeloAberto(true);
        return;
      }
      const t = (r.texto || "").trim();
      if (!t && r.proximo_passo === "nao_responder") {
        setSugestao({ id: r.sugestao_id, texto: "", entendimento: r.entendimento, passo: r.proximo_passo });
        return;
      }
      if (!t) { toast.error("A IA voltou sem texto. Tente de novo."); return; }
      setTexto(t);
      setSugestao({ id: r.sugestao_id, texto: t, entendimento: r.entendimento, passo: r.proximo_passo });
      requestAnimationFrame(() => {
        const el = caixaRef.current;
        if (el) { el.focus(); el.setSelectionRange(t.length, t.length); }
      });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const enviarModelo = useMutation({
    mutationFn: async ({ modelo, valores }: { modelo: ModeloConversa; valores: Record<string, string> }) => {
      const { data, error } = await supabase.functions.invoke("whatsapp-oficial-send", {
        body: { conversation_id: conversa.id, template_id: modelo.template_id, template_variables: valores },
      });
      if (error) throw new Error(await erroDaFuncao(error));
      if ((data as { ok?: boolean; error?: string })?.ok === false) throw new Error((data as { error?: string }).error);
    },
    onSuccess: async (_d, { modelo, valores }) => {
      const enviado = modelo.body.replace(/\{\{(\d+)\}\}/g, (_x, p) => valores[p] || "");
      if (retomada?.id && modelo.template_id === retomada.template_id) {
        void registrarEnvioSugestao(retomada.id, enviado, (valores["2"] || "").trim() === (retomada.valores["2"] || "").trim());
      } else if (modeloSugerido?.id) {
        void registrarEnvioSugestao(modeloSugerido.id, enviado, modelo.template_id === modeloSugerido.template_id);
      }
      setModeloSugerido(null);
      setRetomada(null);
      setSugestao(null);
      setTexto("");
      toast.success("Modelo enviado.");
      await posEnvio();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // Enter ou botão da caixa: dentro da janela vai texto livre; fora dela, o texto da caixa vai no {{2}} da retomada.
  const enviarCaixa = () => {
    const t = texto.trim();
    if (!t || enviarTexto.isPending || enviarModelo.isPending) return;
    if (janelaAberta) { enviarTexto.mutate(); return; }
    if (retomada && modeloRetomada) {
      // a Meta recusa variável com quebra de linha ou 4+ espaços seguidos
      enviarModelo.mutate({ modelo: modeloRetomada, valores: { "1": retomada.valores["1"] || primeiroNomeDe(nome), "2": t.replace(/\s+/g, " ") } });
    }
  };

  const assumir = useMutation({
    mutationFn: async () => {
      const { error } = await (supabase as any).rpc("conversa_assumir", { p_conversation_id: conversa.id });
      if (error) throw error;
    },
    onSuccess: () => { toast.success("Conversa é sua. A IA não responde mais este médico."); qc.invalidateQueries({ queryKey: ["conversas-lista"] }); },
    onError: () => toast.error("Não consegui assumir a conversa."),
  });

  let diaAnterior = "";
  let numeroAnterior = "";
  return (
    <section className="flex min-h-0 flex-col bg-[#efeae2] dark:bg-[#0b141a]">
      <header className="flex items-center gap-3 border-b bg-background px-4 py-2.5">
        <Avatar nome={nome} foto={conversa.contact?.profile_picture_url} className="h-10 w-10" />
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-baseline gap-1.5 text-sm font-medium">
            <span className="truncate">{nome}</span>
            <span className="shrink-0 font-normal text-muted-foreground">· {fone(conversa.contact?.contact_phone)}</span>
          </p>
          {/* Raul (02/12): "não sei quem conversou, se foi pela Zenvia ou pelo Sigma, nem qual número mandou". */}
          <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span className={cn("shrink-0 rounded px-1.5 py-px text-[11px] font-medium",
              ehZenvia ? "bg-[#ede7ff] text-[#4b2a9e] dark:bg-[#2c2350] dark:text-[#c9b8ff]" : "bg-[#d9fdd3] text-[#0b5c36] dark:bg-[#103529] dark:text-[#8fe3b5]")}>
              {ehZenvia ? "Zenvia" : "Sigma · API oficial"}
            </span>
            {numero && !ehZenvia && <span className="truncate">Número {fone(numero.phone_e164)}{(numero.responsavel_nome || numero.display_name) ? ` (${numero.responsavel_nome?.split(" ")[0] || numero.display_name})` : ""}</span>}
            {numero && ehZenvia && <span className="truncate">Número {fone(numero.phone_e164) || "da Zenvia"}</span>}
            {campanhaConversa && <span className="truncate">· Campanha {campanhaConversa.nome}{campanhaConversa.manual ? " (manual)" : ""}</span>}
            {!campanhaConversa && ehZenvia && campanhaZenvia && <span className="truncate">· Campanha Zenvia · {campanhaZenvia}</span>}
            {/* Vincular liga a uma campanha do Sigma; a conversa da Zenvia já nasce de uma campanha de lá */}
            {!campanhaConversa && !ehZenvia && !(conversa.lead_id && carregandoCampanha) && numero?.uso !== "financeiro" && (
              <VincularCampanha conversaId={conversa.id} onVinculou={() => {
                qc.invalidateQueries({ queryKey: ["conversa-campanha", conversa.id] });
                qc.invalidateQueries({ queryKey: ["conversas-painel"] });
              }} />
            )}
            {quemFalou && <span className="truncate">· Última nossa: {quemFalou}</span>}
          </p>
          {qtdNumeros > 1 && <p className="truncate text-xs font-medium text-foreground">Histórico de {qtdNumeros} números da GSS juntos</p>}
        </div>
        {/* Ligação, proposta ou reunião fora do WhatsApp (08/12, caso Dr. Klaus): registra e tira a conversa do atraso */}
        <RegistrarContato leadId={conversa.lead_id ?? null} nome={nome} conversationId={conversa.id} campanhaPadraoId={campanhaConversa?.id ?? null} />
        {minha ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><UserCheck className="h-4 w-4" /> Sua conversa</span>
        ) : (
          <Button size="sm" variant="outline" className="shrink-0" onClick={() => assumir.mutate()} disabled={assumir.isPending}>
            <UserCheck className="mr-1.5 h-4 w-4" /> Assumir
          </Button>
        )}
      </header>

      <div ref={rolagemRef} className="min-h-0 flex-1 overflow-y-auto px-[6%] py-4">
        {msgs.hasNextPage && (
          <div className="mb-3 text-center">
            <Button size="sm" variant="secondary" onClick={() => msgs.fetchNextPage()} disabled={msgs.isFetchingNextPage}>
              {msgs.isFetchingNextPage ? "Carregando…" : "Ver mensagens anteriores"}
            </Button>
          </div>
        )}
        {msgs.isLoading && <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Carregando…</p>}
        {mensagens.map((m) => {
          const dia = rotuloDia(new Date(m.sent_at));
          const separador = dia !== diaAnterior;
          diaAnterior = dia;
          // Conversa unificada: um aviso no meio da conversa quando a mensagem passa a ser por outro número da GSS.
          const numeroMsg = m.numero_nome || fone(m.numero);
          const trocouNumero = qtdNumeros > 1 && !!numeroMsg && numeroMsg !== numeroAnterior;
          if (numeroMsg) numeroAnterior = numeroMsg;
          return (
            <div key={m.id}>
              {separador && (
                <div className="my-3 flex justify-center">
                  <span className="rounded-md bg-white/90 px-3 py-1 text-xs text-[#54656f] shadow-sm dark:bg-[#182229] dark:text-[#8696a0]">{dia}</span>
                </div>
              )}
              {trocouNumero && (
                <div className="my-2 flex justify-center">
                  <span className="rounded-md bg-[#d1f4ff] px-3 py-1 text-xs font-medium text-[#0b4f6c] shadow-sm dark:bg-[#103844] dark:text-[#9de1f5]">Pelo número {numeroMsg}</span>
                </div>
              )}
              <Balao mensagem={m} autores={autores} mostrarNumero={qtdNumeros > 1} />
            </div>
          );
        })}
      </div>

      <footer className="border-t bg-[#f0f2f5] px-4 py-3 dark:bg-[#202c33]">
        {outroNumeroAtivo && onAbrirConversa && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm dark:border-sky-900 dark:bg-sky-950/40">
            <span className="min-w-0">Ele também está conversando com <span className="font-medium">{outroNumeroAtivo.nome}</span>. Responda por esse número.</span>
            <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => onAbrirConversa(outroNumeroAtivo.id)}>
              Responder por {outroNumeroAtivo.nome}
            </Button>
          </div>
        )}
        {janelaAberta || (retomada && modeloRetomada) ? (
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); enviarCaixa(); }}>
            <BotaoSugerir liberado={sugestaoLiberada} carregando={sugerir.isPending} onClick={() => sugerir.mutate()} rotulo="Sugerir resposta" compacto />
            <div className="min-w-0 flex-1">
              {sugestao && (
                <p className="mb-1 flex items-start gap-1 text-xs text-muted-foreground">
                  <Sparkles className="mt-0.5 h-3 w-3 shrink-0" />
                  <span className="line-clamp-2 min-w-0" title={sugestao.entendimento || undefined}>
                    {!janelaAberta ? "Sugestão da IA (vai no modelo de retomada aprovado)."
                      : sugestao.texto ? "Sugestão da IA. Revise antes de enviar." : "A IA leu a conversa: nada a responder agora."}
                    {sugestao.entendimento && <> <span className="font-medium text-foreground">Entendeu:</span> {sugestao.entendimento}</>}
                  </span>
                </p>
              )}
              <Textarea ref={caixaRef} value={texto} rows={sugestao ? 3 : 1}
                onChange={(e) => { setTexto(e.target.value); if (!e.target.value.trim()) setSugestao(null); }}
                placeholder={sugerir.isPending ? "Lendo a conversa…" : "Digite uma mensagem"}
                className="max-h-40 min-h-10 resize-none bg-background"
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); enviarCaixa(); } }} />
            </div>
            {!janelaAberta && (
              <EscolherModelo modelos={modelos} nome={nome} enviando={enviarModelo.isPending} aberto={modeloAberto} onAberto={setModeloAberto}
                sugerido={modeloSugerido} rotulo="Outro modelo" onEnviar={(modelo, valores) => enviarModelo.mutate({ modelo, valores })} />
            )}
            <Button type="submit" size="icon" className="h-10 w-10 shrink-0 rounded-full" disabled={!texto.trim() || enviarTexto.isPending || enviarModelo.isPending} aria-label="Enviar">
              {enviarTexto.isPending || enviarModelo.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            </Button>
          </form>
        ) : ehZenvia ? (
          // Os modelos da Zenvia ficam na própria Zenvia (não estão no Sigma): fora das 24 h, a sugestão vem para copiar.
          <div className="space-y-2">
            {sugestao?.texto && (
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <p className="mb-1 flex items-start gap-1 text-xs text-muted-foreground">
                    <Sparkles className="mt-0.5 h-3 w-3 shrink-0" />
                    <span className="min-w-0">Sugestão da IA. Copie e mande pela Zenvia, dentro de um modelo de lá.
                      {sugestao.entendimento && <> <span className="font-medium text-foreground">Entendeu:</span> {sugestao.entendimento}</>}</span>
                  </p>
                  <Textarea value={texto} rows={3} onChange={(e) => setTexto(e.target.value)} className="max-h-40 resize-none bg-background" />
                </div>
                <Button type="button" size="sm" className="shrink-0" disabled={!texto.trim()}
                  onClick={() => navigator.clipboard.writeText(texto.trim()).then(() => toast.success("Texto copiado. Cole na Zenvia."), () => toast.error("Não consegui copiar."))}>
                  Copiar
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                <Clock className="h-4 w-4 shrink-0" />
                O médico não escreve há mais de 24 h. Para retomar, mande um modelo pela Zenvia.
              </p>
              {!sugestao?.texto && (
                <BotaoSugerir liberado={sugestaoLiberada} carregando={sugerir.isPending} onClick={() => sugerir.mutate()} rotulo="Sugerir resposta" />
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {sugestao && !sugestao.texto && (sugestao.entendimento || sugestao.passo) && (
              <p className="flex w-full min-w-0 items-start gap-1 text-xs text-muted-foreground">
                <Sparkles className="mt-0.5 h-3 w-3 shrink-0" />
                <span className="min-w-0">
                  {sugestao.entendimento && <><span className="font-medium text-foreground">A IA entendeu:</span> {sugestao.entendimento} </>}
                  {sugestao.passo && <><span className="font-medium text-foreground">Próximo passo:</span> {PASSO_ROTULO[sugestao.passo] ?? sugestao.passo}. </>}
                  {!modeloRetomada && "Este número ainda não tem o modelo de retomada aprovado; o convite repetiria a pergunta que ele já respondeu."}
                </span>
              </p>
            )}
            <p className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4 shrink-0" />
              {ultimaDoMedico ? "O médico não escreve há mais de 24 h." : "O médico ainda não respondeu."} A Meta só deixa mandar um modelo aprovado.
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <BotaoSugerir liberado={sugestaoLiberada && modelos.length > 0} carregando={sugerir.isPending} onClick={() => sugerir.mutate()}
                rotulo="Sugerir modelo" motivoBloqueio={sugestaoLiberada ? "Este número não tem modelo aprovado" : undefined} />
              <EscolherModelo modelos={modelos} nome={nome} enviando={enviarModelo.isPending} aberto={modeloAberto} onAberto={setModeloAberto}
                sugerido={modeloSugerido} onEnviar={(modelo, valores) => enviarModelo.mutate({ modelo, valores })} />
            </div>
          </div>
        )}
      </footer>
    </section>
  );
}

function Balao({ mensagem: m, autores, mostrarNumero }: { mensagem: Mensagem; autores?: Map<string, string>; mostrarNumero?: boolean }) {
  const falhou = m.message_status === "failed";
  const conteudo = (() => {
    const url = m.media_url;
    switch (m.message_type) {
      case "image":
      case "sticker":
        return url ? <img src={url} alt="Imagem" className={cn("rounded-md", m.message_type === "sticker" ? "h-32 w-32 object-contain" : "max-h-72 max-w-full")} /> : <i className="text-muted-foreground">Imagem não baixada</i>;
      case "audio":
        return url ? <SigZapAudioPlayer src={url} isFromMe={m.from_me} /> : <i className="text-muted-foreground">Áudio não baixado</i>;
      case "video":
        return url ? <SigZapVideoPlayer src={url} isFromMe={m.from_me} /> : <i className="text-muted-foreground">Vídeo não baixado</i>;
      case "document":
        return url ? <SigZapDocumentCard url={url} filename={m.media_filename || "Documento"} mimeType={m.media_mime_type || undefined} isFromMe={m.from_me} />
          : <span className="flex items-center gap-1.5"><FileText className="h-4 w-4" /> {m.media_filename || "Documento"}</span>;
      default:
        return null;
    }
  })();
  const legenda = conteudo ? m.media_caption : m.message_text;
  // Heron (01/12) e Raul (03/12): toda mensagem nossa diz por qual número da GSS saiu, com o dono do número quando tem
  // ("pelo Maicon (3761)"), mesmo com um número só na conversa. Antes o Balao nunca recebia mostrarNumero e nada aparecia.
  // A do médico só diz o número quando a conversa junta mais de um (senão é ruído).
  // nome_do_numero devolve "número (3761)" quando o número não tem dono: aí vale o telefone inteiro
  const nomeNumero = m.numero_nome && m.numero_nome !== "Zenvia" && !/^número \(/.test(m.numero_nome) ? m.numero_nome : m.numero ? fone(m.numero) : "";
  const pelo = nomeNumero && (m.from_me || mostrarNumero) ? ` · pelo ${nomeNumero}` : "";
  return (
    <div className={cn("mb-1 flex", m.from_me ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[75%] rounded-lg px-2.5 pb-1 pt-1.5 text-sm shadow-sm",
        m.from_me ? "rounded-tr-none bg-[#d9fdd3] text-[#111b21] dark:bg-[#005c4b] dark:text-[#e9edef]" : "rounded-tl-none bg-white text-[#111b21] dark:bg-[#202c33] dark:text-[#e9edef]")}>
        {m.quoted_message_text && (
          <div className="mb-1 rounded border-l-4 border-[#06cf9c] bg-black/5 px-2 py-1 text-xs opacity-80">{m.quoted_message_text}</div>
        )}
        {conteudo}
        {m.message_type === "audio" && m.transcricao && m.transcricao !== "[sem fala]" && (
          <p className="mt-1 whitespace-pre-wrap break-words border-l-2 border-[#06cf9c] pl-2 text-[13px] italic text-[#54656f] dark:text-[#aebac1]">
            <span className="not-italic font-medium">Transcrição: </span>{m.transcricao}
          </p>
        )}
        {legenda && (/O texto exato não chegou ao Sigma\.$/.test(legenda)
          ? <p className="whitespace-pre-wrap break-words italic text-[#54656f] dark:text-[#aebac1]">{legenda}</p>
          : <p className="whitespace-pre-wrap break-words">{legenda}</p>)}
        {m.origem === "claude_mcp" ? (
          <p className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-[#667781] dark:text-[#8696a0]">
            <Sparkles className="h-3 w-3" /> Enviada pelo Claude de {(m.sent_by_user_id && autores?.get(m.sent_by_user_id)?.split(" ")[0]) || "alguém da equipe"}{pelo}
          </p>
        ) : m.from_me && (
          // Quem escreveu: a pessoa no Sigma, alguém no celular do número ou a IA/campanha (sem autor).
          <p className="mt-0.5 text-[11px] text-[#667781] dark:text-[#8696a0]">
            {m.sent_by_user_id ? `Enviada por ${autores?.get(m.sent_by_user_id)?.split(" ")[0] || "alguém da equipe"}`
              : m.origem === "celular" ? "Enviada pelo celular do número"
              : m.numero_nome === "Zenvia" ? "Enviada pela Zenvia" : "IA ou campanha"}{pelo}
          </p>
        )}
        {!m.from_me && pelo && <p className="mt-0.5 text-[11px] text-[#667781] dark:text-[#8696a0]">Recebida pelo {nomeNumero}</p>}
        {!conteudo && !legenda && <i className="text-muted-foreground">Mensagem sem texto ({m.message_type || "desconhecida"})</i>}
        <span className="mt-0.5 flex items-center justify-end gap-1 text-[11px] text-[#667781] dark:text-[#8696a0]">
          {format(new Date(m.sent_at), "HH:mm")}
          {m.from_me && (falhou ? <AlertTriangle className="h-3.5 w-3.5 text-red-600" />
            : m.message_status === "read" ? <CheckCheck className="h-3.5 w-3.5 text-[#53bdeb]" />
            : m.message_status === "delivered" ? <CheckCheck className="h-3.5 w-3.5" />
            : <Check className="h-3.5 w-3.5" />)}
        </span>
        {falhou && <p className="text-[11px] text-red-600">Não entregue{m.provider_error_message ? `: ${motivoLegivel(m.provider_error_message)}` : ""}</p>}
      </div>
    </div>
  );
}

function EscolherModelo({ modelos, nome, enviando, aberto, onAberto: setAberto, sugerido, onEnviar, rotulo }: {
  modelos: ModeloConversa[]; nome: string; enviando: boolean; aberto: boolean; onAberto: (v: boolean) => void; rotulo?: string;
  sugerido: { template_id: string; motivo: string | null; valores?: Record<string, string> } | null;
  onEnviar: (m: ModeloConversa, valores: Record<string, string>) => void;
}) {
  const [escolhido, setEscolhido] = useState<ModeloConversa | null>(null);
  const [valores, setValores] = useState<Record<string, string>>({});
  const posicoes = Object.keys(escolhido?.variables || {}).sort((a, b) => Number(a) - Number(b));
  const primeiroNome = nome.replace(/^(dr\.?|dra\.?)\s+/i, "").split(/\s+/)[0] || "";

  const escolher = (m: ModeloConversa, daIa?: Record<string, string>) => {
    setEscolhido(m);
    const pos = Object.keys(m.variables || {}).sort((a, b) => Number(a) - Number(b));
    setValores(Object.fromEntries(pos.map((p, i) => [p, daIa?.[p] || (i === 0 ? primeiroNome : "")])));
  };
  // Modelo sugerido pela IA chega já escolhido e com os campos que ela preencheu (01/12); a pessoa pode trocar.
  useEffect(() => {
    const m = sugerido && modelos.find((x) => x.template_id === sugerido.template_id);
    if (m) escolher(m, sugerido?.valores);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sugerido?.template_id, sugerido?.valores, modelos]);
  const previa = escolhido ? escolhido.body.replace(/\{\{(\d+)\}\}/g, (_x, p) => valores[p] || `{{${p}}}`) : "";
  const completo = posicoes.every((p) => (valores[p] || "").trim());

  return (
    <Popover open={aberto} onOpenChange={setAberto}>
      <PopoverTrigger asChild>
        <Button size="sm" variant={rotulo ? "outline" : "default"} className={rotulo ? "h-10 shrink-0" : undefined} disabled={modelos.length === 0} title={modelos.length === 0 ? "Este número não tem modelo aprovado" : undefined}>
          {rotulo || "Enviar modelo"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[380px] space-y-3">
        <p className="text-sm font-medium">Modelos aprovados deste número</p>
        {sugerido && escolhido?.template_id === sugerido.template_id && (
          <p className="flex gap-1.5 rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">
            <Sparkles className="mt-0.5 h-3 w-3 shrink-0" />
            <span>Sugerido pela IA{sugerido.motivo ? `: ${sugerido.motivo}` : "."} Confira os campos antes de enviar.</span>
          </p>
        )}
        <div className="max-h-40 space-y-1 overflow-y-auto">
          {modelos.map((m) => (
            <button key={m.template_id} type="button" onClick={() => escolher(m)}
              className={cn("w-full rounded-md border px-2 py-1.5 text-left text-xs hover:bg-muted/60", escolhido?.template_id === m.template_id && "border-primary bg-primary/5")}>
              <span className="block truncate font-medium">{nomeModelo(m.friendly_name)}</span>
              <span className="block truncate text-muted-foreground">{trechoModelo(m.body)}</span>
            </button>
          ))}
        </div>
        {escolhido && (
          <>
            {posicoes.map((p) => (valores[p] || "").length > 50 ? (
              // Modelo de retomada (01/12): a resposta inteira da IA vai num campo; a Meta não aceita quebra de linha nele.
              <Textarea key={p} value={valores[p] || ""} rows={5} maxLength={700}
                onChange={(e) => setValores({ ...valores, [p]: e.target.value.replace(/\s*\n\s*/g, " ") })}
                className="min-h-24 resize-none text-sm" />
            ) : (
              <Input key={p} value={valores[p] || ""} onChange={(e) => setValores({ ...valores, [p]: e.target.value })}
                placeholder={`Campo ${p} (ex.: ${escolhido.variables?.[p] || "texto"})`} className="h-8 text-sm" />
            ))}
            <p className="whitespace-pre-wrap rounded-md bg-[#d9fdd3] p-2 text-xs text-[#111b21]">{previa}</p>
            <Button className="w-full" disabled={!completo || enviando} onClick={() => { onEnviar(escolhido, valores); setAberto(false); }}>
              {enviando ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />} Enviar
            </Button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function BotaoSugerir({ liberado, carregando, onClick, rotulo, motivoBloqueio, compacto }: {
  liberado: boolean; carregando: boolean; onClick: () => void; rotulo: string; motivoBloqueio?: string; compacto?: boolean;
}) {
  // Compacto (na linha da caixa de texto): abaixo de 1280 px o painel da conversa fica com ~450 px e o rótulo
  // espremia a caixa; vira só o ícone, como os botões do WhatsApp, com o nome no title e no aria-label.
  const texto = carregando ? "Lendo a conversa…" : rotulo;
  const botao = (
    <Button type="button" variant="outline" className={cn("h-10 shrink-0 bg-background", compacto && "w-10 px-0 xl:w-auto xl:px-4")}
      disabled={!liberado || carregando} onClick={onClick} aria-label={texto} title={compacto ? texto : undefined}>
      {carregando ? <Loader2 className={cn("h-4 w-4 animate-spin", compacto ? "xl:mr-1.5" : "mr-1.5")} />
        : <Sparkles className={cn("h-4 w-4", compacto ? "xl:mr-1.5" : "mr-1.5")} />}
      <span className={cn(compacto && "hidden xl:inline")}>{texto}</span>
    </Button>
  );
  if (liberado || carregando) return botao;
  // Botão desabilitado não recebe hover: o span leva o tooltip no lugar dele.
  return (
    <Tooltip>
      <TooltipTrigger asChild><span tabIndex={0} className="shrink-0">{botao}</span></TooltipTrigger>
      <TooltipContent>{motivoBloqueio || "Liberado só para prospecção até o ok de LGPD"}</TooltipContent>
    </Tooltip>
  );
}

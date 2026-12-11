import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { differenceInCalendarDays, format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { BellRing, Check, Lock, MessageSquare, Plus, Repeat, RotateCcw, Trash2, UserRound } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { parseLocalDate } from "@/lib/dateUtils";
import { CHAVE_TAREFAS_PESSOAIS, REPETE, explicarAviso, hojeLocal, nomeCurto, useCriarTarefaPessoal, useEquipeAtiva, type Repete } from "@/hooks/useTarefaPessoal";

// Tarefas pessoais na Home (Ramone, 02/12/2026: "às vezes vou colocar 'Desligar fulano'; isso não pode aparecer
// para outros"). Demanda com escopo 'pessoal': só quem criou vê e mexe, nem o admin (RLS em
// 20261203120000_tarefas_pessoais.sql e 20261203180000_tarefa_pessoal_so_dono.sql). A mesma tarefa nasce pelo
// Claude (domínio "tarefas" do agente) e aparece aqui. Fica fora do "Hoje para você" para não repetir.

// Repetição (Ramone, 04/12/2026: "tarefa recorrente me lembrar todos dias"): usa a recorrência das Demandas
// (worklist_tarefa_recorrencias, escopo 'pessoal', só o dono vê). A edge gerar-tarefas-recorrentes cria uma tarefa
// por dia para os próximos 30 dias; aqui aparece só a de hoje (ou a próxima), e a dos dias que passaram some.
// Marcar outra pessoa (Ramone, 08/12/2026: "às vezes é uma coisa que não é minha, é perguntar para a pessoa; se eu já
// marco, a pessoa já sabe que tem que me responder no Sigma"): a tarefa continua pessoal (ninguém mais vê), mas com
// responsavel_id da pessoa marcada. As duas veem na própria lista, conversam pelos comentários e o sino avisa
// (gatilhos em 20261208190000_tarefas_pessoais_v2.sql).
type Pessoal = {
  id: string; titulo: string; descricao: string | null; data_limite: string | null; data_limite_hora: string | null;
  created_at: string; recorrencia_id: string | null; created_by: string; responsavel_id: string | null;
};
type Comentario = { id: string; user_id: string; conteudo: string; created_at: string };
type Recorrencia = { id: string; frequencia: string; dias_semana: number[] | null };

const DIAS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

function rotuloRepete(r: Recorrencia | undefined): string {
  if (!r) return "Repete";
  if (r.frequencia === "diaria") return "Todo dia";
  const dias = [...(r.dias_semana ?? [])].sort();
  if (r.frequencia === "semanal" && dias.join(",") === "1,2,3,4,5") return "Dias úteis";
  if (r.frequencia === "semanal" && dias.length === 1) return `Toda ${DIAS[dias[0]]}`;
  return "Repete";
}

const VISIVEIS = 8;
const CHAVE = CHAVE_TAREFAS_PESSOAIS;

// Marcar com @ no texto (Raul, 09/12/2026: "colocar @ a pessoa no texto e isso seja suficiente para marcar"). Busca
// pelo começo de cada palavra do nome, sem acento: "@ana" acha "Ana Paula", não "Mariana". Até duas palavras depois
// do @, para separar "@Ana P" de "@Ana R".
const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const RE_ARROBA_NO_CURSOR = /(?:^|\s)@([^\s@]*(?: [^\s@]*)?)$/u;
type Membro = { id: string; nome_completo: string | null };
function quemBate(equipe: Membro[], termo: string, euId?: string): Membro[] {
  const termos = semAcento(termo).trim().split(/\s+/).filter(Boolean);
  return equipe.filter((p) => {
    if (!p.nome_completo || p.id === euId) return false;
    if (!termos.length) return true;
    const palavras = semAcento(p.nome_completo).split(/\s+/);
    return termos.every((x) => palavras.some((w) => w.startsWith(x)));
  });
}
const tirarMencao = (texto: string, nome: string) =>
  texto.replace(new RegExp(`@${nome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "giu"), " ").replace(/\s+/g, " ").trim();

// O campo de data do navegador dispara onChange a cada dígito do ano: digitar "2026" passa por 0002, 0020, 0202.
// Salvar no meio grava o ano 0006 e a tarefa aparece "Há 43829 dias" (caso da Ramone, 09/12). Só aceita ano de 4 dígitos >= 2000.
const dataCompleta = (v: string) => Number(v.slice(0, 4)) >= 2000;

function prazo(t: Pessoal): { texto: string; atrasada: boolean } {
  if (!t.data_limite) return { texto: "Sem data", atrasada: false };
  const d = parseLocalDate(t.data_limite) ?? new Date(t.data_limite);
  const dias = differenceInCalendarDays(d, new Date());
  const hora = t.data_limite_hora ? ` às ${t.data_limite_hora.slice(0, 5)}` : "";
  if (dias < 0) return { texto: dias === -1 ? "Desde ontem" : `Há ${-dias} dias`, atrasada: true };
  if (dias === 0) return { texto: `Hoje${hora}`, atrasada: false };
  if (dias === 1) return { texto: `Amanhã${hora}`, atrasada: false };
  const dia = format(d, "EEE, dd/MM", { locale: ptBR });
  return { texto: dia.charAt(0).toUpperCase() + dia.slice(1) + hora, atrasada: false };
}

export function MinhasTarefasPessoais() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [titulo, setTitulo] = useState("");
  const [data, setData] = useState("");
  const [hora, setHora] = useState("");
  const [repete, setRepete] = useState<Repete>("nao");
  const [editando, setEditando] = useState<string | null>(null);
  const [rascunho, setRascunho] = useState("");
  const [todas, setTodas] = useState(false);
  const [verConcluidas, setVerConcluidas] = useState(false);
  const [para, setPara] = useState<string>("eu");
  const [ate, setAte] = useState("");
  const [aberta, setAberta] = useState<string | null>(null);
  const [sugestao, setSugestao] = useState<{ termo: string; ate: number } | null>(null);
  const [sugIdx, setSugIdx] = useState(0);
  const [paraPorArroba, setParaPorArroba] = useState(false);
  const campoTitulo = useRef<HTMLInputElement>(null);
  const [params] = useSearchParams();
  // Link do sino ("/?tarefa=<id>") abre a tarefa já expandida.
  useEffect(() => { const id = params.get("tarefa"); if (id) setAberta(id); }, [params]);
  const [permissao, setPermissao] = useState<NotificationPermission | "indisponivel">(
    typeof Notification === "undefined" ? "indisponivel" : Notification.permission);

  const { data: tarefas = [], isLoading, isError } = useQuery({
    queryKey: [...CHAVE, user?.id],
    enabled: !!user?.id,
    queryFn: async () => {
      const { data, error } = await supabase.from("worklist_tarefas")
        .select("id, titulo, descricao, data_limite, data_limite_hora, created_at, recorrencia_id, created_by, responsavel_id")
        .eq("modulo", "demandas").eq("escopo", "pessoal").or(`created_by.eq.${user!.id},responsavel_id.eq.${user!.id}`)
        .neq("status", "concluida").is("deleted_at", null)
        .order("data_limite", { ascending: true, nullsFirst: false }).order("created_at", { ascending: false });
      if (error) throw error;
      // Da tarefa que se repete, só a de hoje ou a próxima; as dos dias que passaram saem da lista.
      const hoje = hojeLocal();
      const vistas = new Set<string>();
      return ((data || []) as Pessoal[])
        .filter((t) => !t.recorrencia_id || (t.data_limite ?? "") >= hoje)
        .filter((t) => {
          if (!t.recorrencia_id) return true;
          if (vistas.has(t.recorrencia_id)) return false;
          vistas.add(t.recorrencia_id);
          return true;
        });
    },
  });

  // Concluídas (Ramone, 08/12/2026: "as concluídas somem? não consigo ver mais?"). Só carrega quando ela abre;
  // as 30 mais recentes bastam para conferir e reabrir sem pesar a Home.
  const { data: concluidas = [], isLoading: carregandoConcluidas } = useQuery({
    queryKey: [...CHAVE, "concluidas", user?.id],
    enabled: !!user?.id && verConcluidas,
    queryFn: async () => {
      const { data, error } = await supabase.from("worklist_tarefas")
        .select("id, titulo, concluida_em")
        .eq("modulo", "demandas").eq("escopo", "pessoal").or(`created_by.eq.${user!.id},responsavel_id.eq.${user!.id}`)
        .eq("status", "concluida").is("deleted_at", null)
        .order("concluida_em", { ascending: false, nullsFirst: false }).order("id").limit(30);
      if (error) throw error;
      return (data ?? []) as { id: string; titulo: string; concluida_em: string | null }[];
    },
  });

  // Equipe ativa para marcar (e nome de quem marcou).
  const { data: equipe = [] } = useEquipeAtiva();
  const nomeDe = useMemo(() => {
    const m = new Map(equipe.map((p) => [p.id, p.nome_completo]));
    return (id: string | null | undefined) => nomeCurto(id ? m.get(id) : null);
  }, [equipe]);

  const recIds = useMemo(() => [...new Set(tarefas.map((t) => t.recorrencia_id).filter(Boolean))] as string[], [tarefas]);
  const { data: recorrencias = {} } = useQuery({
    queryKey: [...CHAVE, "recorrencias", recIds.join(",")],
    enabled: recIds.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.from("worklist_tarefa_recorrencias" as never)
        .select("id, frequencia, dias_semana").in("id" as never, recIds as never);
      if (error) throw error;
      return Object.fromEntries(((data ?? []) as Recorrencia[]).map((r) => [r.id, r])) as Record<string, Recorrencia>;
    },
  });

  const atualizar = () => {
    qc.invalidateQueries({ queryKey: CHAVE });
    qc.invalidateQueries({ queryKey: ["demandas"] });
  };
  const alterar = useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: Record<string, unknown> }) => {
      const { error } = await supabase.from("worklist_tarefas").update({ ...patch, updated_at: new Date().toISOString() } as never).eq("id", id);
      if (error) throw error;
    },
    onSuccess: atualizar,
    onError: (e: Error) => toast.error(e.message || "Não deu para salvar."),
  });
  const criar = useCriarTarefaPessoal();
  const candidatos = useMemo(
    () => (sugestao ? quemBate(equipe, sugestao.termo, user?.id).slice(0, 6) : []),
    [sugestao, equipe, user?.id],
  );

  const digitarTitulo = (valor: string, cursor: number) => {
    setTitulo(valor);
    const m = valor.slice(0, cursor).match(RE_ARROBA_NO_CURSOR);
    setSugestao(m ? { termo: m[1], ate: cursor } : null);
    setSugIdx(0);
    // apagou o @Fulano do texto: desmarca quem tinha vindo pelo @
    if (paraPorArroba && para !== "eu" && !valor.toLowerCase().includes(`@${nomeDe(para).toLowerCase()}`)) {
      setPara("eu"); setParaPorArroba(false);
    }
  };
  const escolherPessoa = (p: Membro) => {
    if (!sugestao) return;
    const antes = titulo.slice(0, sugestao.ate).replace(/@([^\s@]*(?: [^\s@]*)?)$/u, `@${nomeDe(p.id)} `);
    const novo = antes + titulo.slice(sugestao.ate).replace(/^\s+/, "");
    setTitulo(novo); setPara(p.id); setParaPorArroba(true); setSugestao(null);
    requestAnimationFrame(() => { campoTitulo.current?.focus(); campoTitulo.current?.setSelectionRange(antes.length, antes.length); });
  };
  const teclaTitulo = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!sugestao || !candidatos.length) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setSugIdx((i) => (i + 1) % candidatos.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSugIdx((i) => (i - 1 + candidatos.length) % candidatos.length); }
    else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); escolherPessoa(candidatos[sugIdx] ?? candidatos[0]); }
    else if (e.key === "Escape") { e.preventDefault(); setSugestao(null); }
  };

  const anotar = () => {
    let marcado = para !== "eu" ? para : null;
    let texto = titulo;
    if (!marcado) {
      // @ digitado sem escolher na lista: vale se só uma pessoa bate com a palavra
      const m = texto.match(/@([^\s@]+)/u);
      if (m) {
        const ps = quemBate(equipe, m[1], user?.id);
        if (ps.length > 1) { toast.error(`Mais de uma pessoa com "@${m[1]}". Escolha na lista que abre ao digitar o @.`); return; }
        if (ps.length === 1) { marcado = ps[0].id; texto = texto.replace(m[0], " "); }
      }
    }
    if (marcado) texto = tirarMencao(texto, nomeDe(marcado));
    texto = texto.replace(/\s+/g, " ").trim();
    if (texto.length < 2) { toast.error("Escreva o que fazer, além do @ da pessoa."); return; }
    criar.mutate({ titulo: texto, data, hora, repete, ate, para: marcado }, {
      onSuccess: () => {
        const aviso = explicarAviso({ data, hora, repete, ate });
        const quem = marcado ? ` ${nomeDe(marcado)} recebeu o aviso no sino.` : "";
        toast.success(`Anotada.${aviso ? ` ${aviso}` : ""}${quem}`);
        setTitulo(""); setData(""); setHora(""); setRepete("nao"); setAte(""); setPara("eu"); setParaPorArroba(false);
      },
      onError: (e: Error) => toast.error(e.message || "Não deu para anotar a tarefa."),
    });
  };

  const concluir = (t: Pessoal) =>
    alterar.mutate({ id: t.id, patch: { status: "concluida", concluida_em: new Date().toISOString() } }, {
      onSuccess: () => toast.success("Tarefa concluída.", {
        action: { label: "Desfazer", onClick: () => alterar.mutate({ id: t.id, patch: { status: "aberta", concluida_em: null } }) },
      }),
    });
  // Apagar a que se repete apaga a repetição inteira: desliga a regra e tira as tarefas abertas que ela já criou.
  const pararRepeticao = useMutation({
    mutationFn: async ({ recId, ligar, ids }: { recId: string; ligar: boolean; ids?: string[] }) => {
      const { error: eRec } = await supabase.from("worklist_tarefa_recorrencias" as never).update({ ativo: ligar } as never).eq("id" as never, recId as never);
      if (eRec) throw eRec;
      if (ligar) {
        const { error } = await supabase.from("worklist_tarefas").update({ deleted_at: null } as never).in("id", ids ?? []);
        if (error) throw error;
        return [];
      }
      const { data, error } = await supabase.from("worklist_tarefas").update({ deleted_at: new Date().toISOString() } as never)
        .eq("recorrencia_id", recId).neq("status", "concluida").is("deleted_at", null).select("id");
      if (error) throw error;
      return (data ?? []).map((r: { id: string }) => r.id);
    },
    onSuccess: atualizar,
    onError: (e: Error) => toast.error(e.message || "Não deu para parar a repetição."),
  });
  const apagar = (t: Pessoal) => t.recorrencia_id
    ? pararRepeticao.mutate({ recId: t.recorrencia_id, ligar: false }, {
      onSuccess: (ids) => toast.success("Tarefa apagada. Ela não se repete mais.", {
        duration: 10000,
        action: { label: "Desfazer", onClick: () => pararRepeticao.mutate({ recId: t.recorrencia_id!, ligar: true, ids }) },
      }),
    })
    : alterar.mutate({ id: t.id, patch: { deleted_at: new Date().toISOString() } }, {
      onSuccess: () => toast.success("Tarefa apagada.", {
        action: { label: "Desfazer", onClick: () => alterar.mutate({ id: t.id, patch: { deleted_at: null } }) },
      }),
    });
  const salvarTitulo = (t: Pessoal) => {
    const novo = rascunho.replace(/\s+/g, " ").trim();
    setEditando(null);
    if (novo.length >= 2 && novo !== t.titulo) alterar.mutate({ id: t.id, patch: { titulo: novo } });
  };

  const atrasadas = useMemo(() => tarefas.filter((t) => prazo(t).atrasada).length, [tarefas]);
  const lista = todas ? tarefas : tarefas.slice(0, VISIVEIS);
  const podeCriar = titulo.trim().length >= 2 && !criar.isPending;
  // Com data, a hora já vem 09:00 (o aviso do prazo); dá para mudar ou apagar.
  const mudarData = (v: string) => {
    if (v && !dataCompleta(v)) return;
    setData(v); if (!v && repete === "nao") setHora(""); else if (v && !hora) setHora("09:00");
  };

  return (
    <section className="flex min-h-0 flex-col rounded-xl border bg-card">
      <header className="flex items-baseline gap-2 px-5 pb-2 pt-4">
        <h2 className="font-display text-base font-semibold">Minhas tarefas pessoais</h2>
        {!isLoading && tarefas.length > 0 && (
          <span className="text-sm tabular-nums text-muted-foreground">
            {tarefas.length}
            {atrasadas > 0 && <span className="text-amber-700"> · {atrasadas} atrasada{atrasadas === 1 ? "" : "s"}</span>}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
          <Lock className="h-3 w-3" aria-hidden /> Só você e quem você marcar
        </span>
      </header>

      {/* Duas linhas fixas (Ramone, 04/12: o botão caía sozinho na linha de baixo): o que fazer + Anotar em cima;
          quando e se repete embaixo, com a frase do aviso para ela entender o que vai acontecer. */}
      <form
        className="space-y-2 px-5 pb-3"
        onSubmit={(e) => { e.preventDefault(); if (podeCriar) anotar(); }}
      >
        <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Input ref={campoTitulo} value={titulo} maxLength={200}
            onChange={(e) => digitarTitulo(e.target.value, e.target.selectionStart ?? e.target.value.length)}
            onKeyDown={teclaTitulo} onBlur={() => setTimeout(() => setSugestao(null), 120)}
            placeholder="Anotar uma tarefa (@ para marcar alguém)" aria-label="Nova tarefa pessoal"
            role="combobox" aria-expanded={!!sugestao && candidatos.length > 0} aria-controls="tp-arroba"
            aria-autocomplete="list" className="h-9 w-full" />
          {sugestao && candidatos.length > 0 && (
            <ul id="tp-arroba" role="listbox" aria-label="Marcar pessoa"
              className="absolute left-0 top-full z-50 mt-1 w-72 max-w-full overflow-hidden rounded-md border bg-popover py-1 text-popover-foreground shadow-md">
              {candidatos.map((p, i) => (
                <li key={p.id} role="option" aria-selected={i === sugIdx}
                  onMouseDown={(e) => { e.preventDefault(); escolherPessoa(p); }}
                  onMouseEnter={() => setSugIdx(i)}
                  className={cn("flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm", i === sugIdx && "bg-accent text-accent-foreground")}>
                  <UserRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  {/* nome completo: há perfis com o mesmo nome curto (dois "Maikon Lucian") */}
                  <span className="truncate" title={p.nome_completo ?? ""}>
                    {(p.nome_completo ?? "").trim().split(/\s+/).map((x) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase()).join(" ")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <Select value={para} onValueChange={(v) => { setPara(v); setParaPorArroba(false); }}>
          <SelectTrigger className="h-9 w-[170px] shrink-0" aria-label="Para quem">
            <UserRound className="mr-1 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="max-h-72">
            <SelectItem value="eu">Para mim</SelectItem>
            {equipe.filter((p) => p.id !== user?.id && p.nome_completo).map((p) => (
              <SelectItem key={p.id} value={p.id}>{nomeDe(p.id)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="submit" size="sm" className="h-9 shrink-0 gap-1" disabled={!podeCriar}>
          <Plus className="h-4 w-4" /> {criar.isPending ? "Anotando…" : "Anotar"}
        </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        <Input type="date" value={data} onChange={(e) => mudarData(e.target.value)} aria-label="Data (opcional)"
          title={repete !== "nao" ? "Começa neste dia (vazio = hoje)" : undefined}
          className="h-9 w-[150px] shrink-0" />
        <Input type="time" value={hora} onChange={(e) => setHora(e.target.value)} disabled={!data && repete === "nao"}
          aria-label="Hora do aviso" title={data || repete !== "nao" ? "O Sigma avisa 15 minutos antes desta hora" : "Escolha a data para pôr hora"}
          className="h-9 w-[110px] shrink-0" />
        <Select value={repete} onValueChange={(v) => { setRepete(v as Repete); if (v !== "nao" && !hora) setHora("09:00"); if (v === "nao") { setAte(""); if (!data) setHora(""); } }}>
          <SelectTrigger className="h-9 w-[140px] shrink-0" aria-label="Repetir">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(REPETE) as Repete[]).map((k) => <SelectItem key={k} value={k}>{REPETE[k]}</SelectItem>)}
          </SelectContent>
        </Select>
        {repete !== "nao" && (
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            até
            <Input type="date" value={ate} min={data || hojeLocal()} onChange={(e) => setAte(e.target.value)}
              aria-label="Repetir até (opcional)" title="Último dia (vazio = sem fim)" className="h-9 w-[150px]" />
          </label>
        )}
        {explicarAviso({ data, hora, repete, ate }) && (
          <span className="text-xs text-muted-foreground">{explicarAviso({ data, hora, repete, ate })}</span>
        )}
        </div>
      </form>

      {isLoading && (
        <div className="space-y-2 px-5 pb-5">
          {[0, 1].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
        </div>
      )}
      {isError && <p className="px-5 pb-5 text-sm text-destructive">Não deu para carregar suas tarefas pessoais. Recarregue a página.</p>}
      {!isLoading && !isError && tarefas.length === 0 && (
        <p className="px-5 pb-5 text-sm text-muted-foreground">
          Nada anotado. Só você e quem você marcar veem, nem o administrador. Pelo Claude também dá: "cria uma tarefa para mim amanhã".
        </p>
      )}

      {lista.length > 0 && (
        <ul className="divide-y border-t">
          {lista.map((t) => {
            const p = prazo(t);
            const minha = t.created_by === user?.id;
            const compartilhada = !!t.responsavel_id && t.responsavel_id !== t.created_by;
            const expandida = aberta === t.id;
            return (
              <li key={t.id}>
              <div className="group flex items-center gap-3 px-5 py-2">
                <button type="button" onClick={() => concluir(t)} aria-label={`Concluir ${t.titulo}`} title="Concluir"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-muted-foreground/40 text-transparent hover:border-primary hover:text-primary">
                  <Check className="h-3.5 w-3.5" />
                </button>
                {editando === t.id ? (
                  <Input autoFocus value={rascunho} maxLength={200} onChange={(e) => setRascunho(e.target.value)}
                    onBlur={() => salvarTitulo(t)}
                    onKeyDown={(e) => { if (e.key === "Enter") salvarTitulo(t); if (e.key === "Escape") setEditando(null); }}
                    className="h-8 min-w-0 flex-1" aria-label="Editar tarefa" />
                ) : (
                  <button type="button" title={minha ? "Clique para editar" : t.titulo}
                    onClick={() => { if (minha) { setEditando(t.id); setRascunho(t.titulo); } else setAberta(expandida ? null : t.id); }}
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium hover:underline">
                    {t.titulo}
                  </button>
                )}
                {/* Trocar a pessoa depois de criada (Ramone, 11/12/2026: a tarefa que nasceu na pauta "depois não
                    consigo editar para alocar"). Repetição fica de fora: trocar uma cópia não muda os outros dias. */}
                {minha && !t.recorrencia_id ? (
                  <Select value={compartilhada ? t.responsavel_id! : "eu"}
                    onValueChange={(v) => {
                      const novo = v === "eu" ? user!.id : v;
                      if (novo === t.responsavel_id) return;
                      alterar.mutate({ id: t.id, patch: { responsavel_id: novo } }, {
                        onSuccess: () => toast.success(v === "eu" ? "A tarefa voltou para você." : `Tarefa passada para ${nomeDe(v)}. O Sigma avisou.`),
                      });
                    }}>
                    <SelectTrigger aria-label={`Para quem é ${t.titulo}`} title="Para quem é a tarefa"
                      className={cn("h-7 w-auto max-w-[170px] shrink-0 gap-1 border-0 px-2 text-xs shadow-none [&>svg:last-child]:hidden",
                        compartilhada ? "rounded-full bg-muted text-muted-foreground" : "text-muted-foreground/60 hover:text-foreground")}>
                      <UserRound className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span className="truncate">{compartilhada ? `Para ${nomeDe(t.responsavel_id)}` : "Para mim"}</span>
                    </SelectTrigger>
                    <SelectContent className="max-h-72">
                      <SelectItem value="eu">Para mim</SelectItem>
                      {equipe.filter((p) => p.id !== user?.id && p.nome_completo).map((p) => (
                        <SelectItem key={p.id} value={p.id}>{nomeDe(p.id)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : compartilhada && (
                  <span className="max-w-[150px] shrink-0 truncate rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                    title={minha ? "Você marcou esta pessoa" : "Quem marcou você"}>
                    {minha ? `Para ${nomeDe(t.responsavel_id)}` : `De ${nomeDe(t.created_by)}`}
                  </span>
                )}
                {t.recorrencia_id && (
                  <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title="Esta tarefa se repete">
                    <Repeat className="h-3 w-3" aria-hidden /> {rotuloRepete(recorrencias[t.recorrencia_id])}
                  </span>
                )}
                <label className={cn("relative shrink-0 cursor-pointer text-xs tabular-nums", p.atrasada ? "font-medium text-amber-700" : "text-muted-foreground")}
                  title="Mudar a data">
                  {p.texto}
                  <input type="date" value={t.data_limite ?? ""} aria-label={`Data de ${t.titulo}`} disabled={!minha}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v && !dataCompleta(v)) return;
                      alterar.mutate({ id: t.id, patch: v ? { data_limite: v } : { data_limite: null, data_limite_hora: null } });
                    }}
                    className="absolute inset-0 cursor-pointer opacity-0" />
                </label>
                <button type="button" onClick={() => setAberta(expandida ? null : t.id)} aria-expanded={expandida}
                  aria-label={`Observações e conversa de ${t.titulo}`} title={compartilhada ? "Observações e conversa" : "Observações"}
                  className={cn("relative shrink-0 rounded p-1 hover:text-foreground", expandida ? "text-primary" : "text-muted-foreground/60")}>
                  <MessageSquare className="h-4 w-4" />
                  {t.descricao && <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />}
                </button>
                {minha ? (
                  <button type="button" onClick={() => apagar(t)} aria-label={`Apagar ${t.titulo}`} title="Apagar"
                    className="shrink-0 rounded p-1 text-muted-foreground/60 hover:text-destructive">
                    <Trash2 className="h-4 w-4" />
                  </button>
                ) : <span className="w-6 shrink-0" aria-hidden />}
              </div>
              {expandida && <DetalheTarefa tarefa={t} compartilhada={compartilhada} nomeDe={nomeDe} onSalvo={atualizar} />}
              </li>
            );
          })}
        </ul>
      )}
      {verConcluidas && (
        <div className="border-t bg-muted/30">
          <p className="px-5 pb-1 pt-2.5 text-xs font-medium text-muted-foreground">Concluídas</p>
          {carregandoConcluidas && <div className="px-5 pb-3"><Skeleton className="h-8 w-full" /></div>}
          {!carregandoConcluidas && concluidas.length === 0 && (
            <p className="px-5 pb-3 text-sm text-muted-foreground">Nenhuma tarefa concluída ainda.</p>
          )}
          {concluidas.length > 0 && (
            <ul className="pb-1">
              {concluidas.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-5 py-1.5">
                  <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground line-through" title={t.titulo}>{t.titulo}</span>
                  {t.concluida_em && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {format(new Date(t.concluida_em), "dd/MM")}
                    </span>
                  )}
                  <Button type="button" variant="ghost" size="sm" className="h-7 shrink-0 gap-1 px-2 text-xs"
                    disabled={alterar.isPending}
                    onClick={() => alterar.mutate({ id: t.id, patch: { status: "aberta", concluida_em: null } }, {
                      onSuccess: () => toast.success("Tarefa reaberta. Ela voltou para a lista."),
                    })}>
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden /> Reabrir
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="flex items-center gap-4 border-t px-5 py-2.5">
        {tarefas.length > VISIVEIS && (
          <button type="button" onClick={() => setTodas(!todas)}
            className="text-sm font-medium text-primary hover:underline">
            {todas ? "Mostrar menos" : `Ver as ${tarefas.length}`}
          </button>
        )}
        {permissao === "default" && (
          <button type="button" className="flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            title="O navegador avisa na hora da tarefa, mesmo com o Sigma em outra aba"
            onClick={() => Notification.requestPermission().then((r) => {
              setPermissao(r);
              if (r === "granted") toast.success("Pronto. O navegador vai avisar na hora das tarefas.");
            })}>
            <BellRing className="h-3.5 w-3.5" aria-hidden /> Ativar aviso no navegador
          </button>
        )}
        <button type="button" onClick={() => setVerConcluidas(!verConcluidas)} aria-expanded={verConcluidas}
          className="ml-auto text-sm text-muted-foreground hover:text-foreground hover:underline">
          {verConcluidas ? "Esconder concluídas" : "Ver concluídas"}
        </button>
      </div>
    </section>
  );
}

/** Observações (descricao) e, na tarefa compartilhada, a conversa entre quem marcou e quem foi marcado. */
function DetalheTarefa({ tarefa, compartilhada, nomeDe, onSalvo }: {
  tarefa: Pessoal; compartilhada: boolean; nomeDe: (id: string | null | undefined) => string; onSalvo: () => void;
}) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [obs, setObs] = useState(tarefa.descricao ?? "");
  const [resposta, setResposta] = useState("");
  useEffect(() => { setObs(tarefa.descricao ?? ""); }, [tarefa.descricao]);

  const salvarObs = useMutation({
    mutationFn: async () => {
      const novo = obs.trim() || null;
      if (novo === (tarefa.descricao ?? null)) return false;
      const { error } = await supabase.from("worklist_tarefas")
        .update({ descricao: novo, updated_at: new Date().toISOString() } as never).eq("id", tarefa.id);
      if (error) throw error;
      return true;
    },
    onSuccess: (mudou) => { if (mudou) { toast.success("Observação salva."); onSalvo(); } },
    onError: (e: Error) => toast.error(e.message || "Não deu para salvar a observação."),
  });

  const chave = ["tarefa-pessoal-conversa", tarefa.id];
  const { data: conversa = [], isLoading } = useQuery({
    queryKey: chave,
    enabled: compartilhada,
    refetchInterval: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase.from("worklist_tarefa_comentarios")
        .select("id, user_id, conteudo, created_at").eq("tarefa_id", tarefa.id)
        .order("created_at", { ascending: true }).order("id");
      if (error) throw error;
      return (data ?? []) as Comentario[];
    },
  });
  const responder = useMutation({
    mutationFn: async () => {
      const texto = resposta.trim();
      if (!texto) return;
      const { error } = await supabase.from("worklist_tarefa_comentarios")
        .insert({ tarefa_id: tarefa.id, user_id: user!.id, conteudo: texto } as never);
      if (error) throw error;
    },
    onSuccess: () => {
      const outro = tarefa.created_by === user?.id ? tarefa.responsavel_id : tarefa.created_by;
      toast.success(`Enviado. ${nomeDe(outro)} recebe o aviso no sino.`);
      setResposta("");
      qc.invalidateQueries({ queryKey: chave });
    },
    onError: (e: Error) => toast.error(e.message || "Não deu para enviar."),
  });

  return (
    <div className="space-y-3 border-t bg-muted/30 px-5 py-3 pl-[52px]">
      <div className="space-y-1">
        <label htmlFor={`obs-${tarefa.id}`} className="text-xs font-medium text-muted-foreground">Observações</label>
        <Textarea id={`obs-${tarefa.id}`} rows={2} value={obs} maxLength={2000} onChange={(e) => setObs(e.target.value)}
          onBlur={() => salvarObs.mutate()} placeholder="Detalhes, contexto, o que precisa ser feito"
          className="min-h-[60px] resize-y bg-background text-sm" />
      </div>
      {compartilhada && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">Conversa</p>
          {isLoading && <Skeleton className="h-8 w-full" />}
          {!isLoading && conversa.length === 0 && (
            <p className="text-sm text-muted-foreground">Nenhuma resposta ainda.</p>
          )}
          {conversa.length > 0 && (
            <ul className="space-y-1.5">
              {conversa.map((c) => (
                <li key={c.id} className="text-sm">
                  <span className="font-medium">{c.user_id === user?.id ? "Você" : nomeDe(c.user_id)}</span>
                  <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{format(new Date(c.created_at), "dd/MM HH:mm")}</span>
                  <p className="whitespace-pre-wrap break-words text-foreground/90">{c.conteudo}</p>
                </li>
              ))}
            </ul>
          )}
          <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); responder.mutate(); }}>
            <Input value={resposta} onChange={(e) => setResposta(e.target.value)} maxLength={1000}
              placeholder="Responder" aria-label="Responder na tarefa" className="h-9 min-w-0 flex-1 bg-background" />
            <Button type="submit" size="sm" className="h-9 shrink-0" disabled={!resposta.trim() || responder.isPending}>
              {responder.isPending ? "Enviando…" : "Enviar"}
            </Button>
          </form>
        </div>
      )}
    </div>
  );
}

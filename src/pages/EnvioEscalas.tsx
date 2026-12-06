// Envio de escalas (Projeto Ramone 2 · Parte B, 06/12/2026): a escala do mês seguinte, do Dr. Escala, sai por e-mail no
// dia escolhido (o pedido era "todo dia 20, com 'posso enviar?'").
// Pergunta da tela: "a escala do mês que vem já pode sair, e para quem vai?". Quem usa: sócios e equipe de escalas.
// Decisão principal: aprovar (ou descartar) o envio que está esperando. Secundária: configurar hospital, pessoas,
// mensagem, formato e se pede aprovação.
// Quem monta a imagem/planilha e manda é a edge escala-envio (cron das 8h e os botões desta tela).
import { useMemo, useState } from "react";
import { Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { CalendarClock, Eye, Loader2, MailCheck, MoreHorizontal, Plus, Send } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { AppLayout } from "@/components/layout/AppLayout";
import { usePermissions } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tabelas novas fora dos tipos gerados
const db = supabase as any;

type Destinatario = { nome?: string; email: string };
type Formato = "imagem" | "planilha" | "ambos";
type Envio = {
  id: string; nome: string; local_id: number; setores: string[] | null; destinatarios: Destinatario[];
  assunto: string; mensagem: string; formato: Formato; precisa_aprovacao: boolean; aprovador_id: string | null;
  dia_envio: number; ativo: boolean;
};
type Execucao = {
  id: string; envio_id: string; mes: string; status: "aguardando_aprovacao" | "enviando" | "enviado" | "erro" | "descartado";
  plantoes: number | null; furos: number | null; enviado_em: string | null; erro: string | null;
};
type Opcoes = {
  locais: { id: number; nome: string }[];
  setores: { local_id: number; nome: string }[];
  aprovadores: { id: string; nome_completo: string | null; email: string | null }[];
};
type Previa = { mes: string; mes_nome: string; hospital: string; plantoes: number; furos: number; setores: string[]; imagens: string[] };

const FORMATOS: Record<Formato, string> = { imagem: "Imagem", planilha: "Planilha (Excel)", ambos: "Imagem e planilha" };
const MENSAGEM_PADRAO = "Olá,\n\nSegue a escala de {mes} do {hospital}.\n\nQualquer dúvida, é só responder este e-mail.\n\nAtenciosamente,\nEquipe GSS Saúde";
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

async function chamar<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("escala-envio", { body });
  if (error) {
    // A edge devolve { erro } com status 4xx/5xx: mostra o motivo, não "non-2xx".
    let msg = error.message;
    try { msg = (await (error as { context?: Response }).context?.json())?.erro ?? msg; } catch { /* mantém */ }
    throw new Error(msg);
  }
  if (data?.erro) throw new Error(data.erro);
  return data as T;
}

const nomeMes = (mes: string) => format(new Date(`${mes.slice(0, 7)}-15T12:00:00`), "MMMM 'de' yyyy", { locale: ptBR });

/** "Ana <ana@x.com>", "ana@x.com", um por linha ou separados por vírgula/ponto e vírgula. */
function lerDestinatarios(texto: string): { ok: Destinatario[]; invalidos: string[] } {
  const ok: Destinatario[] = [], invalidos: string[] = [];
  const vistos = new Set<string>();
  for (const pedaco of texto.split(/[\n;,]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = pedaco.match(/^(.*?)<([^>]+)>$/);
    const email = (m ? m[2] : pedaco).trim().toLowerCase();
    const nome = m ? m[1].trim().replace(/^"|"$/g, "") : undefined;
    if (!EMAIL.test(email)) { invalidos.push(pedaco); continue; }
    if (vistos.has(email)) continue;
    vistos.add(email);
    ok.push(nome ? { nome, email } : { email });
  }
  return { ok, invalidos };
}
const textoDestinatarios = (ds: Destinatario[]) => ds.map((d) => (d.nome ? `${d.nome} <${d.email}>` : d.email)).join("\n");

function StatusMes({ ex }: { ex?: Execucao }) {
  if (!ex) return <span className="text-xs text-muted-foreground">Ainda não enviou</span>;
  const mes = nomeMes(ex.mes);
  if (ex.status === "enviado") {
    return <Badge variant="outline" className="border-emerald-300 text-emerald-700">{mes}: enviada</Badge>;
  }
  if (ex.status === "aguardando_aprovacao") return <Badge variant="outline" className="border-amber-300 text-amber-800">{mes}: esperando aprovação</Badge>;
  if (ex.status === "enviando") return <Badge variant="outline" className="gap-1"><Loader2 className="h-3 w-3 animate-spin" />Enviando</Badge>;
  if (ex.status === "erro") return <Badge variant="outline" className="border-red-300 text-red-700" title={ex.erro ?? undefined}>{mes}: não enviou</Badge>;
  return <Badge variant="outline" className="text-muted-foreground">{mes}: descartada</Badge>;
}

// ---- formulário ------------------------------------------------------------------------------------------

function EnvioDialog({ envio, aberto, fechar, opcoes }: { envio: Envio | null; aberto: boolean; fechar: () => void; opcoes?: Opcoes }) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const [nome, setNome] = useState(envio?.nome ?? "");
  const [local, setLocal] = useState(envio ? String(envio.local_id) : "");
  const [setores, setSetores] = useState<string[]>(envio?.setores ?? []);
  const [para, setPara] = useState(envio ? textoDestinatarios(envio.destinatarios) : "");
  const [assunto, setAssunto] = useState(envio?.assunto ?? "Escala de {mes} — {hospital}");
  const [mensagem, setMensagem] = useState(envio?.mensagem ?? MENSAGEM_PADRAO);
  const [formato, setFormato] = useState<Formato>(envio?.formato ?? "imagem");
  const [dia, setDia] = useState(String(envio?.dia_envio ?? 20));
  const [aprovacao, setAprovacao] = useState(envio?.precisa_aprovacao ?? true);
  const [aprovador, setAprovador] = useState(envio?.aprovador_id ?? user?.id ?? "");

  const dest = useMemo(() => lerDestinatarios(para), [para]);
  const setoresDoLocal = useMemo(
    () => [...new Set((opcoes?.setores ?? []).filter((s) => String(s.local_id) === local).map((s) => s.nome))],
    [opcoes, local],
  );
  const nomeHospital = opcoes?.locais.find((l) => String(l.id) === local)?.nome;

  const salvar = useMutation({
    mutationFn: async () => {
      const linha = {
        nome: nome.trim(), local_id: Number(local), setores: setores.length ? setores : null, destinatarios: dest.ok,
        assunto: assunto.trim(), mensagem: mensagem.trim(), formato, dia_envio: Number(dia), precisa_aprovacao: aprovacao,
        aprovador_id: aprovacao ? (aprovador || null) : null,
      };
      const { error } = envio
        ? await db.from("escala_envios").update(linha).eq("id", envio.id)
        : await db.from("escala_envios").insert(linha);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["escala-envio"] });
      toast.success(envio ? "Envio atualizado." : `Envio criado. A escala sai todo dia ${dia}${aprovacao ? ", depois da aprovação" : ""}.`);
      fechar();
    },
    onError: (e: Error) => toast.error(`Não salvou: ${e.message}`),
  });

  const falta = !nome.trim() ? "Dê um nome ao envio."
    : !local ? "Escolha o hospital."
    : !dest.ok.length ? "Coloque ao menos um e-mail."
    : dest.invalidos.length ? "Corrija os e-mails marcados."
    : !assunto.trim() || !mensagem.trim() ? "Preencha o assunto e a mensagem."
    : aprovacao && !aprovador ? "Escolha quem aprova."
    : null;

  return (
    <Dialog open={aberto} onOpenChange={(v) => !v && fechar()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{envio ? "Editar envio" : "Novo envio de escala"}</DialogTitle>
          <DialogDescription>A escala do mês seguinte sai do Dr. Escala e vai por e-mail no dia escolhido.</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ee-nome">Nome do envio</Label>
              <Input id="ee-nome" value={nome} onChange={(e) => setNome(e.target.value)} placeholder="Ex.: CEPON — coordenação" />
            </div>
            <div className="space-y-1.5">
              <Label>Hospital (Dr. Escala)</Label>
              <SearchableSelect
                options={(opcoes?.locais ?? []).map((l) => ({ value: String(l.id), label: l.nome }))}
                value={local}
                onChange={(v) => { setLocal(v); setSetores([]); if (!nome.trim() && v) setNome(opcoes?.locais.find((l) => String(l.id) === v)?.nome ?? ""); }}
                placeholder={opcoes ? "Escolher hospital" : "Carregando…"}
                searchPlaceholder="Buscar hospital…"
                clearable={false}
              />
            </div>
          </div>

          {local && setoresDoLocal.length > 1 && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Setores <span className="font-normal text-muted-foreground">({setores.length ? `${setores.length} escolhidos` : "todos"})</span></legend>
              <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
                {setoresDoLocal.map((s) => (
                  <label key={s} className="flex min-w-0 items-center gap-2 text-sm">
                    <Checkbox checked={setores.includes(s)} onCheckedChange={(v) => setSetores((a) => (v ? [...a, s] : a.filter((x) => x !== s)))} />
                    <span className="truncate" title={s}>{s}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="ee-para">Para quem vai</Label>
            <Textarea id="ee-para" rows={3} value={para} onChange={(e) => setPara(e.target.value)}
              placeholder={"Um por linha: Ana Souza <ana@hospital.com.br>\nou só o e-mail"} />
            <p className={`text-xs ${dest.invalidos.length ? "text-red-700" : "text-muted-foreground"}`}>
              {dest.invalidos.length
                ? `E-mail inválido: ${dest.invalidos.slice(0, 3).join(", ")}`
                : `${dest.ok.length} ${dest.ok.length === 1 ? "pessoa" : "pessoas"}`}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ee-assunto">Assunto</Label>
            <Input id="ee-assunto" value={assunto} onChange={(e) => setAssunto(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ee-msg">Mensagem</Label>
            <Textarea id="ee-msg" rows={7} value={mensagem} onChange={(e) => setMensagem(e.target.value)} />
            <p className="text-xs text-muted-foreground">{"{mes}"} e {"{hospital}"} viram o mês e o nome do hospital{nomeHospital ? ` (${nomeHospital})` : ""}.</p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Vai como</Label>
              <Select value={formato} onValueChange={(v) => setFormato(v as Formato)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{(Object.keys(FORMATOS) as Formato[]).map((f) => <SelectItem key={f} value={f}>{FORMATOS[f]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Dia do envio</Label>
              <Select value={dia} onValueChange={setDia}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{Array.from({ length: 28 }, (_, i) => String(i + 1)).map((d) => <SelectItem key={d} value={d}>Todo dia {d}, às 8h</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-3 rounded-md border p-3">
            <label className="flex items-center justify-between gap-3 text-sm font-medium">
              Pedir aprovação antes de enviar
              <Switch checked={aprovacao} onCheckedChange={setAprovacao} />
            </label>
            {aprovacao ? (
              <div className="space-y-1.5">
                <Label>Quem aprova (recebe o aviso no sino)</Label>
                <SearchableSelect
                  options={(opcoes?.aprovadores ?? []).map((a) => ({ value: a.id, label: a.nome_completo || a.email || a.id }))}
                  value={aprovador} onChange={setAprovador} placeholder="Escolher pessoa" clearable={false}
                />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">Sai sozinho no dia, sem ninguém conferir.</p>
            )}
          </div>
        </div>

        <DialogFooter className="items-center gap-2 sm:justify-between">
          <span className="text-xs text-muted-foreground">{falta ?? ""}</span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={fechar}>Cancelar</Button>
            <Button disabled={!!falta || salvar.isPending} onClick={() => salvar.mutate()}>
              {salvar.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}{envio ? "Salvar" : "Criar envio"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---- prévia e aprovação -------------------------------------------------------------------------------------

function PreviaDialog({ alvo, fechar }: { alvo: { envio: Envio; execucao?: Execucao } | null; fechar: () => void }) {
  const qc = useQueryClient();
  const [descartar, setDescartar] = useState(false);
  const previa = useQuery({
    queryKey: ["escala-envio", "previa", alvo?.envio.id, alvo?.execucao?.id],
    enabled: !!alvo,
    staleTime: 60_000,
    queryFn: () => chamar<Previa>(alvo!.execucao ? { acao: "previa", execucao_id: alvo!.execucao.id } : { acao: "previa", envio_id: alvo!.envio.id }),
  });
  const enviar = useMutation({
    mutationFn: () => chamar<{ ok: boolean; erro?: string; destinatarios?: number }>(
      alvo!.execucao ? { acao: "enviar", execucao_id: alvo!.execucao.id } : { acao: "enviar", envio_id: alvo!.envio.id },
    ),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["escala-envio"] });
      if (r.ok) { toast.success(`Escala enviada para ${r.destinatarios} ${r.destinatarios === 1 ? "pessoa" : "pessoas"}.`); fechar(); }
      else toast.error(`Não enviou: ${r.erro}`);
    },
    onError: (e: Error) => toast.error(`Não enviou: ${e.message}`),
  });
  const descarta = useMutation({
    mutationFn: () => chamar<{ ok: boolean; erro?: string }>({ acao: "descartar", execucao_id: alvo!.execucao!.id }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["escala-envio"] });
      if (r.ok) { toast.success("Descartado: este mês não vai ser enviado."); setDescartar(false); fechar(); } else toast.error(r.erro);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  if (!alvo) return null;
  const p = previa.data;
  const n = alvo.envio.destinatarios.length;
  return (
    <>
      <Dialog open onOpenChange={(v) => !v && fechar()}>
        <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{alvo.envio.nome}</DialogTitle>
            <DialogDescription>
              {p ? `Escala de ${p.mes_nome} · ${p.plantoes} plantões${p.furos ? ` · ${p.furos} sem médico` : ""} · ${FORMATOS[alvo.envio.formato].toLowerCase()}` : "Montando a escala do Dr. Escala…"}
            </DialogDescription>
          </DialogHeader>

          {previa.isLoading && <Skeleton className="h-80 w-full" />}
          {previa.error && <p className="text-sm text-red-700">Não deu para montar a prévia: {(previa.error as Error).message}</p>}
          {p && !p.plantoes && (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              O Dr. Escala ainda não tem plantões de {p.mes_nome} para {p.hospital}. Não dá para enviar ainda.
            </p>
          )}
          {p && p.furos > 0 && (
            <p className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
              {p.furos} {p.furos === 1 ? "plantão está" : "plantões estão"} sem médico e {p.furos === 1 ? "sai" : "saem"} como "SEM MÉDICO" na escala.
            </p>
          )}
          {p && p.imagens.map((img, i) => (
            <img key={i} src={`data:image/png;base64,${img}`} alt={`Escala de ${p.mes_nome}, parte ${i + 1}`} className="w-full rounded-md border" />
          ))}
          {p && p.plantoes > 0 && !p.imagens.length && (
            <p className="text-sm text-muted-foreground">Vai só a planilha, com {p.plantoes} linhas ({p.setores.join(", ")}).</p>
          )}

          <div className="text-sm">
            <span className="font-medium">Para: </span>
            <span className="text-muted-foreground">{alvo.envio.destinatarios.map((d) => d.nome || d.email).join(", ")}</span>
          </div>

          <DialogFooter className="gap-2">
            {alvo.execucao && <Button variant="ghost" className="text-red-700" onClick={() => setDescartar(true)}>Não enviar este mês</Button>}
            <Button disabled={!p?.plantoes || enviar.isPending} onClick={() => enviar.mutate()} className="gap-1.5">
              {enviar.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Enviar para {n} {n === 1 ? "pessoa" : "pessoas"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={descartar} onOpenChange={setDescartar}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Não enviar a escala deste mês?</AlertDialogTitle>
            <AlertDialogDescription>O envio automático deste mês para. Os próximos meses continuam normalmente.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar</AlertDialogCancel>
            <AlertDialogAction onClick={() => descarta.mutate()}>Não enviar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ---- página ---------------------------------------------------------------------------------------------

export default function EnvioEscalas() {
  const { isAdmin, userRoles, isLoadingRoles, hasPermission } = usePermissions();
  const qc = useQueryClient();
  const pode = isAdmin || !!userRoles?.some((r) => r.role === "diretoria") || hasPermission("escalas", "visualizar");
  const [editando, setEditando] = useState<Envio | null | "novo">(null);
  const [previa, setPrevia] = useState<{ envio: Envio; execucao?: Execucao } | null>(null);
  const [excluir, setExcluir] = useState<Envio | null>(null);

  const envios = useQuery({
    queryKey: ["escala-envio", "lista"],
    enabled: pode,
    queryFn: async () => {
      const { data, error } = await db.from("escala_envios").select("*").order("nome").order("id");
      if (error) throw error;
      return (data ?? []) as Envio[];
    },
  });
  const execucoes = useQuery({
    queryKey: ["escala-envio", "execucoes"],
    enabled: pode,
    queryFn: async () => {
      const { data, error } = await db.from("escala_envio_execucoes").select("id, envio_id, mes, status, plantoes, furos, enviado_em, erro")
        .order("mes", { ascending: false }).order("created_at", { ascending: false }).limit(500);
      if (error) throw error;
      return (data ?? []) as Execucao[];
    },
    refetchInterval: (q) => ((q.state.data as Execucao[] | undefined)?.some((e) => e.status === "enviando") ? 5_000 : false),
  });
  const opcoes = useQuery({ queryKey: ["escala-envio", "opcoes"], enabled: pode, staleTime: 10 * 60_000, queryFn: () => chamar<Opcoes>({ acao: "opcoes" }) });

  const ultima = useMemo(() => {
    const m = new Map<string, Execucao>();
    for (const e of execucoes.data ?? []) if (!m.has(e.envio_id)) m.set(e.envio_id, e);
    return m;
  }, [execucoes.data]);
  const esperando = (execucoes.data ?? []).filter((e) => e.status === "aguardando_aprovacao" || e.status === "erro");
  const porId = new Map((envios.data ?? []).map((e) => [e.id, e]));
  const hospital = (id: number) => opcoes.data?.locais.find((l) => l.id === id)?.nome ?? `Hospital ${id}`;

  const atualizar = useMutation({
    mutationFn: async ({ id, campos }: { id: string; campos: Partial<Envio> }) => {
      const { error } = await db.from("escala_envios").update(campos).eq("id", id);
      if (error) throw error;
    },
    onSuccess: (_, v) => {
      qc.invalidateQueries({ queryKey: ["escala-envio"] });
      toast.success(v.campos.ativo === false ? "Envio pausado: não sai mais sozinho." : "Envio ligado de novo.");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const apagar = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await db.from("escala_envios").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["escala-envio"] }); toast.success("Envio excluído."); setExcluir(null); },
    onError: (e: Error) => toast.error(e.message),
  });
  const teste = useMutation({
    mutationFn: (e: Envio) => chamar<{ email: string; plantoes: number }>({ acao: "teste", envio_id: e.id }),
    onMutate: () => toast.loading("Montando a escala e mandando o teste…", { id: "teste-escala" }),
    onSuccess: (r) => toast.success(`Teste enviado para ${r.email} (${r.plantoes} plantões). Confira a caixa de entrada.`, { id: "teste-escala" }),
    onError: (e: Error) => toast.error(`Teste não saiu: ${e.message}`, { id: "teste-escala" }),
  });

  if (isLoadingRoles) return null;
  if (!pode) return <Navigate to="/" replace />;
  const carregando = envios.isLoading || execucoes.isLoading;

  return (
    <AppLayout
      headerActions={(
        <div className="flex w-full items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="font-display text-2xl font-bold">Envio de escalas</h1>
            <p className="truncate text-sm text-muted-foreground">A escala do mês seguinte, do Dr. Escala, por e-mail no dia escolhido.</p>
          </div>
          <Button className="shrink-0 gap-1.5" onClick={() => setEditando("novo")}><Plus className="h-4 w-4" />Novo envio</Button>
        </div>
      )}
    >
      <div className="mx-auto w-full max-w-5xl space-y-6 p-4 md:p-6">
        {esperando.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold">Esperando você</h2>
            {esperando.map((ex) => {
              const e = porId.get(ex.envio_id);
              if (!e) return null;
              return (
                <div key={ex.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-300 bg-amber-50/60 p-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium" title={e.nome}>{e.nome}: escala de {nomeMes(ex.mes)}</p>
                    <p className="text-sm text-muted-foreground">
                      {ex.status === "erro" ? <span className="text-red-700">Não enviou: {ex.erro}</span>
                        : `${ex.plantoes ?? "?"} plantões${ex.furos ? ` · ${ex.furos} sem médico` : ""} · para ${e.destinatarios.length} ${e.destinatarios.length === 1 ? "pessoa" : "pessoas"}`}
                    </p>
                  </div>
                  <Button className="shrink-0 gap-1.5" onClick={() => setPrevia({ envio: e, execucao: ex })}>
                    <Eye className="h-4 w-4" />{ex.status === "erro" ? "Ver e tentar de novo" : "Ver e enviar"}
                  </Button>
                </div>
              );
            })}
          </section>
        )}

        <section className="space-y-2">
          <h2 className="text-sm font-semibold">Envios configurados</h2>
          {carregando && <><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /></>}
          {envios.error && <p className="text-sm text-red-700">Não carregou os envios: {(envios.error as Error).message}</p>}
          {!carregando && !envios.data?.length && (
            <div className="flex flex-col items-center gap-3 rounded-md border border-dashed p-10 text-center">
              <CalendarClock className="h-8 w-8 text-muted-foreground" />
              <div>
                <p className="font-medium">Nenhum envio configurado</p>
                <p className="text-sm text-muted-foreground">Escolha o hospital, para quem vai e a mensagem. Todo mês a escala sai sozinha.</p>
              </div>
              <Button className="gap-1.5" onClick={() => setEditando("novo")}><Plus className="h-4 w-4" />Configurar o primeiro envio</Button>
            </div>
          )}
          {(envios.data ?? []).map((e) => (
            <div key={e.id} className={`flex items-center gap-3 rounded-md border p-3 ${e.ativo ? "" : "opacity-60"}`}>
              <MailCheck className="h-5 w-5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={e.nome}>{e.nome}</p>
                <p className="truncate text-sm text-muted-foreground" title={hospital(e.local_id)}>
                  {e.ativo ? `Todo dia ${e.dia_envio}` : "Pausado"} · {e.destinatarios.length} {e.destinatarios.length === 1 ? "pessoa" : "pessoas"} · {FORMATOS[e.formato].toLowerCase()}
                  {e.precisa_aprovacao ? " · com aprovação" : " · automático"}
                </p>
              </div>
              <div className="hidden shrink-0 sm:block"><StatusMes ex={ultima.get(e.id)} /></div>
              <Button variant="outline" size="sm" className="shrink-0" onClick={() => setPrevia({ envio: e })}>Ver prévia</Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="shrink-0" aria-label={`Mais ações de ${e.nome}`}><MoreHorizontal className="h-4 w-4" /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => setEditando(e)}>Editar</DropdownMenuItem>
                  <DropdownMenuItem disabled={teste.isPending} onClick={() => teste.mutate(e)}>Mandar teste para mim</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => atualizar.mutate({ id: e.id, campos: { ativo: !e.ativo } })}>{e.ativo ? "Pausar" : "Ligar de novo"}</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-red-700" onClick={() => setExcluir(e)}>Excluir</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ))}
        </section>
      </div>

      {editando && (
        <EnvioDialog key={editando === "novo" ? "novo" : editando.id} envio={editando === "novo" ? null : editando} aberto
          fechar={() => setEditando(null)} opcoes={opcoes.data} />
      )}
      <PreviaDialog alvo={previa} fechar={() => setPrevia(null)} />
      <AlertDialog open={!!excluir} onOpenChange={(v) => !v && setExcluir(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir "{excluir?.nome}"?</AlertDialogTitle>
            <AlertDialogDescription>A escala deste hospital deixa de sair por e-mail. O histórico de envios também some.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar</AlertDialogCancel>
            <AlertDialogAction onClick={() => excluir && apagar.mutate(excluir.id)}>Excluir</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppLayout>
  );
}

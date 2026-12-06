// Base de conhecimento: reuniões e atas (Projeto Ramone 10, 06/12/2026).
// Pergunta da tela: "o que foi falado e decidido sobre X?". Quem usa: os sócios (admin e diretoria); reunião de
// diretoria é sigilosa, então a RLS e a página barram o resto. Decisão principal: achar o trecho. Secundária: subir a
// reunião ou a ata para o Sigma (e para o Claude dos sócios) saber dela.
// A leitura do arquivo (texto, OCR, transcrição do áudio) é da edge conhecimento-ler; a busca é a RPC
// conhecimento_buscar, a mesma da ferramenta conhecimento_buscar do agente.
import { useEffect, useRef, useState } from "react";
import { Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { ExternalLink, FileAudio, Loader2, Search, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { AppLayout } from "@/components/layout/AppLayout";
import { usePermissions } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { MedicoSearchSelect } from "@/components/medicos/MedicoSearchSelect";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tabelas e RPC novas fora dos tipos gerados
const db = supabase as any;
const BUCKET = "conhecimento";
const TIPOS: Record<string, string> = { reuniao: "Reunião", ata: "Ata", contrato: "Contrato", outro: "Documento" };
const ACEITA = ".pdf,.docx,.txt,.md,.vtt,.srt,.mp3,.m4a,.wav,.ogg,.opus,.aac,.mp4,.webm,.mov,image/*";
const MAX_MB = 50;

type Doc = {
  id: string; tipo: string; titulo: string; data_evento: string | null; participantes: string | null;
  medico_id: string | null; arquivo_path: string | null; arquivo_nome: string | null;
  leitura_status: "pendente" | "ok" | "sem_texto" | "erro"; leitura_erro: string | null; created_at: string;
  medicos: { nome_completo: string } | null;
};
type Trecho = { documento_id: string; titulo: string; tipo: string; data_evento: string | null; ordem: number; trecho: string };

const nomeSeguro = (n: string) => n.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-zA-Z0-9._-]/g, "_");
const dia = (d: string | null) => (d ? format(new Date(`${d}T12:00:00`), "dd/MM/yyyy", { locale: ptBR }) : "sem data");

function Leitura({ d }: { d: Doc }) {
  if (d.leitura_status === "ok") return <Badge variant="outline" className="border-emerald-300 text-emerald-700">Lido</Badge>;
  if (d.leitura_status === "pendente") {
    return <Badge variant="outline" className="gap-1 text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" />Lendo</Badge>;
  }
  return (
    <Badge variant="outline" className="border-amber-300 text-amber-800" title={d.leitura_erro ?? undefined}>
      {d.leitura_status === "erro" ? "Erro na leitura" : "Sem texto"}
    </Badge>
  );
}

function SubirDialog({ aberto, fechar }: { aberto: boolean; fechar: () => void }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [arquivo, setArquivo] = useState<File | null>(null);
  const [texto, setTexto] = useState("");
  const [tipo, setTipo] = useState("reuniao");
  const [titulo, setTitulo] = useState("");
  const [data, setData] = useState("");
  const [participantes, setParticipantes] = useState("");
  const [medico, setMedico] = useState<string[]>([]);

  useEffect(() => {
    if (!aberto) { setArquivo(null); setTexto(""); setTipo("reuniao"); setTitulo(""); setData(""); setParticipantes(""); setMedico([]); }
  }, [aberto]);

  const grande = !!arquivo && arquivo.size > MAX_MB * 1024 * 1024;
  const pronto = titulo.trim().length >= 3 && (!!arquivo || texto.trim().length >= 20) && !grande;

  const subir = useMutation({
    mutationFn: async () => {
      let path: string | null = null;
      if (arquivo) {
        path = `${new Date().toISOString().slice(0, 7)}/${Date.now()}_${nomeSeguro(arquivo.name)}`;
        const up = await supabase.storage.from(BUCKET).upload(path, arquivo, { contentType: arquivo.type || undefined });
        if (up.error) throw up.error;
      }
      const colado = !arquivo && texto.trim();
      const { data: novo, error } = await db.from("conhecimento_documentos").insert({
        tipo, titulo: titulo.trim(), data_evento: data || null, participantes: participantes.trim() || null,
        medico_id: medico[0] ?? null, arquivo_path: path, arquivo_nome: arquivo?.name ?? null,
        texto: colado || null, leitura_status: colado ? "ok" : "pendente", leitura_metodo: colado ? "texto" : null,
      }).select("id").single();
      if (error) throw error;
      // Lê o arquivo agora, sem esperar: a transcrição de uma reunião leva até 2 min; se falhar, o cron pega em 10 min.
      if (path) supabase.functions.invoke("conhecimento-ler", { body: { documento_ids: [novo.id] } })
        .finally(() => qc.invalidateQueries({ queryKey: ["conhecimento"] }));
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["conhecimento"] });
      toast.success(arquivo ? "Subiu. O Sigma está lendo o arquivo; em até 2 minutos entra na busca." : "Salvo e já entra na busca.");
      fechar();
    },
    onError: (e: Error) => toast.error(`Não subiu: ${e.message}`),
  });

  return (
    <Dialog open={aberto} onOpenChange={(v) => !v && !subir.isPending && fechar()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Subir reunião ou ata</DialogTitle>
          <DialogDescription>Gravação, transcrição, ata ou documento. Só os sócios veem.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Arquivo</Label>
            <input ref={input} type="file" accept={ACEITA} className="hidden"
              onChange={(e) => { setArquivo(e.target.files?.[0] ?? null); e.target.value = ""; }} />
            <Button type="button" variant="outline" className="w-full justify-start gap-2 overflow-hidden" onClick={() => input.current?.click()}>
              <FileAudio className="h-4 w-4 shrink-0" />
              <span className="truncate">{arquivo ? arquivo.name : "Escolher arquivo (PDF, Word, texto, áudio ou vídeo)"}</span>
            </Button>
            {grande && <p className="text-xs text-red-700">Passa de {MAX_MB} MB. Suba só o áudio (mp3 ou m4a) ou a transcrição.</p>}
            {!arquivo && (
              <Textarea value={texto} onChange={(e) => setTexto(e.target.value)} rows={3} placeholder="Ou cole aqui o texto da ata" />
            )}
          </div>
          <div className="grid grid-cols-[1fr_auto] gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="kb-titulo">Título</Label>
              <Input id="kb-titulo" value={titulo} onChange={(e) => setTitulo(e.target.value)} placeholder="Ex.: Reunião de diretoria" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="kb-data">Data</Label>
              <Input id="kb-data" type="date" value={data} onChange={(e) => setData(e.target.value)} className="w-40" />
            </div>
          </div>
          <div className="grid grid-cols-[auto_1fr] gap-3">
            <div className="space-y-1.5">
              <Label>Tipo</Label>
              <Select value={tipo} onValueChange={setTipo}>
                <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
                <SelectContent>{Object.entries(TIPOS).map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="kb-part">Quem participou</Label>
              <Input id="kb-part" value={participantes} onChange={(e) => setParticipantes(e.target.value)} placeholder="Opcional" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Médico da reunião</Label>
            <MedicoSearchSelect selectedIds={medico} onSelectionChange={(ids) => setMedico(ids.slice(-1))} placeholder="Opcional: a ata vai para a ficha dele" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={fechar} disabled={subir.isPending}>Cancelar</Button>
          <Button onClick={() => subir.mutate()} disabled={!pronto || subir.isPending} className="gap-1.5">
            {subir.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}Subir
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function BaseConhecimento() {
  const { isAdmin, userRoles, isLoadingRoles } = usePermissions();
  const qc = useQueryClient();
  const [subindo, setSubindo] = useState(false);
  const [busca, setBusca] = useState("");
  const [consulta, setConsulta] = useState("");
  const [apagar, setApagar] = useState<Doc | null>(null);
  const socio = isAdmin || !!userRoles?.some((r) => r.role === "diretoria");

  const docs = useQuery({
    queryKey: ["conhecimento", "docs"],
    enabled: socio,
    queryFn: async () => {
      const { data, error } = await db.from("conhecimento_documentos")
        .select("id, tipo, titulo, data_evento, participantes, medico_id, arquivo_path, arquivo_nome, leitura_status, leitura_erro, created_at, medicos(nome_completo)")
        .order("data_evento", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }).order("id");
      if (error) throw error;
      return (data ?? []) as Doc[];
    },
    // Enquanto algum arquivo está sendo lido, atualiza sozinho.
    refetchInterval: (q) => ((q.state.data as Doc[] | undefined)?.some((d) => d.leitura_status === "pendente") ? 10_000 : false),
  });

  const trechos = useQuery({
    queryKey: ["conhecimento", "busca", consulta],
    enabled: socio && consulta.length >= 3,
    queryFn: async () => {
      const { data, error } = await db.rpc("conhecimento_buscar", { p_consulta: consulta, p_limite: 12 });
      if (error) throw error;
      return (data ?? []) as Trecho[];
    },
  });

  const excluir = useMutation({
    mutationFn: async (d: Doc) => {
      const { error } = await db.from("conhecimento_documentos").delete().eq("id", d.id);
      if (error) throw error;
      if (d.arquivo_path) await supabase.storage.from(BUCKET).remove([d.arquivo_path]);
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["conhecimento"] }); toast.success("Excluído da base."); setApagar(null); },
    onError: (e: Error) => toast.error(`Não excluiu: ${e.message}`),
  });

  async function abrir(d: Doc) {
    if (!d.arquivo_path) return;
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(d.arquivo_path, 3600);
    if (error || !data) { toast.error("Não deu para abrir o arquivo."); return; }
    window.open(data.signedUrl, "_blank", "noopener");
  }

  if (isLoadingRoles) return null;
  if (!socio) return <Navigate to="/" replace />;

  return (
    <AppLayout
      headerActions={(
        <div className="flex w-full items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="font-display text-2xl font-bold">Reuniões e atas</h1>
            <p className="truncate text-sm text-muted-foreground">O que foi falado e decidido. O Claude dos sócios busca aqui.</p>
          </div>
          <Button className="shrink-0 gap-1.5" onClick={() => setSubindo(true)}><Upload className="h-4 w-4" />Subir reunião ou ata</Button>
        </div>
      )}
    >
      <div className="mx-auto w-full max-w-5xl space-y-6 p-4 md:p-6">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setConsulta(busca.trim()); }}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={busca} onChange={(e) => setBusca(e.target.value)} className="pl-9" placeholder="O que decidimos sobre…  ex.: reajuste Navegantes" />
          </div>
          <Button type="submit" variant="secondary" disabled={busca.trim().length < 3}>Buscar</Button>
        </form>

        {consulta.length >= 3 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold">Trechos sobre "{consulta}"</h2>
              <Button variant="ghost" size="sm" onClick={() => { setConsulta(""); setBusca(""); }}>Limpar busca</Button>
            </div>
            {trechos.isLoading ? <Skeleton className="h-20 w-full" />
              : trechos.error ? <p className="text-sm text-red-700">A busca falhou: {(trechos.error as Error).message}</p>
              : !trechos.data!.length ? (
                <p className="rounded-md border border-dashed px-3 py-3 text-sm text-muted-foreground">
                  Nada nas reuniões e atas fala disso. Talvez a reunião ainda não tenha subido.
                </p>
              ) : (
                <ul className="space-y-2">
                  {trechos.data!.map((t) => (
                    <li key={`${t.documento_id}-${t.ordem}`} className="rounded-md border px-3 py-2">
                      <p className="truncate text-xs font-medium text-muted-foreground">{TIPOS[t.tipo]} · {t.titulo} · {dia(t.data_evento)}</p>
                      <p className="mt-1 line-clamp-4 text-sm">{t.trecho}</p>
                    </li>
                  ))}
                </ul>
              )}
            <p className="text-xs text-muted-foreground">O que foi dito em reunião é sinal de atenção, não fato confirmado.</p>
          </section>
        )}

        <section className="space-y-2">
          <h2 className="text-sm font-semibold">Na base {docs.data?.length ? `(${docs.data.length})` : ""}</h2>
          {docs.isLoading ? <Skeleton className="h-24 w-full" />
            : docs.error ? <p className="text-sm text-red-700">Não deu para carregar: {(docs.error as Error).message}</p>
            : !docs.data!.length ? (
              <div className="rounded-md border border-dashed px-4 py-8 text-center">
                <p className="text-sm font-medium">Nenhuma reunião ou ata ainda</p>
                <p className="mt-1 text-sm text-muted-foreground">Suba a gravação, a transcrição ou a ata. O Sigma lê e o Claude dos sócios passa a responder sobre ela.</p>
                <Button className="mt-4 gap-1.5" onClick={() => setSubindo(true)}><Upload className="h-4 w-4" />Subir reunião ou ata</Button>
              </div>
            ) : (
              <ul className="divide-y rounded-md border">
                {docs.data!.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium" title={d.titulo}>{d.titulo}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {TIPOS[d.tipo]} · {dia(d.data_evento)}
                        {d.medicos?.nome_completo ? ` · ${d.medicos.nome_completo}` : ""}
                        {d.participantes ? ` · ${d.participantes}` : ""}
                      </p>
                      {(d.leitura_status === "sem_texto" || d.leitura_status === "erro") && d.leitura_erro && (
                        <p className="truncate text-xs text-amber-800" title={d.leitura_erro}>{d.leitura_erro}</p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Leitura d={d} />
                      {d.arquivo_path && (
                        <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => abrir(d)}><ExternalLink className="h-3.5 w-3.5" />Abrir</Button>
                      )}
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" aria-label="Excluir" onClick={() => setApagar(d)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
        </section>
      </div>

      <SubirDialog aberto={subindo} fechar={() => setSubindo(false)} />
      <AlertDialog open={!!apagar} onOpenChange={(v) => !v && setApagar(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir "{apagar?.titulo}"?</AlertDialogTitle>
            <AlertDialogDescription>O arquivo e o texto saem da base, e o Claude dos sócios deixa de achar. Não dá para desfazer.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => { e.preventDefault(); if (apagar) excluir.mutate(apagar); }} disabled={excluir.isPending}>Excluir</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppLayout>
  );
}

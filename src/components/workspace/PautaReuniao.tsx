import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ClipboardPaste, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { VirarTarefaPopover } from "./VirarTarefaPopover";
import { cn } from "@/lib/utils";

// Pauta de reunião em tela cheia (Ramone, 04/12/2026: "não abre uma janela para eu colar as pautas… eu uso em
// reunião de vídeo as pautas, fica ruim de manuseio"). Mesmos itens do checklist da nota (user_notas_checklist),
// mas cada mudança grava na hora: no meio da reunião não pode depender do botão Salvar da nota.

type Item = { id: string; texto: string; concluido: boolean; ordem: number; combinado: string };

/** A pauta colada vira um item por linha; marcadores ("-", "•", "1.", "1)") saem. */
export function linhasDaPauta(texto: string): string[] {
  return texto.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, "").trim()).filter(Boolean);
}

export function PautaReuniao({ nota, onOpenChange }: { nota: { id: string; titulo: string } | null; onOpenChange: (v: boolean) => void }) {
  const qc = useQueryClient();
  const open = !!nota;
  const [itens, setItens] = useState<Item[]>([]);
  const [colar, setColar] = useState("");
  const [salvando, setSalvando] = useState(0);
  const [adicionando, setAdicionando] = useState(false);
  const iniciado = useRef<string | null>(null);
  const timers = useRef<Map<string, { t: ReturnType<typeof setTimeout>; texto: string }>>(new Map());

  const { data, isLoading, isError, isFetched } = useQuery({
    queryKey: ["nota-checklist", nota?.id],
    enabled: open,
    staleTime: 0,
    queryFn: async () => {
      const { data, error } = await supabase.from("user_notas_checklist").select("*").eq("nota_id", nota!.id).order("ordem").order("id");
      if (error) throw error;
      return (data ?? []) as unknown as (Item & { combinado: string | null })[];
    },
  });

  // Carrega uma vez por abertura; depois o estado local manda (o que se digita não pode ser trocado pela recarga).
  useEffect(() => {
    if (!open) { iniciado.current = null; return; }
    if (isFetched && data && iniciado.current !== nota!.id) {
      iniciado.current = nota!.id;
      setItens(data.map((i) => ({ ...i, combinado: i.combinado ?? "" })));
    }
  }, [open, isFetched, data, nota]);

  const gravar = async (fn: () => PromiseLike<{ error: unknown }>) => {
    setSalvando((n) => n + 1);
    try {
      const { error } = await fn();
      if (error) throw error;
    } catch (e) {
      toast.error((e as Error)?.message || "Não deu para salvar. Confira a internet e tente de novo.");
    } finally {
      setSalvando((n) => n - 1);
    }
  };

  const gravarCombinado = (id: string, texto: string) =>
    gravar(() => supabase.from("user_notas_checklist").update({ combinado: texto.trim() || null } as never).eq("id", id));

  // Grava o que estava sendo digitado antes de fechar.
  const descarregar = () => {
    timers.current.forEach(({ t, texto }, id) => { clearTimeout(t); gravarCombinado(id, texto); });
    timers.current.clear();
  };

  const fechar = (v: boolean) => {
    if (!v) {
      descarregar();
      qc.invalidateQueries({ queryKey: ["user-notas"] });
      qc.invalidateQueries({ queryKey: ["nota-checklist", nota?.id] });
    }
    onOpenChange(v);
  };

  const marcar = (item: Item) => {
    const concluido = !item.concluido;
    setItens((a) => a.map((i) => (i.id === item.id ? { ...i, concluido } : i)));
    gravar(() => supabase.from("user_notas_checklist").update({ concluido }).eq("id", item.id));
  };

  const escrever = (id: string, texto: string) => {
    setItens((a) => a.map((i) => (i.id === id ? { ...i, combinado: texto } : i)));
    const antigo = timers.current.get(id);
    if (antigo) clearTimeout(antigo.t);
    const t = setTimeout(() => { timers.current.delete(id); gravarCombinado(id, texto); }, 700);
    timers.current.set(id, { t, texto });
  };

  const adicionar = async () => {
    const linhas = linhasDaPauta(colar);
    if (!linhas.length || !nota) return;
    setAdicionando(true);
    const base = itens.reduce((m, i) => Math.max(m, i.ordem), -1) + 1;
    const { data: novos, error } = await supabase.from("user_notas_checklist")
      .insert(linhas.map((texto, k) => ({ nota_id: nota.id, texto, concluido: false, ordem: base + k })))
      .select("*");
    setAdicionando(false);
    if (error) { toast.error(error.message || "Não deu para adicionar."); return; }
    const ordenados = ((novos ?? []) as unknown as Item[]).sort((a, b) => a.ordem - b.ordem);
    setItens((a) => [...a, ...ordenados.map((i) => ({ ...i, combinado: i.combinado ?? "" }))]);
    setColar("");
    toast.success(linhas.length === 1 ? "1 item na pauta." : `${linhas.length} itens na pauta.`);
  };

  const apagar = async (item: Item) => {
    setItens((a) => a.filter((i) => i.id !== item.id));
    const antigo = timers.current.get(item.id);
    if (antigo) { clearTimeout(antigo.t); timers.current.delete(item.id); }
    const { error } = await supabase.from("user_notas_checklist").delete().eq("id", item.id);
    if (error) { toast.error(error.message); setItens((a) => [...a, item].sort((x, y) => x.ordem - y.ordem)); return; }
    toast.success("Item tirado da pauta.", {
      action: {
        label: "Desfazer",
        onClick: async () => {
          const { data: volta, error: e2 } = await supabase.from("user_notas_checklist")
            .insert({ nota_id: nota!.id, texto: item.texto, concluido: item.concluido, ordem: item.ordem, combinado: item.combinado.trim() || null } as never)
            .select("*").single();
          if (e2) { toast.error(e2.message); return; }
          const v = volta as unknown as Item;
          setItens((a) => [...a, { ...v, combinado: v.combinado ?? "" }].sort((x, y) => x.ordem - y.ordem));
        },
      },
    });
  };

  const feitos = itens.filter((i) => i.concluido).length;
  const quantasLinhas = linhasDaPauta(colar).length;

  return (
    <Dialog open={open} onOpenChange={fechar}>
      <DialogContent className="flex h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-6xl flex-col gap-0 p-0">
        <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b px-6 py-4 pr-14">
          <DialogTitle className="min-w-0 truncate font-display text-xl">{nota?.titulo || "Pauta"}</DialogTitle>
          {itens.length > 0 && (
            <span className="text-sm tabular-nums text-muted-foreground">{feitos} de {itens.length} discutidos</span>
          )}
          <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
            {salvando > 0 ? <><Loader2 className="h-3 w-3 animate-spin" aria-hidden /> Salvando…</> : <><Check className="h-3 w-3" aria-hidden /> Tudo salvo</>}
          </span>
          <DialogDescription className="sr-only">Pauta da reunião: marque cada item e escreva o que foi combinado. Salva sozinho.</DialogDescription>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="min-h-0 overflow-y-auto px-6 py-4">
            {isLoading && <p className="text-sm text-muted-foreground">Carregando a pauta…</p>}
            {isError && <p className="text-sm text-destructive">Não deu para carregar a pauta. Feche e abra de novo.</p>}
            {isFetched && !isError && itens.length === 0 && (
              <p className="py-10 text-center text-muted-foreground">A pauta está vazia. Cole os itens no campo ao lado.</p>
            )}
            <ol className="space-y-4">
              {itens.map((item, n) => (
                <li key={item.id} className="group rounded-lg border bg-card p-4">
                  <div className="flex items-start gap-3">
                    <button type="button" onClick={() => marcar(item)} aria-pressed={item.concluido}
                      aria-label={item.concluido ? `Desmarcar ${item.texto}` : `Marcar ${item.texto} como discutido`}
                      className={cn("mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border-2 transition-colors",
                        item.concluido ? "border-emerald-600 bg-emerald-600 text-white" : "border-muted-foreground/40 hover:border-emerald-600")}>
                      {item.concluido && <Check className="h-4 w-4" />}
                    </button>
                    <p className={cn("min-w-0 flex-1 break-words text-lg font-medium leading-snug",
                      item.concluido && "text-muted-foreground line-through decoration-1")}>
                      <span className="mr-2 tabular-nums text-muted-foreground">{n + 1}.</span>{item.texto}
                    </p>
                    <VirarTarefaPopover tituloInicial={item.combinado.trim() ? `${item.texto}: ${item.combinado}` : item.texto} />
                    <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={`Tirar ${item.texto} da pauta`} title="Tirar da pauta" onClick={() => apagar(item)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                  {/* O combinado fica em verde, separado do texto da pauta (mesmo visual da nota). */}
                  <Textarea value={item.combinado} onChange={(e) => escrever(item.id, e.target.value)} rows={2}
                    placeholder="O que foi combinado…" aria-label={`O que foi combinado sobre ${item.texto}`}
                    className="ml-10 mt-3 w-[calc(100%-2.5rem)] resize-y border-0 border-l-4 border-l-emerald-600 bg-emerald-50 text-base text-emerald-900 placeholder:text-emerald-700/60 focus-visible:ring-1 focus-visible:ring-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-100" />
                </li>
              ))}
            </ol>
          </div>

          <aside className="flex min-h-0 flex-col gap-3 border-t bg-muted/30 p-5 lg:border-l lg:border-t-0">
            <label htmlFor="pauta-colar" className="flex items-center gap-2 text-sm font-medium">
              <ClipboardPaste className="h-4 w-4" aria-hidden /> Cole a pauta aqui
            </label>
            <Textarea id="pauta-colar" value={colar} onChange={(e) => setColar(e.target.value)}
              placeholder={"Uma linha por item, por exemplo:\n1. Contrato de Navegantes\n2. Escala de janeiro\n3. Contratações"}
              className="min-h-40 flex-1 resize-none bg-background text-base lg:min-h-0" />
            <Button type="button" onClick={adicionar} disabled={!quantasLinhas || adicionando}>
              {adicionando ? "Adicionando…" : quantasLinhas > 1 ? `Adicionar ${quantasLinhas} itens` : "Adicionar à pauta"}
            </Button>
          </aside>
        </div>
      </DialogContent>
    </Dialog>
  );
}

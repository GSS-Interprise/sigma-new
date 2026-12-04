import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { differenceInCalendarDays, format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Check, Lock, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { parseLocalDate } from "@/lib/dateUtils";

// Tarefas pessoais na Home (Ramone, 02/12/2026: "às vezes vou colocar 'Desligar fulano'; isso não pode aparecer
// para outros"). Demanda com escopo 'pessoal': só quem criou vê e mexe, nem o admin (RLS em
// 20261203120000_tarefas_pessoais.sql e 20261203180000_tarefa_pessoal_so_dono.sql). A mesma tarefa nasce pelo
// Claude (domínio "tarefas" do agente) e aparece aqui. Fica fora do "Hoje para você" para não repetir.

type Pessoal = { id: string; titulo: string; data_limite: string | null; data_limite_hora: string | null; created_at: string };

const VISIVEIS = 8;
const CHAVE = ["tarefas-pessoais"];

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
  const [editando, setEditando] = useState<string | null>(null);
  const [rascunho, setRascunho] = useState("");
  const [todas, setTodas] = useState(false);

  const { data: tarefas = [], isLoading, isError } = useQuery({
    queryKey: [...CHAVE, user?.id],
    enabled: !!user?.id,
    queryFn: async () => {
      const { data, error } = await supabase.from("worklist_tarefas")
        .select("id, titulo, data_limite, data_limite_hora, created_at")
        .eq("modulo", "demandas").eq("escopo", "pessoal").eq("created_by", user!.id)
        .neq("status", "concluida").is("deleted_at", null)
        .order("data_limite", { ascending: true, nullsFirst: false }).order("created_at", { ascending: false });
      if (error) throw error;
      return (data || []) as Pessoal[];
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
  const criar = useMutation({
    mutationFn: async () => {
      const t = titulo.replace(/\s+/g, " ").trim();
      const { error } = await supabase.from("worklist_tarefas").insert({
        modulo: "demandas", titulo: t, status: "aberta", tipo: "tarefa", escopo: "pessoal", urgencia: "media",
        prioridade: "media", created_by: user!.id, responsavel_id: user!.id, data_limite: data || null,
        // Com hora, o aviso de "tarefa chegando" (AlertaTarefasHoraModal) abre 15 min antes; hora sem data não avisa.
        data_limite_hora: data && hora ? hora : null,
      } as never);
      if (error) throw error;
    },
    onSuccess: () => { setTitulo(""); setData(""); setHora(""); atualizar(); },
    onError: (e: Error) => toast.error(e.message || "Não deu para anotar a tarefa."),
  });

  const concluir = (t: Pessoal) =>
    alterar.mutate({ id: t.id, patch: { status: "concluida", concluida_em: new Date().toISOString() } }, {
      onSuccess: () => toast.success("Tarefa concluída.", {
        action: { label: "Desfazer", onClick: () => alterar.mutate({ id: t.id, patch: { status: "aberta", concluida_em: null } }) },
      }),
    });
  const apagar = (t: Pessoal) =>
    alterar.mutate({ id: t.id, patch: { deleted_at: new Date().toISOString() } }, {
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
          <Lock className="h-3 w-3" aria-hidden /> Só você vê
        </span>
      </header>

      <form
        className="flex items-center gap-2 px-5 pb-3"
        onSubmit={(e) => { e.preventDefault(); if (podeCriar) criar.mutate(); }}
      >
        <Input value={titulo} onChange={(e) => setTitulo(e.target.value)} maxLength={200}
          placeholder="Anotar uma tarefa só sua" aria-label="Nova tarefa pessoal" className="h-9 min-w-0 flex-1" />
        <Input type="date" value={data} onChange={(e) => setData(e.target.value)} aria-label="Data (opcional)"
          className="h-9 w-[150px] shrink-0" />
        <Input type="time" value={hora} onChange={(e) => setHora(e.target.value)} disabled={!data}
          aria-label="Hora do aviso (opcional)" title={data ? "Com hora, o Sigma avisa 15 minutos antes" : "Escolha a data para pôr hora"}
          className="h-9 w-[110px] shrink-0" />
        <Button type="submit" size="sm" className="h-9 shrink-0 gap-1" disabled={!podeCriar}>
          <Plus className="h-4 w-4" /> {criar.isPending ? "Anotando…" : "Anotar"}
        </Button>
      </form>

      {isLoading && (
        <div className="space-y-2 px-5 pb-5">
          {[0, 1].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
        </div>
      )}
      {isError && <p className="px-5 pb-5 text-sm text-destructive">Não deu para carregar suas tarefas pessoais. Recarregue a página.</p>}
      {!isLoading && !isError && tarefas.length === 0 && (
        <p className="px-5 pb-5 text-sm text-muted-foreground">
          Nada anotado. Ninguém mais vê o que você anotar aqui, nem o administrador. Pelo Claude também dá: "cria uma tarefa para mim amanhã".
        </p>
      )}

      {lista.length > 0 && (
        <ul className="divide-y border-t">
          {lista.map((t) => {
            const p = prazo(t);
            return (
              <li key={t.id} className="group flex items-center gap-3 px-5 py-2">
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
                  <button type="button" title="Clique para editar" onClick={() => { setEditando(t.id); setRascunho(t.titulo); }}
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium hover:underline">
                    {t.titulo}
                  </button>
                )}
                <label className={cn("relative shrink-0 cursor-pointer text-xs tabular-nums", p.atrasada ? "font-medium text-amber-700" : "text-muted-foreground")}
                  title="Mudar a data">
                  {p.texto}
                  <input type="date" value={t.data_limite ?? ""} aria-label={`Data de ${t.titulo}`}
                    onChange={(e) => alterar.mutate({ id: t.id, patch: e.target.value ? { data_limite: e.target.value } : { data_limite: null, data_limite_hora: null } })}
                    className="absolute inset-0 cursor-pointer opacity-0" />
                </label>
                <button type="button" onClick={() => apagar(t)} aria-label={`Apagar ${t.titulo}`} title="Apagar"
                  className="shrink-0 rounded p-1 text-muted-foreground/60 hover:text-destructive">
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {tarefas.length > VISIVEIS && (
        <button type="button" onClick={() => setTodas(!todas)}
          className="border-t px-5 py-2.5 text-left text-sm font-medium text-primary hover:underline">
          {todas ? "Mostrar menos" : `Ver as ${tarefas.length}`}
        </button>
      )}
    </section>
  );
}

import { useState } from "react";
import { ListTodo, UserRound } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/contexts/AuthContext";
import { REPETE, explicarAviso, nomeCurto, useCriarTarefaPessoal, useEquipeAtiva, type Repete } from "@/hooks/useTarefaPessoal";
import { cn } from "@/lib/utils";

/**
 * "Virar tarefa": transforma uma nota ou um item da pauta em tarefa pessoal, com data, hora do aviso e repetição.
 * A tarefa aparece em "Minhas tarefas pessoais" (Minha área e Home), que é o lugar das tarefas com prazo e aviso.
 * "Para quem" (Ramone, 11/12/2026: "no check list das pautas eu crio a tarefa mas não consigo alocar ninguém"):
 * marcada para outra pessoa, vira tarefa dela também, e o sino avisa (gatilho tg_tarefa_pessoal_atribuida).
 */
export function VirarTarefaPopover({ tituloInicial, className, grande }: { tituloInicial: string; className?: string; grande?: boolean }) {
  const [aberto, setAberto] = useState(false);
  const [titulo, setTitulo] = useState(tituloInicial);
  const [data, setData] = useState("");
  const [hora, setHora] = useState("");
  const [repete, setRepete] = useState<Repete>("nao");
  const [para, setPara] = useState("eu");
  const { user } = useAuth();
  const { data: equipe = [] } = useEquipeAtiva();
  const criar = useCriarTarefaPessoal();
  const aviso = explicarAviso({ data, hora, repete });

  const abrir = (v: boolean) => {
    if (v) { setTitulo(tituloInicial.replace(/\s+/g, " ").trim().slice(0, 200)); setData(""); setHora(""); setRepete("nao"); setPara("eu"); }
    setAberto(v);
  };
  const nomePara = nomeCurto(equipe.find((p) => p.id === para)?.nome_completo);
  const salvar = () => criar.mutate({ titulo, data, hora, repete, para: para === "eu" ? null : para }, {
    onSuccess: () => {
      toast.success(para === "eu"
        ? `Virou tarefa, em Minhas tarefas pessoais.${aviso ? ` ${aviso}` : ""}`
        : `Tarefa criada para ${nomePara}. O Sigma avisou.${aviso ? ` ${aviso}` : ""}`);
      setAberto(false);
    },
    onError: (e: Error) => toast.error(e.message || "Não deu para criar a tarefa."),
  });

  return (
    <Popover open={aberto} onOpenChange={abrir}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="sm" onClick={(e) => e.stopPropagation()}
          className={cn("shrink-0 gap-1.5 text-muted-foreground hover:text-foreground", grande ? "h-9" : "h-8 px-2", className)}>
          <ListTodo className="h-4 w-4" aria-hidden /> Virar tarefa
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3" onClick={(e) => e.stopPropagation()}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (titulo.trim().length >= 2 && !criar.isPending) salvar(); }}>
          <p className="text-sm font-medium">Virar tarefa</p>
          <Input autoFocus value={titulo} onChange={(e) => setTitulo(e.target.value)} maxLength={200} aria-label="Tarefa" />
          <div className="grid grid-cols-2 gap-2">
            <Input type="date" value={data} aria-label="Data (opcional)"
              onChange={(e) => { setData(e.target.value); if (e.target.value && !hora) setHora("09:00"); if (!e.target.value && repete === "nao") setHora(""); }} />
            <Input type="time" value={hora} onChange={(e) => setHora(e.target.value)} disabled={!data && repete === "nao"} aria-label="Hora do aviso" />
          </div>
          <Select value={repete} onValueChange={(v) => { setRepete(v as Repete); if (v !== "nao" && !hora) setHora("09:00"); if (v === "nao" && !data) setHora(""); }}>
            <SelectTrigger aria-label="Repetir"><SelectValue /></SelectTrigger>
            <SelectContent>
              {(Object.keys(REPETE) as Repete[]).map((k) => <SelectItem key={k} value={k}>{REPETE[k]}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={para} onValueChange={setPara}>
            {/* Ícone irmão do SelectValue: dentro de um span, o line-clamp do gatilho joga o nome para a linha de baixo. */}
            <SelectTrigger aria-label="Para quem">
              <UserRound className="mr-1.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex-1 text-left"><SelectValue /></span>
            </SelectTrigger>
            <SelectContent className="max-h-72">
              <SelectItem value="eu">Para mim</SelectItem>
              {equipe.filter((p) => p.id !== user?.id && p.nome_completo).map((p) => (
                <SelectItem key={p.id} value={p.id}>{nomeCurto(p.nome_completo)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {aviso && <p className="text-xs text-muted-foreground">{aviso}</p>}
          <Button type="submit" className="w-full" disabled={titulo.trim().length < 2 || criar.isPending}>
            {criar.isPending ? "Criando…" : "Criar tarefa"}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

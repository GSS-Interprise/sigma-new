import { useNavigate } from "react-router-dom";
import { Clock, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { TarefaHoraAlerta } from "@/hooks/useTarefasHoraAlerta";

// Lembrete da tarefa pessoal (Raul, 09/12/2026: o modal vermelho que tremia "não tá legal"). É um cartão no canto,
// sem escurecer a tela nem travar o trabalho: a pessoa abre a tarefa ou fecha o lembrete. O modal gritante continua
// só para as demandas com horário (AlertaTarefasHoraModal).
const quando = (t: TarefaHoraAlerta) => {
  const hora = t.data_limite_hora.slice(0, 5);
  if (t.diff > 0) return `Em ${t.diff} min · ${hora}`;
  if (t.diff === 0) return `Agora · ${hora}`;
  return `Hoje às ${hora}`;
};

export function LembreteTarefaPessoal({ tarefas, dispensar }: { tarefas: TarefaHoraAlerta[]; dispensar: (id: string) => void }) {
  const navigate = useNavigate();
  if (!tarefas.length) return null;
  const lista = tarefas.slice().sort((a, b) => a.diff - b.diff);

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 right-4 z-[60] w-[340px] max-w-[calc(100vw-2rem)] rounded-lg border bg-card text-card-foreground shadow-lg animate-in fade-in slide-in-from-bottom-2"
    >
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Clock className="h-4 w-4 text-primary" aria-hidden />
        <p className="text-sm font-medium">{lista.length > 1 ? `${lista.length} lembretes` : "Lembrete"}</p>
      </div>
      <ul className="max-h-[50vh] divide-y overflow-y-auto">
        {lista.map((t) => (
          <li key={t.id} className="flex items-start gap-2 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 break-words text-sm font-medium">{t.titulo}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{quando(t)}</p>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="h-8 shrink-0"
              onClick={() => {
                dispensar(t.id);
                navigate(`/?tarefa=${t.id}`);
              }}
            >
              Abrir
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8 shrink-0 text-muted-foreground"
              aria-label={`Fechar lembrete de ${t.titulo}`}
              title="Fechar (não volta hoje)"
              onClick={() => dispensar(t.id)}
            >
              <X className="h-4 w-4" />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

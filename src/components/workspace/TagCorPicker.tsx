import { Check } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { CORES_TAG, type CorTag } from "@/hooks/useTagCores";
import { cn } from "@/lib/utils";

/** Bolinha de cor ao lado da tag: clique abre a paleta. "Sem cor" volta ao visual neutro. */
export function TagCorPicker({ tag, cor, onEscolher }: { tag: string; cor: CorTag | null; onEscolher: (cor: CorTag | null) => void }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`Cor da tag ${tag}`} title="Mudar a cor da tag"
          onClick={(e) => e.stopPropagation()}
          className={cn("h-3.5 w-3.5 shrink-0 rounded-full border border-foreground/20 ring-offset-1 hover:ring-2 hover:ring-ring",
            cor ? CORES_TAG[cor].ponto : "bg-background")} />
      </PopoverTrigger>
      <PopoverContent className="w-auto p-2" align="start" onClick={(e) => e.stopPropagation()}>
        <p className="mb-2 max-w-[13rem] truncate px-1 text-xs text-muted-foreground">Cor de “{tag}”</p>
        <div className="grid grid-cols-4 gap-1.5">
          {(Object.keys(CORES_TAG) as CorTag[]).map((c) => (
            <button key={c} type="button" aria-label={CORES_TAG[c].nome} title={CORES_TAG[c].nome}
              onClick={() => onEscolher(c)}
              className={cn("flex h-8 w-8 items-center justify-center rounded-full text-white hover:scale-110", CORES_TAG[c].ponto)}>
              {cor === c && <Check className="h-4 w-4" />}
            </button>
          ))}
        </div>
        {cor && (
          <button type="button" onClick={() => onEscolher(null)} className="mt-2 w-full rounded px-1 py-1 text-left text-xs text-muted-foreground hover:bg-muted">
            Sem cor
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}

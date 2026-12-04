import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";

// Cor de cada tag das notas, por pessoa (Ramone, 04/12/2026: "rosa importante, azul trabalhar nisso, vermelho
// urgente"). Tabela user_tag_cores (20261204150000); a tag é guardada em minúscula, igual ao filtro do Workspace.

export const CORES_TAG = {
  rosa: { nome: "Rosa", chip: "border-pink-300 bg-pink-100 text-pink-900 dark:border-pink-800 dark:bg-pink-950 dark:text-pink-100", ponto: "bg-pink-500" },
  azul: { nome: "Azul", chip: "border-blue-300 bg-blue-100 text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100", ponto: "bg-blue-500" },
  vermelho: { nome: "Vermelho", chip: "border-red-300 bg-red-100 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100", ponto: "bg-red-600" },
  verde: { nome: "Verde", chip: "border-emerald-300 bg-emerald-100 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100", ponto: "bg-emerald-600" },
  amarelo: { nome: "Amarelo", chip: "border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100", ponto: "bg-amber-400" },
  roxo: { nome: "Roxo", chip: "border-violet-300 bg-violet-100 text-violet-900 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-100", ponto: "bg-violet-500" },
  laranja: { nome: "Laranja", chip: "border-orange-300 bg-orange-100 text-orange-900 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-100", ponto: "bg-orange-500" },
  cinza: { nome: "Cinza", chip: "border-slate-300 bg-slate-100 text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100", ponto: "bg-slate-500" },
} as const;
export type CorTag = keyof typeof CORES_TAG;

const CHAVE = ["tag-cores"];

export function useTagCores() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const { data: mapa = {} } = useQuery({
    queryKey: [...CHAVE, user?.id],
    enabled: !!user?.id,
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const { data, error } = await supabase.from("user_tag_cores" as never).select("tag, cor");
      if (error) throw error;
      return Object.fromEntries(((data ?? []) as { tag: string; cor: CorTag }[]).map((r) => [r.tag, r.cor])) as Record<string, CorTag>;
    },
  });

  const definir = useMutation({
    mutationFn: async ({ tag, cor }: { tag: string; cor: CorTag | null }) => {
      const k = tag.trim().toLowerCase();
      const q = supabase.from("user_tag_cores" as never);
      const { error } = cor
        ? await q.upsert({ user_id: user!.id, tag: k, cor, updated_at: new Date().toISOString() } as never)
        : await q.delete().eq("user_id" as never, user!.id as never).eq("tag" as never, k as never);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: CHAVE }),
    onError: (e: Error) => toast.error(e.message || "Não deu para salvar a cor."),
  });

  /** Classes do chip da tag; sem cor escolhida, undefined (fica o visual neutro). */
  const classe = (tag: string) => {
    const cor = mapa[tag.trim().toLowerCase()];
    return cor ? CORES_TAG[cor].chip : undefined;
  };

  return { mapa, classe, corDe: (tag: string) => mapa[tag.trim().toLowerCase()] ?? null, definir: definir.mutate };
}

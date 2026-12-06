// Reuniões e atas ligadas ao médico, na aba "Na GSS" (Projeto Ramone 10, 06/12/2026). Ideia da Ramone: o que sai na
// ata de uma reunião com o médico vai para o histórico dele. Vem da Base de conhecimento (conhecimento_documentos),
// que só os sócios veem: para o resto da equipe a RLS devolve vazio e a seção não aparece.
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { BookOpen } from "lucide-react";
import { Link } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tabela nova fora dos tipos gerados
const db = supabase as any;
const TIPOS: Record<string, string> = { reuniao: "Reunião", ata: "Ata", contrato: "Contrato", outro: "Documento" };
type Doc = { id: string; tipo: string; titulo: string; data_evento: string | null; texto: string | null };

export function ReunioesMedicoSection({ medicoId }: { medicoId: string }) {
  const q = useQuery({
    queryKey: ["conhecimento", "medico", medicoId],
    queryFn: async () => {
      const { data, error } = await db.from("conhecimento_documentos").select("id, tipo, titulo, data_evento, texto")
        .eq("medico_id", medicoId).order("data_evento", { ascending: false, nullsFirst: false }).order("id");
      if (error) return [];
      return (data ?? []) as Doc[];
    },
  });
  if (!q.data?.length) return null;
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><BookOpen className="h-4 w-4 text-muted-foreground" />Reuniões e atas</h3>
        <Link to="/reunioes-e-atas" className="text-xs text-muted-foreground underline-offset-2 hover:underline">Ver todas</Link>
      </div>
      <ul className="divide-y rounded-md border">
        {q.data.map((d) => (
          <li key={d.id} className="px-3 py-2">
            <p className="truncate text-sm font-medium" title={d.titulo}>{d.titulo}</p>
            <p className="text-xs text-muted-foreground">
              {TIPOS[d.tipo]} · {d.data_evento ? format(new Date(`${d.data_evento}T12:00:00`), "dd/MM/yyyy", { locale: ptBR }) : "sem data"}
            </p>
            {d.texto && <p className="mt-1 line-clamp-3 text-sm text-muted-foreground">{d.texto}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

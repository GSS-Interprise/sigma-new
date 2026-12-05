// "Não contratar" com motivo (Projeto Ramone 5, gestão do corpo clínico, 05/12/2026). Tabela lead_nao_contratar.
// Pergunta da tela: "posso chamar este médico?". A marca aparece no topo da ficha em qualquer aba (NaoContratarAviso)
// e é posta ou tirada na aba Conversão (NaoContratarSection), só por admin e gestores de captação e de contratos.
// Diferente do bloqueio temporário, que só tira o médico dos disparos.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Ban, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tabela nova fora dos tipos gerados
const db = supabase as any;

type Marca = { id: string; motivo: string; criado_em: string; criado_por: string | null; quem: string };

export function useNaoContratar(leadId: string | null | undefined) {
  return useQuery<Marca | null>({
    queryKey: ["nao-contratar", leadId],
    enabled: !!leadId,
    queryFn: async () => {
      const { data, error } = await db.from("lead_nao_contratar").select("id, motivo, criado_em, criado_por")
        .eq("lead_id", leadId).is("removido_em", null).maybeSingle();
      if (error) throw error;
      if (!data) return null;
      let quem = "Sistema";
      if (data.criado_por) {
        const { data: p } = await supabase.from("profiles").select("nome_completo").eq("id", data.criado_por).maybeSingle();
        quem = p?.nome_completo || "Alguém da equipe";
      }
      return { ...data, quem };
    },
  });
}

/** Faixa vermelha no topo da ficha. Não aparece quando o médico não tem a marca. */
export function NaoContratarAviso({ leadId }: { leadId: string | null | undefined }) {
  const { data } = useNaoContratar(leadId);
  if (!data) return null;
  return (
    <div role="alert" className="mx-4 mt-2 flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900">
      <Ban className="mt-0.5 h-4 w-4 shrink-0" />
      <p className="min-w-0 break-words">
        <strong>Não contratar.</strong> {data.motivo}
        <span className="text-red-800/80"> · {data.quem}, {format(new Date(data.criado_em), "dd/MM/yyyy", { locale: ptBR })}</span>
      </p>
    </div>
  );
}

export function NaoContratarSection({ leadId }: { leadId: string | null | undefined }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [motivo, setMotivo] = useState("");
  const [aberto, setAberto] = useState(false);
  const { data: marca, isLoading } = useNaoContratar(leadId);
  const pode = useQuery({
    queryKey: ["pode-marcar-nao-contratar", user?.id],
    enabled: !!user?.id,
    queryFn: async () => {
      const { data } = await db.rpc("pode_marcar_nao_contratar", { p_user: user!.id });
      return data === true;
    },
    staleTime: 10 * 60_000,
  });

  const marcar = useMutation({
    mutationFn: async () => {
      const { error } = await db.from("lead_nao_contratar").insert({ lead_id: leadId, motivo: motivo.trim(), criado_por: user?.id });
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["nao-contratar", leadId] });
      toast.success("Marcado como não contratar. O aviso aparece no topo da ficha.");
      setMotivo(""); setAberto(false);
    },
    onError: (e: Error) => toast.error(`Não gravou: ${e.message}`),
  });

  const tirar = useMutation({
    mutationFn: async () => {
      const { error } = await db.from("lead_nao_contratar").update({ removido_em: new Date().toISOString(), removido_por: user?.id }).eq("id", marca!.id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["nao-contratar", leadId] });
      toast.success("Marca retirada. O médico pode ser chamado de novo.");
    },
    onError: (e: Error) => toast.error(`Não gravou: ${e.message}`),
  });

  if (!leadId) return null;

  return (
    <div className={`space-y-3 rounded-lg border-2 p-4 ${marca ? "border-red-300 bg-red-50/60" : "border-border bg-muted/30"}`}>
      <div className="flex items-start gap-3">
        <div className={`rounded-full p-2 ${marca ? "bg-red-100 text-red-700" : "bg-muted text-muted-foreground"}`}>
          <Ban className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h4 className={`text-base font-semibold ${marca ? "text-red-700" : ""}`}>Não contratar</h4>
          {isLoading ? (
            <p className="text-sm text-muted-foreground">Verificando…</p>
          ) : marca ? (
            <div className="mt-1 space-y-1 text-sm">
              <p className="break-words">{marca.motivo}</p>
              <p className="text-xs text-muted-foreground">{marca.quem}, {format(new Date(marca.criado_em), "dd/MM/yyyy 'às' HH:mm", { locale: ptBR })}</p>
            </div>
          ) : (
            <p className="mt-0.5 text-sm text-muted-foreground">Sem restrição. Marque se a GSS decidiu não trabalhar mais com este médico.</p>
          )}
        </div>
      </div>

      {pode.data && (marca ? (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" className="gap-2" disabled={tirar.isPending}><Undo2 className="h-4 w-4" />Retirar a marca</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Retirar o "não contratar"?</AlertDialogTitle>
              <AlertDialogDescription>O aviso some da ficha e o médico pode ser chamado de novo. O motivo fica guardado no histórico.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction onClick={() => tirar.mutate()}>Retirar</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : (
        <AlertDialog open={aberto} onOpenChange={setAberto}>
          <AlertDialogTrigger asChild>
            <Button variant="outline" className="gap-2 border-red-300 text-red-700 hover:bg-red-50"><Ban className="h-4 w-4" />Marcar não contratar</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Marcar como não contratar</AlertDialogTitle>
              <AlertDialogDescription>Quem abrir a ficha verá o aviso e o motivo no topo, em qualquer aba.</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-2 py-2">
              <label htmlFor="motivo-nao-contratar" className="text-sm font-medium">Motivo</label>
              <Textarea id="motivo-nao-contratar" value={motivo} onChange={(e) => setMotivo(e.target.value)} rows={3}
                placeholder="Ex.: faltou a dois plantões sem avisar em out/2026" />
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setMotivo("")}>Cancelar</AlertDialogCancel>
              <AlertDialogAction onClick={(e) => { e.preventDefault(); marcar.mutate(); }} disabled={motivo.trim().length < 3 || marcar.isPending}
                className="bg-red-600 text-white hover:bg-red-700">
                {marcar.isPending ? "Gravando…" : "Marcar"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ))}
    </div>
  );
}

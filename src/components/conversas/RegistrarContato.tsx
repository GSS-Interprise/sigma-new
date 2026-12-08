import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * Registrar o que aconteceu fora do WhatsApp: ligação, proposta, reunião (Raul e Ramone, 08/12: o Vini ligou para o
 * Dr. Klaus, ele não gostou da proposta, e nada ficou no Sigma). Grava no histórico do lead e conta como resposta da
 * equipe: a conversa sai do atraso no Painel de conversas (RPC registrar_contato_lead). Atalho nas Conversas e no
 * prontuário do médico.
 */
const TIPOS = [
  { id: "ligacao", rotulo: "Ligação" },
  { id: "proposta", rotulo: "Proposta" },
  { id: "reuniao", rotulo: "Reunião" },
  { id: "outro", rotulo: "Outro" },
] as const;
const RESULTADOS = [
  { id: "interessado", rotulo: "Interessado" },
  { id: "nao_gostou_proposta", rotulo: "Não gostou da proposta" },
  { id: "sem_interesse", rotulo: "Sem interesse" },
  { id: "pediu_retorno", rotulo: "Pediu retorno" },
  { id: "outro", rotulo: "Outro" },
] as const;

type Props = {
  leadId: string | null;
  nome: string;
  conversationId?: string | null;
  campanhaPadraoId?: string | null;
  className?: string;
  /** botão só com ícone (cabeçalho apertado) */
  compacto?: boolean;
};

function Opcoes<T extends string>({ itens, valor, onChange, rotulo }: {
  itens: readonly { id: T; rotulo: string }[]; valor: T | null; onChange: (v: T) => void; rotulo: string;
}) {
  return (
    <div role="radiogroup" aria-label={rotulo} className="flex flex-wrap gap-1.5">
      {itens.map((i) => (
        <button key={i.id} type="button" role="radio" aria-checked={valor === i.id} onClick={() => onChange(i.id)}
          className={cn("h-8 rounded-full border px-3 text-sm transition-colors",
            valor === i.id ? "border-primary bg-primary text-primary-foreground" : "bg-background hover:bg-muted")}>
          {i.rotulo}
        </button>
      ))}
    </div>
  );
}

export function RegistrarContato({ leadId, nome, conversationId, campanhaPadraoId, className, compacto }: Props) {
  const qc = useQueryClient();
  const [aberto, setAberto] = useState(false);
  const [tipo, setTipo] = useState<(typeof TIPOS)[number]["id"]>("ligacao");
  const [resultado, setResultado] = useState<(typeof RESULTADOS)[number]["id"] | null>(null);
  const [campanha, setCampanha] = useState<string>("");
  const [texto, setTexto] = useState("");

  const { data: campanhas = [] } = useQuery({
    queryKey: ["registrar-contato-campanhas", leadId],
    enabled: aberto && !!leadId,
    queryFn: async () => {
      const { data } = await (supabase as any).from("campanha_leads").select("campanha_id, campanhas(nome)")
        .eq("lead_id", leadId).order("updated_at", { ascending: false }).order("id").limit(20);
      const vistos = new Set<string>();
      return ((data ?? []) as { campanha_id: string; campanhas: { nome: string } | null }[])
        .filter((c) => c.campanhas && !vistos.has(c.campanha_id) && vistos.add(c.campanha_id))
        .map((c) => ({ id: c.campanha_id, nome: c.campanhas!.nome }));
    },
  });

  const abrir = () => {
    setTipo("ligacao"); setResultado(null); setTexto(""); setCampanha(campanhaPadraoId ?? "");
    setAberto(true);
  };

  const registrar = useMutation({
    mutationFn: async () => {
      const { error } = await (supabase as any).rpc("registrar_contato_lead", {
        p_lead_id: leadId, p_tipo: tipo, p_resultado: resultado, p_texto: texto.trim() || null,
        p_campanha_id: campanha || null, p_conversation_id: conversationId ?? null, p_fones: [],
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success(`Registrado no histórico de ${nome}. A conversa saiu da fila de atraso.`);
      setAberto(false);
      qc.invalidateQueries({ queryKey: ["conversas-painel"] });
      qc.invalidateQueries({ queryKey: ["conversas-lista"] });
      qc.invalidateQueries({ queryKey: ["lead-historico-eventos", leadId] });
    },
    onError: (e: any) => toast.error(`Não consegui registrar: ${e?.message ?? "erro"}`),
  });

  const semAlvo = !leadId && !conversationId;
  return (
    <>
      <Button type="button" size="sm" variant="outline" className={cn("shrink-0", className)} onClick={abrir} disabled={semAlvo}
        title="Registrar ligação, proposta ou reunião feita fora do WhatsApp" aria-label="Registrar contato">
        <ClipboardCheck className={cn("h-4 w-4", !compacto && "mr-1.5")} />
        {!compacto && "Registrar contato"}
      </Button>
      <Dialog open={aberto} onOpenChange={setAberto}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Registrar contato com {nome}</DialogTitle>
            <DialogDescription>Fica no histórico do médico e tira a conversa da fila de atraso.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-sm font-medium">O que aconteceu</p>
              <Opcoes itens={TIPOS} valor={tipo} onChange={(v) => setTipo(v as typeof tipo)} rotulo="O que aconteceu" />
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Resultado</p>
              <Opcoes itens={RESULTADOS} valor={resultado} onChange={(v) => setResultado(v as NonNullable<typeof resultado>)} rotulo="Resultado" />
            </div>
            {leadId && (
              <div className="space-y-1.5">
                <label htmlFor="registrar-campanha" className="text-sm font-medium">Campanha <span className="font-normal text-muted-foreground">(opcional)</span></label>
                <select id="registrar-campanha" value={campanha} onChange={(e) => setCampanha(e.target.value)}
                  className="h-9 w-full rounded-md border bg-background px-2 text-sm">
                  <option value="">Nenhuma</option>
                  {campanhas.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
                </select>
              </div>
            )}
            <div className="space-y-1.5">
              <label htmlFor="registrar-texto" className="text-sm font-medium">O que foi conversado</label>
              <Textarea id="registrar-texto" rows={3} value={texto} onChange={(e) => setTexto(e.target.value)}
                placeholder="Ex.: achou o valor baixo para Guaramirim, topa se subir para R$ 900" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAberto(false)}>Cancelar</Button>
            <Button onClick={() => registrar.mutate()} disabled={!resultado || registrar.isPending}>
              {registrar.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Registrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

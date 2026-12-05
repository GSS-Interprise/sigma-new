// Proposta de campanha que o Claude dos sócios montou (MCP, ferramenta campanhas_propor_criacao, 05/12/2026).
// O Claude devolve o link /prospeccao?proposta=<id>; aqui a pessoa confere e confirma. Pergunta da tela: "crio esta
// campanha?". Mesmo cartão e mesma RPC do assistente do Sigma (assistente_confirmar, com o login de quem clica), mas
// num diálogo próprio: o robô do assistente só aparece para a lista de liberados, e o Claude dos sócios não depende dela.
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CartaoProposta, erroLegivel } from "./AssistenteSigma";
import type { Msg, Proposta } from "./AssistenteContext";

type Linha = { id: string; tipo: Proposta["tipo"]; resumo: Proposta["resumo"]; status: string; expira_em: string };

export function PropostaDoClaudeDialog() {
  const [params, setParams] = useSearchParams();
  const id = params.get("proposta");
  const [m, setM] = useState<Msg | null>(null);
  const [estado, setEstado] = useState<"carregando" | "pronto" | "erro">("carregando");
  const [aviso, setAviso] = useState<string | null>(null);

  useEffect(() => {
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return;
    let vivo = true;
    setEstado("carregando"); setAviso(null); setM(null);
    (async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tabela fora dos tipos gerados
      const { data, error } = await (supabase as any).from("assistente_propostas").select("id, tipo, resumo, status, expira_em").eq("id", id).maybeSingle();
      if (!vivo) return;
      if (error || !data) { setEstado("erro"); setAviso("Não achei essa proposta. Ela pode ser de outra pessoa: peça de novo ao Claude."); return; }
      const p = data as Linha;
      setM({ id: p.id, papel: "assistente", texto: "", proposta: { id: p.id, tipo: p.tipo, resumo: p.resumo } });
      if (p.status !== "pendente") setAviso("Essa proposta já foi decidida.");
      else if (new Date(p.expira_em) < new Date()) setAviso("A proposta venceu (2 h). Peça de novo ao Claude.");
      setEstado("pronto");
    })();
    return () => { vivo = false; };
  }, [id]);

  const fechar = () => {
    const p = new URLSearchParams(params);
    p.delete("proposta");
    setParams(p, { replace: true });
  };

  async function confirmar() {
    if (!m) return;
    setM({ ...m, decisao: { estado: "confirmando" } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- RPC fora dos tipos gerados
    const { data, error } = await (supabase as any).rpc("assistente_confirmar", { p_proposta_id: m.proposta!.id });
    if (error || !data?.ok) { setM({ ...m, decisao: { estado: "erro", texto: erroLegivel(error?.message || data?.erro || "erro") } }); return; }
    const r = data.resultado ?? {};
    setM({ ...m, decisao: {
      estado: "confirmada", campanhaId: r.campanha_id,
      texto: `Campanha criada ${r.status === "ativa" ? "e disparando" : "pausada"} com ${Number(r.leads ?? 0).toLocaleString("pt-BR")} médicos.`,
    } });
  }

  async function descartar() {
    if (!m) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- RPC fora dos tipos gerados
    await (supabase as any).rpc("assistente_descartar", { p_proposta_id: m.proposta!.id });
    setM({ ...m, decisao: { estado: "descartada" } });
  }

  if (!id) return null;
  // Proposta já decidida ou vencida: o cartão aparece sem os botões, com o motivo no lugar.
  const visivel = m && aviso && !m.decisao ? { ...m, decisao: { estado: "erro" as const, texto: aviso } } : m;

  return (
    <Dialog open onOpenChange={(v) => { if (!v) fechar(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Campanha proposta pelo Claude</DialogTitle>
          <DialogDescription>
            {m?.decisao?.estado === "confirmada" ? "Campanha criada no Sigma."
              : m?.decisao?.estado === "descartada" || aviso ? "Esta proposta não pode mais ser confirmada."
              : "Nada foi criado ainda. Confira e clique em Confirmar para criar."}
          </DialogDescription>
        </DialogHeader>
        {estado === "carregando" && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Carregando a proposta…</p>}
        {estado === "erro" && <p className="text-sm text-red-700">{aviso}</p>}
        {estado === "pronto" && visivel && (
          <CartaoProposta m={visivel} onConfirmar={confirmar} onDescartar={descartar} />
        )}
      </DialogContent>
    </Dialog>
  );
}

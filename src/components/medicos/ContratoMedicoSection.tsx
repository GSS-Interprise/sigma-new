// Contrato do médico na aba "Na GSS" (Projeto Ramone 5, 05/12/2026). Pergunta: "qual é o contrato dele?".
// Lê medico_documentos do tipo contrato_aditivo (os 140 que já estavam no Sigma, antes só na aba OLD para admin).
// Os contratos, aditivos, distratos e avisos de rescisão do Drive da GSS foram importados em 09/12/2026 (tipo contrato_aditivo).
// Ver: todos menos gestor de radiologia (07/12/2026, pode_ver_contrato_medico). Anexar: admin, gestor de captação e de contratos.
import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { ExternalLink, FileSignature, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ClausulaPrazo, frasePrazo, type ContratoPrazo } from "./ContratosVencendo";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- RPC nova fora dos tipos gerados
const db = supabase as any;

type Doc = { id: string; arquivo_nome: string; arquivo_path: string; url_externa: string | null; data_emissao: string | null; data_validade: string | null; created_at: string };

const BUCKET = "medicos-documentos";
const nomeSeguro = (n: string) => n.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-zA-Z0-9._-]/g, "_");

export function ContratoMedicoSection({ medicoId }: { medicoId: string }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);

  // Gestor de radiologia não vê contrato de médico (pedido da Ramone, 07/12/2026). O banco também barra (RLS restritiva em
  // medico_documentos e no bucket); aqui é para a seção sumir em vez de dizer "nenhum contrato".
  const podeVer = useQuery({
    queryKey: ["pode-ver-contrato-medico", user?.id],
    enabled: !!user?.id,
    queryFn: async () => (await db.rpc("pode_ver_contrato_medico", { p_user: user!.id })).data === true,
    staleTime: 10 * 60_000,
  });

  const q = useQuery({
    enabled: podeVer.data === true,
    queryKey: ["medico-contratos", medicoId],
    queryFn: async () => {
      const { data, error } = await supabase.from("medico_documentos")
        .select("id, arquivo_nome, arquivo_path, url_externa, data_emissao, data_validade, created_at")
        .eq("medico_id", medicoId).eq("tipo_documento", "contrato_aditivo")
        .order("created_at", { ascending: false }).order("id");
      if (error) throw error;
      return (data ?? []) as Doc[];
    },
  });
  // Prazo e rescisão de cada contrato (vw_medico_contratos_prazo, 10/12/2026): só os documentos do tipo contrato têm linha;
  // aditivo, distrato e procuração aparecem sem a frase de prazo.
  const prazos = useQuery({
    enabled: podeVer.data === true,
    queryKey: ["medico-contratos-prazo", medicoId],
    queryFn: async () => {
      const { data, error } = await db.from("vw_medico_contratos_prazo")
        .select("id, medico_id, medico_nome, arquivo_nome, contrato_codigo, contrato_inicio, fim_prazo, proximo_fim, renova_auto, aviso_previo, aviso_dias, clausula_prazo, situacao")
        .eq("medico_id", medicoId).order("id");
      if (error) throw error;
      return new Map(((data ?? []) as ContratoPrazo[]).map((c) => [c.id, c]));
    },
  });
  // Mesmos papéis da regra de inserção de medico_documentos.
  const pode = useQuery({
    queryKey: ["pode-marcar-nao-contratar", user?.id],
    enabled: !!user?.id,
    queryFn: async () => (await db.rpc("pode_marcar_nao_contratar", { p_user: user!.id })).data === true,
    staleTime: 10 * 60_000,
  });

  const anexar = useMutation({
    mutationFn: async (file: File) => {
      const path = `${medicoId}/${Date.now()}_${nomeSeguro(file.name)}`;
      const up = await supabase.storage.from(BUCKET).upload(path, file, { contentType: file.type });
      if (up.error) throw up.error;
      const { data, error } = await supabase.from("medico_documentos").insert({
        medico_id: medicoId, arquivo_path: path, arquivo_nome: file.name, tipo_documento: "contrato_aditivo", uploaded_by: user?.id,
      }).select("id").single();
      if (error) throw error;
      // Lê o texto para a IA saber do contrato (medico-contrato-ler). Sem esperar: OCR de escaneado leva até 2 min, e
      // se a chamada falhar o cron medico-contratos-ler pega em até 10 min.
      supabase.functions.invoke("medico-contrato-ler", { body: { documento_ids: [data.id] } }).catch(() => {});
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["medico-contratos", medicoId] }); toast.success("Contrato anexado. A IA passa a responder sobre ele em instantes."); },
    onError: (e: Error) => toast.error(`Não anexou: ${e.message}`),
  });

  async function abrir(d: Doc) {
    if (d.url_externa) { window.open(d.url_externa, "_blank", "noopener"); return; }
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(d.arquivo_path, 3600);
    if (error || !data) { toast.error("Não deu para abrir o arquivo."); return; }
    window.open(data.signedUrl, "_blank", "noopener");
  }

  if (podeVer.data !== true) return null;

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><FileSignature className="h-4 w-4 text-muted-foreground" />Contratos, aditivos e rescisões</h3>
        {pode.data && (
          <>
            <input ref={input} type="file" accept=".pdf,.doc,.docx,image/*" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) anexar.mutate(f); e.target.value = ""; }} />
            <Button variant="outline" size="sm" className="gap-1.5" disabled={anexar.isPending} onClick={() => input.current?.click()}>
              {anexar.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              Anexar contrato
            </Button>
          </>
        )}
      </div>
      {q.isLoading ? <Skeleton className="h-12 w-full" />
        : q.error ? <p className="text-sm text-red-700">Não deu para carregar os contratos: {(q.error as Error).message}</p>
        : !q.data!.length ? (
          <p className="rounded-md border border-dashed px-3 py-3 text-sm text-muted-foreground">
            Nenhum contrato deste médico no Sigma. O Drive da GSS já foi importado (09/12/2026): se ele tem contrato, anexe aqui.
          </p>
        ) : (
          <ul className="divide-y rounded-md border">
            {q.data!.map((d) => {
              const p = prazos.data?.get(d.id);
              const logo = p?.situacao === "vence_logo" || p?.situacao === "renova_logo";
              return (
                <li key={d.id} className="px-3 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium" title={d.arquivo_nome}>{d.arquivo_nome}</p>
                      {p ? (
                        <p className={`text-xs ${logo ? "font-medium text-amber-800 dark:text-amber-200" : "text-muted-foreground"}`}>{frasePrazo(p)}</p>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          Anexado em {format(new Date(d.created_at), "dd/MM/yyyy", { locale: ptBR })}
                          {d.data_validade ? ` · vale até ${format(new Date(`${d.data_validade}T12:00:00`), "dd/MM/yyyy", { locale: ptBR })}` : ""}
                        </p>
                      )}
                    </div>
                    <Button variant="ghost" size="sm" className="shrink-0 gap-1.5" onClick={() => abrir(d)}>
                      <ExternalLink className="h-3.5 w-3.5" />Abrir
                    </Button>
                  </div>
                  {p && <ClausulaPrazo texto={p.clausula_prazo} />}
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}

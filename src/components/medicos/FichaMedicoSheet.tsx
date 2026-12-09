// Ficha do médico do corpo clínico (09/12/2026, pedido do Raul e da Ramone: "clicar no médico e ver a vida dele na GSS").
// Pergunta da tela: "Quem é esse médico para a GSS?" Quem usa: contratos, escalas e diretoria, antes de chamar o médico
// para um plantão, renovar ou rescindir.
// Ordem: onde trabalhou (HistoricoGssMedico, RPC medico_historico_gss) > contratos, aditivos e rescisões (PDFs do Drive,
// que a IA lê) > cadastro. Editar continua no prontuário (LeadProntuarioDialog): esta ficha só lê.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { ExternalLink, FileText, Pencil, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatarEspecialidade } from "@/lib/especialidades";
import { formatPhoneForDisplay } from "@/lib/phoneUtils";
import { useAssistenteLiberado } from "@/hooks/useAssistenteLiberado";
import { useAssistente } from "@/components/assistente/AssistenteContext";
import { HistoricoGssMedico } from "./HistoricoGssMedico";
import { RegistroProfissionalCard } from "./RegistroProfissionalCard";
import { ContratoMedicoSection } from "./ContratoMedicoSection";

export type MedicoDaFicha = {
  id: string;
  nome_completo: string;
  especialidade?: string[] | null;
  crm?: string | null;
  cpf?: string | null;
  email?: string | null;
  phone_e164?: string | null;
  status_medico?: string | null;
  status_contrato?: string | null;
  status_documentacao?: string | null;
  prestador_nao_medico?: boolean | null;
  created_at?: string | null;
  lead_id?: string | null;
  unidades_vinculadas?: Array<{ id: string; cliente_nome: string; unidade_nome: string; unidade_codigo?: string }>;
};

const BUCKET = "medicos-documentos";
const TIPO: Record<string, string> = {
  diploma: "Diploma", certificado: "Certificado", rg: "RG", cpf: "CPF", crm: "CRM", rqe: "RQE",
  titulo_especialista: "Título de especialista", comprovante_residencia: "Comprovante de residência", certidao: "Certidão",
  carta_recomendacao: "Carta de recomendação", link_externo: "Link externo", outro: "Outro",
};

const PARTICULAS = new Set(["de", "da", "do", "dos", "das", "e"]);
/** "Maria da Silva Souza" → "MS". */
export function iniciais(nome: string): string {
  const ps = nome.trim().split(/\s+/).filter((p) => p && !PARTICULAS.has(p.toLowerCase()));
  if (!ps.length) return "?";
  return ((ps[0][0] ?? "") + (ps.length > 1 ? ps[ps.length - 1][0] : "")).toUpperCase();
}

const primeiraMaiuscula = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** Status do médico e do contrato num rótulo só: o que importa é se ele pode ser escalado. */
export function situacaoDoMedico(m: Pick<MedicoDaFicha, "status_medico" | "status_contrato">): { texto: string; tom: "ok" | "aviso" | "neutro" } {
  const med = (m.status_medico ?? "").toLowerCase();
  const con = (m.status_contrato ?? "").toLowerCase();
  if (med === "inativo") return { texto: "Inativo", tom: "neutro" };
  if (med === "suspenso") return { texto: "Suspenso", tom: "aviso" };
  if (con === "ativo") return { texto: "Contrato ativo", tom: "ok" };
  if (con) return { texto: `Contrato ${con === "pendente" ? "pendente" : primeiraMaiuscula(con).toLowerCase()}`, tom: "aviso" };
  return { texto: "Status não definido", tom: "neutro" };
}

const TOM: Record<string, string> = {
  ok: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  aviso: "bg-amber-50 text-amber-900 ring-amber-200",
  neutro: "bg-muted text-muted-foreground ring-border",
};

export function SituacaoMedico({ medico }: { medico: Pick<MedicoDaFicha, "status_medico" | "status_contrato"> }) {
  const s = situacaoDoMedico(medico);
  return <span className={`inline-block max-w-full rounded-full px-2 py-0.5 text-xs font-medium leading-snug ring-1 ring-inset ${TOM[s.tom]}`}>{s.texto}</span>;
}

export function FichaMedicoSheet({
  medico, open, onOpenChange, onEditar,
}: {
  medico: MedicoDaFicha | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onEditar: (m: MedicoDaFicha) => void;
}) {
  const roboLiberado = useAssistenteLiberado();
  const { pedir } = useAssistente();

  const esp = useMemo(() => (medico?.especialidade ?? []).filter(Boolean).map(formatarEspecialidade), [medico]);
  if (!medico) return null;
  const nome = medico.nome_completo;
  const linhaApoio = [
    esp.length ? esp.join(", ") : medico.prestador_nao_medico ? "Prestador de serviço" : "Sem especialidade",
    medico.crm ? (/^crm/i.test(medico.crm) ? medico.crm : `CRM ${medico.crm}`) : null,
    medico.phone_e164 ? formatPhoneForDisplay(medico.phone_e164) : null,
  ].filter(Boolean).join(" · ");

  const perguntar = (texto: string) => { pedir(texto); };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-[880px]">
        <header className="border-b px-6 pb-4 pt-6">
          <div className="flex items-start gap-4 pr-8">
            <div aria-hidden className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-base font-semibold text-primary">
              {iniciais(nome)}
            </div>
            <div className="min-w-0 flex-1">
              <SheetTitle className="truncate text-xl" title={nome}>{nome}</SheetTitle>
              <SheetDescription className="mt-0.5 line-clamp-2 text-sm" title={linhaApoio}>{linhaApoio}</SheetDescription>
              <div className="mt-2"><SituacaoMedico medico={medico} /></div>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="gap-1.5" onClick={() => onEditar(medico)}>
              <Pencil className="h-3.5 w-3.5" />Editar cadastro
            </Button>
            {roboLiberado && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="outline" className="gap-1.5"><Sparkles className="h-3.5 w-3.5" />Perguntar à IA</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-80">
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">A IA lê os contratos e as escalas dele</DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => perguntar(`Como funciona a rescisão do contrato de ${nome}? Prazo de aviso, multa e o que já foi assinado (distrato ou aviso de rescisão).`)}>
                    Como funciona a rescisão dele?
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => perguntar(`Qual é o valor, o objeto e a vigência do contrato de ${nome}? Tem aditivo?`)}>
                    Valor, vigência e aditivos do contrato
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => perguntar(`Quais são os próximos plantões de ${nome}?`)}>
                    Próximos plantões dele
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </header>

        <Tabs defaultValue="na-gss" className="flex min-h-0 flex-1 flex-col">
          <TabsList className="mx-6 mt-4 grid w-auto shrink-0 grid-cols-3">
            <TabsTrigger value="na-gss">Onde trabalhou</TabsTrigger>
            <TabsTrigger value="documentos">Contratos e documentos</TabsTrigger>
            <TabsTrigger value="cadastro">Cadastro</TabsTrigger>
          </TabsList>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 pt-4">
            <TabsContent value="na-gss" className="mt-0 space-y-6">
              <HistoricoGssMedico medicoId={medico.id} />
              {/* CRM e vínculos no CNES (09/12/2026): onde o médico trabalha em qualquer lugar, não só pela GSS. É o que
                  responde "quem já trabalhou no Bahia Sul Mulher" quando o hospital não está em nenhuma escala. */}
              {medico.lead_id
                ? <RegistroProfissionalCard leadId={medico.lead_id} />
                : <p className="text-sm text-muted-foreground">Sem cadastro de contato ligado: o CNES deste médico não foi consultado.</p>}
            </TabsContent>
            <TabsContent value="documentos" className="mt-0 space-y-6">
              <ContratoMedicoSection medicoId={medico.id} />
              <OutrosDocumentos medicoId={medico.id} />
            </TabsContent>
            <TabsContent value="cadastro" className="mt-0"><Cadastro medico={medico} esp={esp} /></TabsContent>
          </div>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}

type DocCadastro = { id: string; arquivo_nome: string; arquivo_path: string; url_externa: string | null; tipo_documento: string; data_validade: string | null };

function OutrosDocumentos({ medicoId }: { medicoId: string }) {
  const q = useQuery({
    queryKey: ["medico-docs-cadastro", medicoId],
    queryFn: async () => {
      const { data, error } = await supabase.from("medico_documentos")
        .select("id, arquivo_nome, arquivo_path, url_externa, tipo_documento, data_validade")
        .eq("medico_id", medicoId).neq("tipo_documento", "contrato_aditivo")
        .order("tipo_documento").order("created_at", { ascending: false }).order("id");
      if (error) throw error;
      return (data ?? []) as DocCadastro[];
    },
  });

  async function abrir(d: DocCadastro) {
    if (d.url_externa) { window.open(d.url_externa, "_blank", "noopener"); return; }
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(d.arquivo_path, 3600);
    if (error || !data) { toast.error("Não deu para abrir o arquivo."); return; }
    window.open(data.signedUrl, "_blank", "noopener");
  }

  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4 text-muted-foreground" />Documentos de cadastro</h3>
      {q.isLoading ? <Skeleton className="h-12 w-full" />
        : q.error ? <p className="text-sm text-red-700">Não deu para carregar os documentos: {(q.error as Error).message}</p>
        : !q.data!.length ? (
          <p className="rounded-md border border-dashed px-3 py-3 text-sm text-muted-foreground">
            Nenhum documento de cadastro (RG, CRM, diploma) no Sigma. Anexe em Editar cadastro.
          </p>
        ) : (
          <ul className="divide-y rounded-md border">
            {q.data!.map((d) => (
              <li key={d.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium" title={d.arquivo_nome}>{d.arquivo_nome}</p>
                  <p className="text-xs text-muted-foreground">
                    {TIPO[d.tipo_documento] ?? d.tipo_documento}
                    {d.data_validade ? ` · vale até ${format(new Date(`${d.data_validade}T12:00:00`), "dd/MM/yyyy")}` : ""}
                  </p>
                </div>
                <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => abrir(d)}><ExternalLink className="h-3.5 w-3.5" />Abrir</Button>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

function Cadastro({ medico, esp }: { medico: MedicoDaFicha; esp: string[] }) {
  const unidades = (medico.unidades_vinculadas ?? []).map((u) => [u.cliente_nome, u.unidade_codigo, u.unidade_nome].filter(Boolean).join(" · "));
  const itens: Array<[string, string]> = [
    ["CRM", medico.crm || "—"],
    ["CPF", medico.cpf || "—"],
    ["Telefone", medico.phone_e164 ? formatPhoneForDisplay(medico.phone_e164) : "—"],
    ["E-mail", medico.email || "—"],
    ["Especialidades", esp.length ? esp.join(", ") : "—"],
    ["Documentação", medico.status_documentacao ? primeiraMaiuscula(medico.status_documentacao) : "—"],
    ["Unidades vinculadas", unidades.length ? unidades.join("; ") : "Nenhuma"],
    ["No cadastro desde", medico.created_at ? format(new Date(medico.created_at), "dd/MM/yyyy") : "—"],
  ];
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
      {itens.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{k}</dt>
          <dd className="mt-0.5 break-words font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

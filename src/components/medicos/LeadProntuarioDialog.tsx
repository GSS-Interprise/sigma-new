import { useState, useEffect, useRef, useCallback } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";
import { lerErroCadastroLead } from "@/lib/erroCadastroLead";
import {
  User, FileText, History, UserCheck, ExternalLink,
  ArrowRight, CheckCircle2, Send, CreditCard, Landmark,
  FileSignature, Calendar, Stethoscope, Phone, Mail, MapPin,
  Building2, Globe, Heart, IdCard, Save, Briefcase, Home, Import,
  ClipboardCheck, Award, FolderArchive, Activity, Undo2, AlertTriangle,
  XCircle, Brain, BadgeCheck, GraduationCap
} from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DocumentacaoTab } from "./DocumentacaoTab";
import { ProntuarioTab } from "./ProntuarioTab";
import { ImportarLeadTextoDialog } from "./ImportarLeadTextoDialog";
import { RegiaoInteresseDialog } from "@/components/disparos/RegiaoInteresseDialog";
import { formatPhoneForDisplay, normalizeToE164, splitPhonesForStorage, isInativoPhone, stripInativoPrefix, INATIVO_PREFIX } from "@/lib/phoneUtils";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { useNavigate, useLocation } from "react-router-dom";
import { usePermissions } from "@/hooks/usePermissions";
import { LeadPropostasSection } from "./LeadPropostasSection";
import { LeadHistoricoAnotacoesSection } from "./LeadHistoricoAnotacoesSection";
import { LeadPerfilIaSection } from "./LeadPerfilIaSection";
import { LeadTimelineUnificadoSection } from "./LeadTimelineUnificadoSection";
import { HistoricoGssMedico } from "./HistoricoGssMedico";
import { RegistroProfissionalCard } from "./RegistroProfissionalCard";
import { CurriculoMedico } from "./CurriculoMedico";
import { LeadAnexosSection, enviarAnexosDoLead } from "./LeadAnexosSection";
import { LeadLinksExternosSection } from "./LeadLinksExternosSection";
import { LeadAtividadesPanel } from "./LeadAtividadesPanel";
import { LeadChannelsSidebar } from "./LeadChannelsSidebar";
import { atualizarStatusLead, registrarConversaoMedico, registrarEdicaoLead, registrarCriacaoLead, registrarDesconversaoParaLead, registrarReprocessamentoKanban } from "@/lib/leadHistoryLogger";
import { EspecialidadesRqeEditor } from "./EspecialidadesRqeEditor";
import { useEspecialidades } from "@/hooks/useEspecialidades";
import { EspecialidadeRqe, formatarEspecialidade, lerRqeDoTexto, linhaIncompleta, rqeSoNumero } from "@/lib/especialidades";
import { UnidadeMultiSelect } from "./UnidadeMultiSelect";
import { BlacklistSection } from "./BlacklistSection";
import { BloqueioTemporarioSection } from "./BloqueioTemporarioSection";
import { NaoContratarAviso, NaoContratarSection } from "./NaoContratar";
import { ContratoMedicoSection } from "./ContratoMedicoSection";
import { LeadEtiquetasDropdown } from "./LeadEtiquetasDropdown";
import { PhoneEmailArrayFields } from "@/components/leads/PhoneEmailArrayFields";
import { useLeadHistoricoUnreadCount } from "@/hooks/useLeadHistoricoVisualizacoes";
import { MedicoCondicoesCard, MedicoNaoAssinou } from "./MedicoCondicoesCard";
import { MODALIDADES_CONTRATO, camposObrigatoriosConversao, dadosConversaoDoLead, modalidadeExigePJ, pendenciasConversao } from "@/lib/conversaoMedico";

export interface LeadProntuarioDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  leadId: string | null;
  isNewLead?: boolean;
  createAsCorpoClinico?: boolean;
  /** CPF pré-preenchido ao criar novo lead via CpfGateDialog */
  initialCpf?: string;
  /** CNPJ pré-preenchido ao criar novo lead PJ via CpfGateDialog */
  initialCnpj?: string;
  /** Depois de criar o lead, em vez de fechar, o pai abre o prontuário dele (Kanban de Médicos). */
  onLeadCriado?: (leadId: string) => void;
  /** Médico repetido: o aviso ganha o botão "Abrir cadastro" e o pai troca para o cadastro que já existe. */
  onAbrirExistente?: (leadId: string) => void;
}

// Relê o lead e as propostas no banco (não no que está na tela, que pode estar velho) e recusa o envio a Contratos se
// faltar algo da trava (src/lib/conversaoMedico.ts). Roda antes de qualquer gravação: nada fica pela metade.
async function lerLeadCompletoParaContratos(leadId: string) {
  const [{ data: leadAtual, error: leadErr }, { data: propostasAtuais, error: propErr }] = await Promise.all([
    supabase.from('leads').select('*').eq('id', leadId).single(),
    supabase.from('proposta').select('id, proposta_itens(valor_medico)').eq('lead_id', leadId),
  ]);
  if (leadErr) throw leadErr;
  if (propErr) throw propErr;
  const pendencias = pendenciasConversao(dadosConversaoDoLead(leadAtual, propostasAtuais));
  if (pendencias.length > 0) {
    throw new Error(`Não dá para enviar a Contratos. Falta: ${pendencias.join(', ')}.`);
  }
  return leadAtual;
}

// Estilo para inputs invisíveis que mostram borda apenas no hover/focus
const invisibleInputClass = "border-transparent bg-transparent hover:border-input hover:bg-muted/30 focus:border-input focus:bg-muted/30 transition-all h-8 px-2";

export function LeadProntuarioDialog({ open, onOpenChange, leadId, isNewLead = false, createAsCorpoClinico = false, initialCpf, initialCnpj, onLeadCriado, onAbrirExistente }: LeadProntuarioDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { isAdmin, isLeader, userRoles } = usePermissions();
  const isGestorContratos = userRoles?.some(r => r.role === 'gestor_contratos');
  const canViewOld = isAdmin || isLeader || isGestorContratos;
  const [activeTab, setActiveTab] = useState("dados");
  const [editedData, setEditedData] = useState<Record<string, any>>({});
  const [hasChanges, setHasChanges] = useState(false);
  // Especialidades com o RQE de cada uma (lead_especialidades). Salvas pela RPC
  // salvar_especialidades_lead, que também atualiza os campos antigos do lead e do médico.
  const [espRqe, setEspRqe] = useState<EspecialidadeRqe[]>([]);
  // arquivos escolhidos no cadastro de lead novo: só sobem depois que o lead existe
  const [anexosPendentes, setAnexosPendentes] = useState<File[]>([]);
  const [espRqeOriginal, setEspRqeOriginal] = useState<string>('[]');
  const { data: catalogoEspecialidades = [] } = useEspecialidades();
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [sidebarConversaId, setSidebarConversaId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  
  // Check if we're on the medicos page (corpo clínico context)
  const isOnMedicosPage = location.pathname.startsWith('/medicos');
  
  // Approval checkboxes for Corpo Médico conversion
  const [aprovacaoContrato, setAprovacaoContrato] = useState(false);
  const [aprovacaoDocumentacao, setAprovacaoDocumentacao] = useState(false);
  const [aprovacaoCadastro, setAprovacaoCadastro] = useState(false);
  const [statusMedico, setStatusMedico] = useState<string>('Ativo');
  const [hasApprovalChanges, setHasApprovalChanges] = useState(false);
  
  // Desconversão state
  const [motivoDesconversao, setMotivoDesconversao] = useState('');
  const [showDesconversaoForm, setShowDesconversaoForm] = useState(false);
  
  // Descarte de Lead state (para Acompanhamento)
  const [motivoDescarte, setMotivoDescarte] = useState('');
  const [showDescarteForm, setShowDescarteForm] = useState(false);
  
  // Conversão Lead -> Médico state
  const [motivoConversao, setMotivoConversao] = useState('');
  const [showConversaoForm, setShowConversaoForm] = useState(false);
  const [showConversaoConfirmDialog, setShowConversaoConfirmDialog] = useState(false);
  
  // Checkboxes obrigatórios para conversão Lead -> Médico (igual ao padrão Corpo Clínico)
  const [checkLeadDadosCompletos, setCheckLeadDadosCompletos] = useState(false);
  const [checkLeadDocumentosVerificados, setCheckLeadDocumentosVerificados] = useState(false);
  const [checkLeadPropostaAceita, setCheckLeadPropostaAceita] = useState(false);
  
  // Aprovação Corpo Clínico state
  const [motivoAprovacao, setMotivoAprovacao] = useState('');
  
  // Reprocessar Médico state (novo processo no Kanban mantendo corpo clínico)
  const [motivoReprocessamento, setMotivoReprocessamento] = useState('');
  const [showReprocessamentoForm, setShowReprocessamentoForm] = useState(false);
  
  // Desconverter do Corpo Clínico state
  const [motivoDesconversaoCorpo, setMotivoDesconversaoCorpo] = useState('');
  const [showDesconversaoCorpoForm, setShowDesconversaoCorpoForm] = useState(false);
  
  // Região de Interesse dialog
  const [showRegiaoInteresse, setShowRegiaoInteresse] = useState(false);

  // Etiquetas state
  const [leadTags, setLeadTags] = useState<string[]>([]);
  
  // Canal de Conversão state (para BI de tipo de conversão)
  const [canalConversao, setCanalConversao] = useState<string>('');
  
  // Validação JUS - imagem obrigatória para conversão
  const [jusImageFile, setJusImageFile] = useState<File | null>(null);
  const [jusImagePreview, setJusImagePreview] = useState<string | null>(null);
  const jusFileInputRef = useRef<HTMLInputElement>(null);
  
  // Check if we're on acompanhamento context
  const isOnAcompanhamentoPage = location.pathname.includes('/disparos/acompanhamento');

  // Historico unread count for badge
  const { unreadCount: historicoUnreadCount } = useLeadHistoricoUnreadCount(leadId);

  // Auto-resize textarea
  const adjustTextareaHeight = useCallback(() => {
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.height = 'auto';
      textarea.style.height = `${textarea.scrollHeight}px`;
    }
  }, []);

  // JUS image handlers
  const handleJusImageSelect = useCallback((file: File) => {
    if (!file.type.startsWith('image/')) {
      toast.error('Apenas imagens são permitidas');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error('Imagem deve ter no máximo 10MB');
      return;
    }
    setJusImageFile(file);
    const reader = new FileReader();
    reader.onload = (e) => setJusImagePreview(e.target?.result as string);
    reader.readAsDataURL(file);
  }, []);

  const handleJusPaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) handleJusImageSelect(file);
        return;
      }
    }
  }, [handleJusImageSelect]);

  const handleJusDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file && file.type.startsWith('image/')) {
      handleJusImageSelect(file);
    }
  }, [handleJusImageSelect]);

  // Global paste listener for JUS image when conversion form is open
  useEffect(() => {
    if (!showConversaoForm) return;
    const handleGlobalPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) handleJusImageSelect(file);
          return;
        }
      }
    };
    document.addEventListener('paste', handleGlobalPaste);
    return () => document.removeEventListener('paste', handleGlobalPaste);
  }, [showConversaoForm, handleJusImageSelect]);

  // Fetch lead data with related info
  const { data: lead, isLoading: loadingLead } = useQuery({
    queryKey: ['lead-prontuario', leadId],
    queryFn: async () => {
      if (!leadId) return null;
      
      const { data, error } = await supabase
        .from('leads')
        .select(`
          *,
          licitacao_origem:licitacoes!leads_licitacao_origem_id_fkey(id, numero_edital, orgao, objeto),
          contrato_origem:contratos!leads_contrato_origem_id_fkey(id, codigo_contrato, objeto_contrato),
          servico_origem:servico!leads_servico_origem_id_fkey(id, nome, especialidade)
        `)
        .eq('id', leadId)
        .single();
      
      if (error) throw error;
      return data;
    },
    enabled: !!leadId && open,
  });

  // Query para verificar se existe proposta vinculada
  const { data: propostas, refetch: refetchPropostas } = useQuery({
    queryKey: ['lead-propostas-count', leadId],
    queryFn: async () => {
      if (!leadId) return [];
      // valor_medico dos itens: a trava de conversão exige proposta com o valor que o médico vai receber
      const { data, error } = await supabase
        .from('proposta')
        .select('id, proposta_itens(valor_medico)')
        .eq('lead_id', leadId);
      if (error) throw error;
      return data || [];
    },
    enabled: !!leadId && open,
  });

  // Os valores da proposta são editados na aba Propostas: ao abrir a Conversão, relê para a checklist não ficar velha
  useEffect(() => {
    if (activeTab === 'conversao' && leadId && open) void refetchPropostas();
  }, [activeTab, leadId, open, refetchPropostas]);

  // Query para buscar propostas de disparos que o lead participou (para sugerir na conversão)
  const { data: disparosRecentes } = useQuery({
    queryKey: ['lead-disparos-recentes', leadId, lead?.phone_e164],
    queryFn: async () => {
      if (!leadId && !lead?.phone_e164) return [];
      
      // Buscar contatos de disparos pelo lead_id ou telefone
      let query = supabase
        .from('disparos_contatos')
        .select(`
          id,
          campanha_id,
          data_envio,
          status,
          campanha:disparos_campanhas!disparos_contatos_campanha_id_fkey(
            id,
            nome,
            proposta_id,
            created_at
          )
        `)
        .order('data_envio', { ascending: false })
        .limit(10);
      
      // Filtrar por lead_id ou telefone
      if (leadId) {
        const telefone = lead?.phone_e164?.replace('+', '');
        if (telefone) {
          query = query.or(`lead_id.eq.${leadId},telefone_e164.eq.${telefone}`);
        } else {
          query = query.eq('lead_id', leadId);
        }
      }
      
      const { data, error } = await query;
      if (error) throw error;
      
      // Buscar detalhes das propostas únicas
      const propostaIds = [...new Set(data?.map(d => d.campanha?.proposta_id).filter(Boolean))];
      if (propostaIds.length === 0) return [];
      
      const { data: propostasData, error: propostasError } = await supabase
        .from('proposta')
        .select(`
          id,
          descricao,
          nome,
          status,
          tipo,
          valor,
          lead_id,
          contrato:contratos!proposta_contrato_id_fkey(
            id,
            codigo_contrato,
            cliente:clientes!contratos_cliente_id_fkey(nome_empresa)
          ),
          unidade:unidades!proposta_unidade_id_fkey(id, nome)
        `)
        .in('id', propostaIds);
      
      if (propostasError) throw propostasError;
      
      // Combinar dados de disparos com propostas
      const disparosComPropostas = data?.map(disparo => ({
        ...disparo,
        propostaDetalhes: propostasData?.find(p => p.id === disparo.campanha?.proposta_id)
      })).filter(d => d.propostaDetalhes);
      
      return disparosComPropostas || [];
    },
    enabled: (!!leadId || !!lead?.phone_e164) && open,
  });

  // Initialize editedData when lead loads or when creating new lead
  useEffect(() => {
    if (isNewLead && open) {
      setAnexosPendentes([]);
      // Initialize empty form for new lead (pré-preenche CPF se fornecido pelo CpfGateDialog)
      setEditedData({
        nome: '',
        especialidade: '',
        especialidades: [],
        unidades_vinculadas: [],
        crm: '',
        rqe: '',
        email: '',
        phone_e164: '',
        telefones_adicionais: [],
        whatsapp_phones: [],
        data_nascimento: '',
        data_formatura: '',
        nacionalidade: '',
        naturalidade: '',
        estado_civil: '',
        rg: '',
        cpf: initialCpf || '',
        endereco: '',
        cep: '',
        cidade: '',
        uf: '',
        cnpj: initialCnpj || '',
        banco: '',
        agencia: '',
        conta_corrente: '',
        chave_pix: '',
        modalidade_contrato: '',
        representante_legal_nome: '',
        representante_legal_email: '',
        local_prestacao_servico: '',
        data_inicio_contrato: '',
        valor_contrato: '',
        especificacoes_contrato: '',
        observacoes: '',
        status_medico: 'Ativo',
        status_contrato: 'Ativo',
      });
      setLeadTags([]);
      setHasChanges(!!initialCpf || !!initialCnpj);
    } else if (lead) {
      setEditedData({
        nome: lead.nome || '',
        especialidade: lead.especialidade || '',
        especialidades: (lead as any).especialidades || [],
        unidades_vinculadas: (lead as any).unidades_vinculadas || [],
        crm: lead.crm || '',
        rqe: lead.rqe || '',
        email: lead.email || '',
        phone_e164: lead.phone_e164 || '',
        telefones_adicionais: lead.telefones_adicionais || [],
        whatsapp_phones: (lead as any).whatsapp_phones || [],
        data_nascimento: lead.data_nascimento || '',
        data_formatura: (lead as any).data_formatura || '',
        nacionalidade: lead.nacionalidade || '',
        naturalidade: lead.naturalidade || '',
        estado_civil: lead.estado_civil || '',
        rg: lead.rg || '',
        cpf: lead.cpf || '',
        endereco: lead.endereco || '',
        cep: lead.cep || '',
        cidade: (lead as any).cidade || '',
        uf: lead.uf || '',
        cnpj: lead.cnpj || '',
        banco: lead.banco || '',
        agencia: lead.agencia || '',
        conta_corrente: lead.conta_corrente || '',
        chave_pix: lead.chave_pix || '',
        modalidade_contrato: lead.modalidade_contrato || '',
        representante_legal_nome: lead.representante_legal_nome || '',
        representante_legal_email: lead.representante_legal_email || '',
        local_prestacao_servico: lead.local_prestacao_servico || '',
        data_inicio_contrato: lead.data_inicio_contrato || '',
        valor_contrato: lead.valor_contrato || '',
        especificacoes_contrato: lead.especificacoes_contrato || '',
        observacoes: lead.observacoes || '',
        status_medico: (lead as any).status_medico || 'Ativo',
        status_contrato: (lead as any).status_contrato || 'Ativo',
      });
      setLeadTags((lead as any).tags || []);
      setHasChanges(false);
      setTimeout(adjustTextareaHeight, 0);
    }
  }, [lead, isNewLead, open, adjustTextareaHeight]);

  const { data: espRqeBanco } = useQuery({
    queryKey: ['lead-especialidades-rqe', leadId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('lead_especialidades')
        .select('especialidade_id, rqe, sem_rqe, especialidades(nome)')
        .eq('lead_id', leadId!);
      if (error) throw error;
      return (data || [])
        .map((r: any) => ({
          especialidade_id: r.especialidade_id,
          nome: r.especialidades?.nome || '',
          rqe: r.rqe || '',
          sem_rqe: !!r.sem_rqe,
        }))
        .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')) as EspecialidadeRqe[];
    },
    enabled: !!leadId && open && !isNewLead,
  });

  useEffect(() => {
    if (isNewLead && open) {
      setEspRqe([]);
      setEspRqeOriginal('[]');
    } else if (espRqeBanco) {
      setEspRqe(espRqeBanco);
      setEspRqeOriginal(JSON.stringify(espRqeBanco));
    }
  }, [espRqeBanco, isNewLead, open]);

  const resumoEspRqe = (lista: EspecialidadeRqe[]) =>
    lista.map(l => `${formatarEspecialidade(l.nome)} - ${l.sem_rqe ? 'sem RQE' : 'RQE ' + (l.rqe || '?')}`).join(', ');

  const handleEspRqeChange = (lista: EspecialidadeRqe[]) => {
    setEspRqe(lista);
    setHasChanges(true);
  };

  const salvarEspRqe = async (idDoLead: string) => {
    const { error } = await supabase.rpc('salvar_especialidades_lead' as any, {
      p_lead_id: idDoLead,
      p_itens: espRqe.map(l => ({ especialidade_id: l.especialidade_id, rqe: rqeSoNumero(l.rqe), sem_rqe: l.sem_rqe })),
    });
    if (error) throw new Error('Dados salvos, mas as especialidades não: ' + error.message);
  };

  // Check if lead has been converted to medico
  const { data: medicoVinculado } = useQuery({
    queryKey: ['lead-medico-vinculo', leadId],
    queryFn: async () => {
      if (!leadId) return null;
      
      const { data, error } = await supabase
        .from('medicos')
        .select('id, nome_completo, crm, especialidade, status_medico, aprovacao_contrato_assinado, aprovacao_documentacao_unidade, aprovacao_cadastro_unidade, data_aprovacao_corpo_medico')
        .eq('lead_id', leadId)
        .maybeSingle();
      
      if (error) throw error;
      return data;
    },
    enabled: !!leadId && open,
  });

  // Initialize approval checkboxes when medico data loads
  useEffect(() => {
    if (medicoVinculado) {
      setAprovacaoContrato(medicoVinculado.aprovacao_contrato_assinado || false);
      setAprovacaoDocumentacao(medicoVinculado.aprovacao_documentacao_unidade || false);
      setAprovacaoCadastro(medicoVinculado.aprovacao_cadastro_unidade || false);
      setHasApprovalChanges(false);
    }
  }, [medicoVinculado]);

  // Save mutation
  const saveMutation = useMutation({
    mutationFn: async () => {
      const incompletas = espRqe.filter(linhaIncompleta);
      if (incompletas.length > 0) {
        throw new Error(`Falta o RQE de ${incompletas.map(l => formatarEspecialidade(l.nome)).join(', ')}. Informe o número ou marque Sem RQE (generalista).`);
      }
      const espMudou = JSON.stringify(espRqe) !== espRqeOriginal;
      // Convert empty strings to null for numeric and date fields
      const sanitizedData = { ...editedData };
      
      // Handle numeric field
      if (sanitizedData.valor_contrato === '' || sanitizedData.valor_contrato === null) {
        sanitizedData.valor_contrato = null;
      } else if (typeof sanitizedData.valor_contrato === 'string') {
        const parsed = parseFloat(sanitizedData.valor_contrato.replace(/\./g, '').replace(',', '.'));
        sanitizedData.valor_contrato = isNaN(parsed) ? null : parsed;
      }

      // Handle date fields - convert empty strings to null
      const dateFields = ['data_nascimento', 'data_formatura', 'data_inicio_contrato'];
      dateFields.forEach(field => {
        if (sanitizedData[field] === '') {
          sanitizedData[field] = null;
        }
      });

      // If this is a NEW lead, CREATE it instead of updating
      if (isNewLead) {
        // Validate required fields
        if (!sanitizedData.nome || sanitizedData.nome.trim() === '') {
          throw new Error('Nome é obrigatório');
        }
        
        // Generate unique phone if not provided
        if (!sanitizedData.phone_e164 || sanitizedData.phone_e164.trim() === '') {
          sanitizedData.phone_e164 = `+55000${Date.now()}`;
        }

        const { data: { user } } = await supabase.auth.getUser();

        const insertPayload = {
          nome: sanitizedData.nome,
          phone_e164: sanitizedData.phone_e164,
          especialidade: sanitizedData.especialidade || null,
          especialidades: sanitizedData.especialidades || [],
          unidades_vinculadas: sanitizedData.unidades_vinculadas || [],
          crm: sanitizedData.crm || null,
          rqe: sanitizedData.rqe || null,
          email: sanitizedData.email || null,
           telefones_adicionais: sanitizedData.telefones_adicionais || [],
           whatsapp_phones: sanitizedData.whatsapp_phones || [],
          data_nascimento: sanitizedData.data_nascimento || null,
          data_formatura: sanitizedData.data_formatura || null,
          nacionalidade: sanitizedData.nacionalidade || null,
          naturalidade: sanitizedData.naturalidade || null,
          estado_civil: sanitizedData.estado_civil || null,
          rg: sanitizedData.rg || null,
          cpf: sanitizedData.cpf || null,
          endereco: sanitizedData.endereco || null,
          cep: sanitizedData.cep || null,
          uf: sanitizedData.uf || null,
          cnpj: sanitizedData.cnpj || null,
          banco: sanitizedData.banco || null,
          agencia: sanitizedData.agencia || null,
          conta_corrente: sanitizedData.conta_corrente || null,
          chave_pix: sanitizedData.chave_pix || null,
          modalidade_contrato: sanitizedData.modalidade_contrato || null,
          representante_legal_nome: sanitizedData.representante_legal_nome || null,
          representante_legal_email: sanitizedData.representante_legal_email || null,
          local_prestacao_servico: sanitizedData.local_prestacao_servico || null,
          data_inicio_contrato: sanitizedData.data_inicio_contrato || null,
          valor_contrato: sanitizedData.valor_contrato || null,
          especificacoes_contrato: sanitizedData.especificacoes_contrato || null,
          observacoes: sanitizedData.observacoes || null,
          status_medico: sanitizedData.status_medico || 'Ativo',
          status_contrato: sanitizedData.status_contrato || 'Ativo',
          status: createAsCorpoClinico ? 'Convertido' : 'Novo',
          data_conversao: createAsCorpoClinico ? new Date().toISOString() : null,
          convertido_por: createAsCorpoClinico ? user?.id : null,
        };

        const { data: newLead, error } = await supabase
          .from('leads')
          .insert(insertPayload)
          .select('id')
        .single();

        if (error) throw error;

        // Registrar criação do lead no histórico
        await registrarCriacaoLead(newLead.id, insertPayload);

        // "Adicionar Médico" no Kanban de Médicos criava o médico, o card de Contratos e marcava Convertido só com o
        // nome, sem passar pela trava da aba Conversão (Raymara e Caroline chegaram assim em Contratos, 11/2026).
        // Agora o médico novo nasce como lead e só vai para Contratos pela aba Conversão (conversaoMedico.ts).
        const shouldAutoCreateMedicoAndKanban = false;

        // If creating as Corpo Clínico OR from medicos page (Kanban), also create médico
        if (createAsCorpoClinico || shouldAutoCreateMedicoAndKanban) {
          const medicoPayload = {
            nome_completo: sanitizedData.nome,
            especialidade: sanitizedData.especialidades?.length > 0 
              ? sanitizedData.especialidades 
              : (sanitizedData.especialidade ? [sanitizedData.especialidade] : []),
            phone_e164: sanitizedData.phone_e164,
            estado: sanitizedData.uf,
            lead_id: newLead.id,
            email: sanitizedData.email || `temp_${sanitizedData.phone_e164}@example.com`,
            telefone: sanitizedData.phone_e164,
            crm: sanitizedData.crm || 'PENDENTE',
            cpf: sanitizedData.cpf,
            data_nascimento: sanitizedData.data_nascimento,
            // Approval fields for corpo clínico (only if creating as corpo clínico)
            aprovacao_contrato_assinado: createAsCorpoClinico ? true : false,
            aprovacao_documentacao_unidade: createAsCorpoClinico ? true : false,
            aprovacao_cadastro_unidade: createAsCorpoClinico ? true : false,
            data_aprovacao_corpo_medico: createAsCorpoClinico ? new Date().toISOString() : null,
            aprovado_corpo_medico_por: createAsCorpoClinico ? user?.id : null,
            status_medico: 'Ativo',
          };

          const { data: newMedico, error: medicoError } = await supabase
            .from('medicos')
            .insert(medicoPayload as any)
            .select('id')
            .single();

          if (medicoError) {
            console.error('Erro ao criar médico:', medicoError);
            // Não bloquear, lead já foi criado
          } else if (newMedico && shouldAutoCreateMedicoAndKanban) {
            // Create Kanban card for the new medico
            const { data: primeiraColuna } = await supabase
              .from('kanban_status_config')
              .select('status_id')
              .eq('modulo', 'medicos')
              .order('ordem', { ascending: true })
              .limit(1)
              .single();

            if (primeiraColuna) {
              await supabase
                .from('medico_kanban_cards')
                .insert({
                  nome: sanitizedData.nome,
                  cpf: sanitizedData.cpf,
                  data_nascimento: sanitizedData.data_nascimento,
                  crm: sanitizedData.crm,
                  telefone: sanitizedData.phone_e164,
                  email: sanitizedData.email,
                  observacoes: sanitizedData.observacoes,
                  status: primeiraColuna.status_id,
                  medico_id: newMedico.id,
                });
            }

            // Update lead to Convertido status
            await supabase
              .from('leads')
              .update({ 
                status: 'Convertido',
                data_conversao: new Date().toISOString(),
                convertido_por: user?.id
              })
              .eq('id', newLead.id);
          }
        }

        if (espRqe.length > 0) await salvarEspRqe(newLead.id);
        if (anexosPendentes.length > 0) {
          try {
            await enviarAnexosDoLead(newLead.id, anexosPendentes);
          } catch (e: any) {
            // o lead já foi criado: avisa sem desfazer, para a pessoa anexar de novo no prontuário
            toast.error(`Médico criado, mas os anexos não subiram: ${e?.message || e}. Anexe de novo no prontuário.`);
          }
          setAnexosPendentes([]);
        }

        return { isNew: true, newLeadId: newLead.id, createdAsCorpoClinico: createAsCorpoClinico, createdFromKanban: shouldAutoCreateMedicoAndKanban };
      }

      // EXISTING lead - update it
      if (!lead || !leadId) throw new Error('Lead não encontrado');

      const camposAlterados: string[] = [];
      const dadosAntigos: Record<string, any> = {};
      const dadosNovos: Record<string, any> = {};

      Object.keys(editedData).forEach(key => {
        const oldVal = (lead as any)[key];
        const newVal = editedData[key];
        if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
          camposAlterados.push(key);
          dadosAntigos[key] = oldVal;
          dadosNovos[key] = newVal;
        }
      });

      if (espMudou) {
        camposAlterados.push('especialidades_rqe');
        // a RPC troca leads.rqe pelo resumo novo; o texto antigo (CFM/planilha) fica guardado aqui
        dadosAntigos.especialidades_rqe = resumoEspRqe(JSON.parse(espRqeOriginal)) +
          (lead.rqe ? ` | texto antigo: ${lead.rqe}` : '');
        dadosNovos.especialidades_rqe = resumoEspRqe(espRqe);
      }

      if (camposAlterados.length === 0) {
        throw new Error('Nenhuma alteração detectada');
      }

      const updatePayload = {
        ...sanitizedData,
        updated_at: new Date().toISOString(),
      };

      const { error } = await supabase
        .from('leads')
        .update(updatePayload)
        .eq('id', leadId);

      if (error) throw error;

      if (espMudou) await salvarEspRqe(leadId);

      await registrarEdicaoLead(leadId, dadosAntigos, dadosNovos, camposAlterados);

      return { isNew: false, camposAlterados };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['medico-kanban-cards'] });
      queryClient.invalidateQueries({ queryKey: ['medicos-kanban-cards'] });
      if (result?.createdAsCorpoClinico || result?.createdFromKanban) {
        queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
        queryClient.invalidateQueries({ queryKey: ['medicos'] });
      }
      if (!isNewLead && leadId) {
        queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
        queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
        queryClient.invalidateQueries({ queryKey: ['lead-especialidades-rqe', leadId] });
      }
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      setHasChanges(false);
      let message: string;
      if (result?.createdAsCorpoClinico) {
        message = 'Médico criado e adicionado ao Corpo Clínico!';
      } else if (result?.createdFromKanban) {
        message = 'Médico criado e adicionado ao Kanban!';
      } else if (isNewLead) {
        message = 'Lead criado com sucesso!';
      } else {
        message = 'Lead atualizado com sucesso!';
      }
      if (isNewLead && onLeadCriado && result?.newLeadId && !result?.createdAsCorpoClinico) {
        // Kanban de Médicos: segue no prontuário do médico novo para vincular a proposta e converter
        toast.success('Médico cadastrado. Vincule a proposta e converta na aba Conversão para enviar a Contratos.');
        setActiveTab('propostas');
        onLeadCriado(result.newLeadId);
        return;
      }
      toast.success(message);
      if (isNewLead) {
        onOpenChange(false);
      }
    },
    onError: (error: any) => {
      const { mensagem, leadExistenteId } = lerErroCadastroLead(error, 'Erro ao salvar alterações');
      if (leadExistenteId && onAbrirExistente && leadExistenteId !== leadId) {
        // fica na tela até a pessoa decidir: o próximo passo é abrir o cadastro que já existe, não criar outro
        toast.error(mensagem, {
          duration: 20000,
          action: { label: 'Abrir cadastro', onClick: () => onAbrirExistente(leadExistenteId) },
          classNames: { actionButton: '!h-11 sm:!h-8 !px-3 !text-sm' },
        });
        return;
      }
      toast.error(mensagem);
    },
  });

  // Conversion mutation
  const convertToMedicoMutation = useMutation({
    mutationFn: async () => {
      if (!lead) throw new Error('Lead não encontrado');
      if (!motivoConversao.trim()) throw new Error('O motivo da conversão é obrigatório');
      if (!jusImageFile) throw new Error('A imagem de validação JUS é obrigatória');
      if (hasChanges) throw new Error('Salve as alterações do cadastro antes de converter.');

      // 1. Trava: confere no banco antes de gravar qualquer coisa. Daqui para baixo, só os dados lidos agora
      // (leadAtual) vão para o médico e o card de Contratos, nunca o que estava em cache na tela.
      const leadAtual = await lerLeadCompletoParaContratos(lead.id);

      const { data: { user } } = await supabase.auth.getUser();

      // 2. Imagem do JUS antes de criar o médico: se o envio falhar, nada é convertido (antes o erro só ia para o
      // console e o médico chegava a Contratos sem a validação anexada).
      const fileExt = jusImageFile.name.split('.').pop() || 'png';
      const filePath = `${lead.id}/jus-verificacao-${Date.now()}.${fileExt}`;
      const { error: uploadError } = await supabase.storage
        .from('lead-anexos')
        .upload(filePath, jusImageFile, {
          contentType: jusImageFile.type,
          upsert: false,
        });
      if (uploadError) {
        throw new Error(`A imagem do JUS não subiu (${uploadError.message}). Tente de novo: nada foi enviado a Contratos.`);
      }
      const { data: { publicUrl: jusPublicUrl } } = supabase.storage
        .from('lead-anexos')
        .getPublicUrl(filePath);

      // Verificar se já existe médico com mesmo telefone OU mesmo CRM
      const { data: existingByPhone } = await supabase
        .from('medicos')
        .select('id, nome_completo')
        .eq('phone_e164', leadAtual.phone_e164)
        .maybeSingle();

      const crmAtual = leadAtual.crm!.trim();
      const { data: existingByCRM } = await supabase
        .from('medicos')
        .select('id, nome_completo, crm')
        .eq('crm', crmAtual)
        .maybeSingle();

      const existingMedico = existingByPhone || existingByCRM;

      let medicoId: string;

      if (existingMedico) {
        // Médico já existe - vincular ao lead
        const { error: updateError } = await supabase
          .from('medicos')
          .update({ lead_id: lead.id })
          .eq('id', existingMedico.id);

        if (updateError) throw updateError;
        medicoId = existingMedico.id;

        toast.info(`Médico ${existingMedico.nome_completo} já existia e foi vinculado ao lead.`);
      } else {
        const medicoPayload = {
          nome_completo: leadAtual.nome,
          especialidade: (leadAtual as any).especialidades?.length > 0
            ? (leadAtual as any).especialidades
            : (leadAtual.especialidade ? [leadAtual.especialidade] : []),
          phone_e164: leadAtual.phone_e164,
          estado: leadAtual.uf,
          lead_id: lead.id,
          email: leadAtual.email!.trim(),
          telefone: leadAtual.phone_e164,
          crm: crmAtual,
        };

        const { data: newMedico, error: insertError } = await supabase
          .from('medicos')
          .insert(medicoPayload as any)
          .select('id')
          .single();

        if (insertError) {
          if (insertError.message?.includes('medicos_crm_key')) {
            throw new Error(`Já existe um médico cadastrado com o CRM "${crmAtual}". Verifique os dados.`);
          }
          throw insertError;
        }
        medicoId = newMedico.id;
      }

      // Verificar se já existe card kanban para este médico
      const { data: existingKanbanCard } = await supabase
        .from('medico_kanban_cards')
        .select('id')
        .eq('medico_id', medicoId)
        .maybeSingle();

      // Criar card no Kanban se não existir
      if (!existingKanbanCard) {
        const { data: primeiraColuna } = await supabase
          .from('kanban_status_config')
          .select('status_id')
          .eq('modulo', 'medicos')
          .order('ordem', { ascending: true })
          .limit(1)
          .single();

        if (!primeiraColuna) throw new Error('Não foi possível encontrar a coluna inicial do Kanban de Contratos');

        const { error: cardError } = await supabase
          .from('medico_kanban_cards')
          .insert({
            nome: leadAtual.nome,
            cpf: leadAtual.cpf,
            data_nascimento: leadAtual.data_nascimento,
            crm: crmAtual,
            telefone: leadAtual.phone_e164,
            email: leadAtual.email,
            observacoes: leadAtual.observacoes,
            status: primeiraColuna.status_id,
            medico_id: medicoId,
          });
        if (cardError) throw cardError;
      }

      const { error: leadError } = await supabase
        .from('leads')
        .update({
          status: 'Convertido',
          data_conversao: new Date().toISOString(),
          convertido_por: user?.id,
          canal_conversao: canalConversao
        } as any)
        .eq('id', lead.id);

      if (leadError) throw leadError;

      // Salvar a imagem do JUS como anexo do lead
      await supabase.from('lead_anexos').insert({
        lead_id: lead.id,
        arquivo_nome: `Validação JUS - ${leadAtual.nome}.${fileExt}`,
        arquivo_url: jusPublicUrl,
        arquivo_tipo: jusImageFile.type,
        arquivo_tamanho: jusImageFile.size,
        usuario_id: user?.id || null,
        usuario_nome: user?.user_metadata?.nome_completo || user?.email || null,
      });

      await registrarConversaoMedico(lead.id, medicoId, {
        motivo_conversao: motivoConversao.trim(),
        dados_lead: {
          nome: leadAtual.nome,
          especialidade: leadAtual.especialidade,
          telefone: leadAtual.phone_e164,
          email: leadAtual.email
        },
        jus_verificacao_url: jusPublicUrl,
      });

      return medicoId;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-medico-vinculo', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
      queryClient.invalidateQueries({ queryKey: ['leads-acompanhamento'] });
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      queryClient.invalidateQueries({ queryKey: ['medicos-kanban-cards'] });
      queryClient.invalidateQueries({ queryKey: ['medico-kanban-cards'] });
      setMotivoConversao('');
      setShowConversaoForm(false);
      setJusImageFile(null);
      setJusImagePreview(null);
      toast.success('Lead convertido em médico com sucesso!');
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao converter lead');
    },
  });

  // Mutation para vincular proposta de disparo ao lead
  const vincularPropostaDisparoMutation = useMutation({
    mutationFn: async (propostaId: string) => {
      if (!leadId) throw new Error('Lead não encontrado');
      
      const { data: { user } } = await supabase.auth.getUser();
      const { error } = await supabase
        .from('proposta')
        .update({ 
          lead_id: leadId,
          descricao: `Proposta vinculada a ${lead?.nome || 'Lead'}`,
          criado_por: user?.id || null,
          criado_por_nome: user?.user_metadata?.nome_completo || user?.email || null,
        })
        .eq('id', propostaId);
      
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['lead-propostas', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-propostas-count', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-disparos-recentes', leadId] });
      toast.success('Proposta do disparo vinculada com sucesso!');
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao vincular proposta');
    },
  });

  // Send to acompanhamento mutation
  const sendToAcompanhamentoMutation = useMutation({
    mutationFn: async () => {
      if (!lead) throw new Error('Lead não encontrado');

      const success = await atualizarStatusLead(
        lead.id, 
        'Acompanhamento',
        lead.status,
        'enviado_acompanhamento'
      );

      if (!success) {
        throw new Error('Erro ao atualizar status do lead');
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['acompanhamento-leads'] });
      queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
      toast.success('Lead enviado para acompanhamento!');
      navigate(`/disparos/acompanhamento?lead_id=${leadId}`);
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao enviar para acompanhamento');
    },
  });

  // Save approval for Corpo Médico mutation
  const saveApprovalMutation = useMutation({
    mutationFn: async () => {
      if (!lead) throw new Error('Lead não encontrado');
      
      const allApproved = aprovacaoContrato && aprovacaoDocumentacao && aprovacaoCadastro;
      
      // Motivo obrigatório apenas quando todas aprovações estão marcadas
      if (allApproved && !motivoAprovacao.trim()) {
        throw new Error('O motivo da aprovação para Corpo Clínico é obrigatório');
      }

      const { data: { user } } = await supabase.auth.getUser();
      
      let medicoId = medicoVinculado?.id;
      
      // If no medico record exists, create one first
      if (!medicoId) {
        // Check if there's already a medico with same phone
        const { data: existingMedico } = await supabase
          .from('medicos')
          .select('id')
          .eq('phone_e164', lead.phone_e164)
          .maybeSingle();
        
        if (existingMedico) {
          // Update existing to link with this lead
          await supabase
            .from('medicos')
            .update({ lead_id: lead.id })
            .eq('id', existingMedico.id);
          medicoId = existingMedico.id;
        } else {
          // Create new medico record with valid enum value
          const medicoPayload = {
            nome_completo: lead.nome,
            especialidade: lead.especialidade ? [lead.especialidade] : [],
            phone_e164: lead.phone_e164,
            estado: lead.uf,
            lead_id: lead.id,
            email: lead.email || `temp_${lead.phone_e164}@example.com`,
            telefone: lead.phone_e164,
            crm: lead.crm || 'PENDENTE',
            status_medico: statusMedico, // Use selected status (Ativo, Inativo, Suspenso)
          };
          
          const { data: newMedico, error: insertError } = await supabase
            .from('medicos')
            .insert(medicoPayload as any)
            .select('id')
            .single();
          
          if (insertError) throw insertError;
          medicoId = newMedico.id;
        }
      }
      
      const updateData: any = {
        aprovacao_contrato_assinado: aprovacaoContrato,
        aprovacao_documentacao_unidade: aprovacaoDocumentacao,
        aprovacao_cadastro_unidade: aprovacaoCadastro,
      };

      // If all approved, set approval date and use selected status
      if (allApproved) {
        updateData.data_aprovacao_corpo_medico = new Date().toISOString();
        updateData.aprovado_corpo_medico_por = user?.id;
        updateData.status_medico = statusMedico; // Use valid enum value (Ativo, Inativo, Suspenso)
      }

      const { error } = await supabase
        .from('medicos')
        .update(updateData)
        .eq('id', medicoId);

      if (error) throw error;

      // Registrar no histórico se aprovado para corpo clínico
      if (allApproved && leadId) {
        const userName = user?.user_metadata?.nome_completo || user?.email || 'Usuário';
        await supabase
          .from('lead_anotacoes')
          .insert({
            lead_id: leadId,
            tipo: 'aprovacao_corpo_clinico',
            titulo: 'Aprovado para Corpo Clínico',
            conteudo: motivoAprovacao.trim(),
            usuario_id: user?.id,
            usuario_nome: userName,
          });
      }
      
      return allApproved;
    },
    onSuccess: (allApproved) => {
      queryClient.invalidateQueries({ queryKey: ['lead-medico-vinculo', leadId] });
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      queryClient.invalidateQueries({ queryKey: ['medicos'] });
      queryClient.invalidateQueries({ queryKey: ['lead-anotacoes', leadId] });
      setHasApprovalChanges(false);
      setMotivoAprovacao('');
      
      if (allApproved) {
        toast.success('Médico aprovado e movido para Corpo Clínico!');
      } else {
        toast.success('Aprovações salvas com sucesso!');
      }
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao salvar aprovações');
    },
  });

  // Desconversão mutation - voltar médico para lead
  const desconversaoMutation = useMutation({
    mutationFn: async () => {
      if (!lead || !medicoVinculado) throw new Error('Lead ou médico não encontrado');
      if (!motivoDesconversao.trim()) throw new Error('O motivo da desconversão é obrigatório');

      const medicoId = medicoVinculado.id;

      // 1. Remover card do Kanban do médico ANTES de desvincular
      // Primeiro tenta pelo medico_id
      const { data: deletedByMedico } = await supabase
        .from('medico_kanban_cards')
        .delete()
        .eq('medico_id', medicoId)
        .select('id');

      // Se não deletou nenhum card pelo medico_id, tenta por outros identificadores
      if (!deletedByMedico || deletedByMedico.length === 0) {
        // Tentar deletar pelo email
        if (lead.email) {
          const { data: deletedByEmail } = await supabase
            .from('medico_kanban_cards')
            .delete()
            .eq('email', lead.email)
            .select('id');
          
          if (deletedByEmail && deletedByEmail.length > 0) {
            console.log('Card deletado por email:', deletedByEmail);
          }
        }
        
        // Tentar deletar pelo nome exato (fallback importante)
        if (lead.nome) {
          const { data: deletedByNome } = await supabase
            .from('medico_kanban_cards')
            .delete()
            .eq('nome', lead.nome)
            .select('id');
          
          if (deletedByNome && deletedByNome.length > 0) {
            console.log('Card deletado por nome:', deletedByNome);
          }
        }
        
        // Tentar deletar pelo CPF se disponível
        if (lead.cpf) {
          const { data: deletedByCpf } = await supabase
            .from('medico_kanban_cards')
            .delete()
            .eq('cpf', lead.cpf)
            .select('id');
          
          if (deletedByCpf && deletedByCpf.length > 0) {
            console.log('Card deletado por CPF:', deletedByCpf);
          }
        }
      }

      // 2. Remover vínculo do médico com o lead e limpar aprovações
      const { error: medicoError } = await supabase
        .from('medicos')
        .update({ 
          lead_id: null,
          aprovacao_contrato_assinado: false,
          aprovacao_documentacao_unidade: false,
          aprovacao_cadastro_unidade: false,
          data_aprovacao_corpo_medico: null,
          aprovado_corpo_medico_por: null,
        })
        .eq('id', medicoId);

      if (medicoError) throw medicoError;

      // 3. Atualizar status do lead de volta para "Acompanhamento"
      const { error: leadError } = await supabase
        .from('leads')
        .update({ 
          status: 'Devolucao_Contratos',
          data_conversao: null,
          convertido_por: null,
        })
        .eq('id', lead.id);

      if (leadError) throw leadError;

      // 4. Registrar no histórico
      await registrarDesconversaoParaLead(lead.id, medicoId, motivoDesconversao.trim());

      return true;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-medico-vinculo', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
      queryClient.invalidateQueries({ queryKey: ['leads-acompanhamento'] });
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      queryClient.invalidateQueries({ queryKey: ['medicos-kanban-cards'] });
      queryClient.invalidateQueries({ queryKey: ['medicos'] });
      setMotivoDesconversao('');
      setShowDesconversaoForm(false);
      toast.success('Médico desconvertido para Lead com sucesso!');
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao desconverter médico');
    },
  });

  // Descarte de Lead mutation - mover para Descartados (funciona para leads e médicos convertidos)
  const descartarLeadMutation = useMutation({
    mutationFn: async () => {
      if (!lead) throw new Error('Lead não encontrado');
      if (motivoDescarte.trim().length < 60) {
        throw new Error('O motivo deve ter no mínimo 60 caracteres');
      }

      const { data: { user } } = await supabase.auth.getUser();
      const userName = user?.user_metadata?.nome_completo || user?.email || 'Usuário';

      // Se tem médico vinculado, precisamos remover o vínculo e o card do kanban
      if (medicoVinculado?.id) {
        // 1. Deletar card do Kanban (tentativas robustas)
        const { data: deletedByMedico } = await supabase
          .from('medico_kanban_cards')
          .delete()
          .eq('medico_id', medicoVinculado.id)
          .select('id');

        if (!deletedByMedico || deletedByMedico.length === 0) {
          // Tentar por email, nome ou CPF como fallback
          if (lead.email) {
            await supabase
              .from('medico_kanban_cards')
              .delete()
              .eq('email', lead.email);
          }
          if (lead.nome) {
            await supabase
              .from('medico_kanban_cards')
              .delete()
              .eq('nome', lead.nome);
          }
          if (lead.cpf) {
            await supabase
              .from('medico_kanban_cards')
              .delete()
              .eq('cpf', lead.cpf);
          }
        }

        // 2. Remover vínculo do médico com o lead
        await supabase
          .from('medicos')
          .update({ 
            lead_id: null,
            aprovacao_contrato_assinado: false,
            aprovacao_documentacao_unidade: false,
            aprovacao_cadastro_unidade: false,
            data_aprovacao_corpo_medico: null,
            aprovado_corpo_medico_por: null,
          })
          .eq('id', medicoVinculado.id);
      }

      // 3. Atualizar status do lead para "Descartado"
      const { error: leadError } = await supabase
        .from('leads')
        .update({ 
          status: 'Descartado',
          data_conversao: null,
          convertido_por: null,
          observacoes: lead.observacoes 
            ? `${lead.observacoes}\n\n[DESCARTADO]: ${motivoDescarte.trim()}`
            : `[DESCARTADO]: ${motivoDescarte.trim()}`,
          updated_at: new Date().toISOString()
        })
        .eq('id', lead.id);

      if (leadError) throw leadError;

      // 4. Registrar no histórico usando o logger
      await atualizarStatusLead(lead.id, 'Descartado', lead.status, 'descartado' as any);

      // 5. Adicionar anotação no histórico de anotações
      await supabase
        .from('lead_anotacoes')
        .insert({
          lead_id: lead.id,
          tipo: 'descarte',
          titulo: 'Lead Descartado',
          conteudo: motivoDescarte.trim(),
          usuario_id: user?.id,
          usuario_nome: userName,
        });

      return true;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['acompanhamento-leads'] });
      queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-medico-vinculo', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-anotacoes', leadId] });
      queryClient.invalidateQueries({ queryKey: ['medicos-kanban-cards'] });
      queryClient.invalidateQueries({ queryKey: ['medicos'] });
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      setMotivoDescarte('');
      setShowDescarteForm(false);
      toast.success('Lead descartado com sucesso!');
      onOpenChange(false);
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao descartar lead');
    },
  });

  // Reprocessar Médico mutation - criar novo card no Kanban mantendo corpo clínico
  const reprocessarMedicoMutation = useMutation({
    mutationFn: async () => {
      if (!lead || !medicoVinculado) throw new Error('Lead ou médico não encontrado');
      if (!motivoReprocessamento.trim()) throw new Error('O motivo do reprocessamento é obrigatório');
      if (hasChanges) throw new Error('Salve as alterações do cadastro antes de reprocessar.');

      // Reprocessar cria um card novo em Contratos: passa pela mesma trava da conversão, antes de mexer no médico
      const leadAtual = await lerLeadCompletoParaContratos(lead.id);

      const medicoId = medicoVinculado.id;

      // 1. Buscar primeira coluna do Kanban de médicos
      const { data: primeiraColuna } = await supabase
        .from('kanban_status_config')
        .select('status_id')
        .eq('modulo', 'medicos')
        .order('ordem', { ascending: true })
        .limit(1)
        .single();

      if (!primeiraColuna) {
        throw new Error('Não foi possível encontrar a coluna inicial do Kanban');
      }

      // 2. Verificar se já existe card para esse médico
      const { data: existingCard } = await supabase
        .from('medico_kanban_cards')
        .select('id')
        .eq('medico_id', medicoId)
        .maybeSingle();

      if (existingCard) {
        throw new Error('Este médico já possui um card ativo no Kanban');
      }

      // 3. Resetar aprovações do médico para que apareça no Kanban
      const { error: resetError } = await supabase
        .from('medicos')
        .update({
          aprovacao_contrato_assinado: false,
          aprovacao_documentacao_unidade: false,
          aprovacao_cadastro_unidade: false,
          data_aprovacao_corpo_medico: null,
          aprovado_corpo_medico_por: null,
        })
        .eq('id', medicoId);

      if (resetError) throw resetError;

      // 4. Criar novo card no Kanban (médico continua no corpo clínico)
      const { error: cardError } = await supabase
        .from('medico_kanban_cards')
        .insert({
          nome: leadAtual.nome,
          cpf: leadAtual.cpf,
          data_nascimento: leadAtual.data_nascimento,
          crm: leadAtual.crm,
          telefone: leadAtual.phone_e164,
          email: leadAtual.email,
          observacoes: `[REPROCESSAMENTO]: ${motivoReprocessamento.trim()}`,
          status: primeiraColuna.status_id,
          medico_id: medicoId,
        });

      if (cardError) throw cardError;

      // 5. Registrar no histórico
      await registrarReprocessamentoKanban(lead.id, medicoId, motivoReprocessamento.trim());

      // 6. Adicionar anotação
      const { data: { user } } = await supabase.auth.getUser();
      const userName = user?.user_metadata?.nome_completo || user?.email || 'Usuário';
      
      await supabase
        .from('lead_anotacoes')
        .insert({
          lead_id: lead.id,
          tipo: 'reprocessamento',
          titulo: 'Médico Reprocessado no Kanban',
          conteudo: motivoReprocessamento.trim(),
          usuario_id: user?.id,
          usuario_nome: userName,
        });

      return true;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-anotacoes', leadId] });
      queryClient.invalidateQueries({ queryKey: ['medicos-kanban-cards'] });
      queryClient.invalidateQueries({ queryKey: ['medico-kanban-cards'] });
      setMotivoReprocessamento('');
      setShowReprocessamentoForm(false);
      toast.success('Médico adicionado ao Kanban para novo processo!');
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao reprocessar médico');
    },
  });

  // Desconversão do Corpo Clínico mutation - voltar médico do corpo clínico para lead
  const desconversaoCorpoClinicoMutation = useMutation({
    mutationFn: async () => {
      if (!lead || !medicoVinculado) throw new Error('Lead ou médico não encontrado');
      if (!motivoDesconversaoCorpo.trim()) throw new Error('O motivo da desconversão é obrigatório');

      const medicoId = medicoVinculado.id;

      // 1. Remover card do Kanban se existir
      await supabase
        .from('medico_kanban_cards')
        .delete()
        .eq('medico_id', medicoId);

      // 2. Limpar aprovações e data do corpo clínico
      const { error: medicoError } = await supabase
        .from('medicos')
        .update({ 
          lead_id: null,
          aprovacao_contrato_assinado: false,
          aprovacao_documentacao_unidade: false,
          aprovacao_cadastro_unidade: false,
          data_aprovacao_corpo_medico: null,
          aprovado_corpo_medico_por: null,
        })
        .eq('id', medicoId);

      if (medicoError) throw medicoError;

      // 3. Atualizar status do lead de volta para "Acompanhamento"
      const { error: leadError } = await supabase
        .from('leads')
        .update({ 
          status: 'Devolucao_Contratos',
          data_conversao: null,
          convertido_por: null,
        })
        .eq('id', lead.id);

      if (leadError) throw leadError;

      // 4. Registrar no histórico
      await registrarDesconversaoParaLead(lead.id, medicoId, motivoDesconversaoCorpo.trim());

      // 5. Adicionar anotação
      const { data: { user } } = await supabase.auth.getUser();
      const userName = user?.user_metadata?.nome_completo || user?.email || 'Usuário';
      
      await supabase
        .from('lead_anotacoes')
        .insert({
          lead_id: lead.id,
          tipo: 'desconversao_corpo_clinico',
          titulo: 'Removido do Corpo Clínico',
          conteudo: motivoDesconversaoCorpo.trim(),
          usuario_id: user?.id,
          usuario_nome: userName,
        });

      return true;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['leads-paginated'] });
      queryClient.invalidateQueries({ queryKey: ['leads-filter-counts'] });
      queryClient.invalidateQueries({ queryKey: ['lead-prontuario', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-medico-vinculo', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-historico', leadId] });
      queryClient.invalidateQueries({ queryKey: ['lead-anotacoes', leadId] });
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      queryClient.invalidateQueries({ queryKey: ['medicos-kanban-cards'] });
      queryClient.invalidateQueries({ queryKey: ['medicos'] });
      setMotivoDesconversaoCorpo('');
      setShowDesconversaoCorpoForm(false);
      toast.success('Médico removido do Corpo Clínico e voltou a ser Lead!');
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao desconverter médico do corpo clínico');
    },
  });

  const handleApprovalChange = (field: 'contrato' | 'documentacao' | 'cadastro', value: boolean) => {
    setHasApprovalChanges(true);
    switch (field) {
      case 'contrato':
        setAprovacaoContrato(value);
        break;
      case 'documentacao':
        setAprovacaoDocumentacao(value);
        break;
      case 'cadastro':
        setAprovacaoCadastro(value);
        break;
    }
  };

  const handleFieldChange = (field: string, value: any) => {
    setEditedData(prev => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'Novo': return 'bg-blue-600 text-white border-blue-700';
      case 'Qualificado': return 'bg-purple-600 text-white border-purple-700';
      case 'Acompanhamento': return 'bg-amber-500 text-white border-amber-600';
      case 'Em Resposta': return 'bg-cyan-600 text-white border-cyan-700';
      case 'Proposta Enviada': return 'bg-indigo-600 text-white border-indigo-700';
      case 'Proposta Aceita': return 'bg-emerald-600 text-white border-emerald-700';
      case 'Convertido': return 'bg-green-700 text-white border-green-800';
      case 'Descartado': return 'bg-red-600 text-white border-red-700';
      default: return '';
    }
  };

  const handleGoToMedico = () => {
    if (medicoVinculado) {
      onOpenChange(false);
      navigate('/medicos');
    }
  };

  if (!leadId && !isNewLead) return null;

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[92vw] max-w-[92vw] h-[97vh] max-h-[97vh] p-0 gap-0 overflow-hidden"
        // clique no aviso (botão Abrir cadastro do médico repetido) não conta como clique fora: o modal fica aberto
        onInteractOutside={(e) => {
          const alvo = (e.detail?.originalEvent?.target ?? e.target) as Element | null;
          if (alvo?.closest?.('[data-sonner-toaster]')) e.preventDefault();
        }}
      >
        <div className="flex h-full overflow-hidden">
          {/* Main Content */}
          <div className="flex-1 flex flex-col overflow-hidden min-w-0">
            <DialogHeader className="px-4 py-3 border-b">
              {/* Cabeçalho (22/11): em 1024 px os botões empurravam o nome para 4 linhas e cortavam "Banco de Interesse".
                  Botões não encolhem; abaixo de xl os secundários ficam só com ícone (dica no title) e o nome trunca.
                  No celular (26/11) nome e botões empilham, e abaixo de lg (sem a coluna de canais) o pr-8 deixa o X livre. */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 pr-8 lg:pr-0">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="p-2 rounded-full bg-primary/10 shrink-0">
                    <User className="h-5 w-5 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <DialogTitle className="text-base truncate" title={lead?.nome || undefined}>
                      {isNewLead ? 'Novo Médico' : (loadingLead ? <Skeleton className="h-5 w-40" /> : lead?.nome)}
                    </DialogTitle>
                    <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                      {isNewLead ? (
                        <Badge variant="outline" className="text-xs bg-blue-600 text-white border-blue-700">
                          Novo
                        </Badge>
                      ) : loadingLead ? (
                        <Skeleton className="h-4 w-16" />
                      ) : (
                        <>
                          <Badge variant="outline" className={`text-xs ${getStatusColor(lead?.status || '')}`}>
                            {lead?.status}
                          </Badge>
                          {(() => {
                            const enrichStatus = (lead as any)?.lead_enrichments?.[0]?.status;
                            if (!enrichStatus) return null;
                            if (enrichStatus === 'pendente') return (
                              <Badge variant="outline" className="text-xs bg-slate-500 text-white border-slate-600">Pendente</Badge>
                            );
                            if (enrichStatus === 'concluido' || enrichStatus === 'alimentado') return (
                              <Badge variant="outline" className="text-xs bg-amber-500 text-white border-amber-600 shadow-[0_0_6px_rgba(245,158,11,0.3)]">Enriquecido</Badge>
                            );
            if (enrichStatus === 'erro') return (
                              <Badge variant="outline" className="text-xs bg-red-500 text-white border-red-600">Não encontrado</Badge>
                            );
                            return null;
                          })()}
                          {medicoVinculado && (
                            <Badge variant="outline" className="text-xs bg-green-500/10 text-green-600 border-green-500/30">
                              <UserCheck className="h-3 w-3 mr-1" />
                              Convertido
                            </Badge>
                          )}
                        </>
                      )}
                      {/* Etiquetas */}
                      {!isNewLead && leadId && (
                        <LeadEtiquetasDropdown
                          leadId={leadId}
                          selectedTags={leadTags}
                          onTagsChange={setLeadTags}
                          disabled={loadingLead}
                        />
                      )}
                    </div>
                  </div>
                </div>
                
                {/* Action Buttons */}
                <div className="flex gap-2 shrink-0">
                  <Button 
                    variant="outline"
                    onClick={() => setImportDialogOpen(true)}
                    size="sm"
                    className="gap-1.5"
                    title="Importar"
                    aria-label="Importar"
                  >
                    <Import className="h-3.5 w-3.5" />
                    <span className="hidden xl:inline">Importar</span>
                  </Button>
                  {(hasChanges || isNewLead) && (
                    <Button 
                      onClick={() => saveMutation.mutate()}
                      disabled={saveMutation.isPending || (isNewLead && !editedData.nome?.trim())}
                      size="sm"
                      className="gap-1.5"
                    >
                      <Save className="h-3.5 w-3.5" />
                      {saveMutation.isPending ? 'Salvando...' : (isNewLead ? 'Criar' : 'Salvar')}
                    </Button>
                  )}
                  {/* Botão Acompanhamento - apenas para leads não convertidos e fora da página médicos */}
                  {!medicoVinculado && !isOnMedicosPage && (
                    <Button 
                      variant="outline"
                      onClick={() => sendToAcompanhamentoMutation.mutate()}
                      disabled={sendToAcompanhamentoMutation.isPending || lead?.status === 'Acompanhamento'}
                      size="sm"
                      className="gap-1.5"
                      title="Mandar para Acompanhamento"
                      aria-label="Mandar para Acompanhamento"
                    >
                      <Send className="h-3.5 w-3.5" />
                      <span className="hidden xl:inline">{sendToAcompanhamentoMutation.isPending ? 'Enviando...' : 
                       lead?.status === 'Acompanhamento' ? 'Em Acompanhamento' : 'Acompanhamento'}</span>
                    </Button>
                  )}
                  {/* Botão Região de Interesse */}
                  {lead && !isNewLead && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-1.5"
                      onClick={() => setShowRegiaoInteresse(true)}
                      title="Banco de Interesse"
                      aria-label="Banco de Interesse"
                    >
                      <MapPin className="h-3.5 w-3.5" />
                      <span className="hidden xl:inline">Banco de Interesse</span>
                    </Button>
                  )}
                  {/* REMOVIDO: Botão Converter do header - conversões devem ser feitas exclusivamente na aba Conversão */}
                  {medicoVinculado && !isOnMedicosPage && (
                    <Button onClick={handleGoToMedico} size="sm" className="gap-1.5">
                      <ExternalLink className="h-3.5 w-3.5" />
                      Ver Médico
                    </Button>
                  )}
                </div>
              </div>
            </DialogHeader>

            {/* "Não contratar" (05/12): aviso no topo, visível em qualquer aba. */}
            {!isNewLead && <NaoContratarAviso leadId={leadId} />}

            <Tabs value={activeTab} onValueChange={setActiveTab} className="flex-1 flex flex-col overflow-hidden">
              {/* Fase C — Agrupamento de 7 abas em 2 grupos pra reduzir carga cognitiva.
                  Perfil = quem é o medico. Atividade = o que ele fez / vamos fazer. */}
              {(() => {
                const abasPerfil = ["dados", "propostas", "perfil-ia", "registro", "curriculo", "na-gss"];
                const grupoAtivo = abasPerfil.includes(activeTab) ? "perfil" : "atividade";
                return (
                  <div className="px-4 mt-2 mb-1 flex gap-1 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => setActiveTab("dados")}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors flex items-center gap-1.5 ${
                        grupoAtivo === "perfil"
                          ? "bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      <User className="h-3.5 w-3.5" />
                      Perfil do médico
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("historico")}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors flex items-center gap-1.5 relative ${
                        grupoAtivo === "atividade"
                          ? "bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      <Activity className="h-3.5 w-3.5" />
                      Atividade & histórico
                      {historicoUnreadCount > 0 && grupoAtivo !== "atividade" && (
                        <span className="absolute -top-1 -right-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-bold text-destructive-foreground">
                          {historicoUnreadCount > 99 ? "99+" : historicoUnreadCount}
                        </span>
                      )}
                    </button>
                  </div>
                );
              })()}
              {(() => {
                // "Na GSS" (21/11): histórico do médico na GSS, só para quem já é do corpo clínico.
                // Registro (CRM/CFM e CNES) e Currículo (22/11): a ficha do médico do item 5 da Ramone.
                const abasPerfil = ["dados", "propostas", "perfil-ia", "registro", "curriculo", "na-gss"];
                const isPerfil = abasPerfil.includes(activeTab);
                const cols = isPerfil ? (medicoVinculado?.id ? 6 : 5) : canViewOld ? 4 : 3;
                // abas rolam na horizontal quando não cabem (1024 e celular), em vez de espremer "CRM e CNES"
                return (
                  <div className="mx-4 flex-shrink-0 overflow-x-auto">
                  <TabsList
                    className="grid w-max min-w-full"
                    style={{ gridTemplateColumns: `repeat(${cols}, minmax(max-content, 1fr))` }}
                  >
                    {isPerfil ? (
                      <>
                        <TabsTrigger value="dados" className="gap-1.5 text-xs">
                          <User className="h-3.5 w-3.5" />
                          Dados
                        </TabsTrigger>
                        <TabsTrigger value="propostas" className="gap-1.5 text-xs">
                          <FileText className="h-3.5 w-3.5" />
                          Propostas
                        </TabsTrigger>
                        <TabsTrigger value="perfil-ia" className="gap-1.5 text-xs" disabled={!leadId || isNewLead}>
                          <Brain className="h-3.5 w-3.5" />
                          Perfil IA
                        </TabsTrigger>
                        <TabsTrigger value="registro" className="gap-1.5 text-xs" disabled={!leadId || isNewLead}>
                          <BadgeCheck className="h-3.5 w-3.5" />
                          CRM e CNES
                        </TabsTrigger>
                        <TabsTrigger value="curriculo" className="gap-1.5 text-xs" disabled={!leadId || isNewLead}>
                          <GraduationCap className="h-3.5 w-3.5" />
                          Currículo
                        </TabsTrigger>
                        {medicoVinculado?.id && (
                          <TabsTrigger value="na-gss" className="gap-1.5 text-xs">
                            <Building2 className="h-3.5 w-3.5" />
                            Na GSS
                          </TabsTrigger>
                        )}
                      </>
                    ) : (
                      <>
                        <TabsTrigger value="historico" className="gap-1.5 text-xs relative">
                          <History className="h-3.5 w-3.5" />
                          Histórico
                          {historicoUnreadCount > 0 && (
                            <span className="absolute -top-1 -right-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-bold text-destructive-foreground">
                              {historicoUnreadCount > 99 ? "99+" : historicoUnreadCount}
                            </span>
                          )}
                        </TabsTrigger>
                        <TabsTrigger value="atividades" className="gap-1.5 text-xs">
                          <Activity className="h-3.5 w-3.5" />
                          Atividades
                        </TabsTrigger>
                        <TabsTrigger value="conversao" className="gap-1.5 text-xs">
                          <UserCheck className="h-3.5 w-3.5" />
                          Conversão
                        </TabsTrigger>
                        {canViewOld && (
                          <TabsTrigger value="old" className="gap-1.5 text-xs">
                            <FolderArchive className="h-3.5 w-3.5" />
                            OLD
                          </TabsTrigger>
                        )}
                      </>
                    )}
                  </TabsList>
                  </div>
                );
              })()}

              <div className="flex-1 overflow-hidden min-w-0">
                {/* Dados do Lead - Layout compacto */}
                <TabsContent value="dados" className="m-0 h-full overflow-hidden">
                  <ScrollArea className="h-full w-full">
                    <div className="p-4 space-y-4 w-full overflow-hidden">
                      {loadingLead && !isNewLead ? (
                        <div className="space-y-4">
                          <Skeleton className="h-24 w-full" />
                          <Skeleton className="h-24 w-full" />
                        </div>
                      ) : (lead || isNewLead) && (
                        <>
                          {/* ═══════════════════════════════════════════ */}
                          {/* SEÇÃO 1: DADOS PESSOAIS                    */}
                          {/* ═══════════════════════════════════════════ */}
                          <div className="space-y-3 border rounded-lg p-4 bg-muted/20">
                            <h4 className="text-sm font-semibold flex items-center gap-2 text-primary border-b pb-2">
                              <User className="h-4 w-4" />
                              Dados Pessoais
                            </h4>

                            {/* Nome */}
                            <div className="space-y-1 min-w-0">
                              <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                <User className="h-3 w-3" />
                                Nome *
                              </label>
                              <Input
                                value={editedData.nome || ''}
                                onChange={(e) => handleFieldChange('nome', e.target.value)}
                                className={invisibleInputClass}
                              />
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                              <div className="space-y-1 min-w-0">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <CreditCard className="h-3 w-3" />
                                  CPF
                                </label>
                                <Input
                                  value={editedData.cpf || ''}
                                  onChange={(e) => handleFieldChange('cpf', e.target.value)}
                                  placeholder="000.000.000-00"
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Calendar className="h-3 w-3" />
                                  Data Nasc.
                                </label>
                                <Input
                                  type="date"
                                  min="1900-01-01"
                                  max="2099-12-31"
                                  value={editedData.data_nascimento || ''}
                                  onChange={(e) => handleFieldChange('data_nascimento', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Calendar className="h-3 w-3" />
                                  Data Formatura
                                </label>
                                <Input
                                  type="date"
                                  value={(editedData as any).data_formatura || ''}
                                  onChange={(e) => handleFieldChange('data_formatura', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <IdCard className="h-3 w-3" />
                                  RG
                                </label>
                                <Input
                                  value={editedData.rg || ''}
                                  onChange={(e) => handleFieldChange('rg', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              {/* Telefones + Emails lado a lado */}
                              <div className="col-span-full">
                                <PhoneEmailArrayFields
                                  phones={(() => {
                                    const allPhones: string[] = [];
                                    if (editedData.phone_e164) {
                                      const raw = editedData.phone_e164;
                                      if (isInativoPhone(raw)) {
                                        allPhones.push(`${INATIVO_PREFIX}${formatPhoneForDisplay(stripInativoPrefix(raw))}`);
                                      } else {
                                        allPhones.push(formatPhoneForDisplay(raw));
                                      }
                                    }
                                    if (editedData.telefones_adicionais?.length) {
                                      allPhones.push(...editedData.telefones_adicionais);
                                    }
                                    return allPhones;
                                  })()}
                                  email={editedData.email || ''}
                                  onPhonesChange={(phones) => {
                                    const split = splitPhonesForStorage(phones);
                                    handleFieldChange('phone_e164', split.phone_e164 ?? '');
                                    handleFieldChange('telefones_adicionais', split.telefones_adicionais);
                                  }}
                                  onEmailChange={(email) => handleFieldChange('email', email)}
                                  whatsappPhones={editedData.whatsapp_phones || []}
                                  onWhatsappPhonesChange={(wps) => handleFieldChange('whatsapp_phones', wps)}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Globe className="h-3 w-3" />
                                  Nacionalidade
                                </label>
                                <Input
                                  value={editedData.nacionalidade || ''}
                                  onChange={(e) => handleFieldChange('nacionalidade', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <MapPin className="h-3 w-3" />
                                  Naturalidade
                                </label>
                                <Input
                                  value={editedData.naturalidade || ''}
                                  onChange={(e) => handleFieldChange('naturalidade', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Heart className="h-3 w-3" />
                                  Estado Civil
                                </label>
                                <Input
                                  value={editedData.estado_civil || ''}
                                  onChange={(e) => handleFieldChange('estado_civil', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Home className="h-3 w-3" />
                                  Endereço
                                </label>
                                <Input
                                  value={editedData.endereco || ''}
                                  onChange={(e) => handleFieldChange('endereco', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <MapPin className="h-3 w-3" />
                                  CEP
                                </label>
                                <Input
                                  value={editedData.cep || ''}
                                  onChange={(e) => handleFieldChange('cep', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Building2 className="h-3 w-3" />
                                  Cidade
                                </label>
                                <Input
                                  value={editedData.cidade || ''}
                                  onChange={(e) => handleFieldChange('cidade', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <MapPin className="h-3 w-3" />
                                  UF
                                </label>
                                <Select
                                  value={editedData.uf || ''}
                                  onValueChange={(value) => handleFieldChange('uf', value === '__none__' ? '' : value)}
                                >
                                  <SelectTrigger className={invisibleInputClass}>
                                    <SelectValue placeholder="Selecione" />
                                  </SelectTrigger>
                                  <SelectContent className="max-h-[300px]">
                                    <SelectItem value="__none__">Não informado</SelectItem>
                                    {['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 
                                      'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 
                                      'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'].map((uf) => (
                                      <SelectItem key={uf} value={uf}>{uf}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                          </div>

                          {/* ═══════════════════════════════════════════ */}
                          {/* SEÇÃO 2: DADOS DA PROFISSÃO                */}
                          {/* ═══════════════════════════════════════════ */}
                          <div className="space-y-3 border rounded-lg p-4 bg-muted/20">
                            <h4 className="text-sm font-semibold flex items-center gap-2 text-primary border-b pb-2">
                              <Briefcase className="h-4 w-4" />
                              Dados da Profissão
                            </h4>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Stethoscope className="h-3 w-3" />
                                  CRM
                                </label>
                                <Input
                                  value={editedData.crm || ''}
                                  onChange={(e) => handleFieldChange('crm', e.target.value)}
                                  placeholder="CRM/UF 00000"
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1 col-span-2 min-w-0">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Briefcase className="h-3 w-3" />
                                  Especialidades e RQE
                                </label>
                                <EspecialidadesRqeEditor
                                  value={espRqe}
                                  onChange={handleEspRqeChange}
                                  textoAntigo={lead?.rqe}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Building2 className="h-3 w-3" />
                                  Unidades Vinculadas
                                </label>
                                <UnidadeMultiSelect
                                  value={editedData.unidades_vinculadas || []}
                                  onChange={(value) => handleFieldChange('unidades_vinculadas', value)}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Activity className="h-3 w-3" />
                                  Status do Médico
                                </label>
                                <Select
                                  value={editedData.status_medico || 'Ativo'}
                                  onValueChange={(value) => handleFieldChange('status_medico', value)}
                                >
                                  <SelectTrigger className={invisibleInputClass}>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="Ativo">Ativo</SelectItem>
                                    <SelectItem value="Inativo">Inativo</SelectItem>
                                    <SelectItem value="Suspenso">Suspenso</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <FileSignature className="h-3 w-3" />
                                  Status do Contrato
                                </label>
                                <Select
                                  value={editedData.status_contrato || 'Ativo'}
                                  onValueChange={(value) => handleFieldChange('status_contrato', value)}
                                >
                                  <SelectTrigger className={invisibleInputClass}>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="Ativo">Ativo</SelectItem>
                                    <SelectItem value="Inativo">Inativo</SelectItem>
                                    <SelectItem value="Pendente">Pendente</SelectItem>
                                    <SelectItem value="Cancelado">Cancelado</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                          </div>

                          {/* ═══════════════════════════════════════════ */}
                          {/* SEÇÃO 3: DADOS CONTRATUAIS / BANCÁRIOS     */}
                          {/* ═══════════════════════════════════════════ */}
                          <div className="space-y-3 border rounded-lg p-4 bg-muted/20">
                            <h4 className="text-sm font-semibold flex items-center gap-2 text-primary border-b pb-2">
                              <Landmark className="h-4 w-4" />
                              Dados Contratuais e Bancários
                            </h4>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                                  <Building2 className="h-3 w-3" />
                                  CNPJ
                                </label>
                                <Input
                                  value={editedData.cnpj || ''}
                                  onChange={(e) => handleFieldChange('cnpj', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground">Modalidade de Contrato</label>
                                <Select
                                  value={editedData.modalidade_contrato || ''}
                                  onValueChange={(value) => handleFieldChange('modalidade_contrato', value)}
                                >
                                  <SelectTrigger className={invisibleInputClass}>
                                    <SelectValue placeholder="Selecione a modalidade" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {MODALIDADES_CONTRATO.map((m) => (
                                      <SelectItem key={m} value={m}>{m}</SelectItem>
                                    ))}
                                    {/* valor antigo de importação (ex.: "PJ") continua aparecendo até alguém trocar */}
                                    {editedData.modalidade_contrato &&
                                      !(MODALIDADES_CONTRATO as readonly string[]).includes(editedData.modalidade_contrato) && (
                                        <SelectItem value={editedData.modalidade_contrato}>{editedData.modalidade_contrato}</SelectItem>
                                      )}
                                  </SelectContent>
                                </Select>
                              </div>

                              {modalidadeExigePJ(editedData.modalidade_contrato) && (
                                <>
                                  <div className="space-y-1">
                                    <label className="text-xs text-muted-foreground">Representante legal da PJ *</label>
                                    <Input
                                      value={editedData.representante_legal_nome || ''}
                                      onChange={(e) => handleFieldChange('representante_legal_nome', e.target.value)}
                                      placeholder="Nome completo"
                                      className={invisibleInputClass}
                                    />
                                  </div>
                                  <div className="space-y-1">
                                    <label className="text-xs text-muted-foreground">E-mail do representante legal *</label>
                                    <Input
                                      type="email"
                                      value={editedData.representante_legal_email || ''}
                                      onChange={(e) => handleFieldChange('representante_legal_email', e.target.value)}
                                      placeholder="email@empresa.com.br"
                                      className={invisibleInputClass}
                                    />
                                  </div>
                                </>
                              )}

                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground">Data Início</label>
                                <Input
                                  type="date"
                                  value={editedData.data_inicio_contrato || ''}
                                  onChange={(e) => handleFieldChange('data_inicio_contrato', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>
                            </div>


                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-border/50">
                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground">Banco</label>
                                <Input
                                  value={editedData.banco || ''}
                                  onChange={(e) => handleFieldChange('banco', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground">Agência</label>
                                <Input
                                  value={editedData.agencia || ''}
                                  onChange={(e) => handleFieldChange('agencia', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground">Conta Corrente</label>
                                <Input
                                  value={editedData.conta_corrente || ''}
                                  onChange={(e) => handleFieldChange('conta_corrente', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-xs text-muted-foreground">Chave PIX</label>
                                <Input
                                  value={editedData.chave_pix || ''}
                                  onChange={(e) => handleFieldChange('chave_pix', e.target.value)}
                                  className={invisibleInputClass}
                                />
                              </div>
                            </div>
                          </div>

                          {/* Links Externos */}
                          {leadId && !isNewLead && (
                            <LeadLinksExternosSection leadId={leadId} />
                          )}

                          {/* Observações */}
                          <div className="space-y-1 border rounded-lg p-4 bg-muted/20">
                            <label className="text-xs text-muted-foreground flex items-center gap-1.5">
                              <FileText className="h-3 w-3" />
                              Observações
                            </label>
                            <textarea
                              ref={textareaRef}
                              value={editedData.observacoes || ''}
                              onChange={(e) => {
                                handleFieldChange('observacoes', e.target.value);
                                adjustTextareaHeight();
                              }}
                              className="flex w-full rounded-md border border-transparent bg-transparent px-2 py-1.5 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 hover:border-input hover:bg-muted/30 focus:border-input focus:bg-muted/30 transition-all overflow-hidden min-h-[60px]"
                              placeholder="Observações gerais..."
                            />
                          </div>

                          {/* Origin Tracking */}
                          {lead && (lead.licitacao_origem || lead.contrato_origem || lead.servico_origem) && (
                            <div className="pt-2 border-t">
                              <h4 className="text-xs text-muted-foreground font-medium flex items-center gap-1.5 mb-2">
                                <FileText className="h-3 w-3" />
                                Origem da Oportunidade
                              </h4>
                              <div className="flex flex-wrap gap-2">
                                {lead.licitacao_origem && (
                                  <Badge variant="outline" className="text-xs">
                                    Licitação: {lead.licitacao_origem.numero_edital}
                                  </Badge>
                                )}
                                {lead.contrato_origem && (
                                  <Badge variant="outline" className="text-xs">
                                    Contrato: {lead.contrato_origem.codigo_contrato || 'Sem código'}
                                  </Badge>
                                )}
                                {lead.servico_origem && (
                                  <Badge variant="outline" className="text-xs">
                                    Serviço: {lead.servico_origem.nome}
                                  </Badge>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Médico Vinculado */}
                          {medicoVinculado && (
                            <div className="pt-2 border-t">
                              <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                  <CheckCircle2 className="h-4 w-4 text-green-600" />
                                  <span className="text-sm font-medium text-green-600">Médico Vinculado</span>
                                </div>
                                <Button variant="outline" onClick={handleGoToMedico} size="sm" className="gap-1.5">
                                  <ExternalLink className="h-3.5 w-3.5" />
                                  Ver Cadastro
                                </Button>
                              </div>
                              <div className="mt-2 text-xs text-muted-foreground">
                                {medicoVinculado.nome_completo} • {medicoVinculado.crm}
                              </div>
                            </div>
                          )}

                          {/* Anexos - no final */}
                          <LeadAnexosSection leadId={isNewLead ? null : leadId} pendentes={anexosPendentes} onPendentesChange={setAnexosPendentes} />

                        </>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>

                {/* Propostas */}
                <TabsContent value="propostas" className="m-0 h-full">
                  <ScrollArea className="h-full p-4">
                    <LeadPropostasSection 
                      leadId={leadId} 
                      leadNome={lead?.nome} 
                      unidadesVinculadas={lead?.unidades_vinculadas || []} 
                    />
                  </ScrollArea>
                </TabsContent>

                {/* Histórico / Anotações */}
                <TabsContent value="historico" className="m-0 h-full p-4">
                  <LeadHistoricoAnotacoesSection
                    leadId={leadId}
                    phoneE164={lead?.phone_e164 || editedData.phone_e164}
                    onConversaClick={(conversaId) => setSidebarConversaId(conversaId)}
                  />
                </TabsContent>

                {/* CRM e CNES: registro no conselho e estabelecimentos onde atua (CNES) */}
                <TabsContent value="registro" className="m-0 h-full overflow-hidden">
                  <ScrollArea className="h-full w-full">
                    <div className="p-4">{leadId && <RegistroProfissionalCard leadId={leadId} />}</div>
                  </ScrollArea>
                </TabsContent>

                {/* Currículo: o que veio pelo WhatsApp ou foi enviado, lido pela IA */}
                <TabsContent value="curriculo" className="m-0 h-full overflow-hidden">
                  <ScrollArea className="h-full w-full">
                    <div className="p-4">{leadId && <CurriculoMedico leadId={leadId} />}</div>
                  </ScrollArea>
                </TabsContent>

                {/* Na GSS: plantões, hospitais, produção e campanhas do médico */}
                <TabsContent value="na-gss" className="m-0 h-full overflow-hidden">
                  <ScrollArea className="h-full w-full">
                    <div className="p-4 space-y-5">
                      {medicoVinculado?.id && <ContratoMedicoSection medicoId={medicoVinculado.id} />}
                      <HistoricoGssMedico medicoId={medicoVinculado?.id} />
                    </div>
                  </ScrollArea>
                </TabsContent>

                {/* Perfil IA: perfil extraído + contatos + timeline cross-canal */}
                <TabsContent value="perfil-ia" className="m-0 h-full overflow-hidden">
                  <ScrollArea className="h-full w-full">
                    <div className="p-4 space-y-4">
                      {leadId ? (
                        <>
                          <LeadPerfilIaSection leadId={leadId} />
                          <div className="rounded-lg border p-4 bg-card">
                            <div className="flex items-center gap-2 mb-3">
                              <History className="h-4 w-4 text-muted-foreground" />
                              <h3 className="text-base font-semibold">Histórico Unificado</h3>
                              <span className="text-xs text-muted-foreground">
                                IA + conversas manuais + touchpoints
                              </span>
                            </div>
                            <LeadTimelineUnificadoSection leadId={leadId} />
                          </div>
                        </>
                      ) : (
                        <div className="text-sm text-muted-foreground text-center py-8">
                          Salve o lead para ver o perfil IA e histórico unificado.
                        </div>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>

                {/* OLD - Documentação e Prontuário - Admin, Líderes e Gestores de Contratos */}
                {canViewOld && <TabsContent value="old" className="m-0 h-full">
                  <ScrollArea className="h-full">
                    <div className="p-4 space-y-6">
                      {medicoVinculado?.id ? (
                        <>
                          <ProntuarioTab medicoId={medicoVinculado.id} />
                          <DocumentacaoTab medicoId={medicoVinculado.id} leadId={leadId} />
                        </>
                      ) : (
                        <DocumentacaoTab medicoId="" leadId={leadId} />
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>}

                {/* Conversão */}
                <TabsContent value="conversao" className="m-0 h-full">
                  <ScrollArea className="h-full p-4">
                    <div className="space-y-6">
                      {/* Bloco: Controle de Disparos */}
                      <div className="rounded-xl border bg-card p-5 space-y-4">
                        <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
                          Restrições
                        </h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                          <BlacklistSection 
                            phoneE164={editedData.phone_e164} 
                            nome={editedData.nome}
                            origem={medicoVinculado ? 'clinico' : 'lead'}
                          />
                          <BloqueioTemporarioSection
                            leadId={leadId}
                            nome={editedData.nome}
                          />
                          <NaoContratarSection leadId={leadId} />
                        </div>
                      </div>

                      {/* Show approval section for Corpo Médico when on medicos page and already converted (check status OR medicoVinculado) */}
                      {isOnMedicosPage && (medicoVinculado || lead?.status === 'Convertido') ? (
                        <>
                          {medicoVinculado?.data_aprovacao_corpo_medico ? (
                            <>
                              <div className="rounded-lg border bg-green-500/5 border-green-500/20 p-6 text-center">
                                <Award className="h-12 w-12 text-green-600 mx-auto mb-4" />
                                <h3 className="text-lg font-semibold text-green-600 mb-2">
                                  Corpo Clínico Ativo
                                </h3>
                                <p className="text-muted-foreground mb-4 text-sm">
                                  Este médico foi aprovado e faz parte do Corpo Clínico.
                                </p>
                                <div className="text-sm text-muted-foreground">
                                  Aprovado em: {format(new Date(medicoVinculado.data_aprovacao_corpo_medico), "dd/MM/yyyy 'às' HH:mm", { locale: ptBR })}
                                </div>
                              </div>

                              {/* Seção de Reprocessar Médico - criar novo card no Kanban */}
                              <div className="rounded-lg border border-blue-500/30 bg-blue-500/5 p-6">
                                <div className="flex items-center gap-3 mb-4">
                                  <Activity className="h-8 w-8 text-blue-600" />
                                  <div>
                                    <h3 className="text-lg font-semibold text-blue-700">
                                      Reprocessar Médico
                                    </h3>
                                    <p className="text-sm text-muted-foreground">
                                      Adicione este médico ao Kanban para um novo contrato/processo, mantendo-o no Corpo Clínico.
                                    </p>
                                  </div>
                                </div>

                                {!showReprocessamentoForm ? (
                                  <Button 
                                    variant="outline"
                                    onClick={() => setShowReprocessamentoForm(true)}
                                    className="gap-2 border-blue-500/50 text-blue-700 hover:bg-blue-500/10"
                                  >
                                    <Activity className="h-4 w-4" />
                                    Reprocessar no Kanban
                                  </Button>
                                ) : (
                                  <div className="space-y-4">
                                    <div className="p-4 rounded-lg bg-blue-500/10 border border-blue-500/30">
                                      <div className="flex items-start gap-2 mb-3">
                                        <Stethoscope className="h-5 w-5 text-blue-600 mt-0.5" />
                                        <div>
                                          <p className="text-sm font-medium text-blue-700">Novo Processo</p>
                                          <p className="text-xs text-blue-600">
                                            O médico continuará no Corpo Clínico e será adicionado ao Kanban para participar de um novo processo (ex: novo contrato, nova unidade).
                                          </p>
                                        </div>
                                      </div>
                                    </div>

                                    <div>
                                      <label className="text-sm font-medium text-foreground mb-2 block">
                                        Motivo do reprocessamento <span className="text-red-500">*</span>
                                      </label>
                                      <textarea
                                        value={motivoReprocessamento}
                                        onChange={(e) => setMotivoReprocessamento(e.target.value)}
                                        placeholder="Descreva o motivo pelo qual este médico está sendo reprocessado (ex: novo contrato para hospital X, quer trabalhar sábados e domingos, etc.)"
                                        className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 min-h-[100px]"
                                      />
                                    </div>

                                    <div className="flex gap-2 justify-end">
                                      <Button 
                                        variant="outline"
                                        onClick={() => {
                                          setShowReprocessamentoForm(false);
                                          setMotivoReprocessamento('');
                                        }}
                                      >
                                        Cancelar
                                      </Button>
                                      <Button 
                                        onClick={() => reprocessarMedicoMutation.mutate()}
                                        disabled={reprocessarMedicoMutation.isPending || !motivoReprocessamento.trim()}
                                        className="gap-2 bg-blue-600 hover:bg-blue-700"
                                      >
                                        <Activity className="h-4 w-4" />
                                        {reprocessarMedicoMutation.isPending ? 'Processando...' : 'Confirmar Reprocessamento'}
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </div>

                              {/* Seção de Desconverter do Corpo Clínico */}
                              <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-6">
                                <div className="flex items-center gap-3 mb-4">
                                  <Undo2 className="h-8 w-8 text-amber-600" />
                                  <div>
                                    <h3 className="text-lg font-semibold text-amber-700">
                                      Desconverter para Lead
                                    </h3>
                                    <p className="text-sm text-muted-foreground">
                                      Remova este médico do Corpo Clínico e volte-o para o status de Lead.
                                    </p>
                                  </div>
                                </div>

                                {!showDesconversaoCorpoForm ? (
                                  <Button 
                                    variant="outline"
                                    onClick={() => setShowDesconversaoCorpoForm(true)}
                                    className="gap-2 border-amber-500/50 text-amber-700 hover:bg-amber-500/10"
                                  >
                                    <Undo2 className="h-4 w-4" />
                                    Desconverter para Lead
                                  </Button>
                                ) : (
                                  <div className="space-y-4">
                                    <div className="p-4 rounded-lg bg-amber-500/10 border border-amber-500/30">
                                      <div className="flex items-start gap-2 mb-3">
                                        <AlertTriangle className="h-5 w-5 text-amber-600 mt-0.5" />
                                        <div>
                                          <p className="text-sm font-medium text-amber-700">Atenção</p>
                                          <p className="text-xs text-amber-600">
                                            Esta ação irá remover o médico do Corpo Clínico, desvincular o registro e mover o lead para "Acompanhamento". O histórico será mantido.
                                          </p>
                                        </div>
                                      </div>
                                    </div>

                                    <div>
                                      <label className="text-sm font-medium text-foreground mb-2 block">
                                        Motivo da desconversão <span className="text-red-500">*</span>
                                      </label>
                                      <textarea
                                        value={motivoDesconversaoCorpo}
                                        onChange={(e) => setMotivoDesconversaoCorpo(e.target.value)}
                                        placeholder="Descreva o motivo pelo qual este médico está sendo removido do Corpo Clínico (ex: encerrou contrato, mudou de cidade, não atende mais requisitos, etc.)"
                                        className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 min-h-[100px]"
                                      />
                                    </div>

                                    <div className="flex gap-2 justify-end">
                                      <Button 
                                        variant="outline"
                                        onClick={() => {
                                          setShowDesconversaoCorpoForm(false);
                                          setMotivoDesconversaoCorpo('');
                                        }}
                                      >
                                        Cancelar
                                      </Button>
                                      <Button 
                                        variant="destructive"
                                        onClick={() => desconversaoCorpoClinicoMutation.mutate()}
                                        disabled={desconversaoCorpoClinicoMutation.isPending || !motivoDesconversaoCorpo.trim()}
                                        className="gap-2"
                                      >
                                        <Undo2 className="h-4 w-4" />
                                        {desconversaoCorpoClinicoMutation.isPending ? 'Processando...' : 'Confirmar Desconversão'}
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            </>
                          ) : (
                            <div className="rounded-lg border p-6">
                              <div className="flex items-center gap-3 mb-4">
                                <ClipboardCheck className="h-8 w-8 text-primary" />
                                <div>
                                  <h3 className="text-lg font-semibold">
                                    Aprovar para Corpo Clínico
                                  </h3>
                                  <p className="text-sm text-muted-foreground">
                                    Confirme os itens abaixo para mover este médico para a aba Corpo Clínico
                                  </p>
                                </div>
                              </div>
                              
                              <div className="space-y-4 mb-6">
                                {/* Status dropdown */}
                                <div className="p-3 rounded-lg border bg-muted/30">
                                  <label className="text-sm font-medium flex items-center gap-2 mb-2">
                                    <User className="h-4 w-4 text-muted-foreground" />
                                    Status do Médico
                                  </label>
                                  <select
                                    value={statusMedico}
                                    onChange={(e) => {
                                      setStatusMedico(e.target.value);
                                      setHasApprovalChanges(true);
                                    }}
                                    className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm"
                                  >
                                    <option value="Ativo">Ativo</option>
                                    <option value="Inativo">Inativo</option>
                                    <option value="Suspenso">Suspenso</option>
                                  </select>
                                </div>

                                <div className="flex items-center space-x-3 p-3 rounded-lg border bg-muted/30">
                                  <Checkbox 
                                    id="contrato" 
                                    checked={aprovacaoContrato}
                                    onCheckedChange={(checked) => handleApprovalChange('contrato', !!checked)}
                                  />
                                  <label htmlFor="contrato" className="text-sm font-medium cursor-pointer flex items-center gap-2">
                                    <FileSignature className="h-4 w-4 text-muted-foreground" />
                                    Contrato Assinado
                                  </label>
                                </div>
                                
                                <div className="flex items-center space-x-3 p-3 rounded-lg border bg-muted/30">
                                  <Checkbox 
                                    id="documentacao" 
                                    checked={aprovacaoDocumentacao}
                                    onCheckedChange={(checked) => handleApprovalChange('documentacao', !!checked)}
                                  />
                                  <label htmlFor="documentacao" className="text-sm font-medium cursor-pointer flex items-center gap-2">
                                    <FileText className="h-4 w-4 text-muted-foreground" />
                                    Documentação com Unidade Completa
                                  </label>
                                </div>
                                
                                <div className="flex items-center space-x-3 p-3 rounded-lg border bg-muted/30">
                                  <Checkbox 
                                    id="cadastro" 
                                    checked={aprovacaoCadastro}
                                    onCheckedChange={(checked) => handleApprovalChange('cadastro', !!checked)}
                                  />
                                  <label htmlFor="cadastro" className="text-sm font-medium cursor-pointer flex items-center gap-2">
                                    <CheckCircle2 className="h-4 w-4 text-muted-foreground" />
                                    Cadastro Aprovado pela Unidade
                                  </label>
                                </div>
                              </div>

                              {/* T12: não assinou com motivo (indicador da gestão) e condições combinadas */}
                              {medicoVinculado?.id && <MedicoNaoAssinou medicoId={medicoVinculado.id} assinado={!!aprovacaoContrato} />}
                              {medicoVinculado?.id && <MedicoCondicoesCard medicoId={medicoVinculado.id} />}

                              {/* Campo de motivo - aparece quando todas aprovações estão marcadas */}
                              {aprovacaoContrato && aprovacaoDocumentacao && aprovacaoCadastro && (
                                <div className="p-4 rounded-lg bg-green-500/10 border border-green-500/30 space-y-3">
                                  <p className="text-sm text-green-600 flex items-center gap-2">
                                    <CheckCircle2 className="h-4 w-4" />
                                    Ao salvar, o médico será movido para a aba Corpo Clínico!
                                  </p>
                                  <div>
                                    <label className="text-sm font-medium text-foreground mb-2 block">
                                      Motivo da aprovação <span className="text-red-500">*</span>
                                    </label>
                                    <textarea
                                      value={motivoAprovacao}
                                      onChange={(e) => {
                                        setMotivoAprovacao(e.target.value);
                                        setHasApprovalChanges(true);
                                      }}
                                      placeholder="Descreva o motivo da aprovação para Corpo Clínico (ex: documentação completa, contrato assinado, aprovado pela unidade X, etc.)"
                                      className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 min-h-[80px]"
                                    />
                                  </div>
                                </div>
                              )}

                              <div className="flex gap-2 justify-end">
                                <Button 
                                  onClick={() => saveApprovalMutation.mutate()}
                                  disabled={
                                    saveApprovalMutation.isPending || 
                                    !hasApprovalChanges ||
                                    (aprovacaoContrato && aprovacaoDocumentacao && aprovacaoCadastro && !motivoAprovacao.trim())
                                  }
                                  className="gap-2"
                                >
                                  <Save className="h-4 w-4" />
                                  {saveApprovalMutation.isPending ? 'Salvando...' : 'Salvar Aprovações'}
                                </Button>
                              </div>
                            </div>
                          )}
                        </>
                      ) : medicoVinculado ? (
                        <div className="rounded-lg border bg-green-500/5 border-green-500/20 p-6 text-center">
                          <CheckCircle2 className="h-12 w-12 text-green-600 mx-auto mb-4" />
                          <h3 className="text-lg font-semibold text-green-600 mb-2">
                            Lead Convertido com Sucesso!
                          </h3>
                          <p className="text-muted-foreground mb-4 text-sm">
                            Este lead foi convertido para médico e agora faz parte do processo de documentação.
                          </p>
                          <Button onClick={handleGoToMedico} className="gap-2">
                            <ExternalLink className="h-4 w-4" />
                            Ver Cadastro do Médico
                          </Button>
                        </div>
                      ) : (
                        <div className="rounded-lg border p-6">
                          <div className="flex items-center gap-3 mb-4">
                            <UserCheck className="h-8 w-8 text-primary" />
                            <div>
                              <h3 className="text-lg font-semibold">
                                Converter Lead em Médico
                              </h3>
                              <p className="text-sm text-muted-foreground">
                                Verifique os campos obrigatórios antes de converter este lead em médico.
                              </p>
                            </div>
                          </div>

                          {/* Checklist de campos obrigatórios para conversão */}
                          {(() => {
                            // O formulário (editedData) nasce do lead: a checklist mostra o que está na tela, inclusive um
                            // campo apagado. Antes "editedData.x || lead.x" voltava ao valor velho e mostrava verde.
                            const doForm = (campo: string) => (editedData[campo] ?? (lead as Record<string, unknown> | null | undefined)?.[campo] ?? null);
                            const modalidade = doForm('modalidade_contrato')?.trim();

                            // Mesma regra (e mesmo mapeamento) que a conversão confere no banco (src/lib/conversaoMedico.ts)
                            const camposObrigatorios = camposObrigatoriosConversao(dadosConversaoDoLead({
                              nome: doForm('nome'),
                              cpf: doForm('cpf'),
                              crm: doForm('crm'),
                              phone_e164: doForm('phone_e164'),
                              email: doForm('email'),
                              unidades_vinculadas: doForm('unidades_vinculadas'),
                              modalidade_contrato: modalidade,
                              cnpj: doForm('cnpj'),
                              representante_legal_nome: doForm('representante_legal_nome'),
                              representante_legal_email: doForm('representante_legal_email'),
                            }, propostas));

                            // Só o que não trava o envio. CRM é obrigatório (Bianca, 26/11/2026); CNPJ só é opcional em PF.
                            const cnpj = doForm('cnpj')?.trim();
                            const rqe = espRqe.length > 0 && !espRqe.some(linhaIncompleta) ? resumoEspRqe(espRqe) : '';
                            const especialidade = espRqe.length > 0 ? espRqe.map(l => formatarEspecialidade(l.nome)).join(', ') : '';
                            const camposOpcionais = [
                              ...(modalidadeExigePJ(modalidade) ? [] : [{ campo: 'CNPJ', preenchido: !!cnpj, valor: cnpj }]),
                              { campo: 'RQE', preenchido: !!rqe, valor: rqe },
                              { campo: 'Especialidade', preenchido: !!especialidade, valor: especialidade },
                            ];
                            
                            const todosObrigatoriosPreenchidos = camposObrigatorios.every(c => c.preenchido);
                            
                            // Proposta de disparo mais recente (não vinculada ainda a este lead)
                            const propostaDisparoRecente = disparosRecentes?.find(
                              d => d.propostaDetalhes && d.propostaDetalhes.lead_id !== leadId
                            );
                            
                            return (
                              <div className="space-y-4 mb-6">
                                {/* Campos Obrigatórios */}
                                <div className="space-y-2">
                                  <h4 className="text-sm font-semibold text-foreground flex items-center gap-2">
                                    <ClipboardCheck className="h-4 w-4" />
                                    Campos Obrigatórios
                                  </h4>
                                  {/* 2 colunas só em tela larga: em 1024 px o diálogo é estreito e cortava "Não informado" */}
                                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
                                    {camposObrigatorios.map((item) => {
                                      // Sem proposta nenhuma e com disparo recente: oferece vincular. Proposta zerada (item.falta)
                                      // fica no vermelho com o motivo, para não esconder o que trava o envio.
                                      if (item.campo === 'Proposta Vinculada' && !item.preenchido && !item.falta && propostaDisparoRecente) {
                                        const proposta = propostaDisparoRecente.propostaDetalhes;
                                        return (
                                          <div 
                                            key={item.campo}
                                            className="col-span-full flex flex-col gap-2 p-3 rounded-md border bg-amber-500/10 border-amber-500/30"
                                          >
                                            <div className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
                                              <Send className="h-4 w-4 flex-shrink-0" />
                                              <span className="font-medium text-sm">Proposta Vinculada:</span>
                                              <span className="text-xs opacity-80">Disparo identificado!</span>
                                            </div>
                                            <div className="ml-6 p-2 rounded bg-background/50 border text-sm">
                                              <div className="flex items-center justify-between gap-2">
                                                <div className="space-y-1">
                                                  <p className="font-medium text-foreground">
                                                    {proposta?.nome || proposta?.descricao || 'Proposta de Disparo'}
                                                  </p>
                                                  <p className="text-xs text-muted-foreground">
                                                    {proposta?.contrato?.cliente?.nome_empresa} - {proposta?.contrato?.codigo_contrato}
                                                    {proposta?.unidade && ` | ${proposta.unidade.nome}`}
                                                  </p>
                                                  <p className="text-xs text-muted-foreground">
                                                    Enviado em: {propostaDisparoRecente.data_envio 
                                                      ? format(new Date(propostaDisparoRecente.data_envio), "dd/MM/yyyy 'às' HH:mm", { locale: ptBR })
                                                      : 'N/A'}
                                                  </p>
                                                </div>
                                                <Button
                                                  size="sm"
                                                  onClick={() => vincularPropostaDisparoMutation.mutate(proposta.id)}
                                                  disabled={vincularPropostaDisparoMutation.isPending}
                                                  className="shrink-0"
                                                >
                                                  {vincularPropostaDisparoMutation.isPending ? 'Vinculando...' : 'Vincular Proposta'}
                                                </Button>
                                              </div>
                                            </div>
                                            <p className="ml-6 text-xs text-muted-foreground">
                                              Ou vincule manualmente na aba "Propostas"
                                            </p>
                                          </div>
                                        );
                                      }
                                      
                                      return (
                                        <div 
                                          key={item.campo}
                                          className={`flex items-center gap-2 p-2 rounded-md border text-sm ${
                                            item.campo === 'Proposta Vinculada' ? 'col-span-full ' : ''
                                          }${
                                            item.preenchido 
                                              ? 'bg-green-500/10 border-green-500/30 text-green-700 dark:text-green-400' 
                                              : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-400'
                                          }`}
                                        >
                                          {item.preenchido ? (
                                            <CheckCircle2 className="h-4 w-4 flex-shrink-0" />
                                          ) : (
                                            <XCircle className="h-4 w-4 flex-shrink-0" />
                                          )}
                                          <span className="font-medium">{item.campo}:</span>
                                          {/* o que falta quebra linha em vez de cortar: é o que a pessoa precisa ler para corrigir */}
                                          <span className={`min-w-0 text-xs opacity-80 ${item.preenchido ? 'truncate' : 'break-words'}`}>
                                            {item.preenchido ? item.valor : (item.falta || 'Não informado')}
                                          </span>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                                
                                {/* Campos Opcionais */}
                                <div className="space-y-2">
                                  <h4 className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                                    <FileText className="h-4 w-4" />
                                    Campos Opcionais (se tiver)
                                  </h4>
                                  <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                                    {camposOpcionais.map((item) => (
                                      <div 
                                        key={item.campo}
                                        className={`flex items-center gap-2 p-2 rounded-md border text-xs ${
                                          item.preenchido 
                                            ? 'bg-blue-500/10 border-blue-500/30 text-blue-700 dark:text-blue-400' 
                                            : 'bg-muted/30 border-muted text-muted-foreground'
                                        }`}
                                      >
                                        {item.preenchido ? (
                                          <CheckCircle2 className="h-3 w-3 flex-shrink-0" />
                                        ) : (
                                          <span className="h-3 w-3 flex-shrink-0 rounded-full border border-current" />
                                        )}
                                        <span className="font-medium">{item.campo}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                                
                                {/* A conversão confere o que está gravado: com alteração pendente, pede para salvar antes */}
                                {todosObrigatoriosPreenchidos && hasChanges && (
                                  <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30">
                                    <p className="text-sm text-amber-700 dark:text-amber-400 flex items-center gap-2">
                                      <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                                      Há alterações não salvas no cadastro. Salve para poder converter.
                                    </p>
                                  </div>
                                )}

                                {/* Checkbox de confirmação final */}
                                {todosObrigatoriosPreenchidos && !hasChanges && (
                                  <div className="mt-4 p-3 rounded-lg border border-primary/30 bg-primary/5">
                                    <div className="flex items-center space-x-3">
                                      <Checkbox 
                                        id="check-confirmacao-final" 
                                        checked={checkLeadDadosCompletos && checkLeadDocumentosVerificados && checkLeadPropostaAceita}
                                        onCheckedChange={(checked) => {
                                          setCheckLeadDadosCompletos(!!checked);
                                          setCheckLeadDocumentosVerificados(!!checked);
                                          setCheckLeadPropostaAceita(!!checked);
                                        }}
                                      />
                                      <label htmlFor="check-confirmacao-final" className="text-sm font-medium cursor-pointer">
                                        Confirmo que verifiquei todos os dados e documentos estão corretos para conversão
                                      </label>
                                    </div>
                                  </div>
                                )}
                                
                                {/* Mensagem de campos faltando */}
                                {!todosObrigatoriosPreenchidos && (
                                  <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30">
                                    <p className="text-sm text-amber-700 dark:text-amber-400 flex items-center gap-2">
                                      <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                                      Corrija os itens em vermelho para enviar a Contratos: dados na aba "Dados Pessoais", valor do médico na aba "Propostas".
                                    </p>
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          {/* Área de conversão - só aparece quando todos checks estão marcados */}
                          {checkLeadDadosCompletos && checkLeadDocumentosVerificados && checkLeadPropostaAceita ? (
                            !showConversaoForm ? (
                              <div className="p-4 rounded-lg bg-green-500/10 border border-green-500/30">
                                <p className="text-sm text-green-600 flex items-center gap-2 mb-3">
                                  <CheckCircle2 className="h-4 w-4" />
                                  Todos os requisitos foram verificados. Você pode converter agora.
                                </p>
                                <Button 
                                  onClick={() => setShowConversaoForm(true)}
                                  className="gap-2"
                                >
                                  <ArrowRight className="h-4 w-4" />
                                  Converter em Médico
                                </Button>
                              </div>
                            ) : (
                              <div className="space-y-4">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                  <div>
                                    <label className="text-sm font-medium text-foreground mb-2 block">
                                      Canal de Conversão <span className="text-red-500">*</span>
                                    </label>
                                    <Select value={canalConversao} onValueChange={setCanalConversao}>
                                      <SelectTrigger>
                                        <SelectValue placeholder="Selecione o canal..." />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="INDICACAO">INDICAÇÃO</SelectItem>
                                        <SelectItem value="WHATSAPP">WHATSAPP</SelectItem>
                                        <SelectItem value="EMAIL">EMAIL</SelectItem>
                                        <SelectItem value="TRAFEGO-PAGO">TRÁFEGO PAGO</SelectItem>
                                        <SelectItem value="LISTA-CAPTADORA">LISTA CAPTADORA</SelectItem>
                                      </SelectContent>
                                    </Select>
                                    <p className="text-xs text-muted-foreground mt-1">
                                      Como o lead foi efetivamente captado/respondeu
                                    </p>
                                  </div>
                                </div>
                                
                                <div>
                                  <label className="text-sm font-medium text-foreground mb-2 block">
                                    Motivo da conversão <span className="text-red-500">*</span>
                                  </label>
                                  <textarea
                                    value={motivoConversao}
                                    onChange={(e) => setMotivoConversao(e.target.value)}
                                    placeholder="Descreva o motivo pelo qual este lead está sendo convertido em médico (ex: profissional aceito para vaga X, interesse confirmado, documentação OK, etc.)"
                                    className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 min-h-[100px]"
                                  />
                                </div>

                                {/* Validação JUS - Upload obrigatório */}
                                <div>
                                  <label className="text-sm font-medium text-foreground mb-2 block">
                                    Validação de verificação de processo no JUS <span className="text-red-500">*</span>
                                  </label>
                                  <div
                                    className={`relative rounded-lg border-2 border-dashed p-4 text-center cursor-pointer transition-colors ${
                                      jusImagePreview 
                                        ? 'border-green-500/50 bg-green-500/5' 
                                        : 'border-muted-foreground/30 hover:border-primary/50 hover:bg-muted/30'
                                    }`}
                                    onPaste={handleJusPaste}
                                    onDrop={handleJusDrop}
                                    onDragOver={(e) => e.preventDefault()}
                                    onClick={() => !jusImagePreview && jusFileInputRef.current?.click()}
                                    tabIndex={0}
                                  >
                                    <input
                                      ref={jusFileInputRef}
                                      type="file"
                                      accept="image/*"
                                      className="hidden"
                                      onChange={(e) => {
                                        const file = e.target.files?.[0];
                                        if (file) handleJusImageSelect(file);
                                      }}
                                    />
                                    {jusImagePreview ? (
                                      <div className="space-y-3">
                                        <img
                                          src={jusImagePreview}
                                          alt="Validação JUS"
                                          className="max-h-[200px] mx-auto rounded-md border object-contain"
                                        />
                                        <div className="flex items-center justify-center gap-2">
                                          <CheckCircle2 className="h-4 w-4 text-green-600" />
                                          <span className="text-sm text-green-600 font-medium">
                                            {jusImageFile?.name}
                                          </span>
                                          <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 text-xs text-destructive hover:text-destructive"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setJusImageFile(null);
                                              setJusImagePreview(null);
                                              if (jusFileInputRef.current) jusFileInputRef.current.value = '';
                                            }}
                                          >
                                            Remover
                                          </Button>
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="py-4 space-y-2">
                                        <FileSignature className="h-8 w-8 mx-auto text-muted-foreground/50" />
                                        <p className="text-sm text-muted-foreground">
                                          <span className="font-medium text-foreground">Clique para selecionar</span>, arraste ou <span className="font-medium text-foreground">cole (Ctrl+V)</span> um print
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                          Imagem da consulta de processos no JUS (PNG, JPG, até 10MB)
                                        </p>
                                      </div>
                                    )}
                                  </div>
                                </div>

                                <div className="flex gap-2 justify-end">
                                  <Button 
                                    variant="outline"
                                    onClick={() => {
                                      setShowConversaoForm(false);
                                      setMotivoConversao('');
                                      setCanalConversao('');
                                      setJusImageFile(null);
                                      setJusImagePreview(null);
                                    }}
                                  >
                                    Cancelar
                                  </Button>
                                  <Button 
                                    onClick={() => setShowConversaoConfirmDialog(true)}
                                    disabled={convertToMedicoMutation.isPending || !motivoConversao.trim() || !canalConversao || !jusImageFile}
                                    className="gap-2"
                                  >
                                    <ArrowRight className="h-4 w-4" />
                                    {convertToMedicoMutation.isPending ? 'Convertendo...' : 'Confirmar Conversão'}
                                  </Button>

                                  {/* Modal de confirmação de responsabilidade */}
                                  <AlertDialog open={showConversaoConfirmDialog} onOpenChange={setShowConversaoConfirmDialog}>
                                    <AlertDialogContent>
                                      <AlertDialogHeader>
                                        <AlertDialogTitle className="flex items-center gap-2 text-amber-600">
                                          <AlertTriangle className="h-5 w-5" />
                                          Confirmação de Responsabilidade
                                        </AlertDialogTitle>
                                        <AlertDialogDescription asChild>
                                          <div className="space-y-3 pt-2">
                                            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4">
                                              <p className="text-sm font-medium text-amber-700 dark:text-amber-400 leading-relaxed">
                                                Ao confirmar esta conversão, você declara que é responsável pela veracidade e integridade de todos os dados informados.
                                              </p>
                                            </div>
                                            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
                                              <p className="text-sm text-destructive leading-relaxed">
                                                <strong>Atenção:</strong> Você poderá ser contactado(a) para esclarecimento de possíveis incoerências nos dados cadastrados. Certifique-se de que todas as informações estão corretas antes de prosseguir.
                                              </p>
                                            </div>
                                          </div>
                                        </AlertDialogDescription>
                                      </AlertDialogHeader>
                                      <AlertDialogFooter>
                                        <AlertDialogCancel>Voltar e Revisar</AlertDialogCancel>
                                        <AlertDialogAction
                                          onClick={() => {
                                            setShowConversaoConfirmDialog(false);
                                            convertToMedicoMutation.mutate();
                                          }}
                                          className="bg-primary hover:bg-primary/90 gap-2"
                                        >
                                          <CheckCircle2 className="h-4 w-4" />
                                          Estou ciente, confirmar conversão
                                        </AlertDialogAction>
                                      </AlertDialogFooter>
                                    </AlertDialogContent>
                                  </AlertDialog>
                                </div>
                              </div>
                            )
                          ) : (
                            <div className="p-4 rounded-lg bg-muted/50 border border-dashed">
                              <p className="text-sm text-muted-foreground flex items-center gap-2">
                                <AlertTriangle className="h-4 w-4" />
                                Marque todos os itens acima para habilitar a conversão.
                              </p>
                            </div>
                          )}
                        </div>
                      )}

                      {lead?.data_conversao && (
                        <div className="rounded-lg border p-4">
                          <h4 className="font-medium mb-2 text-sm">Informações da Conversão</h4>
                          <div className="text-sm text-muted-foreground">
                            Data: {format(new Date(lead.data_conversao), "dd/MM/yyyy 'às' HH:mm", { locale: ptBR })}
                          </div>
                        </div>
                      )}

                      {/* Bloco: Ações do Lead */}
                      {((medicoVinculado && !medicoVinculado.data_aprovacao_corpo_medico && (isOnMedicosPage || isOnAcompanhamentoPage)) ||
                        ((isOnMedicosPage || isOnAcompanhamentoPage) && !isNewLead && lead?.status !== 'Descartado' && (!medicoVinculado?.data_aprovacao_corpo_medico))) && (
                        <div className="rounded-xl border bg-card p-5 space-y-4">
                          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
                            Ações do Lead
                          </h3>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            {/* Seção de Desconversão */}
                            {medicoVinculado && !medicoVinculado.data_aprovacao_corpo_medico && (isOnMedicosPage || isOnAcompanhamentoPage) && (
                              <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-5">
                                <div className="flex items-center gap-3 mb-3">
                                  <Undo2 className="h-6 w-6 text-amber-600" />
                                  <div>
                                    <h4 className="text-base font-semibold text-amber-700">Voltar a ser Lead</h4>
                                    <p className="text-xs text-muted-foreground">Se o médico desistiu, não tem documentação ou não irá prosseguir, você pode reverter para lead.</p>
                                  </div>
                                </div>
                                {!showDesconversaoForm ? (
                                  <Button variant="outline" size="sm" onClick={() => setShowDesconversaoForm(true)} className="gap-2 border-amber-500/50 text-amber-700 hover:bg-amber-500/10">
                                    <Undo2 className="h-4 w-4" /> Desconverter para Lead
                                  </Button>
                                ) : (
                                  <div className="space-y-3 mt-2">
                                    <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30">
                                      <div className="flex items-start gap-2">
                                        <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5" />
                                        <p className="text-xs text-amber-600">Esta ação irá remover o vínculo com o médico e o card do Kanban será excluído. O histórico será mantido.</p>
                                      </div>
                                    </div>
                                    <div>
                                      <label className="text-sm font-medium text-foreground mb-1 block">Motivo da desconversão <span className="text-red-500">*</span></label>
                                      <textarea value={motivoDesconversao} onChange={(e) => setMotivoDesconversao(e.target.value)} placeholder="Descreva o motivo..." className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 min-h-[80px]" />
                                    </div>
                                    <div className="flex gap-2 justify-end">
                                      <Button variant="outline" size="sm" onClick={() => { setShowDesconversaoForm(false); setMotivoDesconversao(''); }}>Cancelar</Button>
                                      <Button variant="destructive" size="sm" onClick={() => desconversaoMutation.mutate()} disabled={desconversaoMutation.isPending || !motivoDesconversao.trim()} className="gap-2">
                                        <Undo2 className="h-4 w-4" /> {desconversaoMutation.isPending ? 'Processando...' : 'Confirmar'}
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                            {/* Seção de Descarte */}
                            {(isOnMedicosPage || isOnAcompanhamentoPage) && !isNewLead && lead?.status !== 'Descartado' && (!medicoVinculado?.data_aprovacao_corpo_medico) && (
                              <div className="rounded-lg border border-red-500/30 bg-red-500/5 p-5">
                                <div className="flex items-center gap-3 mb-3">
                                  <XCircle className="h-6 w-6 text-red-600" />
                                  <div>
                                    <h4 className="text-base font-semibold text-red-700">Descartar Lead</h4>
                                    <p className="text-xs text-muted-foreground">{medicoVinculado ? 'O vínculo será removido e o lead terá status "Descartado".' : 'Se não tem interesse ou não é viável, descarte do funil.'}</p>
                                  </div>
                                </div>
                                {!showDescarteForm ? (
                                  <Button variant="outline" size="sm" onClick={() => setShowDescarteForm(true)} className="gap-2 border-red-500/50 text-red-700 hover:bg-red-500/10">
                                    <XCircle className="h-4 w-4" /> Descartar Lead
                                  </Button>
                                ) : (
                                  <div className="space-y-3 mt-2">
                                    <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30">
                                      <div className="flex items-start gap-2">
                                        <AlertTriangle className="h-4 w-4 text-red-600 mt-0.5" />
                                        <p className="text-xs text-red-600">{medicoVinculado ? 'O vínculo com médico será removido e o lead será marcado como "Descartado".' : 'O lead será movido para "Descartados". O histórico será mantido.'}</p>
                                      </div>
                                    </div>
                                    <div>
                                      <label className="text-sm font-medium text-foreground mb-1 block">Motivo do descarte <span className="text-red-500">*</span> <span className="text-xs text-muted-foreground ml-2">(mínimo 60 caracteres)</span></label>
                                      <textarea value={motivoDescarte} onChange={(e) => setMotivoDescarte(e.target.value)} placeholder="Descreva o motivo detalhado..." className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 min-h-[80px]" />
                                      <div className="mt-1 text-xs text-muted-foreground flex justify-between">
                                        <span>{motivoDescarte.length}/60 caracteres</span>
                                        {motivoDescarte.trim().length >= 60 && <span className="text-xs text-green-600">✓ Requisito atendido</span>}
                                      </div>
                                    </div>
                                    <div className="flex gap-2 justify-end">
                                      <Button variant="outline" size="sm" onClick={() => { setShowDescarteForm(false); setMotivoDescarte(''); }}>Cancelar</Button>
                                      <Button variant="destructive" size="sm" onClick={() => descartarLeadMutation.mutate()} disabled={descartarLeadMutation.isPending || motivoDescarte.trim().length < 60} className="gap-2">
                                        <XCircle className="h-4 w-4" /> {descartarLeadMutation.isPending ? 'Processando...' : 'Confirmar Descarte'}
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Lead já descartado */}
                      {lead?.status === 'Descartado' && (
                        <div className="rounded-lg border bg-red-500/5 border-red-500/20 p-6 text-center">
                          <XCircle className="h-12 w-12 text-red-600 mx-auto mb-4" />
                          <h3 className="text-lg font-semibold text-red-600 mb-2">
                            Lead Descartado
                          </h3>
                          <p className="text-muted-foreground text-sm">
                            Este lead foi descartado do funil de captação.
                          </p>
                        </div>
                      )}
                    </div>
                  </ScrollArea>
                </TabsContent>

                {/* Atividades Tab */}
                <TabsContent value="atividades" className="m-0 h-full overflow-hidden">
                  <div className="h-full">
                    {leadId && <LeadAtividadesPanel leadId={leadId} onClose={() => {}} embedded />}
                  </div>
                </TabsContent>
              </div>
            </Tabs>
          </div>

          {/* Channels Sidebar - WhatsApp / Instagram / LinkedIn. Abaixo de 1024 px ela tomava a largura toda (380 px
              fixos) e o prontuário ficava com 0 px, em branco no celular: some ali e o cadastro ocupa a tela. */}
          <div className="hidden lg:flex w-[380px] flex-shrink-0 border-l bg-muted/20 flex-col">
            {leadId && <LeadChannelsSidebar leadId={leadId} activeConversaIdOverride={sidebarConversaId} />}
          </div>
        </div>
      </DialogContent>

      {/* Import Dialog */}
      <ImportarLeadTextoDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        onImport={(data) => {
          // Merge imported data with current editedData
          const newData = { ...editedData };
          
          if (data.nome) newData.nome = data.nome;
          if (data.cpf) newData.cpf = data.cpf;
          if (data.data_nascimento) newData.data_nascimento = data.data_nascimento;
          if (data.crm) newData.crm = data.crm;
          if (data.rqe) {
            newData.rqe = data.rqe;
            const lidos = lerRqeDoTexto(data.rqe, catalogoEspecialidades);
            if (lidos.length > 0) {
              const porId = new Map(espRqe.map(l => [l.especialidade_id, l]));
              lidos.forEach(l => porId.set(l.especialidade_id, l));
              setEspRqe(Array.from(porId.values()));
            }
          }
          if (data.especialidade) newData.especialidade = data.especialidade;
          if (data.telefone) newData.phone_e164 = normalizeToE164(data.telefone);
          if (data.email) newData.email = data.email;
          if (data.endereco) newData.endereco = data.endereco;
          if (data.cep) newData.cep = data.cep;
          if (data.rg) newData.rg = data.rg;
          if (data.nacionalidade) newData.nacionalidade = data.nacionalidade;
          if (data.naturalidade) newData.naturalidade = data.naturalidade;
          if (data.estado_civil) newData.estado_civil = data.estado_civil;
          if (data.cnpj) newData.cnpj = data.cnpj;
          if (data.banco) newData.banco = data.banco;
          if (data.agencia) newData.agencia = data.agencia;
          if (data.conta_corrente) newData.conta_corrente = data.conta_corrente;
          if (data.chave_pix) newData.chave_pix = data.chave_pix;
          if (data.observacoes) {
            newData.observacoes = newData.observacoes 
              ? `${newData.observacoes}\n\n${data.observacoes}` 
              : data.observacoes;
          }
          
          setEditedData(newData);
          setHasChanges(true);
        }}
      />
    </Dialog>

    <RegiaoInteresseDialog
      open={showRegiaoInteresse}
      onOpenChange={setShowRegiaoInteresse}
      leadId={lead?.id}
      onAfterNavigate={() => onOpenChange(false)}
    />
    </>
  );
}

import { useState, useMemo, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Plus, Upload, FileDown, ArrowUpDown, Pencil, Ban, ChevronRight, Hospital, Loader2, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { FichaMedicoSheet, SituacaoMedico, iniciais, type MedicoDaFicha } from "./FichaMedicoSheet";
import { toast } from "sonner";
import { exportMedicosToPDF } from "@/lib/pdfExport";
import { MedicoDialog } from "./MedicoDialog";
import { LeadProntuarioDialog } from "./LeadProntuarioDialog";
import { ImportarMedicosDialog } from "./ImportarMedicosDialog";
import { FiltroMedicos, PendenciaEspecialidade } from "./FiltroMedicos";
import { formatarEspecialidade } from "@/lib/especialidades";
import { MedicosMetrics } from "./MedicosMetrics";
import { ContratosVencendo } from "./ContratosVencendo";
import { useAuth } from "@/contexts/AuthContext";
import { subDays, isAfter, parseISO } from "date-fns";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPhoneForDisplay } from "@/lib/phoneUtils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

type SortField = 'nome_completo' | 'especialidade' | 'status_contrato' | 'telefone';
type SortDirection = 'asc' | 'desc';

type MedicoComClientes = {
  id: string;
  nome_completo: string;
  especialidade: string[];
  status_contrato: string | null;
  phone_e164: string | null;
  status_medico: string;
  status_documentacao?: string;
  unidades_vinculadas?: Array<{ id: string; cliente_nome: string; unidade_nome: string; unidade_codigo?: string }>;
  created_at?: string;
  [key: string]: any;
};

export function CorpoClinicoTab() {
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedClientes, setSelectedClientes] = useState<string[]>([]);
  const [selectedEspecialidades, setSelectedEspecialidades] = useState<string[]>([]);
  const [pendenciaEsp, setPendenciaEsp] = useState<PendenciaEspecialidade | null>(null);
  const [medicoDialogOpen, setMedicoDialogOpen] = useState(false);
  // "Novo prestador" abre o cadastro antigo (MedicoDialog), o único que aceita sem CRM.
  // O "Novo Médico" abre o prontuário do lead, que exige CRM.
  const [novoPrestador, setNovoPrestador] = useState(false);
  const [prontuarioDialogOpen, setProntuarioDialogOpen] = useState(false);
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [selectedMedico, setSelectedMedico] = useState<any>(null);
  // Ordem alfabética por padrão (09/12/2026): a do cadastro mais novo punha no topo quem acabou de entrar pelo Drive.
  const [sortField, setSortField] = useState<SortField | null>('nome_completo');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [activeMetricFilters, setActiveMetricFilters] = useState<string[]>([]);
  // Ficha do médico (clique na linha) e filtro "já trabalhou em" (RPC medicos_do_hospital, mesmo casamento por nome da
  // ficha). Pergunta da Ramone que motivou: "quem do corpo clínico já trabalhou no hospital X?".
  const [ficha, setFicha] = useState<MedicoDaFicha | null>(null);
  // /medicos?lead=<id> (botão "Abrir prontuário" do acompanhamento de campanha) abre o prontuário desse lead.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const lead = params.get('lead');
    if (!lead) return;
    setSelectedLeadId(lead);
    setProntuarioDialogOpen(true);
    params.delete('lead');
    setParams(params, { replace: true });
  }, [params, setParams]);
  const [hospitalDigitado, setHospitalDigitado] = useState("");
  const hospitalBusca = useDebouncedValue(hospitalDigitado.trim(), 400);
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [isAdmin, setIsAdmin] = useState(false);

  useQuery({
    queryKey: ['user-role', user?.id],
    enabled: !!user,
    queryFn: async () => {
      const { data } = await supabase
        .from('user_roles')
        .select('role')
        .eq('user_id', user!.id)
        .eq('role', 'admin')
        .maybeSingle();
      setIsAdmin(!!data);
      return data;
    },
  });

  const { data: medicos, isLoading } = useQuery<MedicoComClientes[]>({
    queryKey: ['corpo-clinico'],
    queryFn: async () => {
      const DATA_CORTE = new Date('2025-12-17T00:00:00');
      
      // 1. Buscar TODOS os médicos e cards do kanban em paralelo
      const [medicosResult, kanbanResult] = await Promise.all([
        supabase.from('medicos').select('*').order('created_at', { ascending: false }),
        supabase.from('medico_kanban_cards').select('medico_id').not('medico_id', 'is', null)
      ]);
      
      if (medicosResult.error) throw medicosResult.error;
      if (!medicosResult.data) return [] as MedicoComClientes[];
      
      const medicosNoKanban = new Set(kanbanResult.data?.map(c => c.medico_id) || []);
      
      // 1.5 Buscar status dos leads vinculados para verificar desconversões
      const allLeadIds = medicosResult.data.map(m => m.lead_id).filter(Boolean) as string[];
      const leadsStatusResult = allLeadIds.length > 0
        ? await supabase.from('leads').select('id, status').in('id', allLeadIds)
        : { data: [], error: null };
      
      const leadsStatusMap = new Map<string, string>();
      leadsStatusResult.data?.forEach(l => leadsStatusMap.set(l.id, l.status));
      
      // 2. Filtrar médicos aprovados ou legados (excluindo desconvertidos)
      const medicosFiltrados = medicosResult.data.filter(medico => {
        // Se tem lead_id e o lead NÃO está convertido, excluir do corpo clínico
        if (medico.lead_id) {
          const leadStatus = leadsStatusMap.get(medico.lead_id);
          if (leadStatus && leadStatus !== 'Convertido') {
            return false; // Lead foi desconvertido
          }
        }
        
        const isApproved = medico.aprovacao_contrato_assinado === true && 
                          medico.aprovacao_documentacao_unidade === true && 
                          medico.aprovacao_cadastro_unidade === true;
        const createdAt = new Date(medico.created_at);
        const isLegacy = createdAt < DATA_CORTE && !medicosNoKanban.has(medico.id);
        // Prestador que não é médico não passa pelas aprovações de médico (contrato, documentação e
        // cadastro na unidade): sem isso, o cadastrado pelo "Novo prestador" sumia da lista ao salvar.
        return isApproved || isLegacy || medico.prestador_nao_medico === true;
      });
      
      // 3. Coletar todos os lead_ids e medico_ids para buscar em batch
      const leadIds = medicosFiltrados.map(m => m.lead_id).filter(Boolean) as string[];
      const medicoIds = medicosFiltrados.map(m => m.id);
      
      // 4. Buscar leads e vínculos em paralelo (uma query para cada)
      // Especialidades padronizadas (catálogo + RQE) de cada médico, num JSON só
      const [leadsResult, vinculosResult, espResult] = await Promise.all([
        leadIds.length > 0 
          ? supabase.from('leads').select('id, unidades_vinculadas, status_contrato, especialidades').in('id', leadIds)
          : Promise.resolve({ data: [], error: null }),
        supabase.from('medico_vinculo_unidade')
          .select('medico_id, unidade_id, unidades!inner(id, nome, codigo, clientes!inner(nome_fantasia))')
          .in('medico_id', medicoIds)
          .eq('status', 'ativo'),
        supabase.rpc('medicos_especialidades_padrao' as any),
      ]);
      if (espResult.error) throw espResult.error;
      const espPorMedico = (espResult.data || {}) as Record<string, Array<{ nome: string; rqe: string | null; sem_rqe: boolean }>>;
      
      // 5. Coletar todas as unidades_vinculadas dos leads para buscar detalhes
      const allUnidadeIds = new Set<string>();
      const leadsMap = new Map<string, { unidades_vinculadas: string[]; status_contrato: string | null; especialidades: string[] }>();
      
      leadsResult.data?.forEach(lead => {
        leadsMap.set(lead.id, { 
          unidades_vinculadas: lead.unidades_vinculadas || [], 
          status_contrato: lead.status_contrato,
          especialidades: lead.especialidades || []
        });
        lead.unidades_vinculadas?.forEach((uid: string) => allUnidadeIds.add(uid));
      });
      
      // 6. Buscar detalhes das unidades em batch
      const unidadesResult = allUnidadeIds.size > 0
        ? await supabase.from('unidades')
            .select('id, nome, codigo, clientes!inner(nome_fantasia)')
            .in('id', Array.from(allUnidadeIds))
        : { data: [], error: null };
      
      const unidadesMap = new Map<string, { id: string; nome: string; codigo?: string; cliente_nome: string }>();
      unidadesResult.data?.forEach(u => {
        unidadesMap.set(u.id, {
          id: u.id,
          nome: u.nome,
          codigo: u.codigo || undefined,
          cliente_nome: u.clientes?.nome_fantasia || ''
        });
      });
      
      // 7. Mapear vínculos por médico
      const vinculosPorMedico = new Map<string, Array<{ id: string; cliente_nome: string; unidade_nome: string; unidade_codigo?: string }>>();
      vinculosResult.data?.forEach(v => {
        if (!vinculosPorMedico.has(v.medico_id)) {
          vinculosPorMedico.set(v.medico_id, []);
        }
        vinculosPorMedico.get(v.medico_id)!.push({
          id: v.unidades.id,
          cliente_nome: v.unidades.clientes?.nome_fantasia || '',
          unidade_nome: v.unidades.nome,
          unidade_codigo: v.unidades.codigo || undefined,
        });
      });
      
      // 8. Montar resultado final sem queries adicionais
      return medicosFiltrados.map(medico => {
        let unidades_vinculadas: Array<{ id: string; cliente_nome: string; unidade_nome: string; unidade_codigo?: string }> = [];
        let status_contrato_final = medico.status_contrato;
        const espPadrao = espPorMedico[medico.id] || [];
        const especialidade_final = espPadrao.map(e => e.nome);
        const falta_rqe = espPadrao.some(e => !e.rqe && !e.sem_rqe);
        
        // Verificar se tem dados do lead
        if (medico.lead_id && leadsMap.has(medico.lead_id)) {
          const leadData = leadsMap.get(medico.lead_id)!;
          if (leadData.status_contrato) {
            status_contrato_final = leadData.status_contrato;
          }
          unidades_vinculadas = leadData.unidades_vinculadas
            .map(uid => unidadesMap.get(uid))
            .filter(Boolean)
            .map(u => ({
              id: u!.id,
              cliente_nome: u!.cliente_nome,
              unidade_nome: u!.nome,
              unidade_codigo: u!.codigo,
            }));
        }
        
        // Se não encontrou via lead, usar vínculos legados
        if (unidades_vinculadas.length === 0) {
          unidades_vinculadas = vinculosPorMedico.get(medico.id) || [];
        }
        
        return {
          ...medico,
          especialidade: especialidade_final,
          falta_rqe,
          status_contrato: status_contrato_final,
          unidades_vinculadas
        } as MedicoComClientes;
      });
    },
    staleTime: 1000 * 60 * 5, // Cache por 5 minutos
  });

  const trabalhouEm = useQuery({
    queryKey: ['medicos-do-hospital', hospitalBusca],
    enabled: hospitalBusca.length >= 3,
    queryFn: async () => {
      // Duas fontes: plantão pela GSS (escalas) e vínculo no CNES (onde o médico trabalha em qualquer lugar). O CNES
      // pegou o "Bahia Sul Mulher", que não está em nenhuma escala (lá é grafado "BAIA SUL MULHER"; a RPC tolera o h).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- RPCs novas fora dos tipos gerados
      const sb = supabase as any;
      const [esc, cnes] = await Promise.all([
        sb.rpc('medicos_do_hospital', { p_hospital: hospitalBusca, p_limite: 500 }),
        sb.rpc('medicos_vinculo_cnes', { p_hospital: hospitalBusca, p_limite: 500 }),
      ]);
      if (esc.error) throw esc.error;
      if (cnes.error) throw cnes.error;
      const plantao = new Set<string>();
      const vinculo = new Set<string>();
      const hospitais = new Set<string>();
      for (const l of (esc.data ?? []) as Array<{ medico_id: string; hospital: string }>) { plantao.add(l.medico_id); hospitais.add(l.hospital); }
      for (const l of (cnes.data ?? []) as Array<{ medico_id: string; estabelecimento: string }>) { vinculo.add(l.medico_id); hospitais.add(l.estabelecimento); }
      return { ids: new Set([...plantao, ...vinculo]), plantao: plantao.size, cnes: vinculo.size, hospitais: [...hospitais].sort() };
    },
    staleTime: 5 * 60_000,
  });
  const filtroHospitalAtivo = hospitalBusca.length >= 3 && !!trabalhouEm.data;

  const { data: clientes = [] } = useQuery({
    queryKey: ['clientes-ativos'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('clientes')
        .select('id, nome_fantasia')
        .eq('status_cliente', 'Ativo')
        .order('nome_fantasia');
      
      if (error) throw error;
      return data;
    },
  });

  // Extrair especialidades únicas dos médicos
  const especialidadesDisponiveis = useMemo(() => {
    if (!medicos) return [];
    const allEspecialidades = medicos
      .flatMap((m) => m.especialidade || [])
      .filter(esp => esp && esp.trim() !== '');
    return Array.from(new Set(allEspecialidades)).sort();
  }, [medicos]);

  const contagemPendencias = useMemo(() => ({
    // prestador não tem especialidade por definição: não é pendência
    sem_especialidade: (medicos || []).filter(m => !m.prestador_nao_medico && (m.especialidade || []).length === 0).length,
    falta_rqe: (medicos || []).filter(m => m.falta_rqe).length,
  }), [medicos]);

  const addToBlacklistMutation = useMutation({
    mutationFn: async ({ medicoId, phone, nome }: { medicoId: string; phone: string; nome: string }) => {
      const reason = prompt('Motivo para adicionar à blacklist:');
      if (!reason) throw new Error('Motivo obrigatório');
      
      const { error } = await supabase
        .from('blacklist')
        .insert({
          phone_e164: phone,
          nome,
          origem: 'clinico',
          reason,
        });
      
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
      queryClient.invalidateQueries({ queryKey: ['blacklist'] });
      toast.success('Médico adicionado à blacklist');
    },
    onError: (error: any) => {
      toast.error(error.message || 'Erro ao adicionar à blacklist');
    },
  });

  const filteredMedicos = useMemo(() => {
    if (!medicos) return [];
    
    let result = medicos.filter((medico) => {
      // Filtro por múltiplos campos (nome, CPF, CRM, email, telefone, especialidade)
      const searchLower = searchTerm.toLowerCase();
      
      const especialidadesArray = Array.isArray(medico.especialidade) ? medico.especialidade : [];
      const especialidadesStr = especialidadesArray.join(' ').toLowerCase();
      
      const crm = medico.crm?.toLowerCase() || '';
      const cpf = medico.cpf?.toLowerCase() || '';
      const email = medico.email?.toLowerCase() || '';
      const telefone = medico.phone_e164?.toLowerCase() || '';
      const telefoneFormatado = medico.phone_e164 ? formatPhoneForDisplay(medico.phone_e164).toLowerCase() : '';
      
      const matchesSearch = 
        medico.nome_completo?.toLowerCase().includes(searchLower) ||
        especialidadesStr.includes(searchLower) ||
        crm.includes(searchLower) ||
        cpf.includes(searchLower) ||
        email.includes(searchLower) ||
        telefone.includes(searchLower) ||
        telefoneFormatado.includes(searchLower);
      
      // Filtro por especialidade
      const medicoEspecialidades = Array.isArray(medico.especialidade) ? medico.especialidade : [];
      const matchesEspecialidade = (selectedEspecialidades.length === 0 ||
        medicoEspecialidades.some(esp => selectedEspecialidades.includes(esp))) &&
        (pendenciaEsp === null ||
          (pendenciaEsp === 'sem_especialidade' && !medico.prestador_nao_medico && medicoEspecialidades.length === 0) ||
          (pendenciaEsp === 'falta_rqe' && medico.falta_rqe));
      
      // Filtro por cliente vinculado
      const matchesCliente = selectedClientes.length === 0 || 
        (medico.alocado_cliente_id && 
         Array.isArray(medico.alocado_cliente_id) &&
         medico.alocado_cliente_id.some(clienteId => selectedClientes.includes(clienteId)));
      
      const matchesHospital = !filtroHospitalAtivo || trabalhouEm.data!.ids.has(medico.id);

      return matchesSearch && matchesEspecialidade && matchesCliente && matchesHospital;
    });

    // Aplicar filtros de métricas (múltiplos filtros combinados)
    if (activeMetricFilters.length > 0) {
      const hoje = new Date();
      const trintaDiasAtras = subDays(hoje, 30);

      result = result.filter((medico) => {
        // O médico deve atender a TODOS os filtros selecionados
        return activeMetricFilters.every((filter) => {
          switch (filter) {
            case 'ativos':
              return medico.status_medico?.toLowerCase() === 'ativo' && 
                     medico.status_contrato?.toLowerCase() === 'ativo';
            case 'inativos':
              return medico.status_medico?.toLowerCase() === 'inativo';
            case 'sem_contrato':
              return !medico.status_contrato || medico.status_contrato.toLowerCase() !== 'ativo';
            case 'doc_pendente':
              return medico.status_documentacao?.toLowerCase() === 'pendente';
            case 'sem_unidade':
              return !medico.unidades_vinculadas || medico.unidades_vinculadas.length === 0;
            case 'novos':
              if (!medico.created_at) return false;
              try {
                return isAfter(parseISO(medico.created_at), trintaDiasAtras);
              } catch {
                return false;
              }
            default:
              return true;
          }
        });
      });
    }

    return result;
  }, [medicos, searchTerm, selectedEspecialidades, selectedClientes, activeMetricFilters, pendenciaEsp, filtroHospitalAtivo, trabalhouEm.data]);

  const handleEspecialidadeToggle = (especialidade: string) => {
    setSelectedEspecialidades(prev =>
      prev.includes(especialidade) ? prev.filter(e => e !== especialidade) : [...prev, especialidade]
    );
  };

  const handleClienteToggle = (clienteId: string) => {
    setSelectedClientes(prev =>
      prev.includes(clienteId) ? prev.filter(c => c !== clienteId) : [...prev, clienteId]
    );
  };

  const handleClearFilters = () => {
    setSearchTerm("");
    setSelectedClientes([]);
    setSelectedEspecialidades([]);
    setPendenciaEsp(null);
    setActiveMetricFilters([]);
    setHospitalDigitado("");
  };

  // Editar abre o prontuário (lead) e, sem lead, o cadastro antigo. Usado pelo lápis e pelo "Editar cadastro" da ficha.
  const abrirEdicao = async (medico: MedicoDaFicha) => {
    if (medico.lead_id) {
      setSelectedLeadId(medico.lead_id);
      setProntuarioDialogOpen(true);
      return;
    }
    // Defesa contra cache desatualizado: se o médico foi migrado mas o objeto local ainda não tem lead_id,
    // procura por CPF antes de cair no MedicoDialog antigo.
    const cpfDigits = (medico.cpf || '').replace(/\D/g, '');
    if (cpfDigits) {
      const { data: leadByCpf } = await supabase
        .from('leads')
        .select('id')
        .or(`cpf.eq.${cpfDigits},cpf.eq.${medico.cpf}`)
        .maybeSingle();
      if (leadByCpf?.id) {
        queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
        setSelectedLeadId(leadByCpf.id);
        setProntuarioDialogOpen(true);
        return;
      }
    }
    setSelectedMedico(medico);
    setMedicoDialogOpen(true);
  };

  const handleMetricFilterClick = (filter: string) => {
    setActiveMetricFilters(prev =>
      prev.includes(filter) ? prev.filter(f => f !== filter) : [...prev, filter]
    );
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const sortedMedicos = useMemo(() => {
    if (!sortField) return filteredMedicos;

    return [...filteredMedicos].sort((a, b) => {
      let aValue: any;
      let bValue: any;

      if (sortField === 'nome_completo') {
        aValue = (a.nome_completo || '').trim();
        bValue = (b.nome_completo || '').trim();
      } else if (sortField === 'especialidade') {
        aValue = Array.isArray(a.especialidade) ? a.especialidade.join(', ') : a.especialidade || '';
        bValue = Array.isArray(b.especialidade) ? b.especialidade.join(', ') : b.especialidade || '';
      } else if (sortField === 'status_contrato') {
        aValue = a.status_contrato || '';
        bValue = b.status_contrato || '';
      } else if (sortField === 'telefone') {
        aValue = a.phone_e164 || '';
        bValue = b.phone_e164 || '';
      }

      const comparison = aValue.toString().localeCompare(bValue.toString(), 'pt-BR');
      return sortDirection === 'asc' ? comparison : -comparison;
    });
  }, [filteredMedicos, sortField, sortDirection]);

  return (
    <div className="space-y-4">
      {/* Contrato vencendo ou renovando sozinho nos próximos 60 dias (só aparece quando há). */}
      <ContratosVencendo
        onAbrirMedico={(id) => {
          const m = (medicos || []).find((x) => x.id === id);
          if (m) setFicha(m as MedicoDaFicha);
          else toast.error("Médico fora da lista atual. Limpe os filtros e tente de novo.");
        }}
      />

      {/* Cards de Métricas */}
      <MedicosMetrics
        medicos={medicos || []}
        onFilterClick={handleMetricFilterClick}
        activeFilters={activeMetricFilters}
      />

      <FiltroMedicos
        searchNome={searchTerm}
        selectedClientes={selectedClientes}
        selectedEspecialidades={selectedEspecialidades}
        clientes={clientes}
        especialidades={especialidadesDisponiveis}
        pendencia={pendenciaEsp}
        contagemPendencias={contagemPendencias}
        onPendenciaToggle={(p) => setPendenciaEsp(prev => (prev === p ? null : p))}
        onSearchChange={setSearchTerm}
        onClienteToggle={handleClienteToggle}
        onEspecialidadeToggle={handleEspecialidadeToggle}
        onClearFilters={handleClearFilters}
        extra={
            <div className="relative w-full sm:w-72">
              <Hospital className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={hospitalDigitado}
                onChange={(e) => setHospitalDigitado(e.target.value)}
                placeholder="Já trabalhou em (hospital)"
                aria-label="Filtrar quem já trabalhou num hospital"
                className="pl-8 pr-8"
              />
              {hospitalDigitado && (
                <button type="button" aria-label="Limpar hospital" onClick={() => setHospitalDigitado("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
        }
        outroFiltroAtivo={hospitalDigitado.length > 0 || activeMetricFilters.length > 0}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-[9rem] flex-1 flex-wrap items-center gap-2">
          {hospitalBusca.length < 3 && !isLoading && (
            <p className="whitespace-nowrap text-sm text-muted-foreground">{sortedMedicos.length} de {medicos?.length ?? 0} médicos</p>
          )}
          {hospitalBusca.length >= 3 && (
            <p className="min-w-0 text-sm text-muted-foreground" aria-live="polite">
              {trabalhouEm.isFetching ? <span className="inline-flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" />Procurando nas escalas e no CNES…</span>
                : trabalhouEm.error ? <span className="text-red-700">Não deu para buscar: {(trabalhouEm.error as Error).message}</span>
                : trabalhouEm.data && trabalhouEm.data.ids.size === 0 ? `Ninguém com plantão nem vínculo no CNES em "${hospitalBusca}".`
                : trabalhouEm.data ? <span className="line-clamp-1" title={trabalhouEm.data.hospitais.join(", ")}>
                    {trabalhouEm.data.ids.size} em {trabalhouEm.data.hospitais.join(", ")}
                    {" · "}{trabalhouEm.data.plantao} com plantão pela GSS, {trabalhouEm.data.cnes} com vínculo no CNES
                  </span> : null}
            </p>
          )}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={() => exportMedicosToPDF(filteredMedicos, filteredMedicos.length)}>
            <FileDown className="mr-2 h-4 w-4" />
            Exportar PDF
          </Button>
          {isAdmin && (
            <Button variant="outline" onClick={() => setImportDialogOpen(true)}>
              <Upload className="mr-2 h-4 w-4" />
              Importar Excel
            </Button>
          )}
          <Button
            variant="outline"
            title="Quem presta serviço e não é médico: sem CRM nem especialidade"
            onClick={() => { setSelectedMedico(null); setNovoPrestador(true); setMedicoDialogOpen(true); }}
          >
            <Plus className="mr-2 h-4 w-4" />
            Novo prestador
          </Button>
          <Button onClick={() => { setSelectedLeadId(null); setProntuarioDialogOpen(true); }}>
            <Plus className="mr-2 h-4 w-4" />
            Novo médico
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border bg-card">
        <Table className="table-fixed">
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="w-[30%]">
                <Button variant="ghost" size="sm" onClick={() => handleSort('nome_completo')} className="-ml-3 h-8 gap-1 font-semibold">
                  Médico <ArrowUpDown className="h-3 w-3" />
                </Button>
              </TableHead>
              <TableHead className="w-[24%]">
                <Button variant="ghost" size="sm" onClick={() => handleSort('especialidade')} className="-ml-3 h-8 gap-1 font-semibold">
                  Especialidade <ArrowUpDown className="h-3 w-3" />
                </Button>
              </TableHead>
              <TableHead className="w-[19%] font-semibold">Unidades</TableHead>
              <TableHead className="w-[15%]">
                <Button variant="ghost" size="sm" onClick={() => handleSort('status_contrato')} className="-ml-3 h-8 gap-1 font-semibold">
                  Situação <ArrowUpDown className="h-3 w-3" />
                </Button>
              </TableHead>
              <TableHead className="w-[12%] text-right"><span className="sr-only">Ações</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}><TableCell colSpan={5}><div className="h-9 animate-pulse rounded bg-muted/60" /></TableCell></TableRow>
              ))
            ) : sortedMedicos.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                  Nenhum médico com esses filtros.{" "}
                  <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" onClick={handleClearFilters}>Limpar filtros</button>
                </TableCell>
              </TableRow>
            ) : (
              sortedMedicos.map((medico) => {
                const esp = Array.isArray(medico.especialidade) && medico.especialidade.length > 0
                  ? medico.especialidade.map(formatarEspecialidade).join(', ') : '';
                const unidades = (medico.unidades_vinculadas ?? []).map((u) => [u.cliente_nome, u.unidade_codigo, u.unidade_nome].filter(Boolean).join(' · '));
                const apoio = [medico.crm ? (/^crm/i.test(medico.crm) ? medico.crm : `CRM ${medico.crm}`) : null, medico.phone_e164 ? formatPhoneForDisplay(medico.phone_e164) : null].filter(Boolean).join(' · ');
                return (
                  <TableRow
                    key={medico.id}
                    tabIndex={0}
                    aria-label={`Abrir a ficha de ${medico.nome_completo}`}
                    onClick={() => setFicha(medico)}
                    onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setFicha(medico); } }}
                    className="group cursor-pointer focus-visible:bg-muted/60 focus-visible:outline-none"
                  >
                    <TableCell>
                      <div className="flex min-w-0 items-center gap-3">
                        <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                          {iniciais(medico.nome_completo || '?')}
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate font-medium" title={medico.nome_completo}>{medico.nome_completo}</span>
                          {apoio && <span className="block truncate text-xs text-muted-foreground" title={apoio}>{apoio}</span>}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      {esp
                        ? <span className="line-clamp-2 text-sm" title={esp}>{esp}</span>
                        : <span className="text-sm text-muted-foreground">{medico.prestador_nao_medico ? 'Prestador de serviço' : 'Sem especialidade'}</span>}
                    </TableCell>
                    <TableCell>
                      {unidades.length
                        ? <span className="line-clamp-2 text-sm" title={unidades.join('\n')}>{unidades.join(', ')}</span>
                        : <span className="text-sm text-muted-foreground">Nenhuma</span>}
                    </TableCell>
                    <TableCell><SituacaoMedico medico={medico} /></TableCell>
                    <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                      <TooltipProvider>
                        <div className="flex items-center justify-end gap-0.5">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Editar cadastro" onClick={() => abrirEdicao(medico)}>
                                <Pencil className="h-4 w-4" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Editar cadastro</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost" size="icon" aria-label="Adicionar à blacklist"
                                className="h-8 w-8 text-muted-foreground hover:text-destructive"
                                onClick={() => addToBlacklistMutation.mutate({ medicoId: medico.id, phone: medico.phone_e164, nome: medico.nome_completo })}
                              >
                                <Ban className="h-4 w-4" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Adicionar à blacklist</TooltipContent>
                          </Tooltip>
                          <ChevronRight aria-hidden className="ml-1 h-4 w-4 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" />
                        </div>
                      </TooltipProvider>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      <FichaMedicoSheet
        medico={ficha}
        open={!!ficha}
        onOpenChange={(v) => { if (!v) setFicha(null); }}
        onEditar={(m) => { setFicha(null); void abrirEdicao(m); }}
      />

      <MedicoDialog
        open={medicoDialogOpen}
        onOpenChange={(aberto) => {
          setMedicoDialogOpen(aberto);
          if (!aberto) setNovoPrestador(false);
        }}
        medico={selectedMedico}
        prestadorInicial={novoPrestador}
        onOpenProntuario={(leadId) => {
          setSelectedLeadId(leadId);
          setProntuarioDialogOpen(true);
        }}
      />

      <LeadProntuarioDialog
        open={prontuarioDialogOpen}
        onOpenChange={setProntuarioDialogOpen}
        leadId={selectedLeadId}
        isNewLead={selectedLeadId === null}
        createAsCorpoClinico={selectedLeadId === null}
      />

      <ImportarMedicosDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        onSuccess={() => {
          queryClient.invalidateQueries({ queryKey: ['corpo-clinico'] });
          setImportDialogOpen(false);
        }}
      />
    </div>
  );
}

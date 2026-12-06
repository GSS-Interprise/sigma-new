import { useMemo, useRef, useState, useCallback, useEffect } from "react";
import { Loader2 } from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Calendar, CalendarClock, DollarSign, User, MapPin, AlertTriangle, Paperclip, CheckCircle2, Clock, Copy, ArchiveRestore, ArrowUp, ArrowDown } from "lucide-react";
import { toast } from "sonner";
import { format } from "date-fns";
import { useUserSetor } from "@/hooks/useUserSetor";
import { usePermissions } from "@/hooks/usePermissions";
import { useLicitacoesProfiles } from "@/hooks/useLicitacoesProfiles";
// resultado com motivo, colocação e leitura da ata (T7); a tela antiga item a item saiu do fluxo
import { LicitacaoResultadoDialog } from "./LicitacaoResultadoDialog";
import { LicitacaoDescarteDialog } from "./LicitacaoDescarteDialog";
import { Button } from "@/components/ui/button";
import { CardActionsMenu } from "@/components/demandas/CardActionsMenu";
import { copiarAnexosLicitacaoParaRascunho, copiarAnexosLicitacaoParaContrato } from "@/hooks/useContratoRascunho";
import { ColunaKanbanCabecalho, NovaColunaInline, colunaArrastada, ehArrastoDeColuna, useEditarColunasLicitacoes } from "./ColunaKanbanEditavel";
import { rotuloTarefa, urgenciaTarefa } from "@/lib/licitacaoTarefas";

// Status que requerem resultado obrigatório (Inteligência Competitiva)
const STATUS_REQUER_RESULTADO = ['arrematados', 'nao_ganhamos'];
// Status que requer modal de descarte
const STATUS_DESCARTE = 'descarte_edital';
interface LicitacoesKanbanProps {
  columns: { id: string; label: string; cor?: string }[];
  /** Equipe pode renomear, reordenar, criar e excluir colunas no próprio quadro (só quadro da GSS) */
  colunasEditaveis?: boolean;
  onCardClick?: (licitacao: any) => void;
  onCardDoubleClick?: (licitacao: any) => void;
  filters?: {
    search?: string;
    etiquetas?: string[];
    responsavel?: string;
    dataInicio?: Date;
    dataFim?: Date;
    tipoLicitacao?: string;
    minhasTarefasDe?: string;
  };
  onHasMoreChange?: (hasMore: boolean, loadMore: () => void) => void;
  // De qual board este kanban mostra cards. Default 'effecti' de proposito: o
  // board da equipe e o caso comum, e omitir o prop nunca pode fazer aparecer
  // card do robo no meio do trabalho dela - foi exatamente isso que vazou em
  // 24/07, quando nao havia board nenhum pra filtrar.
  board?: 'effecti' | 'robo';
}

interface ServicoContrato {
  id: string;
  nome: string;
  valor: number;
}

type LicitacaoWithResponsavel = {
  id: string;
  created_at: string;
  updated_at: string;
  numero_edital: string;
  orgao: string;
  objeto: string;
  valor_estimado: number | null;
  data_abertura: string | null;
  data_limite: string | null;
  data_disputa: string | null;
  status: string;
  responsavel_id: string | null;
  observacoes: string | null;
  licitacao_codigo: string | null;
  municipio_uf: string | null;
  tipo_modalidade: string | null;
  subtipo_modalidade: string | null;
  etiquetas: string[] | null;
  fonte: string | null;
  effect_id: string | null;
  titulo: string | null;
  prioridade: string | null;
  tipo_licitacao: string | null;
  card_gemeo_id?: string | null;
  responsavel?: { id: string; nome_completo: string } | null;
  // Campos de validação para conversão em contrato
  servicos_contrato?: ServicoContrato[] | null;
  check_conversao_1?: boolean;
  check_conversao_2?: boolean;
  check_conversao_3?: boolean;
};

const TAG_COLOR_MAP: { [key: string]: string } = {
  blue: "bg-blue-600",
  teal: "bg-teal-600",
  green: "bg-green-600",
  yellow: "bg-yellow-500",
  orange: "bg-orange-500",
  red: "bg-red-500",
  pink: "bg-pink-500",
  purple: "bg-purple-600",
  gray: "bg-gray-500",
  stone: "bg-stone-400",
  black: "bg-black",
};

// Importante: manter como string literal (as const) para evitar GenericStringError nos tipos do client.
// NOTA: 'objeto' e 'observacoes' permanecem fora do select inicial por performance.
// 'objeto_contrato' precisa ficar no select base porque é usado na validação de conversão para contrato.
const LICITACOES_KANBAN_SELECT =
  'id,created_at,updated_at,numero_edital,orgao,cnpj_orgao,valor_estimado,data_abertura,data_limite,data_disputa,status,responsavel_id,municipio_uf,tipo_modalidade,subtipo_modalidade,etiquetas,titulo,prioridade,tipo_licitacao,servicos_contrato,objeto_contrato,check_conversao_1,check_conversao_2,check_conversao_3,dados_customizados,card_gemeo_id,arquivado_em,fase_invertida,empresa,analise_dados' as const;

// Colunas pesadas carregadas sob demanda ao clicar no card
const LICITACOES_HEAVY_COLUMNS = 'objeto,decorrencia_analise,deliberacao,objeto_contrato,observacoes' as const;

// Função para validar se a licitação pode ser movida
const isLicitacaoValidaParaMover = (licitacao: LicitacaoWithResponsavel): { valido: boolean; motivo?: string } => {
  const servicos = licitacao.servicos_contrato || [];
  
  // Verificar se tem pelo menos 1 serviço
  if (servicos.length === 0) {
    return { valido: false, motivo: "Adicione pelo menos 1 serviço com nome e valor na aba 'Converter em Contrato'." };
  }
  
  // Verificar se todos os serviços têm nome e valor válido
  for (const servico of servicos) {
    if (!servico.nome || servico.nome.trim() === '') {
      return { valido: false, motivo: "Todos os serviços devem ter um nome preenchido." };
    }
    if (!servico.valor || servico.valor <= 0) {
      return { valido: false, motivo: "Todos os serviços devem ter um valor maior que zero." };
    }
  }
  
  // Verificar os 3 checkboxes
  if (!licitacao.check_conversao_1 || !licitacao.check_conversao_2 || !licitacao.check_conversao_3) {
    return { valido: false, motivo: "Marque os 3 checkboxes obrigatórios na aba 'Converter em Contrato'." };
  }
  
  // Verificar objeto do contrato
  if (!(licitacao as any).objeto_contrato || !(licitacao as any).objeto_contrato.trim()) {
    return { valido: false, motivo: "Preencha o 'Objeto do Contrato' na aba 'Converter em Contrato'." };
  }
  
  return { valido: true };
};

/**
 * Indicadores do topo do quadro (01/12/2026): o mesmo recorte da RPC licitacoes_indicadores, aplicado na consulta.
 * A análise automática do edital grava licitacoes.analise_dados (forma, datas) e licitacoes.analise_em.
 */
export type Indicador = 'disputa_semana' | 'disputa_3_dias' | 'sem_analise' | 'presenciais' | 'esclarecimento_vencendo' | 'sem_responsavel';
function filtroIndicador(query: any, filters: any) {
  const ind = filters?.indicador as Indicador | undefined;
  if (!ind) return query;
  const agora = new Date();
  const futuro = `data_disputa.is.null,data_disputa.gte.${agora.toISOString()}`;
  const dia = (d: number) => new Date(agora.getTime() + d * 864e5).toISOString().slice(0, 10);
  if (ind === 'disputa_semana' || ind === 'disputa_3_dias') {
    return query.gte('data_disputa', agora.toISOString()).lt('data_disputa', new Date(agora.getTime() + (ind === 'disputa_semana' ? 7 : 3) * 864e5).toISOString());
  }
  if (ind === 'sem_analise') return query.is('analise_em', null).or(futuro);
  if (ind === 'presenciais') return query.eq('analise_dados->>forma', 'presencial').or(futuro);
  if (ind === 'esclarecimento_vencendo') return query.gte('analise_dados->>data_esclarecimento', dia(0)).lte('analise_dados->>data_esclarecimento', dia(2));
  if (ind === 'sem_responsavel') return query.is('responsavel_id', null).or(futuro);
  return query;
}

/**
 * Filtro de prazo do quadro (T5): período (hoje, 7, 15, 30 dias) e tipo (disputa ou tipo de tarefa).
 * Mostra o card com disputa no período ou com tarefa aberta que vence até o fim do período — tarefa
 * atrasada continua aparecendo até alguém concluir.
 */
async function filtroPrazo(filters: any): Promise<((q: any) => any) | null> {
  const dias = Number(filters?.prazoDias) || 0;
  const tipo = filters?.prazoTipo as string | undefined;
  if (!dias && !tipo) return null;
  const ini = new Date(); ini.setHours(0, 0, 0, 0);
  const fim = dias ? new Date(ini.getTime() + dias * 864e5) : null;
  let ids: string[] = [];
  if (tipo !== 'disputa') {
    let q = (supabase as any).from('licitacao_tarefas').select('licitacao_id').is('concluida_em', null).limit(2000);
    if (fim) q = q.lt('data_hora', fim.toISOString());
    if (tipo) q = q.eq('tipo', tipo);
    const { data } = await q;
    ids = [...new Set<string>((data ?? []).map((t: any) => t.licitacao_id))];
  }
  return (query: any) => {
    const partes: string[] = [];
    if (!tipo || tipo === 'disputa') {
      partes.push(fim ? `and(data_disputa.gte.${ini.toISOString()},data_disputa.lt.${fim.toISOString()})` : 'data_disputa.not.is.null');
    }
    if (tipo !== 'disputa' && ids.length) partes.push(`id.in.(${ids.join(',')})`);
    if (!partes.length) return query.eq('id', '00000000-0000-0000-0000-000000000000');
    return query.or(partes.join(','));
  };
}

export function LicitacoesKanban({ columns, onCardClick, onCardDoubleClick, filters, onHasMoreChange, board = 'effecti', colunasEditaveis = false }: LicitacoesKanbanProps) {
  const [colunaArrastandoId, setColunaArrastandoId] = useState<string | null>(null);
  const [novaColunaDepoisDe, setNovaColunaDepoisDe] = useState<string | null>(null);
  const { mover: moverColuna } = useEditarColunasLicitacoes();
  const { data: tarefasAbertas = [] } = useQuery({
    queryKey: ['licitacao-tarefas-abertas'],
    staleTime: 60 * 1000,
    queryFn: async () => {
      const { data } = await (supabase as any).from('licitacao_tarefas')
        .select('licitacao_id,tipo,titulo,data_hora').is('concluida_em', null).order('data_hora').limit(2000);
      return (data ?? []) as { licitacao_id: string; tipo: string; titulo: string | null; data_hora: string }[];
    },
  });
  // próxima tarefa de cada card (a lista já vem por data) e quem tem envio de documentos lançado
  const proximaTarefa = useMemo(() => {
    const m = new Map<string, (typeof tarefasAbertas)[number]>();
    for (const t of tarefasAbertas) if (!m.has(t.licitacao_id)) m.set(t.licitacao_id, t);
    return m;
  }, [tarefasAbertas]);
  const temEnvioDocs = useMemo(() => new Set(tarefasAbertas.filter((t) => t.tipo === 'envio_documentos').map((t) => t.licitacao_id)), [tarefasAbertas]);
  const queryClient = useQueryClient();
  const [fileDropTarget, setFileDropTarget] = useState<string | null>(null);
  const [uploadingFiles, setUploadingFiles] = useState<string | null>(null);
  const { isSetorAges } = useUserSetor();
  const { userRoles } = usePermissions();
  const [page, setPage] = useState(0);
  // Quantos cards cada coluna desenha. O quadro agora traz todos (Captação passa de 1.000) e desenhar tudo de uma vez trava a tela.
  const POR_COLUNA = 100;
  const [mostrarAte, setMostrarAte] = useState<Record<string, number>>({});
  
  // Estados para controle do diálogo de resultado
  const [resultadoDialogOpen, setResultadoDialogOpen] = useState(false);
  const [descarteDialogOpen, setDescarteDialogOpen] = useState(false);
  const [pendingDrop, setPendingDrop] = useState<{ licitacaoId: string; newStatus: string } | null>(null);
  const [pendingLicitacao, setPendingLicitacao] = useState<LicitacaoWithResponsavel | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);

  // Estados para coluna descartadas (carregamento sob demanda)
  const [descartadasLoaded, setDescartadasLoaded] = useState(false);
  const [descartadasData, setDescartadasData] = useState<LicitacaoWithResponsavel[]>([]);
  const [descartadasLoading, setDescartadasLoading] = useState(false);

  // Auto-scroll durante drag
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const autoScrollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Configurações do auto-scroll
  const SCROLL_ZONE_WIDTH = 100; // Pixels da borda para ativar scroll
  const SCROLL_SPEED = 15; // Pixels por frame

  const handleAutoScroll = useCallback((clientX: number) => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    const leftEdge = rect.left + SCROLL_ZONE_WIDTH;
    const rightEdge = rect.right - SCROLL_ZONE_WIDTH;

    // Limpar intervalo anterior
    if (autoScrollIntervalRef.current) {
      clearInterval(autoScrollIntervalRef.current);
      autoScrollIntervalRef.current = null;
    }

    // Scroll para esquerda
    if (clientX < leftEdge) {
      const intensity = 1 - (clientX - rect.left) / SCROLL_ZONE_WIDTH;
      autoScrollIntervalRef.current = setInterval(() => {
        container.scrollLeft -= SCROLL_SPEED * Math.max(0.3, intensity);
      }, 16);
    }
    // Scroll para direita
    else if (clientX > rightEdge) {
      const intensity = 1 - (rect.right - clientX) / SCROLL_ZONE_WIDTH;
      autoScrollIntervalRef.current = setInterval(() => {
        container.scrollLeft += SCROLL_SPEED * Math.max(0.3, intensity);
      }, 16);
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollIntervalRef.current) {
      clearInterval(autoScrollIntervalRef.current);
      autoScrollIntervalRef.current = null;
    }
  }, []);

  // Listener global para drag - captura movimento mesmo fora dos elementos drop
  useEffect(() => {
    if (!isDragging) return;

    const handleGlobalDrag = (e: DragEvent) => {
      handleAutoScroll(e.clientX);
    };

    // Usar dragover no document para capturar movimento global
    document.addEventListener('dragover', handleGlobalDrag);

    return () => {
      document.removeEventListener('dragover', handleGlobalDrag);
      stopAutoScroll();
    };
  }, [isDragging, handleAutoScroll, stopAutoScroll]);

  // Cleanup no unmount
  useEffect(() => {
    return () => {
      stopAutoScroll();
    };
  }, [stopAutoScroll]);

  // Verificar se é gestor_ages exclusivo (sem acesso GSS)
  const isGestorAgesOnly = userRoles?.some(r => r.role === 'gestor_ages') && 
                           !userRoles?.some(r => r.role === 'admin' || r.role === 'diretoria' || r.role === 'lideres' || r.role === 'gestor_captacao' || r.role === 'gestor_contratos');

  // Combinar verificações de setor e role
  const shouldFilterAgesOnly = isSetorAges || isGestorAgesOnly;


  // Buscar IDs das licitações AGES para filtrar (apenas para gestor_ages)
  const { data: agesLicitacaoIds } = useQuery({
    queryKey: ["ages-licitacao-ids-kanban"],
    enabled: isGestorAgesOnly,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("ages_licitacoes")
        .select("licitacao_id");
      
      if (error) throw error;
      return data?.map(al => al.licitacao_id).filter(Boolean) || [];
    },
  });

  const { data, isLoading } = useQuery<{ items: LicitacaoWithResponsavel[]; hasMore: boolean }>({
    // `board` na chave: sem ele o cache do React Query serviria os cards de um
    // board na tela do outro ao alternar entre as rotas.
    queryKey: ['licitacoes-kanban', board, filters, shouldFilterAgesOnly, agesLicitacaoIds, page],
    queryFn: async () => {
      if (isGestorAgesOnly && agesLicitacaoIds && agesLicitacaoIds.length === 0) {
        return { items: [], hasMore: false }; // Nenhuma licitação AGES vinculada
      }
      const prazo = await filtroPrazo(filters);
      // "Só cards com tarefa minha aberta": responsável sou eu, ou criei sem responsável (o aviso vai para mim)
      let minhas: string[] | null = null;
      if (filters?.minhasTarefasDe) {
        const eu = filters.minhasTarefasDe;
        const { data: ts } = await (supabase as any).from('licitacao_tarefas').select('licitacao_id').is('concluida_em', null)
          .or(`responsavel_id.eq.${eu},and(responsavel_id.is.null,created_by.eq.${eu})`).limit(2000);
        minhas = [...new Set<string>((ts ?? []).map((t: any) => t.licitacao_id))];
      }
      const montar = () => {
      let query = supabase
        .from('licitacoes')
        .select(LICITACOES_KANBAN_SELECT)
        .eq('board', board)
        // Ordenação única: data_disputa (mais próximas primeiro)
        .order('data_disputa', { ascending: true, nullsFirst: false })
        .order('created_at', { ascending: false }) // fallback para licitações sem data_disputa
        .order('id'); // desempate fixo: sem ele a leitura em lotes pode pular ou repetir card

      // Filtro para gestor_ages exclusivo: apenas licitações vinculadas em ages_licitacoes
      if (isGestorAgesOnly && agesLicitacaoIds) {
        query = query.in('id', agesLicitacaoIds);
      } else if (isSetorAges) {
        query = query.eq('empresa', 'AGES');
      } else if (filters?.tipoLicitacao !== 'TODAS') {
        // quadro da GSS por padrão: o card da AGES só aparece escolhendo AGES ou Todas (coluna empresa)
        query = query.eq('empresa', filters?.tipoLicitacao || 'GSS');
      }
      // arquivado (30 dias após a última data, descarte, não ganhamos) fica fora do quadro;
      // a busca acha também os arquivados — o mesmo edital pode voltar meses depois
      if (!filters?.search) query = query.is('arquivado_em', null);
      if (prazo) query = prazo(query);
      query = filtroIndicador(query, filters);

      // Apply filters
      if (filters?.search) {
        query = query.or(`titulo.ilike.%${filters.search}%,numero_edital.ilike.%${filters.search}%,orgao.ilike.%${filters.search}%`);
      }

      if (filters?.responsavel) {
        query = query.eq('responsavel_id', filters.responsavel);
      }
      if (minhas) query = query.in('id', minhas.length ? minhas : ['00000000-0000-0000-0000-000000000000']);

      if (filters?.dataInicio) {
        query = query.gte('data_disputa', filters.dataInicio.toISOString());
      }

      if (filters?.dataFim) {
        query = query.lte('data_disputa', filters.dataFim.toISOString());
      }

      // etiqueta no banco: filtrada na memória ela só olhava os cards já carregados
      if (filters?.etiquetas && filters.etiquetas.length > 0) {
        query = query.overlaps('etiquetas', filters.etiquetas);
      }

      // Excluir descartadas da query principal — carregadas sob demanda
      return query.neq('status', 'descarte_edital');
      };

      // 18/11 (Gustavo, licitações GSS): o quadro carregava só os 400 primeiros cards, em ordem de disputa, e o
      // "Carregar mais" ficava escondido num ícone. Com 1.169 cards (1.102 em Captação), quase 800 só apareciam
      // pela busca, e os filtros pareciam não funcionar. Agora carrega tudo, em lotes de 1.000 (limite do servidor).
      const LOTE = 1000;
      const sliced: LicitacaoWithResponsavel[] = [];
      for (let de = 0; ; de += LOTE) {
        const { data, error } = await montar().range(de, de + LOTE - 1);
        if (error) throw error;
        sliced.push(...((data || []) as unknown as LicitacaoWithResponsavel[]));
        if (!data || data.length < LOTE || de > 20 * LOTE) break;
      }
      const hasMore = false;
      const filteredData: any[] = sliced;

      // Fetch responsavel data separately
      if (filteredData.length > 0) {
        const responsaveisIds = [...new Set(filteredData
          .map(l => l.responsavel_id)
          .filter((id): id is string => id !== null))]; // sem repetir: com o quadro inteiro a URL estourava
        
        if (responsaveisIds.length > 0) {
          const { data: profiles } = await supabase
            .from('profiles')
            .select('id, nome_completo')
            .in('id', responsaveisIds);
          
          const profilesMap = new Map(profiles?.map(p => [p.id, p]) || []);
          
            return {
              items: filteredData.map(licitacao => ({
            ...licitacao,
            servicos_contrato: Array.isArray(licitacao.servicos_contrato) 
              ? licitacao.servicos_contrato as unknown as ServicoContrato[]
              : [],
            responsavel: licitacao.responsavel_id ? profilesMap.get(licitacao.responsavel_id) : null
              })) as LicitacaoWithResponsavel[],
              hasMore,
            };
        }
      }

      return {
        items: filteredData.map((lic) => ({
          ...lic,
          servicos_contrato: Array.isArray(lic.servicos_contrato)
            ? (lic.servicos_contrato as unknown as ServicoContrato[])
            : [],
        })) as LicitacaoWithResponsavel[],
        hasMore,
      };
    },
    staleTime: 30 * 1000,
  });

  const licitacoes = data?.items || [];
  const hasMore = !!data?.hasMore;

  useEffect(() => {
    onHasMoreChange?.(hasMore, () => setPage((p) => p + 1));
  }, [hasMore]);

  const { data: profiles } = useLicitacoesProfiles();

  // Count de descartadas (query leve, apenas count)
  const { data: descartadasCount = 0 } = useQuery({
    queryKey: ['licitacoes-descartadas-count', board, filters, shouldFilterAgesOnly, agesLicitacaoIds],
    queryFn: async () => {
      let query = supabase
        .from('licitacoes')
        .select('id', { count: 'exact', head: true })
        .eq('board', board)
        .eq('status', 'descarte_edital');

      if (isGestorAgesOnly && agesLicitacaoIds) {
        if (agesLicitacaoIds.length === 0) return 0;
        query = query.in('id', agesLicitacaoIds);
      } else if (isSetorAges) {
        query = query.eq('empresa', 'AGES');
      } else if (filters?.tipoLicitacao !== 'TODAS') {
        // quadro da GSS por padrão: o card da AGES só aparece escolhendo AGES ou Todas (coluna empresa)
        query = query.eq('empresa', filters?.tipoLicitacao || 'GSS');
      }
      // arquivado (30 dias após a última data, descarte, não ganhamos) fica fora do quadro;
      // a busca acha também os arquivados — o mesmo edital pode voltar meses depois
      if (!filters?.search) query = query.is('arquivado_em', null);
      const prazo = await filtroPrazo(filters);
      if (prazo) query = prazo(query);
      query = filtroIndicador(query, filters);

      if (filters?.search) {
        query = query.or(`titulo.ilike.%${filters.search}%,numero_edital.ilike.%${filters.search}%,orgao.ilike.%${filters.search}%`);
      }
      if (filters?.responsavel) {
        query = query.eq('responsavel_id', filters.responsavel);
      }
      if (filters?.dataInicio) {
        query = query.gte('data_disputa', filters.dataInicio.toISOString());
      }
      if (filters?.dataFim) {
        query = query.lte('data_disputa', filters.dataFim.toISOString());
      }

      const { count, error } = await query;
      if (error) throw error;
      return count || 0;
    },
    staleTime: 30 * 1000,
  });

  // Função para carregar descartadas sob demanda
  const loadDescartadas = useCallback(async () => {
    setDescartadasLoading(true);
    try {
      let query = supabase
        .from('licitacoes')
        .select(LICITACOES_KANBAN_SELECT)
        .eq('board', board)
        .eq('status', 'descarte_edital')
        .order('updated_at', { ascending: false })
        .limit(100);

      if (isGestorAgesOnly && agesLicitacaoIds) {
        if (agesLicitacaoIds.length === 0) {
          setDescartadasData([]);
          setDescartadasLoaded(true);
          setDescartadasLoading(false);
          return;
        }
        query = query.in('id', agesLicitacaoIds);
      } else if (isSetorAges) {
        query = query.eq('empresa', 'AGES');
      } else if (filters?.tipoLicitacao !== 'TODAS') {
        // quadro da GSS por padrão: o card da AGES só aparece escolhendo AGES ou Todas (coluna empresa)
        query = query.eq('empresa', filters?.tipoLicitacao || 'GSS');
      }
      // arquivado (30 dias após a última data, descarte, não ganhamos) fica fora do quadro;
      // a busca acha também os arquivados — o mesmo edital pode voltar meses depois
      if (!filters?.search) query = query.is('arquivado_em', null);
      const prazo = await filtroPrazo(filters);
      if (prazo) query = prazo(query);
      query = filtroIndicador(query, filters);

      if (filters?.search) {
        query = query.or(`titulo.ilike.%${filters.search}%,numero_edital.ilike.%${filters.search}%,orgao.ilike.%${filters.search}%`);
      }
      if (filters?.responsavel) {
        query = query.eq('responsavel_id', filters.responsavel);
      }
      if (filters?.dataInicio) {
        query = query.gte('data_disputa', filters.dataInicio.toISOString());
      }
      if (filters?.dataFim) {
        query = query.lte('data_disputa', filters.dataFim.toISOString());
      }

      const { data, error } = await query;
      if (error) throw error;

      const raw = (data || []) as unknown as LicitacaoWithResponsavel[];

      // Fetch responsavel profiles
      const responsaveisIds = raw.map(l => l.responsavel_id).filter((id): id is string => id !== null);
      let result = raw.map(lic => ({ ...lic, servicos_contrato: Array.isArray(lic.servicos_contrato) ? lic.servicos_contrato as unknown as ServicoContrato[] : [] })) as LicitacaoWithResponsavel[];

      if (responsaveisIds.length > 0) {
        const { data: profs } = await supabase
          .from('profiles')
          .select('id, nome_completo')
          .in('id', responsaveisIds);
        const profMap = new Map(profs?.map(p => [p.id, p]) || []);
        result = result.map(lic => ({
          ...lic,
          responsavel: lic.responsavel_id ? profMap.get(lic.responsavel_id) : null,
        }));
      }

      setDescartadasData(result);
      setDescartadasLoaded(true);
    } catch (err) {
      console.error('Erro ao carregar descartadas:', err);
      toast.error('Erro ao carregar descartadas');
    } finally {
      setDescartadasLoading(false);
    }
  }, [board, filters, isGestorAgesOnly, isSetorAges, agesLicitacaoIds]);

  // Buscar configuração de cores das etiquetas
  const { data: tagsConfig = [] } = useQuery({
    queryKey: ["licitacoes-etiquetas-config"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("licitacoes_etiquetas_config")
        .select("nome, cor_id")
        .order("nome");
      if (error) throw error;
      return (data || []).map((t: any) => ({
        name: t?.nome,
        colorId: t?.cor_id,
      }));
    },
    staleTime: 5 * 60 * 1000,
  });

  const updateStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: any }) => {
      console.log('Updating licitacao status:', { id, status });
      
      // Buscar dados completos da licitação para criar rascunho
      const { data: licitacaoData } = await supabase
        .from('licitacoes')
        .select('*')
        .eq('id', id)
        .single();
      
      const { data, error } = await supabase
        .from('licitacoes')
        .update({ status: status as any, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select();
      
      if (error) {
        console.error('Error updating licitacao:', error);
        throw error;
      }
      
      console.log('Update result:', data);

      // Log activity with old and new values
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        const oldStatus = licitacaoData?.status || '';
        const { error: activityError } = await supabase.from('licitacoes_atividades').insert({
          licitacao_id: id,
          user_id: user.id,
          tipo: 'status_alterado',
          descricao: `Status alterado de "${oldStatus}" para "${status}"`,
          campo_alterado: 'status',
          valor_antigo: oldStatus,
          valor_novo: status,
        });
        
        if (activityError) {
          console.error('Error logging activity:', activityError);
        }
      }

      // Criar/Atualizar contrato rascunho quando mover para arrematados
      if (status === 'arrematados' && licitacaoData) {
        // Carregar objeto_contrato (texto puro) sob demanda
        const { data: heavyData } = await supabase
          .from('licitacoes')
          .select('objeto_contrato')
          .eq('id', id)
          .single();

        const overlayJson = {
          titulo: licitacaoData.titulo,
          numero_edital: licitacaoData.numero_edital,
          orgao: licitacaoData.orgao,
          objeto: heavyData?.objeto_contrato || '',
          valor_estimado: licitacaoData.valor_estimado,
          municipio_uf: licitacaoData.municipio_uf,
          tipo_modalidade: licitacaoData.tipo_modalidade,
          subtipo_modalidade: licitacaoData.subtipo_modalidade,
          data_disputa: licitacaoData.data_disputa,
          etiquetas: licitacaoData.etiquetas || [],
          observacoes: licitacaoData.observacoes,
          licitacao_id: id,
        };

        const servicosJson = licitacaoData.servicos_contrato || [];

        // Verificar se já existe rascunho
        const { data: existente } = await supabase
          .from('contrato_rascunho')
          .select('id')
          .eq('licitacao_id', id)
          .eq('status', 'rascunho')
          .maybeSingle();

        if (existente) {
          // Atualizar rascunho existente
          await supabase
            .from('contrato_rascunho')
            .update({
              overlay_json: overlayJson,
              servicos_json: servicosJson,
              updated_at: new Date().toISOString(),
            })
            .eq('id', existente.id);
        } else {
          // Criar novo rascunho
          const { data: novoRascunho } = await supabase
            .from('contrato_rascunho')
            .insert({
              licitacao_id: id,
              overlay_json: overlayJson,
              servicos_json: servicosJson,
              status: 'rascunho',
              status_kanban: 'prospectar',
              created_by: user?.id,
            })
            .select()
            .single();

          // Copiar anexos da licitação (3 origens) para o rascunho
          if (novoRascunho) {
            await copiarAnexosLicitacaoParaRascunho(id, novoRascunho.id, user?.id);
          }
        }

        // Copiar anexos das 3 origens para o pré-contrato real (sem duplicar)
        const { data: preContrato } = await supabase
          .from('contratos')
          .select('id')
          .eq('licitacao_origem_id', id)
          .eq('status_contrato', 'Pre-Contrato')
          .maybeSingle();

        if (preContrato) {
          await copiarAnexosLicitacaoParaContrato(id, preContrato.id, user?.id);
        }
        
        toast.success('Contrato rascunho criado/atualizado automaticamente!');
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['licitacoes-kanban'] });
      queryClient.invalidateQueries({ queryKey: ['licitacoes'] });
      queryClient.invalidateQueries({ queryKey: ['contratos-temporarios'] });
      queryClient.invalidateQueries({ queryKey: ['contratos-rascunho'] });
      queryClient.invalidateQueries({ queryKey: ['licitacoes-descartadas-count'] });
      // Resetar cache de descartadas para forçar recarregamento
      setDescartadasLoaded(false);
      setDescartadasData([]);
      toast.success('Status atualizado');
    },
    onError: (error: any) => {
      console.error('Mutation error:', error);
      toast.error(`Erro ao atualizar status: ${error.message || 'Erro desconhecido'}`);
    },
  });

  // Função para verificar se a licitação é prioritária (SC ou valor >= 1M) - apenas para visual
  const isPrioridadeMaster = (licitacao: LicitacaoWithResponsavel) => {
    const valorAlto = (licitacao.valor_estimado || 0) >= 1000000;
    const isSC = licitacao.municipio_uf?.toUpperCase().includes('SC') || 
                 licitacao.municipio_uf?.toUpperCase().includes('SANTA CATARINA');
    return valorAlto || isSC;
  };

  // Ordenação simples: apenas por data_disputa (mais próximas primeiro)
  // Cada coluna tem o seu botão "Disputa": asc = mais antiga primeiro (padrão), desc = mais distante primeiro.
  // Só reordena os cards já carregados na coluna (a busca traz 400 por vez, pela disputa mais antiga).
  const [ordemColuna, setOrdemColuna] = useState<Record<string, 'asc' | 'desc'>>({});
  const sortByDataDisputa = (desc: boolean) => (a: LicitacaoWithResponsavel, b: LicitacaoWithResponsavel) => {
    // sem data fica sempre no fim, nas duas ordens
    if (!a.data_disputa || !b.data_disputa) return (a.data_disputa ? 0 : 1) - (b.data_disputa ? 0 : 1);
    const diff = new Date(a.data_disputa).getTime() - new Date(b.data_disputa).getTime();
    return desc ? -diff : diff;
  };

  const getLicitacoesByStatus = (status: string) => {
    // Descartadas são carregadas sob demanda, não vêm da query principal
    const sortFn = sortByDataDisputa(ordemColuna[status] === 'desc');
    if (status === 'descarte_edital') {
      return descartadasData.sort(sortFn);
    }
    const filtered = licitacoes?.filter(lic => lic.status === status) || [];
    return filtered.sort(sortFn);
  };

  const handleDuplicarCard = async (licitacao: LicitacaoWithResponsavel) => {
    if (duplicatingId) return;
    const tipoAtual = (licitacao.tipo_licitacao || "GSS").toUpperCase();
    const tipoDestino = tipoAtual === "AGES" ? "GSS" : "AGES";
    if (!confirm(`Duplicar este card para ${tipoDestino}? Os itens serão copiados.`)) return;
    setDuplicatingId(licitacao.id);
    try {
      const { data, error } = await supabase.functions.invoke("licitacao-card-duplicator", {
        body: { licitacao_id: licitacao.id, tipo_destino: tipoDestino },
      });
      if (error) throw error;
      if ((data as any)?.error) throw new Error((data as any).error);
      toast.success(`Card duplicado para ${tipoDestino}`);
      queryClient.invalidateQueries({ queryKey: ["licitacoes-kanban"] });
      queryClient.invalidateQueries({ queryKey: ["licitacoes"] });
      queryClient.invalidateQueries({ queryKey: ["licitacao", licitacao.id] });
    } catch (err: any) {
      toast.error("Falha ao duplicar card", { description: err?.message ?? String(err) });
    } finally {
      setDuplicatingId(null);
    }
  };

  const handleDragStart = (e: React.DragEvent, licitacaoId: string) => {
    e.dataTransfer.setData('licitacaoId', licitacaoId);
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    // Auto-scroll horizontal durante drag
    if (isDragging) {
      handleAutoScroll(e.clientX);
    }
  };

  const handleDragEnd = () => {
    setIsDragging(false);
    stopAutoScroll();
  };

  const handleDrop = async (e: React.DragEvent, newStatus: string) => {
    e.preventDefault();
    // Parar auto-scroll ao soltar
    setIsDragging(false);
    stopAutoScroll();
    
    // Ignore file drops on the column - only handle card drops
    if (e.dataTransfer.types.includes('Files')) {
      return;
    }
    const licitacaoId = e.dataTransfer.getData('licitacaoId');
    console.log('🔍 handleDrop - licitacaoId:', licitacaoId, 'newStatus:', newStatus);
    
    if (licitacaoId && licitacaoId.trim() !== '') {
      const licitacao = licitacoes?.find(l => l.id === licitacaoId) || descartadasData.find(l => l.id === licitacaoId);
      console.log('🔍 handleDrop - licitacao encontrada:', !!licitacao);
      
      // Validação SOMENTE para coluna "arrematados"
      if (newStatus === 'arrematados') {
        if (licitacao) {
          // Carregar objeto_contrato sob demanda (não está no select do kanban)
          const { data: heavyData } = await supabase
            .from('licitacoes')
            .select('objeto_contrato')
            .eq('id', licitacaoId)
            .single();
          
          const licitacaoComObjeto = { ...licitacao, objeto_contrato: heavyData?.objeto_contrato };
          const validacao = isLicitacaoValidaParaMover(licitacaoComObjeto);
          if (!validacao.valido) {
            toast.error(validacao.motivo || "Licitação não pode ser movida. Verifique a aba 'Converter em Contrato'.", {
              duration: 5000,
            });
            return;
          }
        }
      }
      
      // Verificar se é descarte de edital - usar modal específico
      if (newStatus === STATUS_DESCARTE && licitacao) {
        console.log('🔍 handleDrop - iniciando verificação de descarte existente');
        // Verificar se já existe registro de descarte
        supabase
          .from('licitacao_descartes')
          .select('id')
          .eq('licitacao_id', licitacaoId)
          .maybeSingle()
          .then(({ data: descarteExistente, error }) => {
            console.log('🔍 handleDrop - resposta descarte:', { descarteExistente, error });
            if (error) {
              console.error('Erro ao verificar descarte existente:', error);
              // Mesmo com erro, abrir o diálogo para permitir o descarte
              setPendingDrop({ licitacaoId, newStatus });
              setPendingLicitacao(licitacao);
              setDescarteDialogOpen(true);
              return;
            }
            
            if (!descarteExistente) {
              console.log('🔍 handleDrop - abrindo diálogo de descarte');
              // Não há descarte registrado, abrir diálogo
              setPendingDrop({ licitacaoId, newStatus });
              setPendingLicitacao(licitacao);
              setDescarteDialogOpen(true);
            } else {
              console.log('🔍 handleDrop - descarte já existe, atualizando status');
              // Já tem descarte, só atualizar status
              updateStatusMutation.mutate({ id: licitacaoId, status: newStatus });
            }
          });
        return;
      }
      
      // Verificar se o novo status requer resultado de inteligência competitiva
      if (STATUS_REQUER_RESULTADO.includes(newStatus) && licitacao) {
        // Verificar se já existe resultado registrado para esta licitação
        supabase
          .from('licitacao_resultados')
          .select('id')
          .eq('licitacao_id', licitacaoId)
          .maybeSingle()
          .then(({ data: resultadoExistente }) => {
            if (!resultadoExistente) {
              // Não há resultado, abrir diálogo
              setPendingDrop({ licitacaoId, newStatus });
              setPendingLicitacao(licitacao);
              setResultadoDialogOpen(true);
            } else {
              // Já tem resultado, só atualizar status
              updateStatusMutation.mutate({ id: licitacaoId, status: newStatus });
            }
          });
        return;
      }
      
      updateStatusMutation.mutate({ id: licitacaoId, status: newStatus });
    }
  };

  // Handler para confirmar resultado (novo dialog já salva internamente)
  const handleResultadoConfirm = async () => {
    if (!pendingDrop) return;
    
    setResultadoDialogOpen(false);
    
    // Atualizar o status após salvar resultado
    updateStatusMutation.mutate({ id: pendingDrop.licitacaoId, status: pendingDrop.newStatus });
    
    setPendingDrop(null);
    setPendingLicitacao(null);
  };

  const handleResultadoCancel = () => {
    setPendingDrop(null);
    setPendingLicitacao(null);
    setResultadoDialogOpen(false);
  };

  // Handler para confirmar descarte
  const handleDescarteConfirm = async () => {
    if (!pendingDrop) return;
    
    setDescarteDialogOpen(false);
    
    // Atualizar o status após salvar descarte
    updateStatusMutation.mutate({ id: pendingDrop.licitacaoId, status: pendingDrop.newStatus });
    
    setPendingDrop(null);
    setPendingLicitacao(null);
  };

  const handleDescarteCancel = () => {
    setPendingDrop(null);
    setPendingLicitacao(null);
    setDescarteDialogOpen(false);
  };

  const normalizeTagKey = (v: unknown) =>
    String(v ?? "")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]/g, "");

  const tagColorByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of tagsConfig as any[]) {
      const key = normalizeTagKey(t?.name);
      if (key) map.set(key, String(t?.colorId ?? ""));
    }
    return map;
  }, [tagsConfig]);

  const getTagColor = (tagName: string) => {
    const key = normalizeTagKey(tagName);
    const colorId = (key && tagColorByKey.get(key)) || "gray";
    return TAG_COLOR_MAP[colorId] || "bg-gray-500";
  };

  const getDiasAteDisputa = (dataDisputa: string | null) => {
    if (!dataDisputa) return null;
    return Math.ceil((new Date(dataDisputa).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
  };

  // File upload logic for cards
  const uploadFileToLicitacao = async (licitacaoId: string, file: File) => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) throw new Error('Usuário não autenticado');

    const { data: profile } = await supabase
      .from('profiles')
      .select('nome_completo')
      .eq('id', user.id)
      .single();

    const fileExt = file.name.split('.').pop();
    const fileName = `${licitacaoId}/${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;

    const { error: uploadError } = await supabase.storage
      .from('licitacoes-anexos')
      .upload(fileName, file);

    if (uploadError) throw uploadError;

    const { data: { publicUrl } } = supabase.storage
      .from('licitacoes-anexos')
      .getPublicUrl(fileName);

    // Verifica duplicata por nome antes de inserir
    const { data: existingAnexo } = await supabase
      .from('licitacoes_anexos')
      .select('id')
      .eq('licitacao_id', licitacaoId)
      .eq('arquivo_nome', file.name)
      .limit(1);

    if (existingAnexo && existingAnexo.length > 0) {
      const { error: updateError } = await supabase
        .from('licitacoes_anexos')
        .update({
          arquivo_url: publicUrl,
          usuario_id: user.id,
          usuario_nome: profile?.nome_completo || 'Usuário',
        })
        .eq('id', existingAnexo[0].id);
      if (updateError) throw updateError;
    } else {
      const { error: insertError } = await supabase
        .from('licitacoes_anexos')
        .insert({
          licitacao_id: licitacaoId,
          arquivo_nome: file.name,
          arquivo_url: publicUrl,
          usuario_id: user.id,
          usuario_nome: profile?.nome_completo || 'Usuário',
        });
      if (insertError) throw insertError;
    }
  };

  const handleFileDrop = async (e: React.DragEvent, licitacaoId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setFileDropTarget(null);

    // Check if it's a file drop (not a card drag)
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      setUploadingFiles(licitacaoId);
      try {
        for (const file of Array.from(e.dataTransfer.files)) {
          await uploadFileToLicitacao(licitacaoId, file);
        }
        queryClient.invalidateQueries({ queryKey: ['licitacoes-anexos', licitacaoId] });
        toast.success(`${e.dataTransfer.files.length} arquivo(s) anexado(s)`);
      } catch (error: any) {
        console.error('Error uploading file:', error);
        toast.error(error.message || 'Erro ao anexar arquivo');
      } finally {
        setUploadingFiles(null);
      }
    }
  };

  const handleFileDragOver = (e: React.DragEvent, licitacaoId: string) => {
    e.preventDefault();
    e.stopPropagation();
    // Only show drop target if dragging files (not cards)
    if (e.dataTransfer.types.includes('Files')) {
      setFileDropTarget(licitacaoId);
    }
  };

  const handleFileDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setFileDropTarget(null);
  };

  if (isLoading) {
    return <div className="p-4">Carregando...</div>;
  }

  return (
    <>
      <div className="flex flex-col min-h-0 h-full">

        <div 
          ref={scrollContainerRef}
          className="flex-1 min-h-0 flex gap-1.5 sm:gap-2 overflow-x-auto overflow-y-hidden pb-2 px-0.5"
          onDragOver={handleDragOver}
        >
        {columns.map((column) => (
        <div key={column.id} className="contents">
        <Card
          className={`w-[240px] sm:w-[256px] md:w-[272px] lg:w-[288px] flex-shrink-0 flex flex-col h-full transition-opacity ${colunaArrastandoId === column.id ? 'opacity-40' : ''}`}
          onDragOver={handleDragOver}
          onDrop={(e) => {
            // coluna arrastada pelo cabeçalho: reordena; senão é card (ou arquivo) caindo na coluna
            if (ehArrastoDeColuna(e)) {
              e.preventDefault();
              moverColuna(columns, colunaArrastada(e), column.id);
              setColunaArrastandoId(null);
              return;
            }
            handleDrop(e, column.id);
          }}
        >
          <CardHeader className="px-3 py-2">
            <CardTitle className="text-sm">
              <ColunaKanbanCabecalho
                coluna={column}
                colunas={columns}
                total={column.id === 'descarte_edital' ? descartadasCount : getLicitacoesByStatus(column.id).length}
                editavel={colunasEditaveis}
                onAdicionarDepois={setNovaColunaDepoisDe}
                onArrastoInicio={setColunaArrastandoId}
                onArrastoFim={() => setColunaArrastandoId(null)}
              />
            </CardTitle>
            <Button
              variant="ghost"
              size="sm"
              className="mt-1 h-6 w-fit gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
              title={ordemColuna[column.id] === 'desc' ? 'Disputa mais distante primeiro. Clique para inverter' : 'Disputa mais antiga primeiro. Clique para inverter'}
              onClick={() => setOrdemColuna((o) => ({ ...o, [column.id]: o[column.id] === 'desc' ? 'asc' : 'desc' }))}
            >
              {ordemColuna[column.id] === 'desc' ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />}
              Disputa
            </Button>
          </CardHeader>
          <CardContent className="flex-1 overflow-hidden px-2 pt-0 pb-2">
            <ScrollArea className="h-full">
              <div className="space-y-1.5 pr-2">
                {getLicitacoesByStatus(column.id).slice(0, mostrarAte[column.id] ?? POR_COLUNA).map((licitacao) => {
                  const diasAteDisputa = getDiasAteDisputa(licitacao.data_disputa);
                  const isUrgente = diasAteDisputa !== null && diasAteDisputa <= 10 && diasAteDisputa >= 0;
                  const isPrioridadeAltaUsuario = licitacao.prioridade === 'alta';
                  const isPrioritarioMaster = isPrioridadeMaster(licitacao);

                  const isAges = licitacao.tipo_licitacao === 'AGES';
                  
                  // Card vermelho se: SC ou >= 1M ou prioridade alta do usuário
                  const isDestaque = isPrioritarioMaster || isPrioridadeAltaUsuario;

                  return (
                    <Card
                      key={licitacao.id}
                      className={`cursor-move hover:shadow-md transition-all relative ${
                        // AGES: borda azul escura grossa + fundo azul claro + texto preto
                        isAges
                          ? 'bg-blue-100 border-blue-800 border-[4px] dark:bg-blue-900/30 dark:border-blue-600'
                          : // Vermelho se SC, >= 1M ou prioridade alta
                            isDestaque 
                            ? 'bg-red-50 border-red-500 border-2 dark:bg-red-950/30' 
                            : ''
                      } ${
                        isUrgente && !isAges && !isDestaque 
                          ? 'border-destructive border-2' 
                          : ''
                      } ${
                        fileDropTarget === licitacao.id ? 'ring-2 ring-primary ring-offset-2 bg-primary/5' : ''
                      } ${
                        uploadingFiles === licitacao.id ? 'opacity-70' : ''
                      }`}
                      draggable
                      onDragStart={(e) => handleDragStart(e, licitacao.id)}
                      onDragEnd={handleDragEnd}
                      onDragOver={(e) => handleFileDragOver(e, licitacao.id)}
                      onDragLeave={handleFileDragLeave}
                      onDrop={(e) => {
                        // Check if it's a file drop
                        if (e.dataTransfer.types.includes('Files')) {
                          handleFileDrop(e, licitacao.id);
                        }
                      }}
                      onClick={async () => {
                        if (onCardClick) {
                          try {
                            const { data: heavy } = await supabase
                              .from('licitacoes')
                              .select(LICITACOES_HEAVY_COLUMNS)
                              .eq('id', licitacao.id)
                              .single();
                            onCardClick({ ...licitacao, ...heavy });
                          } catch {
                            // Fallback: abrir com dados disponíveis
                            onCardClick(licitacao);
                          }
                        }
                      }}
                      onDoubleClick={() => onCardDoubleClick?.(licitacao)}
                    >
                      {/* File drop overlay */}
                      {fileDropTarget === licitacao.id && (
                        <div className="absolute inset-0 bg-primary/10 rounded-lg flex items-center justify-center z-10 pointer-events-none">
                          <div className="flex flex-col items-center gap-1 text-primary">
                            <Paperclip className="h-6 w-6" />
                            <span className="text-xs font-medium">Soltar arquivo</span>
                          </div>
                        </div>
                      )}
                      {uploadingFiles === licitacao.id && (
                        <div className="absolute inset-0 bg-background/80 rounded-lg flex items-center justify-center z-10">
                          <span className="text-xs text-muted-foreground">Enviando...</span>
                        </div>
                      )}
                      <CardContent className="p-2.5 space-y-1.5">
                        {/* Menu 3 pontinhos no canto superior direito */}
                        <div className="absolute top-1 right-1 z-20" onClick={(e) => e.stopPropagation()}>
                          <CardActionsMenu
                            tipo="licitacao"
                            recursoId={licitacao.id}
                            label={licitacao.titulo || licitacao.numero_edital || licitacao.orgao || "Licitação"}
                            extraItems={
                              <>
                              {(licitacao as any).arquivado_em && (
                                <DropdownMenuItem
                                  onSelect={async (e) => {
                                    e.preventDefault();
                                    const { error } = await (supabase as any).from('licitacoes').update({ arquivado_em: null, arquivado_motivo: null }).eq('id', licitacao.id);
                                    if (error) toast.error('Não reabriu: ' + error.message);
                                    else { toast.success('Edital de volta ao quadro.'); queryClient.invalidateQueries({ queryKey: ['licitacoes-kanban'] }); }
                                  }}
                                  className="gap-2 cursor-pointer"
                                >
                                  <ArchiveRestore className="h-4 w-4" /> Reabrir (tirar do arquivo)
                                </DropdownMenuItem>
                              )}
                              {!licitacao.card_gemeo_id ? (
                                <DropdownMenuItem
                                  onSelect={(e) => {
                                    e.preventDefault();
                                    handleDuplicarCard(licitacao);
                                  }}
                                  disabled={duplicatingId === licitacao.id}
                                  className="gap-2 cursor-pointer"
                                >
                                  <Copy className="h-4 w-4" />
                                  {duplicatingId === licitacao.id ? "Duplicando..." : `Duplicar ${(licitacao.tipo_licitacao || "GSS").toUpperCase() === "AGES" ? "→ GSS" : "→ AGES"}`}
                                </DropdownMenuItem>
                              ) : null}
                              </>
                            }
                          />
                        </div>

                        {(licitacao as any).arquivado_em && (
                          <span className="inline-block rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">Arquivado</span>
                        )}

                        {/* Badge de Validação */}

                        {/* Prazo perto (01/12): calculado pela data, nunca gravado como etiqueta (ficaria velho) */}
                        <SeloPrazo dataDisputa={licitacao.data_disputa} dados={(licitacao as any).analise_dados} />

                        {/* Etiquetas */}
                        {licitacao.etiquetas && licitacao.etiquetas.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {licitacao.etiquetas.map((tag: string, idx: number) => (
                              <span
                                key={idx} 
                                className={`${getTagColor(tag)} text-white text-xs px-2 py-0.5 rounded-full font-medium`}
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Título e Badges */}
                        <div className="space-y-1">
                          <h4 className="font-semibold text-sm line-clamp-2">
                            {licitacao.titulo || licitacao.numero_edital}
                          </h4>
                          <div className="flex flex-wrap gap-1">
                            {isDestaque && (
                              <Badge className="text-xs bg-red-500 hover:bg-red-600">
                                <AlertTriangle className="mr-1 h-3 w-3" />
                                Prioridade
                              </Badge>
                            )}
                            {isUrgente && (
                              <Badge variant="destructive" className="text-xs">
                                <Clock className="mr-1 h-3 w-3" />
                                {diasAteDisputa} dias
                              </Badge>
                            )}
                          </div>
                        </div>

                        {/* Orgão */}
                        {licitacao.orgao && (
                          <p className="text-xs text-muted-foreground line-clamp-1">
                            {licitacao.orgao}
                          </p>
                        )}

                        {/* Informações principais */}
                        <div className="space-y-1 text-xs">
                          {licitacao.municipio_uf && (
                            <div className="flex items-center gap-1 text-muted-foreground">
                              <MapPin className="h-3 w-3 flex-shrink-0" />
                              <span className="truncate">{licitacao.municipio_uf}</span>
                            </div>
                          )}

                          {licitacao.valor_estimado && (
                            <div className="flex items-center gap-1 text-muted-foreground">
                              <DollarSign className="h-3 w-3 flex-shrink-0" />
                              <span className="truncate">
                                {new Intl.NumberFormat("pt-BR", {
                                  style: "currency",
                                  currency: "BRL",
                                }).format(licitacao.valor_estimado)}
                              </span>
                            </div>
                          )}

                          {licitacao.data_disputa && (
                            <div className="flex items-center gap-1 text-muted-foreground">
                              <Calendar className="h-3 w-3 flex-shrink-0" />
                              <span className="truncate">
                                {format(new Date(licitacao.data_disputa), 'dd/MM/yyyy HH:mm')}
                              </span>
                            </div>
                          )}

                          {/* próxima tarefa com prazo (T5) */}
                          {(() => {
                            const t = proximaTarefa.get(licitacao.id);
                            if (!t) return null;
                            const u = urgenciaTarefa(t.data_hora, false);
                            return (
                              <div className={`flex items-center gap-1 ${u === 'vencida' ? 'text-red-600 font-medium' : u === 'hoje' ? 'text-amber-700 dark:text-amber-400 font-medium' : 'text-muted-foreground'}`}>
                                <CalendarClock className="h-3 w-3 flex-shrink-0" />
                                <span className="truncate">{rotuloTarefa(t)} · {format(new Date(t.data_hora), 'dd/MM HH:mm')}</span>
                              </div>
                            );
                          })()}
                          {(licitacao as any).fase_invertida && !temEnvioDocs.has(licitacao.id) && (
                            <div className="flex items-center gap-1 text-red-600">
                              <AlertTriangle className="h-3 w-3 flex-shrink-0" />
                              <span className="truncate">Fase invertida sem data de envio dos documentos</span>
                            </div>
                          )}

                          {licitacao.responsavel && (
                            <div className="flex items-center gap-1 text-muted-foreground">
                              <User className="h-3 w-3 flex-shrink-0" />
                              <span className="truncate">{licitacao.responsavel.nome_completo}</span>
                            </div>
                          )}
                        </div>

                        {/* Modalidade */}
                        {licitacao.subtipo_modalidade && (
                          <Badge variant="outline" className="text-xs">
                            {licitacao.subtipo_modalidade}
                          </Badge>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
                
                {/* Botão de carregamento sob demanda para descartadas */}
                {column.id === 'descarte_edital' && !descartadasLoaded && (
                  <div className="text-center py-6">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={loadDescartadas}
                      disabled={descartadasLoading}
                      className="w-full"
                    >
                      {descartadasLoading ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Carregando...
                        </>
                      ) : (
                        <>Carregar descartadas ({descartadasCount})</>
                      )}
                    </Button>
                  </div>
                )}

                {getLicitacoesByStatus(column.id).length > (mostrarAte[column.id] ?? POR_COLUNA) && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full text-xs"
                    onClick={() => setMostrarAte((m) => ({ ...m, [column.id]: (m[column.id] ?? POR_COLUNA) + POR_COLUNA }))}
                  >
                    Mostrar mais {Math.min(POR_COLUNA, getLicitacoesByStatus(column.id).length - (mostrarAte[column.id] ?? POR_COLUNA))}
                    {" "}(faltam {getLicitacoesByStatus(column.id).length - (mostrarAte[column.id] ?? POR_COLUNA)})
                  </Button>
                )}

                {/* Estado vazio para colunas normais ou descartadas já carregadas */}
                {getLicitacoesByStatus(column.id).length === 0 && (column.id !== 'descarte_edital' || descartadasLoaded) && (
                  <div className="text-center text-sm text-muted-foreground py-6">
                    Nenhuma licitação
                  </div>
                )}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
        {colunasEditaveis && novaColunaDepoisDe === column.id && (
          <NovaColunaInline depoisDe={column.id} aberta onAbrir={() => {}} onFechar={() => setNovaColunaDepoisDe(null)} />
        )}
        </div>
      ))}
        {colunasEditaveis && (novaColunaDepoisDe === null || novaColunaDepoisDe === '__fim__') && (
          <NovaColunaInline
            aberta={novaColunaDepoisDe === '__fim__'}
            onAbrir={() => setNovaColunaDepoisDe('__fim__')}
            onFechar={() => setNovaColunaDepoisDe(null)}
          />
        )}
        </div>
      </div>
      
      {/* Dialog de Resultado para Inteligência Competitiva */}
      <LicitacaoResultadoDialog
        open={resultadoDialogOpen}
        onOpenChange={setResultadoDialogOpen}
        licitacaoId={pendingDrop?.licitacaoId || ''}
        novoStatus={pendingDrop?.newStatus || ''}
        licitacaoTitulo={pendingLicitacao?.titulo || pendingLicitacao?.numero_edital || ''}
        onConfirm={handleResultadoConfirm}
        onCancel={handleResultadoCancel}
      />

      {/* Dialog de Descarte de Edital */}
      <LicitacaoDescarteDialog
        open={descarteDialogOpen}
        onOpenChange={setDescarteDialogOpen}
        licitacao={pendingLicitacao}
        onConfirm={handleDescarteConfirm}
        onCancel={handleDescarteCancel}
      />
    </>
  );
}

/** Selo do prazo de esclarecimento em até 2 dias (data lida pela análise do edital). A disputa já tem o selo de dias do card. */
function SeloPrazo({ dados }: { dataDisputa?: string | null; dados?: { data_esclarecimento?: string | null } | null }) {
  const agora = Date.now();
  const selos: string[] = [];
  const esc = dados?.data_esclarecimento;
  if (esc && /^\d{4}-\d{2}-\d{2}/.test(esc)) {
    const dias = (new Date(`${esc}T23:59:00-03:00`).getTime() - agora) / 864e5;
    if (dias >= 0 && dias <= 2) selos.push(`Esclarecimento até ${esc.slice(8, 10)}/${esc.slice(5, 7)}`);
  }
  if (!selos.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {selos.map((s) => <span key={s} className="rounded-full bg-red-600 px-2 py-0.5 text-xs font-medium text-white">{s}</span>)}
    </div>
  );
}

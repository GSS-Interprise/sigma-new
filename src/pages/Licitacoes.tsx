import { useState, useEffect } from "react";
import { LicitacoesIndicadores } from "@/components/licitacoes/LicitacoesIndicadores";
import type { Indicador } from "@/components/licitacoes/LicitacoesKanban";
import { AppLayout } from "@/components/layout/AppLayout";
import { LicitacoesKanban } from "@/components/licitacoes/LicitacoesKanban";
import { Button } from "@/components/ui/button";
import { Plus, RefreshCw, Search, Settings2, ChevronDown, Archive, CalendarClock, BarChart3 } from "lucide-react";
import { LicitacoesArquivadasDialog } from "@/components/licitacoes/LicitacoesArquivadasDialog";
import { LicitacoesAgendaDialog } from "@/components/licitacoes/LicitacoesAgendaDialog";
import { LicitacoesRelatorioDialog } from "@/components/licitacoes/LicitacoesRelatorioDialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { fetchWebhookByIdUrl } from "@/components/licitacoes/LicitacaoWebhookDialog";
import { LicitacaoDetailDialog } from "@/components/licitacoes/LicitacaoDetailDialog";
import { LicitacaoQuickEditDialog } from "@/components/licitacoes/LicitacaoQuickEditDialog";
import { FiltroLicitacoes } from "@/components/licitacoes/FiltroLicitacoes";
import { supabase } from "@/integrations/supabase/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useKanbanColumns } from "@/hooks/useKanbanColumns";
import { KanbanStatusManager } from "@/components/licitacoes/KanbanStatusManager";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuth } from "@/contexts/AuthContext";
import { useSearchParams } from "react-router-dom";
import { useUserSetor } from "@/hooks/useUserSetor";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2 } from "lucide-react";

// A MESMA pagina serve os dois boards. Duplicar o arquivo faria as telas
// divergirem com o tempo, e ai a equipe estaria comparando UI em vez de
// comparar a fonte dos editais - que e o unico ponto do experimento.
interface LicitacoesProps {
  board?: 'effecti' | 'robo';
}

export default function Licitacoes({ board = 'effecti' }: LicitacoesProps = {}) {
  const ehRobo = board === 'robo';
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [detailDialogOpen, setDetailDialogOpen] = useState(false);
  const [quickEditDialogOpen, setQuickEditDialogOpen] = useState(false);
  const [syncLoading, setSyncLoading] = useState(false);
  const [selectedLicitacao, setSelectedLicitacao] = useState<any>(null);
  const [filters, setFilters] = useState<any>({});
  // Indicador do topo (01/12): separado dos filtros da barra, que trocam o objeto inteiro a cada mudança
  const [indicador, setIndicador] = useState<Indicador | null>(null);
  const [isNewEdital, setIsNewEdital] = useState(false);
  const [kanbanHasMore, setKanbanHasMore] = useState(false);
  const [kanbanLoadMore, setKanbanLoadMore] = useState<(() => void) | null>(null);
  const [addByIdOpen, setAddByIdOpen] = useState(false);
  const [addByIdValue, setAddByIdValue] = useState("");
  const [addByIdLoading, setAddByIdLoading] = useState(false);
  const [arquivadosOpen, setArquivadosOpen] = useState(false);
  const [agendaOpen, setAgendaOpen] = useState(false);
  const [relatorioOpen, setRelatorioOpen] = useState(false);

  const { isAdmin, userRoles, canView, isLoadingRoles, isLeader, isLiderLicitacao } = usePermissions();
  const { user } = useAuth();
  const { isSetorAges } = useUserSetor();

  // Verificar se é gestor_ages exclusivo (sem acesso GSS)
  const isGestorAgesOnly =
    userRoles?.some((r) => r.role === "gestor_ages") &&
    !userRoles?.some(
      (r) =>
        r.role === "admin" ||
        r.role === "diretoria" ||
        r.role === "lideres" ||
        r.role === "gestor_captacao" ||
        r.role === "gestor_contratos",
    );

  // O quadro da AGES tem o próprio conjunto de colunas (cópia de 14/10): o que a equipe da GSS
  // renomeia, cria ou exclui no quadro dela não muda nada para a AGES.
  const quadroAges = isSetorAges || !!isGestorAgesOnly || filters?.tipoLicitacao === "AGES";
  const { data: columns = [], isLoading: columnsLoading } = useKanbanColumns(quadroAges ? "licitacoes_ages" : "licitacoes");
  // colunas editáveis no quadro, como no Trello (T3): a mesma regra da função pode_editar_quadro_licitacoes
  const podeEditarColunas = !ehRobo && !quadroAges &&
    !!userRoles?.some((r) => ["admin", "lider_licitacao", "licitador", "gestor_contratos", "lideres"].includes(r.role as string));

  // Ordenação padrão diferenciada para usuários do setor AGES
  const shouldUseAgesDefaultOrdering = isSetorAges || isGestorAgesOnly;

  // Buscar IDs das licitações AGES para filtrar
  const { data: agesLicitacaoIds } = useQuery({
    queryKey: ["ages-licitacao-ids"],
    enabled: isGestorAgesOnly,
    queryFn: async () => {
      const { data, error } = await supabase.from("ages_licitacoes").select("licitacao_id");

      if (error) throw error;
      return data?.map((al) => al.licitacao_id).filter(Boolean) || [];
    },
  });

  const { data: licitacoes, refetch } = useQuery({
    queryKey: ["licitacoes", isGestorAgesOnly, isSetorAges, shouldUseAgesDefaultOrdering, agesLicitacaoIds],
    queryFn: async () => {
      let query = supabase
        .from("licitacoes")
        // empresa (GSS/AGES) ainda não está nos tipos gerados do banco; o card precisa dela para a lista de responsáveis
        .select("id,titulo,numero_edital,orgao,status,valor_estimado,data_disputa,municipio_uf,tipo_modalidade,responsavel_id,etiquetas,prioridade,empresa" as "*")
        .order(shouldUseAgesDefaultOrdering ? "data_limite" : "created_at", {
          ascending: shouldUseAgesDefaultOrdering ? true : false,
          nullsFirst: false,
        });

      if (shouldUseAgesDefaultOrdering) {
        query = query
          .order("data_disputa", { ascending: true, nullsFirst: false })
          .order("created_at", { ascending: false });
      }

      // Se for gestor_ages exclusivo, filtrar apenas licitações AGES
      if (isGestorAgesOnly && agesLicitacaoIds) {
        if (agesLicitacaoIds.length === 0) {
          return []; // Nenhuma licitação AGES vinculada
        }
        query = query.in("id", agesLicitacaoIds);
      }

      const { data, error } = await query;

      if (error) throw error;
      return data;
    },
  });

  // Realtime subscription removida - já existe em useLicitacoesRealtime hook global

  // Deep linking: abrir licitação específica via URL param
  useEffect(() => {
    const openLicitacaoId = searchParams.get("open");
    if (openLicitacaoId && licitacoes) {
      const naLista = licitacoes.find((l) => l.id === openLicitacaoId);
      if (!naLista) {
        // aviso de tarefa e agenda abrem qualquer card, inclusive arquivado ou fora da página carregada
        (async () => {
          const { data } = await supabase.from("licitacoes").select("*").eq("id", openLicitacaoId).maybeSingle();
          if (data) {
            setSelectedLicitacao(data as any);
            setIsNewEdital(false);
            setDetailDialogOpen(true);
          }
          searchParams.delete("open");
          setSearchParams(searchParams, { replace: true });
        })();
        return;
      }
      const licitacaoToOpen = naLista;
      if (licitacaoToOpen) {
        // Buscar colunas pesadas (decorrencia_analise, objeto, etc.) antes de abrir
        (async () => {
          try {
            const { data: heavy } = await supabase
              .from("licitacoes")
              .select("objeto,decorrencia_analise,deliberacao,objeto_contrato,observacoes")
              .eq("id", openLicitacaoId)
              .single();
            setSelectedLicitacao({ ...licitacaoToOpen, ...(heavy || {}) } as any);
          } catch {
            setSelectedLicitacao(licitacaoToOpen);
          }
          setIsNewEdital(false);
          setDetailDialogOpen(true);
          // Limpar o parâmetro da URL após abrir
          searchParams.delete("open");
          setSearchParams(searchParams, { replace: true });
        })();
      }
    }
  }, [searchParams, licitacoes, setSearchParams]);


  const handleSync = async () => {
    setSyncLoading(true);
    try {
      await refetch();
      // Atualiza também as abas dependentes (histórico/raia e itens) do dialog aberto
      queryClient.invalidateQueries({ queryKey: ["licitacao-raia-log"] });
      queryClient.invalidateQueries({ queryKey: ["licitacao-itens"] });
      toast.success("Dados atualizados com sucesso!");
    } catch (error: any) {
      console.error("Erro ao atualizar:", error);
      toast.error("Erro ao atualizar os dados");
    } finally {
      setSyncLoading(false);
    }
  };

  const handleViewLicitacao = (licitacao: any) => {
    setSelectedLicitacao(licitacao);
    setIsNewEdital(false);
    setDetailDialogOpen(true);
  };

  const handleCloseDetailDialog = (open: boolean) => {
    setDetailDialogOpen(open);
    if (!open) {
      setSelectedLicitacao(null);
      setIsNewEdital(false);
    }
  };

  const handleQuickEdit = (licitacao: any) => {
    setSelectedLicitacao(licitacao);
    setQuickEditDialogOpen(true);
  };

  const handleCloseQuickEditDialog = (open: boolean) => {
    setQuickEditDialogOpen(open);
    if (!open) {
      setSelectedLicitacao(null);
    }
  };

  const handleOpenNewEdital = () => {
    setSelectedLicitacao(null);
    setIsNewEdital(true);
    setDetailDialogOpen(true);
  };

  const handleAddById = async () => {
    const id = addByIdValue.trim();
    if (!id) { toast.error("Informe o ID da licitação"); return; }

    const webhookUrl = await fetchWebhookByIdUrl();
    if (!webhookUrl) {
      toast.error("URL do webhook por ID não configurada. Configure em Webhook → Busca por ID.");
      return;
    }

    setAddByIdLoading(true);
    try {
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toast.success("ID enviado com sucesso!");
      setAddByIdOpen(false);
      setAddByIdValue("");
    } catch (err: any) {
      toast.error("Erro ao enviar: " + (err.message || ""));
    } finally {
      setAddByIdLoading(false);
    }
  };

  // Líderes e gestor_ages também têm acesso ao módulo de Licitações
  const hasLicitacoesAccess = isAdmin || isLeader || canView('licitacoes') ||
    userRoles?.some(r => r.role === 'gestor_ages' || r.role === 'gestor_contratos');

  // Guard: sem permissão de visualizar licitações (após todos os hooks)
  if (!isLoadingRoles && !hasLicitacoesAccess) {
    return (
      <AppLayout>
        <div className="flex items-center justify-center h-full">
          <div className="text-center p-8">
            <div className="text-destructive text-4xl mb-4">🔒</div>
            <h2 className="text-xl font-semibold mb-2">Acesso Negado</h2>
            <p className="text-muted-foreground">Você não tem permissão para acessar o módulo de Licitações.</p>
          </div>
        </div>
      </AppLayout>
    );
  }

  const headerActions = (
    <TooltipProvider delayDuration={200}>
      <div className="flex items-center justify-between w-full gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">
            {ehRobo ? 'Licitações (Robô PNCP)' : 'Licitações'}
          </h1>
          <p className="text-xs text-muted-foreground">
            {ehRobo
              ? 'Editais captados direto do PNCP — em validação, ao lado da Effecti'
              : 'Gerencie licitações e editais'}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <FiltroLicitacoes onFilterChange={setFilters} compact />

          <div className="mx-1 h-6 w-px bg-border/60" aria-hidden />

          {!ehRobo && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground hover:text-foreground" onClick={() => setAgendaOpen(true)}>
                  <CalendarClock className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Agenda: disputas e tarefas</TooltipContent>
            </Tooltip>
          )}
          {!ehRobo && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground hover:text-foreground" onClick={() => setRelatorioOpen(true)}>
                  <BarChart3 className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Relatório e concorrentes</TooltipContent>
            </Tooltip>
          )}
          {!ehRobo && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground hover:text-foreground" onClick={() => setArquivadosOpen(true)}>
                  <Archive className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Editais arquivados</TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-9 w-9 text-muted-foreground hover:text-foreground"
                onClick={() => { setAddByIdValue(""); setAddByIdOpen(true); }}
              >
                <Search className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Adicionar por ID Effect</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-9 w-9 text-muted-foreground hover:text-foreground disabled:opacity-40"
                onClick={() => kanbanLoadMore?.()}
                disabled={!kanbanHasMore}
              >
                <ChevronDown className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{kanbanHasMore ? "Carregar mais" : "Sem mais registros"}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-9 w-9 text-muted-foreground hover:text-foreground"
                onClick={handleSync}
                disabled={syncLoading}
              >
                <RefreshCw className={`h-4 w-4 ${syncLoading ? "animate-spin" : ""}`} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{syncLoading ? "Sincronizando..." : "Sincronizar"}</TooltipContent>
          </Tooltip>

          {(isAdmin || isLiderLicitacao) && (
            <KanbanStatusManager modulo="licitacoes" canCreate={isAdmin} canDelete={isAdmin} />
          )}

          <div className="mx-1 h-6 w-px bg-border/60" aria-hidden />

          <Button size="sm" onClick={handleOpenNewEdital} className="h-9 px-3.5 gap-1.5">
            <Plus className="h-4 w-4" />
            <span>Novo Edital</span>
          </Button>
        </div>
      </div>
    </TooltipProvider>
  );

  return (
    <AppLayout headerActions={headerActions}>
      <div className="p-4 flex-1 min-h-0 flex flex-col">
        {!ehRobo && (
          <LicitacoesIndicadores empresa={quadroAges ? "AGES" : (filters?.tipoLicitacao || "GSS")} ativo={indicador} onChange={setIndicador} />
        )}
        <div className="flex-1 min-h-0 overflow-hidden">
          {columnsLoading ? (
            <div className="flex items-center justify-center py-12">
              <div className="text-muted-foreground">Carregando colunas...</div>
            </div>
          ) : (
            <LicitacoesKanban
              board={board}
              columns={columns}
              colunasEditaveis={podeEditarColunas}
              onCardClick={handleViewLicitacao}
              onCardDoubleClick={handleQuickEdit}
              filters={indicador ? { ...filters, indicador } : filters}
              onHasMoreChange={(hasMore, loadMore) => {
                setKanbanHasMore(hasMore);
                setKanbanLoadMore(() => loadMore);
              }}
            />
          )}
        </div>
      </div>

      <LicitacoesArquivadasDialog open={arquivadosOpen} onOpenChange={setArquivadosOpen} onAbrir={handleViewLicitacao} />
      <LicitacoesRelatorioDialog
        open={relatorioOpen}
        onOpenChange={setRelatorioOpen}
        onAbrir={(id) => { setRelatorioOpen(false); searchParams.set("open", id); setSearchParams(searchParams, { replace: true }); }}
      />
      <LicitacoesAgendaDialog
        open={agendaOpen}
        onOpenChange={setAgendaOpen}
        onAbrir={(id) => { searchParams.set("open", id); setSearchParams(searchParams, { replace: true }); }}
      />

      <LicitacaoDetailDialog
        open={detailDialogOpen}
        onOpenChange={handleCloseDetailDialog}
        licitacao={selectedLicitacao}
        onSuccess={refetch}
        isNew={isNewEdital}
        onCriado={(nova) => { setSelectedLicitacao(nova); setIsNewEdital(false); }}
      />

      <LicitacaoQuickEditDialog
        open={quickEditDialogOpen}
        onOpenChange={handleCloseQuickEditDialog}
        licitacao={selectedLicitacao}
      />

      {/* Modal: Adicionar por ID Effect */}
      <Dialog open={addByIdOpen} onOpenChange={setAddByIdOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Search className="h-5 w-5" />
              Adicionar por ID Effect
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <Label htmlFor="effect-id">ID da Licitação</Label>
            <Input
              id="effect-id"
              placeholder="Ex: 123456"
              value={addByIdValue}
              onChange={(e) => setAddByIdValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleAddById()}
              autoFocus
            />
            <p className="text-xs text-muted-foreground">
              O ID será enviado via POST para o webhook de busca por ID configurado.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddByIdOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={handleAddById} disabled={addByIdLoading}>
              {addByIdLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Confirmar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}

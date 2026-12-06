import React from "react";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider } from "@/contexts/AuthContext";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { PermissionRoute } from "@/components/auth/PermissionRoute";
import { ErrorBoundary } from "@/components/common/ErrorBoundary";
import { AssistenteProvider } from "@/components/assistente/AssistenteContext";
import Dashboard from "./pages/Dashboard";
import Licitacoes from "./pages/Licitacoes";
import TriagemLicitacoes from "./pages/TriagemLicitacoes";
import ComparativoPncp from "./pages/ComparativoPncp";
import Disparos from "./pages/Disparos";
import DisparosZap from "./pages/DisparosZap";
import DisparosEmail from "./pages/DisparosEmail";
import DisparosAcompanhamento from "./pages/DisparosAcompanhamento";
import DisparosLeads from "./pages/DisparosLeads";
import DisparosBlackList from "./pages/DisparosBlackList";
import DisparosSigZap from "./pages/DisparosSigZap";
import DisparosConfig from "./pages/DisparosConfig";
import DisparosContratos from "./pages/DisparosContratos";
import Captadores from "./pages/Captadores";
import DisparosRegiaoInteresse from "./pages/DisparosRegiaoInteresse";
import DisparosMonitor from "./pages/DisparosMonitor";
import DisparosResidentes from "./pages/DisparosResidentes";
import DisparosTrafegoPago from "./pages/DisparosTrafegoPago";
import DisparosCampanhas from "./pages/DisparosCampanhas";
import DisparosCampanhaPropostas from "./pages/DisparosCampanhaPropostas";
import DisparosBIProspec from "./pages/DisparosBIProspec";
import CampanhasProspeccao from "./pages/CampanhasProspeccao";
import WhatsAppTemplates from "./pages/WhatsAppTemplates";
import NumerosWhatsApp from "./pages/NumerosWhatsApp";
import NovaCampanhaAssistente from "./pages/NovaCampanhaAssistente";
import Conversas from "./pages/Conversas";
import TempoDeResposta from "./pages/TempoDeResposta";
import PainelConversas from "./pages/PainelConversas";
import DocumentosEmpresa from "./pages/DocumentosEmpresa";
import BaseConhecimento from "./pages/BaseConhecimento";
import EnvioEscalas from "./pages/EnvioEscalas";
import Vagas from "./pages/Vagas";
import Noticias from "./pages/Noticias";
import Parecer from "./pages/Parecer";
import AtividadesCampo from "./pages/AtividadesCampo";
import MinhasTarefas from "./pages/MinhasTarefas";
import ChipsSaude from "./pages/ChipsSaude";
import Contratos from "./pages/Contratos";
import RelacionamentoMedico from "./pages/RelacionamentoMedico";
import Medicos from "./pages/Medicos";
import Leads from "./pages/Leads";
import Escalas from "./pages/Escalas";
import Financeiro from "./pages/Financeiro";
import FinanceiroAprovacoes from "./pages/FinanceiroAprovacoes";
import FinanceiroComprovantes from "./pages/FinanceiroComprovantes";
import FinanceiroNotasFiscais from "./pages/FinanceiroNotasFiscais";
import NfUpload from "./pages/NfUpload";
import EmailDescadastro from "./pages/EmailDescadastro";
import FinanceiroAprovacaoRelatorio from "./pages/FinanceiroAprovacaoRelatorio";
import ContaAzulConectar, { ContaAzulRetorno } from "./pages/ContaAzulConectar";
import ConectarClaude from "./pages/ConectarClaude";
import Patrimonio from "./pages/Patrimonio";
import BI from "./pages/BI";
import Configuracoes from "./pages/Configuracoes";
import Radiologia from "./pages/Radiologia";
import Suporte from "./pages/Suporte";
import Comunicacao from "./pages/Comunicacao";
// SigZap legado removido — `/sigzap` agora redireciona pra `/disparos/sigzap` (P9)
import Marketing from "./pages/Marketing";
import Auditoria from "./pages/Auditoria";
import Ages from "./pages/Ages";
import Workspace from "./pages/Workspace";
import Demandas from "./pages/Demandas";
import Auth from "./pages/Auth";
import ResetPassword from "./pages/ResetPassword";
import AdminImport from "./pages/AdminImport";
import Notificacoes from "./pages/Notificacoes";
import NotFound from "./pages/NotFound";
import { AlertaDemandasAtrasadasModal } from "@/components/demandas/AlertaDemandasAtrasadasModal";
import { AlertaTarefasHoraModal } from "@/components/demandas/AlertaTarefasHoraModal";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000,
      gcTime: 30 * 60 * 1000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

const App = () => (
  <ErrorBoundary label="App (global)">
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <BrowserRouter>
          <AuthProvider>
          {/* Estado do assistente acima das rotas: a conversa sobrevive à troca de tela (o assistente abre telas). */}
          <AssistenteProvider>
            {/* Modal de "itens atrasados" desligado em 24/11 (Raul: "não pode mais aparecer"). Para admin ele somava as
                pendências de todos os setores (200 "Captação de edital" de janeiro) e travava a tela a cada 40 min,
                inclusive na frente dos sócios. Os atrasados continuam nas telas de demandas. */}
            <AlertaTarefasHoraModal />
            <Routes>
            <Route path="/auth" element={<Auth />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            {/* pública: é o link que o médico abre pelo e-mail para mandar a nota */}
            <Route path="/nf/:token" element={<NfUpload />} />
            <Route path="/descadastro/:token" element={<EmailDescadastro />} />
            <Route path="/aprovacao/:token" element={<FinanceiroAprovacaoRelatorio />} />
            <Route path="/conta-azul/conectar/:convite" element={<ContaAzulConectar />} />
            <Route path="/conta-azul/retorno" element={<ContaAzulRetorno />} />
            {/* Claude dos sócios: aprovação OAuth e conexões. Sem ProtectedRoute: a própria página guarda o pedido e manda ao login. */}
            <Route path="/conectar-claude" element={<ConectarClaude />} />
            <Route path="/" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
            <Route path="/comunicacao" element={<ProtectedRoute><PermissionRoute modulo="comunicacao"><Comunicacao /></PermissionRoute></ProtectedRoute>} />
            <Route path="/licitacoes" element={<ProtectedRoute><PermissionRoute modulo="licitacoes"><Licitacoes /></PermissionRoute></ProtectedRoute>} />
            <Route path="/licitacoes/robo" element={<ProtectedRoute><PermissionRoute modulo="licitacoes"><Licitacoes board="robo" /></PermissionRoute></ProtectedRoute>} />
            <Route path="/licitacoes/triagem" element={<ProtectedRoute><PermissionRoute modulo="licitacoes"><TriagemLicitacoes /></PermissionRoute></ProtectedRoute>} />
            <Route path="/licitacoes/comparativo" element={<ProtectedRoute><PermissionRoute modulo="licitacoes"><ComparativoPncp /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos" element={<ProtectedRoute><PermissionRoute modulo="disparos"><Disparos /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/zap" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosZap /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/email" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosEmail /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/acompanhamento" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosAcompanhamento /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/leads" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosLeads /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/blacklist" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosBlackList /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/sigzap" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosSigZap /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/config" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosConfig /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/contratos" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosContratos /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/captadores" element={<ProtectedRoute><PermissionRoute modulo="disparos"><Captadores /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/regiao-interesse" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosRegiaoInteresse /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/monitor" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosMonitor /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/residentes" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosResidentes /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/trafego-pago" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosTrafegoPago /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/campanhas" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosCampanhas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/campanhas/:id/propostas" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosCampanhaPropostas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/bi-prospec" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosBIProspec /></PermissionRoute></ProtectedRoute>} />
            <Route path="/prospeccao" element={<ProtectedRoute><PermissionRoute modulo="disparos"><CampanhasProspeccao /></PermissionRoute></ProtectedRoute>} />
            <Route path="/vagas" element={<ProtectedRoute><Vagas /></ProtectedRoute>} />
            <Route path="/conversas" element={<ProtectedRoute><PermissionRoute modulo="disparos"><Conversas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/tempo-de-resposta" element={<ProtectedRoute><PermissionRoute modulo="disparos"><TempoDeResposta /></PermissionRoute></ProtectedRoute>} />
            <Route path="/painel-de-conversas" element={<ProtectedRoute><PermissionRoute modulo="disparos"><PainelConversas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/prospeccao/nova" element={<ProtectedRoute><PermissionRoute modulo="disparos"><NovaCampanhaAssistente /></PermissionRoute></ProtectedRoute>} />
            <Route path="/numeros-whatsapp" element={<ProtectedRoute><PermissionRoute modulo="disparos"><NumerosWhatsApp /></PermissionRoute></ProtectedRoute>} />
            <Route path="/prospeccao/templates-whatsapp" element={<ProtectedRoute><PermissionRoute modulo="disparos"><WhatsAppTemplates /></PermissionRoute></ProtectedRoute>} />
            <Route path="/noticias" element={<ProtectedRoute><PermissionRoute modulo="disparos"><Noticias /></PermissionRoute></ProtectedRoute>} />
            <Route path="/parecer" element={<ProtectedRoute><PermissionRoute adminOrLeader><Parecer /></PermissionRoute></ProtectedRoute>} />
            <Route path="/atividades-campo" element={<ProtectedRoute><PermissionRoute adminOrLeader><AtividadesCampo /></PermissionRoute></ProtectedRoute>} />
            <Route path="/tarefas" element={<ProtectedRoute><PermissionRoute modulo="disparos"><MinhasTarefas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/chips-saude" element={<ProtectedRoute><PermissionRoute modulo="disparos"><ChipsSaude /></PermissionRoute></ProtectedRoute>} />
            <Route path="/disparos/tarefas" element={<ProtectedRoute><PermissionRoute modulo="disparos"><DisparosCampanhas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/marketing" element={<ProtectedRoute><PermissionRoute modulo="marketing"><Marketing /></PermissionRoute></ProtectedRoute>} />
            {/* permissão por qualquer um de contratos, licitações ou financeiro: conferida dentro da página */}
            <Route path="/documentos-empresa" element={<ProtectedRoute><DocumentosEmpresa /></ProtectedRoute>} />
            {/* Reuniões e atas (Projeto Ramone 10): só sócios; a própria página barra o resto. */}
            <Route path="/reunioes-e-atas" element={<ProtectedRoute><BaseConhecimento /></ProtectedRoute>} />
            <Route path="/envio-de-escalas" element={<ProtectedRoute><EnvioEscalas /></ProtectedRoute>} />
            <Route path="/contratos" element={<ProtectedRoute><PermissionRoute modulo="contratos"><Contratos /></PermissionRoute></ProtectedRoute>} />
            <Route path="/relacionamento-medico" element={<ProtectedRoute><PermissionRoute modulo="relacionamento"><RelacionamentoMedico /></PermissionRoute></ProtectedRoute>} />
            <Route path="/medicos" element={<ProtectedRoute><PermissionRoute modulo="medicos"><Medicos /></PermissionRoute></ProtectedRoute>} />
            <Route path="/leads" element={<ProtectedRoute><PermissionRoute modulo="disparos"><Leads /></PermissionRoute></ProtectedRoute>} />
            <Route path="/escalas" element={<ProtectedRoute><PermissionRoute modulo="escalas"><Escalas /></PermissionRoute></ProtectedRoute>} />
            <Route path="/financeiro" element={<ProtectedRoute><PermissionRoute modulo="financeiro"><Financeiro /></PermissionRoute></ProtectedRoute>} />
            <Route path="/financeiro/aprovacoes" element={<ProtectedRoute><PermissionRoute modulo="financeiro"><FinanceiroAprovacoes /></PermissionRoute></ProtectedRoute>} />
            <Route path="/financeiro/comprovantes" element={<ProtectedRoute><PermissionRoute modulo="financeiro"><FinanceiroComprovantes /></PermissionRoute></ProtectedRoute>} />
            <Route path="/financeiro/notas-fiscais" element={<ProtectedRoute><PermissionRoute modulo="financeiro"><FinanceiroNotasFiscais /></PermissionRoute></ProtectedRoute>} />
            <Route path="/patrimonio" element={<ProtectedRoute><PermissionRoute modulo="patrimonio"><Patrimonio /></PermissionRoute></ProtectedRoute>} />
            <Route path="/radiologia" element={<ProtectedRoute><PermissionRoute modulo="radiologia"><Radiologia /></PermissionRoute></ProtectedRoute>} />
            <Route path="/bi" element={<ProtectedRoute><PermissionRoute modulo="bi"><BI /></PermissionRoute></ProtectedRoute>} />
            <Route path="/sigzap" element={<Navigate to="/disparos/sigzap" replace />} />
            <Route path="/suporte" element={<ProtectedRoute><PermissionRoute modulo="suporte"><Suporte /></PermissionRoute></ProtectedRoute>} />
            <Route path="/auditoria" element={<ProtectedRoute><PermissionRoute adminOnly><Auditoria /></PermissionRoute></ProtectedRoute>} />
            <Route path="/ages" element={<ProtectedRoute><PermissionRoute modulo="ages"><Ages /></PermissionRoute></ProtectedRoute>} />
            <Route path="/workspace" element={<ProtectedRoute><Workspace /></ProtectedRoute>} />
            <Route path="/demandas" element={<ProtectedRoute><Demandas /></ProtectedRoute>} />
            <Route path="/configuracoes" element={<ProtectedRoute><PermissionRoute adminOnly><Configuracoes /></PermissionRoute></ProtectedRoute>} />
            <Route path="/admin-import" element={<ProtectedRoute><PermissionRoute adminOnly><AdminImport /></PermissionRoute></ProtectedRoute>} />
            <Route path="/notificacoes" element={<ProtectedRoute><Notificacoes /></ProtectedRoute>} />
            {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
            <Route path="*" element={<NotFound />} />
            </Routes>
          </AssistenteProvider>
          </AuthProvider>
        </BrowserRouter>
      </TooltipProvider>
    </QueryClientProvider>
  </ErrorBoundary>
);

export default App;

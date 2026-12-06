import { Link, useLocation } from "react-router-dom";
import {
  LayoutDashboard,
  Building2,
  Users,
  Activity,
  FileText,
  Settings,
  LogOut,
  Gavel,
  Calendar,
  DollarSign,
  BarChart3,
  Headset,
  MessageSquare,
  MessageCircle,
  Menu,
  Shield,
  Rocket,
  UserSearch,
  ClipboardCheck,
  Receipt,
  Footprints,
  ListTodo,
  ListChecks,
  Smartphone,
  Send,
  Stethoscope,
  Briefcase,
  type LucideIcon,
  Sparkles,
 Timer,
  LayoutGrid,
  FolderCheck,
  UserPlus,
  ExternalLink, BookOpen, MailCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { usePermissions, type Modulo } from "@/hooks/usePermissions";
import { useCaptacaoPermissions, type CaptacaoPermission } from "@/hooks/useCaptacaoPermissions";
import {
  Sidebar as SidebarUI,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";

type NavItem = {
  name: string;
  href: string;
  icon: LucideIcon;
  modulo?: Modulo; // módulo de permissão (vazio = sempre visível p/ autenticado)
  adminOnly?: boolean;
  adminOrLeader?: boolean;
  diretoria?: boolean; // admin ou diretoria (os sócios da GSS)
  diretoriaOuModulo?: Modulo; // sócios OU quem visualiza este módulo (mesma regra da RLS do recurso)
  captacao?: CaptacaoPermission; // além do módulo, exige esta permissão de captação (admin passa)
  algumModulo?: Modulo[]; // aparece para quem visualiza QUALQUER um destes módulos
  externo?: boolean; // outro sistema: abre em nova aba (href absoluto)
};

type NavGroup = {
  label?: string; // rótulo do grupo (não clicável). Vazio = sem cabeçalho
  items: NavItem[];
};

// Ordem aplica anchoring + activation energy: Prospecção (operação que mais roda) logo após Home.
// Menu enxuto (08/11, plano GSS dono no comando): Notícias, Saúde dos Chips, Licitações (Robô),
// Triagem PNCP, PNCP × Effecti, Marketing e Patrimônio saíram do menu; as rotas continuam por URL.
// Agrupamento = mental accounting (usuário pensa por domínio). Permissões inalteradas — só muda o visual.
const navigationGroups: NavGroup[] = [
  {
    items: [{ name: "Home", href: "/", icon: LayoutDashboard, modulo: "dashboard" }],
  },
  {
    label: "Prospecção",
    items: [
      { name: "Campanhas", href: "/prospeccao", icon: Rocket, modulo: "disparos" },
      { name: "Listas", href: "/disparos/leads?tab=listas", icon: ListChecks, modulo: "disparos" },
      { name: "Templates WhatsApp", href: "/prospeccao/templates-whatsapp", icon: FileText, modulo: "disparos" },
      { name: "Minhas Tarefas", href: "/tarefas", icon: ListTodo, modulo: "disparos" },
      { name: "Conversas", href: "/conversas", icon: MessageCircle, modulo: "disparos" },
      { name: "Painel de conversas", href: "/painel-de-conversas", icon: LayoutGrid, modulo: "disparos" },
      { name: "Tempo de resposta", href: "/tempo-de-resposta", icon: Timer, modulo: "disparos" },
      { name: "Leads", href: "/leads", icon: UserSearch, modulo: "disparos" },
      // Voltou em 09/11: a captação converte médico e conecta chip por aqui (Vinícius ficou sem o caminho).
      { name: "Disparos & Chips", href: "/disparos", icon: Send, modulo: "disparos" },
      { name: "Números WhatsApp", href: "/numeros-whatsapp", icon: Smartphone, modulo: "disparos", captacao: "seigzaps_config" },
    ],
  },
  {
    label: "Operação clínica",
    items: [
      { name: "Vagas em aberto", href: "/vagas", icon: Briefcase },
      { name: "Médicos", href: "/medicos", icon: Users, modulo: "medicos" },
      { name: "Pareceres", href: "/parecer", icon: ClipboardCheck, adminOrLeader: true },
      // Oculto do menu em 24/11 (Raul: pouco usado); a rota continua valendo por URL.
      // { name: "Relacionamento", href: "/relacionamento-medico", icon: Activity, modulo: "relacionamento" },
      // Oculto do menu em 24/11 (Raul: pouco usado); a rota continua valendo por URL.
      // { name: "Escalas", href: "/escalas", icon: Calendar, modulo: "escalas" },
      // Envio da escala do mês seguinte por e-mail (Projeto Ramone 2, 06/12): mesma regra de pode_gerir_envio_escala.
      { name: "Envio de escalas", href: "/envio-de-escalas", icon: MailCheck, diretoriaOuModulo: "escalas" },
      { name: "Clientes e Contratos", href: "/contratos", icon: FileText, modulo: "contratos" },
      // Saiu de dentro de Clientes e Contratos em 25/11 (Bianca): Financeiro e Licitação também cuidam das certidões.
      { name: "Documentos da empresa", href: "/documentos-empresa", icon: FolderCheck, algumModulo: ["contratos", "licitacoes", "financeiro"] },
      { name: "Licitações", href: "/licitacoes", icon: Gavel, modulo: "licitacoes" },
      // Oculto do menu em 24/11 (Raul: pouco usado); a rota continua valendo por URL.
      // { name: "AGES", href: "/ages", icon: Building2, modulo: "ages" },
      // Voltou em 09/11: gestor de radiologia (Vinícius) ficou sem caminho; só aparece para quem tem o módulo.
      { name: "Radiologia", href: "/radiologia", icon: Stethoscope, modulo: "radiologia" },
    ],
  },
  {
    label: "Gestão",
    items: [
      { name: "BI", href: "/bi", icon: BarChart3, modulo: "bi" },
      { name: "Atividades de Campo", href: "/atividades-campo", icon: Footprints, adminOrLeader: true },
      { name: "Financeiro", href: "/financeiro", icon: DollarSign, modulo: "financeiro" },
      // Reuniões e atas (Projeto Ramone 10, 06/12): reunião de diretoria é sigilosa, só sócios.
      { name: "Reuniões e atas", href: "/reunioes-e-atas", icon: BookOpen, diretoria: true },
      // RH mora no Talentos GSS (outro sistema, outro banco: login proprio). Por ora so socios e admin.
      { name: "RH (Talentos)", href: "https://talentosgss.com/painel", icon: UserPlus, diretoria: true, externo: true },
      // Oculto do menu em 24/11 (Raul: pouco usado); a rota continua valendo por URL.
      // { name: "Aprovações", href: "/financeiro/aprovacoes", icon: ClipboardCheck, modulo: "financeiro" },
      // Oculto do menu em 24/11 (Raul: pouco usado); a rota continua valendo por URL.
      // { name: "Comprovantes", href: "/financeiro/comprovantes", icon: Receipt, modulo: "financeiro" },
    ],
  },
];

const navigationSistema: NavItem[] = [
  { name: "Comunicação", href: "/comunicacao", icon: MessageSquare },
  { name: "Suporte", href: "/suporte", icon: Headset },
  { name: "Auditoria", href: "/auditoria", icon: Shield, adminOrLeader: true },
  // Claude dos sócios (docs/arquitetura/claude-socios-gss.md): conectar o Claude de cada sócio ao Sigma.
  { name: "Conectar o Claude", href: "/conectar-claude", icon: Sparkles, diretoria: true },
  { name: "Configurações", href: "/configuracoes", icon: Settings, adminOnly: true },
];

export function Sidebar() {
  const location = useLocation();
  const { signOut } = useAuth();
  const { isAdmin, hasPermission, userRoles, isLeader } = usePermissions();
  const { hasAnyCaptacaoAccess, hasCaptacaoPermission } = useCaptacaoPermissions();
  const { open } = useSidebar();

  const isExterno = userRoles?.some((role) => role.role === "externos");

  // Mantém a semântica de permissão exata da versão chapada
  const canSee = (item: NavItem): boolean => {
    if (item.adminOnly) return isAdmin;
    if (item.adminOrLeader) return isAdmin || isLeader;
    if (item.diretoria) return isAdmin || !!userRoles?.some((r) => r.role === "diretoria");
    if (item.diretoriaOuModulo) {
      return isAdmin || !!userRoles?.some((r) => r.role === "diretoria") || hasPermission(item.diretoriaOuModulo, "visualizar");
    }
    if (item.captacao && !isAdmin && !hasCaptacaoPermission(item.captacao)) return false;
    if (item.algumModulo) return isAdmin || item.algumModulo.some((m) => hasPermission(m, "visualizar"));
    const modulo = item.modulo;
    if (!modulo) return true;
    if (modulo === "dashboard") return true; // Home sempre visível
    if (modulo === "disparos") {
      return isAdmin || hasPermission("disparos", "visualizar") || hasAnyCaptacaoAccess();
    }
    return isAdmin || hasPermission(modulo, "visualizar");
  };

  const renderItem = (item: NavItem) => {
    const isActive = location.pathname + location.search === item.href || location.pathname === item.href;
    // Sistema externo vai em <a> comum: o Link do router trataria o endereço como rota interna.
    const Alvo = (item.externo ? "a" : Link) as any;
    return (
      <SidebarMenuItem key={item.name} className={cn(!open && "flex justify-center")}>
        <SidebarMenuButton asChild isActive={isActive}>
          <Alvo
            {...(item.externo ? { href: item.href, target: "_blank", rel: "noopener noreferrer" } : { to: item.href })}
            title={item.externo ? `${item.name} (abre em nova aba)` : item.name}
            className={cn(
              "flex items-center rounded-lg py-2.5 text-sm font-medium transition-colors",
              open ? "gap-3 px-3 justify-start w-full" : "justify-center w-10 h-10 p-0",
              isActive
                ? "bg-sidebar-primary text-sidebar-primary-foreground"
                : "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            )}
          >
            <item.icon className="h-5 w-5 flex-shrink-0" />
            {open && <span className="flex-1">{item.name}</span>}
            {open && item.externo && <ExternalLink className="h-3.5 w-3.5 flex-shrink-0 opacity-60" aria-hidden="true" />}
          </Alvo>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  };

  return (
    <SidebarUI collapsible="icon" className="data-[state=collapsed]:w-16 data-[state=expanded]:w-64">
      <SidebarHeader className="border-b border-sidebar-border">
        <div className={cn("flex h-16 items-center", open ? "justify-between px-3" : "justify-center")}>
          {open && <h1 className="text-xl font-bold text-sidebar-foreground">SIGMA</h1>}
          <SidebarTrigger className="hover:bg-sidebar-accent rounded-md p-2">
            <Menu className="h-5 w-5" />
          </SidebarTrigger>
        </div>
      </SidebarHeader>

      <SidebarContent>
        <div className={cn("py-4", open ? "px-2" : "px-1")}>
          {navigationGroups.map((group, gi) => {
            const visibleItems = group.items.filter(canSee);
            if (visibleItems.length === 0) return null; // esconde grupo vazio
            return (
              <div key={group.label ?? `g${gi}`} className={cn(gi > 0 && "mt-4")}>
                {group.label && open && (
                  <div className="px-3 mb-1 text-[10px] font-semibold uppercase tracking-wider text-sidebar-foreground/45">
                    {group.label}
                  </div>
                )}
                {group.label && !open && gi > 0 && (
                  <div className="mx-2 my-2 border-t border-sidebar-border/40" aria-hidden />
                )}
                <SidebarMenu className="space-y-1">{visibleItems.map(renderItem)}</SidebarMenu>
              </div>
            );
          })}
        </div>

        <SidebarMenu className={cn("space-y-1 mt-auto pb-2", open ? "px-2" : "px-1")}>
          {navigationSistema
            .filter((item) => {
              if (!canSee(item)) return false;
              // Externos só veem Suporte e Comunicação
              if (isExterno && !isAdmin && item.name !== "Suporte" && item.name !== "Comunicação") return false;
              return true;
            })
            .map(renderItem)}
        </SidebarMenu>
      </SidebarContent>

      <SidebarFooter className={cn("border-t border-sidebar-border", open ? "p-2" : "p-1")}>
        <Button
          variant="ghost"
          className={cn(
            "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            open ? "w-full justify-start px-3" : "w-10 h-10 p-0 mx-auto"
          )}
          onClick={signOut}
        >
          <LogOut className={cn("h-5 w-5 flex-shrink-0", open && "mr-3")} />
          {open && <span>Sair</span>}
        </Button>
      </SidebarFooter>
    </SidebarUI>
  );
}

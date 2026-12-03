import { createContext, useContext, useState, useEffect, useRef, ReactNode } from "react";
import { comRetryDeRede, mensagemErroAuth } from "@/lib/authRede";
import { User, Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { consumirVolta } from "@/lib/voltaAposLogin";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, nomeCompleto: string) => Promise<void>;
  signOut: () => Promise<void>;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  // Timeout de inatividade (60 minutos) — subiu de 30 em 18/08 a pedido da operação,
  // que caía no meio do expediente ao sair da tela para atender telefone.
  const INACTIVITY_TIMEOUT = 60 * 60 * 1000;
  // Sócios (papel diretoria) e o Raul: 72 h sem uso antes de cair (Raul, 02/12/2026, pedido do Heron na reunião de 01/12).
  // Era 48 h; sexta 18 h a segunda 8 h são ~62 h e o sócio caía no domingo à noite (03/12).
  const INACTIVITY_TIMEOUT_LONGA = 72 * 60 * 60 * 1000;
  // Aviso antes de derrubar: a queixa da equipe era cair "sem qualquer aviso prévio".
  const AVISO_ANTES = 3 * 60 * 1000;
  // Duração máxima da sessão (13 horas) - força login diário
  const MAX_SESSION_DURATION = 13 * 60 * 60 * 1000;
  const SESSION_START_KEY = 'sigma_session_start';
  // useRef, e não `let` no corpo do componente: variável solta é recriada a cada render,
  // então o clearTimeout da limpeza podia apontar para outra variável e deixar um timer
  // órfão vivo — que derrubava a sessão fora de hora, parecendo aleatório.
  const inactivityTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const avisoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Quem tem sessão longa: papel diretoria (Heron, Ramone, Maikon, João) e o Raul, que é admin e não diretoria.
  // Não liga a regra ao papel admin: a conta de suporte externo também é admin e segue com 1 h / 13 h.
  const SESSAO_LONGA_EMAILS = ["raul.sxs27@gmail.com"];
  const temSessaoLonga = async (userId: string, email?: string | null) => {
    if (email && SESSAO_LONGA_EMAILS.includes(email.toLowerCase())) return true;
    const { data, error } = await supabase.from("user_roles").select("role").eq("user_id", userId).eq("role", "diretoria").limit(1);
    return !error && (data?.length ?? 0) > 0;
  };

  const checkSessionExpiry = () => {
    const sessionStart = localStorage.getItem(SESSION_START_KEY);
    if (sessionStart) {
      const elapsed = Date.now() - parseInt(sessionStart, 10);
      if (elapsed >= MAX_SESSION_DURATION) {
        localStorage.removeItem(SESSION_START_KEY);
        toast.info("Sessão expirada após 13 horas. Faça login novamente.");
        signOut();
        return true;
      }
      // Agendar logout para o tempo restante
      const remaining = MAX_SESSION_DURATION - elapsed;
      if (sessionTimer.current) clearTimeout(sessionTimer.current);
      sessionTimer.current = setTimeout(() => {
        localStorage.removeItem(SESSION_START_KEY);
        toast.info("Sessão expirada após 13 horas. Faça login novamente.");
        signOut();
      }, remaining);
    }
    return false;
  };

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event, session) => {
        console.log('Auth state changed:', event, session);
        
        if (event === 'PASSWORD_RECOVERY') {
          navigate('/reset-password');
          return;
        }

        // Ao fazer login, registrar início da sessão
        if (event === 'SIGNED_IN' && session) {
          if (!localStorage.getItem(SESSION_START_KEY)) {
            localStorage.setItem(SESSION_START_KEY, Date.now().toString());
          }
          // Verificar status do profile (não pode ser suspenso/inativo)
          setTimeout(() => {
            checkUserStatus(session.user.id);
          }, 0);
        }

        // Ao fazer logout, limpar
        if (event === 'SIGNED_OUT') {
          localStorage.removeItem(SESSION_START_KEY);
          if (sessionTimer.current) clearTimeout(sessionTimer.current);
        }
        
        setSession(session);
        setUser(session?.user ?? null);
        setLoading(false);
      }
    );

    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      setLoading(false);

      // Verificar se sessão existente já expirou
      if (session) {
        if (!localStorage.getItem(SESSION_START_KEY)) {
          localStorage.setItem(SESSION_START_KEY, Date.now().toString());
        }
        // limite de 13 h só para quem não tem sessão longa (ver sessaoLonga abaixo)
        temSessaoLonga(session.user.id, session.user.email).then((longa) => { if (!longa) checkSessionExpiry(); });
        checkUserStatus(session.user.id);
      }
    });

    return () => {
      subscription.unsubscribe();
      if (sessionTimer.current) clearTimeout(sessionTimer.current);
    };
  // Sem deps de propósito: navigate é estável; listar como dep dispara cascata
  // de re-subscribes do gotrue → lock contention (bug 15/05 sigzap realtime).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkUserStatus = async (userId: string) => {
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('status')
        .eq('id', userId)
        .maybeSingle();
      if (error) {
        console.error('Erro ao verificar status do usuário:', error);
        return;
      }
      const status = (data?.status || 'ativo').toLowerCase();
      if (status === 'suspenso' || status === 'inativo') {
        toast.error(
          status === 'suspenso'
            ? 'Acesso suspenso. Procure o administrador do sistema.'
            : 'Usuário inativo. Procure o administrador do sistema.'
        );
        localStorage.removeItem(SESSION_START_KEY);
        await supabase.auth.signOut();
        navigate('/auth');
      }
    } catch (err) {
      console.error('Falha na verificação de status:', err);
    }
  };

  // Sócios (papel diretoria) e o Raul só caem depois de 72 h sem uso e não têm o limite de 13 h: deixam o Sigma aberto
  // no PC da empresa e no fim de semana acompanham de longe (reunião com Heron e Ramone, 01/12/2026). Os demais: 1 h / 13 h.
  // null = ainda não sabe: nenhum timer começa até saber, para não derrubar um sócio no carregamento.
  const [sessaoLonga, setSessaoLonga] = useState<boolean | null>(null);
  useEffect(() => {
    if (!user) { setSessaoLonga(null); return; }
    let vivo = true;
    temSessaoLonga(user.id, user.email)
      .then((longa) => {
        if (!vivo) return;
        setSessaoLonga(longa);
        if (longa && sessionTimer.current) clearTimeout(sessionTimer.current);
      });
    return () => { vivo = false; };
  }, [user]);

  // Gerenciamento de inatividade
  useEffect(() => {
    if (!user || sessaoLonga === null) return;
    const limite = sessaoLonga ? INACTIVITY_TIMEOUT_LONGA : INACTIVITY_TIMEOUT;

    const resetTimer = () => {
      if (inactivityTimer.current) clearTimeout(inactivityTimer.current);
      if (avisoTimer.current) clearTimeout(avisoTimer.current);

      avisoTimer.current = setTimeout(() => {
        toast.warning("Sua sessão vai expirar em 3 minutos por inatividade.", {
          description: "Clique aqui ou use o sistema para continuar conectado.",
          duration: AVISO_ANTES,
        });
      }, limite - AVISO_ANTES);

      inactivityTimer.current = setTimeout(() => {
        toast.info("Sessão expirada por inatividade");
        signOut();
      }, limite);
    };

    // 'keypress' é uma API descontinuada e não dispara para Backspace, Delete, Tab nem
    // setas — quem estava revisando um texto longo sem mexer o mouse era considerado
    // inativo e caía no meio do trabalho. 'keydown' e 'input' cobrem digitação de verdade.
    const events = ['mousedown', 'mousemove', 'keydown', 'input', 'scroll', 'touchstart', 'click', 'wheel'];

    events.forEach(event => {
      document.addEventListener(event, resetTimer, { passive: true });
    });

    resetTimer();

    return () => {
      if (inactivityTimer.current) clearTimeout(inactivityTimer.current);
      if (avisoTimer.current) clearTimeout(avisoTimer.current);
      events.forEach(event => {
        document.removeEventListener(event, resetTimer);
      });
    };
  }, [user, sessaoLonga]);

  const signIn = async (email: string, password: string) => {
    try {
      const { error } = await comRetryDeRede(() => supabase.auth.signInWithPassword({
        email,
        password,
      }));

      if (error) throw error;

      toast.success("Login realizado com sucesso!");
      navigate(consumirVolta() ?? "/");
    } catch (error: any) {
      toast.error(mensagemErroAuth(error, "Erro ao fazer login"));
      throw error;
    }
  };

  const signUp = async (email: string, password: string, nomeCompleto: string) => {
    try {
      const redirectUrl = `${window.location.origin}/`;

      const { error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: redirectUrl,
          data: {
            nome_completo: nomeCompleto,
          },
        },
      });

      if (error) throw error;

      toast.success("Cadastro realizado com sucesso!");
      navigate("/");
    } catch (error: any) {
      if (error.message.includes("already registered")) {
        toast.error("Este email já está cadastrado");
      } else {
        toast.error(error.message || "Erro ao fazer cadastro");
      }
      throw error;
    }
  };

  const signOut = async () => {
    try {
      // scope "local": sai só deste navegador. O padrão do supabase-js é "global", que derrubava a pessoa em
      // todos os computadores; como a inatividade (1 h) chama este signOut, uma aba esquecida aberta num PC
      // deslogava a pessoa no PC em que estava trabalhando (24/11: Raul caiu em dois navegadores ao mesmo tempo).
      const { error } = await supabase.auth.signOut({ scope: "local" });
      if (error) throw error;

      toast.success("Logout realizado com sucesso!");
      navigate("/auth");
    } catch (error: any) {
      toast.error(error.message || "Erro ao fazer logout");
      throw error;
    }
  };

  return (
    <AuthContext.Provider value={{ user, session, signIn, signUp, signOut, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

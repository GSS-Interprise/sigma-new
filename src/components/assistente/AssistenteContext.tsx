// Estado do assistente do Sigma acima das rotas (03/12/2026, item 6 da reunião com a Ramone).
// Por que existe: o AppLayout monta de novo em cada página (57 páginas o usam), e o AssistenteSigma morava dentro dele;
// trocar de tela apagava a conversa. Com o "abre o contrato de X" o próprio assistente troca de tela, então a conversa,
// a janela aberta e a pergunta em andamento ficam aqui, num provider dentro do BrowserRouter (App.tsx).
// Troca de usuário (sair e entrar com outra conta) zera tudo: a conversa é de quem perguntou.
import { createContext, type Dispatch, type MutableRefObject, type ReactNode, type SetStateAction, useContext, useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";

export type Linha = { rotulo: string; antes: string | null; depois: string };
export type Proposta = { id: string; tipo: "criar_campanha" | "editar_campanha"; resumo: { titulo: string; linhas: Linha[]; aviso?: string } };
/** Tela que o assistente abriu (sigma_abrir_tela na edge sigma-assistente). */
export type Navegar = { rota: string; rotulo: string };
export type Msg = {
  id: string; papel: "usuario" | "assistente"; texto: string; proposta?: Proposta | null; navegar?: Navegar | null;
  decisao?: { estado: "confirmando" | "confirmada" | "descartada" | "erro"; texto?: string; campanhaId?: string };
};

type Estado = {
  msgs: Msg[]; setMsgs: Dispatch<SetStateAction<Msg[]>>;
  conversaId: string | null; setConversaId: (id: string | null) => void;
  aberto: boolean; setAberto: Dispatch<SetStateAction<boolean>>;
  naoLida: boolean; setNaoLida: (v: boolean) => void;
  enviando: boolean; setEnviando: (v: boolean) => void;
  /** Lido no fim da resposta (que pode chegar depois de a pessoa minimizar ou trocar de tela). */
  abertoRef: MutableRefObject<boolean>;
  /** Pergunta pronta que outra tela manda ao assistente (ex.: "Perguntar à IA" na ficha do médico, 09/12/2026).
   *  O AssistenteSigma abre a janela, envia e limpa. */
  pedido: string | null; pedir: (texto: string | null) => void;
};

const Ctx = createContext<Estado | null>(null);

export function AssistenteProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [conversaId, setConversaId] = useState<string | null>(null);
  const [aberto, setAberto] = useState(false);
  const [naoLida, setNaoLida] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [pedido, pedir] = useState<string | null>(null);
  const abertoRef = useRef(false);
  const dono = useRef<string | null>(null);

  useEffect(() => { abertoRef.current = aberto; }, [aberto]);
  useEffect(() => {
    const id = user?.id ?? null;
    if (dono.current !== null && dono.current !== id) {
      setMsgs([]); setConversaId(null); setAberto(false); setNaoLida(false); setEnviando(false); pedir(null);
    }
    dono.current = id;
  }, [user?.id]);

  return (
    <Ctx.Provider value={{ msgs, setMsgs, conversaId, setConversaId, aberto, setAberto, naoLida, setNaoLida, enviando, setEnviando, abertoRef, pedido, pedir }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAssistente(): Estado {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAssistente fora do AssistenteProvider");
  return v;
}

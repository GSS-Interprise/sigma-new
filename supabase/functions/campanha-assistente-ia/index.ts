// Assistente de campanha com IA (Raul/Maikon, 17/11/2026): o dono escreve em português o que esta campanha tem de
// especial ("não quero citar o hospital nem a cidade, só que é na região Sul, pelo menos no início") e a IA devolve o
// que entendeu em campos que o Sigma sabe aplicar (sigilo do local, como falar a região, se a IA passa valor) e uma
// regra curta para a IA da conversa. Nada é gravado aqui: o assistente mostra "Entendi: ..." e o dono aplica ou não.
// Motor (Raul, 17/11): primeiro o Claude da GSS (Hermes na VPS, rotina ia_claude_assistente_campanha,
// docs/arquitetura/motor-ia-hermes-claude.md); sem login, demora ou erro, o Gemini da IA das campanhas responde
// (GEMINI_API_KEY, conta bi@; a OpenAI está sem crédito desde 14/10). As mesmas instruções servem aos dois.
// Quem lê os campos: _shared/sigilo.ts (briefingPublico e regrasDaCampanha).
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { normalizarParticularidades } from "../_shared/sigilo.ts";
import { claudeLigado, pedirAoClaude } from "../_shared/motor-ia.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const MODELOS = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];

const PROMPT = `Você ajuda o dono da GSS (empresa que oferece plantões e vagas a médicos) a montar uma campanha de prospecção
por WhatsApp. Ele escreve o que esta campanha tem de especial. Você traduz em campos. Devolva SÓ um JSON:
- "entendi": 1 ou 2 frases curtas, em português, dizendo o que vai mudar na campanha (fale com o dono, "você").
- "ocultar_hospital": true se ele não quer que o hospital/unidade seja citado ao médico.
- "ocultar_cidade": true se ele não quer que a cidade/localização exata seja citada.
- "como_falar_local": como falar do local quando ele estiver oculto, curto (ex.: "região Sul", "interior de SC"),
  ou null.
- "ia_informa_valor": true se ele quer que a IA passe o valor ao médico, false se ele proibiu falar valor, null se não
  disse nada sobre valor.
- "instrucoes_ia": o que mais ele pediu, escrito como UMA regra curta e imperativa para a IA que conversa com o médico
  (ex.: "Diga que os plantões são só aos fins de semana."). Não repita o que já está nos campos acima. null se não há.
- "ufs_primeiro": siglas das UFs cujos médicos devem receber a primeira mensagem ANTES dos outros (ex.: "começa por
  SC e PR" -> ["SC","PR"]). [] se ele não pediu ordem.
- "ufs_depois": siglas das UFs que ficam para DEPOIS de todos os outros (ex.: "chama primeiro os de fora do RS, o RS
  só depois" ou "não chama o RS agora" -> ["RS"]). [] se ele não pediu. Ordem não exclui ninguém: se ele quer tirar
  um estado de vez, diga em "duvida" que é só desmarcar o estado no passo do público.
- "duvida": se o pedido for ambíguo, UMA pergunta curta para o dono; senão null.
A ordem por UF não vai em "instrucoes_ia" (é para quem recebe primeiro, não para a conversa).
Nunca invente fato da vaga que ele não escreveu.`;

const pedidoDoDono = (texto: string, rascunho: unknown) =>
  `Campanha até agora: ${JSON.stringify(rascunho).slice(0, 2000)}\n\nPedido do dono: ${texto}`;

// deno-lint-ignore no-explicit-any
type Svc = any;

// Pede ao worker da VPS e espera até 60 s (helper comum em _shared/motor-ia.ts). null = cai no Gemini.
async function interpretarComClaude(svc: Svc, texto: string, rascunho: unknown) {
  const r = await pedirAoClaude(svc, "ia_claude_assistente_campanha",
    { instrucoes: PROMPT, pedido: pedidoDoDono(texto, rascunho) }, { limiteMs: 60_000 });
  return r?.particularidades ?? null;
}

async function interpretar(chave: string, texto: string, rascunho: unknown) {
  let ultimoErro = "";
  for (const modelo of MODELOS) {
    // 20 s por modelo: o flash às vezes passa de 40 s no primeiro pedido (17/11); aí o lite responde.
    let r: Response;
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": chave, "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: PROMPT }] },
        contents: [{ role: "user", parts: [{ text: pedidoDoDono(texto, rascunho) }] }],
        generationConfig: { temperature: 0, responseMimeType: "application/json" },
      }),
      signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      ultimoErro = `${modelo}: ${(e as Error).message}`;
      continue;
    }
    const corpo = await r.json().catch(() => ({}));
    if (r.ok) {
      const t = corpo.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("") || "{}";
      return JSON.parse(t.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    }
    ultimoErro = `${corpo?.error?.status || r.status}: ${String(corpo?.error?.message || "").slice(0, 120)}`;
    if (r.status !== 404 && r.status !== 429 && r.status !== 503) break; // erro que o modelo reserva não resolve
  }
  throw new Error(ultimoErro || "sem resposta da IA");
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    // Só usuário logado no Sigma (o assistente). Nada é gravado, mas a chave da IA tem custo.
    const auth = req.headers.get("Authorization") || "";
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
    const { data: u } = await sb.auth.getUser();
    if (!u?.user) return json({ error: "Entre no Sigma de novo." }, 401);

    const { texto, rascunho } = await req.json().catch(() => ({}));
    const pedido = String(texto || "").trim();
    if (pedido.length < 5) return json({ error: "Escreva o que esta campanha tem de especial." }, 400);

    const svc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const texto1500 = pedido.slice(0, 1500);
    // Mesmo critério de antes da extração: só o erro "sem-login" do próprio assistente conta como desligado.
    if (await claudeLigado(svc, ["ia_claude_assistente_campanha"]).catch(() => false)) {
      const doClaude = await interpretarComClaude(svc, texto1500, rascunho ?? {}).catch(() => null);
      if (doClaude && typeof doClaude === "object") {
        return json({ ok: true, motor: "claude", particularidades: normalizarParticularidades(doClaude) });
      }
    }

    const chave = Deno.env.get("GEMINI_API_KEY");
    if (!chave) return json({ error: "A IA não está configurada (GEMINI_API_KEY)." }, 500);

    const bruto = await interpretar(chave, texto1500, rascunho ?? {});
    return json({ ok: true, motor: "gemini", particularidades: normalizarParticularidades(bruto) });
  } catch (e) {
    console.error("[campanha-assistente-ia]", e);
    return json({ error: `A IA não respondeu agora (${(e as Error).message}). Tente de novo.` }, 502);
  }
});

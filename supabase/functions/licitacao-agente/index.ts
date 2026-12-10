// @agente nos comentários do card de licitação (P8 da Ramone, 03/12/2026). Lógica pura em _shared/licitacao_agente.ts.
//
// POST { atividade_id } com o usuário logado, logo depois de ele gravar um comentário com "@agente". A edge grava na
// hora a resposta "lendo o edital…" no card (tipo 'agente') e termina em segundo plano:
//   1. texto de cada página dos PDFs do card (edital e TR primeiro), lido com unpdf e guardado em
//      licitacao_edital_paginas, para a próxima pergunta não ler de novo;
//   2. as páginas do assunto (edital pequeno vai inteiro) vão ao Claude da GSS (worker da VPS, rotina genérica de JSON);
//      sem Claude ligado ou com demora, ao Gemini;
//   3. a resposta substitui o "lendo o edital…", com arquivo, item e página, e quem perguntou recebe aviso.
// PDF escaneado (sem texto) fica de fora e a resposta diz isso: não há OCR aqui.
//
// Base de conhecimento (Projeto Ramone 10, 10/12/2026): quando quem pergunta é sócio (admin ou diretoria, os únicos
// que veem a base), vão junto até 4 trechos de reuniões, atas e contratos que citam o órgão do card. A IA só usa isso
// numa linha de "Atenção" separada da resposta, nunca para responder pelo edital. Licitador sem acesso à base não puxa
// nada: reunião de diretoria é sigilosa e a resposta fica gravada no card, que a equipe toda vê.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { extractText, getDocumentProxy } from "npm:unpdf@0.12.1";
import { escolherPaginas, historicoDoLugar, INSTRUCOES_AGENTE, termosDoLugar, type TrechoHistorico, lerResposta, montarPedido, type Pagina, perguntaDoComentario, temMarca, textoDoCard } from "../_shared/licitacao_agente.ts";
import { claudeLigado, pedirAoClaude } from "../_shared/motor-ia.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const BUCKETS = new Set(["licitacoes-anexos", "editais-pdfs"]);
const NAO_DOC = /\.(png|jpe?g|gif|webp|zip|rar|7z|docx?|xlsx?|csv|txt|html?)$/i;
const MAX_ARQUIVOS = 4;
// pdf.js num PDF muito grande estoura o processamento da edge; o que passa disso fica de fora e a resposta avisa.
const MAX_BYTES = 15 * 1024 * 1024;
const MIN_TEXTO_PAGINA = 30;
// Rotina própria (Sonnet, até 120 kB): a genérica de sugestão corta o pedido em 24 mil caracteres.
const TIPO_CLAUDE = "ia_claude_licitacao_agente";

// edital e termo de referência primeiro; ata, proposta e recibo por último (mesma ordem da análise do edital)
function prioridade(nome: string): number {
  const n = nome.toLowerCase();
  if (/(^|[^a-z])(tr|termo)([^a-z]|$)|termo.?de.?refer/.test(n)) return 0;
  if (/edital|aviso|servi/.test(n)) return 1;
  if (/anexo|planilha/.test(n)) return 2;
  if (/(ata|proposta|recibo|impugna|esclarec|resposta)/.test(n)) return 4;
  return 3;
}

// deno-lint-ignore no-explicit-any
type Svc = any;

async function paginasDoArquivo(svc: Svc, a: { bucket: string; path: string; nome: string }, avisos: string[]): Promise<Pagina[]> {
  const { data: cache } = await svc.from("licitacao_edital_paginas").select("pagina, texto").eq("bucket", a.bucket).eq("path", a.path).order("pagina");
  if (cache?.length) return cache.filter((c: { texto: string }) => c.texto.length >= MIN_TEXTO_PAGINA).map((c: { pagina: number; texto: string }) => ({ arquivo: a.nome, pagina: c.pagina, texto: c.texto }));
  const pasta = a.path.split("/").slice(0, -1).join("/");
  const nomeArq = a.path.split("/").pop()!;
  const { data: lista } = await svc.storage.from(a.bucket).list(pasta, { search: nomeArq, limit: 5 });
  const meta = (lista ?? []).find((o: { name: string }) => o.name === nomeArq)?.metadata ?? {};
  if (meta.mimetype && !/pdf|octet-stream/i.test(String(meta.mimetype))) return [];
  if (Number(meta.size ?? 0) > MAX_BYTES) { avisos.push(`${a.nome} ficou de fora (arquivo grande demais para ler aqui)`); return []; }
  const { data: arq } = await svc.storage.from(a.bucket).download(a.path);
  if (!arq) return [];
  let textos: string[];
  try {
    const doc = await getDocumentProxy(new Uint8Array(await arq.arrayBuffer()));
    textos = ((await extractText(doc, { mergePages: false })).text as string[]).map((t) => (t ?? "").replace(/\s+\n/g, "\n").trim());
  } catch {
    avisos.push(`${a.nome} não abriu como PDF`);
    return [];
  }
  if (textos.join("").replace(/\s/g, "").length < 200) { avisos.push(`${a.nome} é escaneado (só imagem): não consegui ler o texto`); return []; }
  const linhas = textos.map((texto, i) => ({ bucket: a.bucket, path: a.path, pagina: i + 1, texto }));
  for (let i = 0; i < linhas.length; i += 200) await svc.from("licitacao_edital_paginas").upsert(linhas.slice(i, i + 200));
  return linhas.filter((l) => l.texto.length >= MIN_TEXTO_PAGINA).map((l) => ({ arquivo: a.nome, pagina: l.pagina, texto: l.texto }));
}

// Falha na base não derruba a resposta do edital: sem histórico, o agente responde como antes.
async function historicoDoCard(svc: Svc, userId: string | null, servico: boolean, card: { orgao?: string | null; municipio_uf?: string | null }): Promise<TrechoHistorico[]> {
  try {
    if (!servico) {
      const { data: pode } = await svc.rpc("pode_ver_conhecimento", { p_user: userId });
      if (pode !== true) return [];
    }
    const termos = termosDoLugar(card.orgao, card.municipio_uf);
    if (!termos.length) return [];
    const { data, error } = await svc.rpc("conhecimento_buscar", { p_consulta: termos.join(" or "), p_limite: 12 });
    if (error) { console.error("conhecimento_buscar", error.message); return []; }
    return historicoDoLugar((data ?? []) as TrechoHistorico[], termos);
  } catch (e) {
    console.error("historico", (e as Error)?.message || e);
    return [];
  }
}

async function perguntarGemini(pedido: string): Promise<unknown> {
  const r = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("LOVABLE_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "google/gemini-2.5-flash",
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: INSTRUCOES_AGENTE }, { role: "user", content: pedido }],
    }),
  });
  if (!r.ok) throw new Error(`IA ${r.status}`);
  return (await r.json()).choices?.[0]?.message?.content ?? "";
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  const svc = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: { user } } = await createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!).auth.getUser(auth);
  // Chave de serviço só para teste (mesmo molde da licitacao-analise-edital): sem conferir autor e sem aviso.
  let servico = false;
  if (!user && auth) {
    const { data, error } = await createClient(url, auth, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
    servico = !error && Array.isArray(data);
  }
  if (!user && !servico) return json({ ok: false, error: "Faça login de novo no Sigma." }, 401);

  try {
    const { atividade_id } = await req.json();
    const { data: c } = await svc.from("licitacoes_atividades").select("id, licitacao_id, user_id, tipo, descricao").eq("id", String(atividade_id || "")).maybeSingle();
    // Só quem escreveu o comentário aciona o agente por ele (o id vem da tela logo depois do insert).
    if (!c || c.tipo !== "comentario" || (!servico && c.user_id !== user?.id) || !temMarca(c.descricao)) return json({ ok: false, error: "Comentário sem @agente." }, 400);
    const pergunta = perguntaDoComentario(c.descricao);
    if (pergunta.length < 3) return json({ ok: false, error: "Escreva a pergunta depois do @agente." }, 400);

    const { data: resp, error: eIns } = await svc.from("licitacoes_atividades").insert({
      licitacao_id: c.licitacao_id, user_id: null, tipo: "agente",
      valor_antigo: c.id, valor_novo: "pensando", descricao: `Pergunta: ${pergunta}\n\nLendo o edital…`,
    }).select("id").single();
    if (eIns) return json({ ok: false, error: /duplicate|unique/i.test(eIns.message) ? "O agente já respondeu este comentário." : eIns.message }, 409);

    // O update do supabase-js não lança: sem conferir o erro, uma recusa do banco deixava o card em "Lendo o edital…".
    const gravar = async (descricao: string, estado: string) => {
      const { error } = await svc.from("licitacoes_atividades").update({ descricao, valor_novo: estado }).eq("id", resp.id);
      if (error) console.error("gravar resposta", error.message);
    };

    const trabalho = (async () => {
      try {
        const { data: card } = await svc.from("licitacoes").select("titulo, numero_edital, orgao, municipio_uf").eq("id", c.licitacao_id).single();
        const { data: anexos } = await svc.from("licitacoes_anexos").select("arquivo_nome, arquivo_url, bucket").eq("licitacao_id", c.licitacao_id);
        const arquivos = (anexos ?? [])
          .map((a: { arquivo_nome: string | null; arquivo_url: string; bucket: string | null }) =>
            ({ bucket: a.bucket || "licitacoes-anexos", path: a.arquivo_url, nome: a.arquivo_nome || a.arquivo_url.split("/").pop()! }))
          .filter((a: { bucket: string; path: string; nome: string }) => BUCKETS.has(a.bucket) && a.path && !NAO_DOC.test(a.nome))
          .sort((a: { nome: string }, b: { nome: string }) => prioridade(a.nome) - prioridade(b.nome) || a.nome.localeCompare(b.nome))
          .slice(0, MAX_ARQUIVOS);
        const avisos: string[] = [];
        const paginas: Pagina[] = [];
        for (const a of arquivos) paginas.push(...await paginasDoArquivo(svc, a, avisos));
        const notaAvisos = avisos.length ? `\n\n(${avisos.join("; ")}.)` : "";
        if (!paginas.length) {
          await gravar(`Pergunta: ${pergunta}\n\nNão consegui ler o edital deste card: ${arquivos.length ? "nenhum PDF com texto" : "não há PDF anexado"}.${notaAvisos}`, "erro");
          return;
        }
        const historico = await historicoDoCard(svc, user?.id ?? null, servico, card ?? {});
        const pedido = montarPedido(card ?? {}, pergunta, escolherPaginas(paginas, pergunta), historico);
        let bruto: unknown = null;
        if (await claudeLigado(svc)) {
          const r = await pedirAoClaude(svc, TIPO_CLAUDE, { instrucoes: INSTRUCOES_AGENTE, pedido, formato: "json" },
            { limiteMs: 130_000, pegarMs: 25_000, limparResultado: true });
          bruto = r?.json ?? null;
        }
        if (!bruto) bruto = await perguntarGemini(pedido);
        const r = lerResposta(bruto);
        await gravar(textoDoCard(r, pergunta) + notaAvisos, "pronto");
        if (user) await svc.from("system_notifications").insert({
          user_id: user.id, tipo: "licitacao_agente", titulo: "O agente respondeu",
          mensagem: `${r.encontrou ? "Resposta" : "Não encontrou no edital"}: ${pergunta.slice(0, 120)}`,
          link: `/licitacoes?open=${c.licitacao_id}`, referencia_id: c.licitacao_id, lida: false,
        });
      } catch (e) {
        console.error("agente", (e as Error)?.message || e);
        await gravar(`Pergunta: ${pergunta}\n\nNão consegui responder agora (${String((e as Error)?.message || e).slice(0, 120)}). Escreva o @agente de novo em instantes.`, "erro");
      }
    })();
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(trabalho); else await trabalho;
    return json({ ok: true, resposta_id: resp.id });
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: (e as Error)?.message || String(e) }, 500);
  }
});

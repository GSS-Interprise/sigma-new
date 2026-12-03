// Repertório da equipe de prospecção para a IA (03/12/2026, Raul e Heron: "treinar a IA com o que a equipe da
// prospecção sempre fala"). Uma etapa por chamada (cron de 10 min, migração 20261203220000_ia_repertorio_equipe.sql):
//   sem repertório da semana -> sorteia pares reais (médico -> resposta de gente da equipe) e guarda em lotes;
//   montando -> o Claude da GSS (worker da VPS) lê o próximo lote e tira as situações e o jeito de responder;
//   todos os lotes lidos -> junta num repertório só; os pares saem da tabela (conversa de médico não fica guardada).
// conversa-sugerir-resposta lê o último "pronto" e põe no pedido. Nada é enviado a ninguém.
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { pedirAoClaude } from "../_shared/motor-ia.ts";

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
// O worker corta o pedido em 24 mil caracteres: cada lote fica abaixo disso com folga para as instruções.
const LOTE_MAX_CHARS = 18_000;
const MAX_LOTES = 3;
const REFAZER_DIAS = 7;
const TIPO = "ia_claude_sugerir_resposta"; // a rotina genérica de JSON do motor (instruções + pedido -> json)

const INSTRUCOES_LOTE = `Você analisa como a equipe de prospecção da GSS Saúde (empresa que recruta médicos para plantões e vagas em
hospitais e prefeituras) responde aos médicos no WhatsApp. Recebe pares reais: o que o médico escreveu e o que uma pessoa
da equipe respondeu logo depois. Tire o jeito da equipe, para uma IA responder igual.
Regras: não copie nome de pessoa, telefone, hospital, cidade nem valor em reais (isso muda por vaga e vem da campanha);
generalize ("informe o valor da vaga", "cite o hospital"). Português do Brasil.
Responda só com JSON:
{"situacoes":[{"situacao":"<o que o médico disse, em poucas palavras>","como_a_equipe_responde":"<o padrão, 1-2 frases>","exemplo":"<uma resposta curta no tom da equipe, sem dados pessoais>"}],
 "tom":["<traços do jeito de escrever>"],"nunca":["<o que a equipe evita>"]}`;

const INSTRUCOES_JUNTAR = `Você junta análises parciais de como a equipe de prospecção da GSS Saúde responde aos médicos no WhatsApp num
repertório único para uma IA que sugere respostas. Junte situações repetidas, mantenha as mais frequentes e úteis
(no máximo 14), sem nome de pessoa, telefone, hospital, cidade ou valor em reais.
Responda só com JSON: {"repertorio":"<texto em português, no máximo 2.800 caracteres (o que passar disso é cortado): primeiro o tom (3-5 itens), depois
'Situação -> como responder (exemplo)' uma por linha, e por fim o que nunca fazer>"}`;

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const svc = createClient(url, chave);
  if (jwt !== chave) {
    // a chave do vault do cron é a service_role do projeto; qualquer outro token precisa ler segredo para passar
    const { error } = await createClient(url, jwt, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
    if (error) return json({ ok: false, error: "só a rotina chama esta função" }, 401);
  }
  const body = await req.json().catch(() => ({}));

  const { data: atual } = await svc.from("ia_repertorio_equipe").select("id, status, lotes, parciais, criado_em, concluido_em")
    .in("status", ["montando", "pronto"]).order("criado_em", { ascending: false }).limit(1).maybeSingle();

  // 1) Começa um repertório novo: nenhum, ou o pronto passou de 7 dias, ou pediram ({ refazer: true }).
  if (!atual || (atual.status === "pronto" && (body.refazer || Date.now() - new Date(atual.concluido_em).getTime() > REFAZER_DIAS * 86_400_000))) {
    const { data: pares, error } = await svc.rpc("ia_repertorio_pares", { p_dias: 60, p_limite: 300 });
    if (error) return json({ ok: false, error: error.message }, 500);
    const lotes: { medico: string; equipe: string }[][] = [[]];
    let tam = 0;
    for (const p of (pares || []) as { medico: string; equipe: string }[]) {
      const t = p.medico.length + p.equipe.length + 30;
      if (tam + t > LOTE_MAX_CHARS) {
        if (lotes.length >= MAX_LOTES) break;
        lotes.push([]);
        tam = 0;
      }
      lotes[lotes.length - 1].push(p);
      tam += t;
    }
    const total = lotes.reduce((s, l) => s + l.length, 0);
    if (total < 20) return json({ ok: false, error: "poucas respostas da equipe para montar o repertório", pares: total });
    const { data: novo } = await svc.from("ia_repertorio_equipe").insert({ status: "montando", lotes, pares: total }).select("id").single();
    return json({ ok: true, etapa: "sorteio", id: novo?.id, lotes: lotes.length, pares: total });
  }
  if (atual.status === "pronto") return json({ ok: true, etapa: "nada", pronto_em: atual.concluido_em });

  // 2) Lê o próximo lote.
  const lotes = (atual.lotes || []) as { medico: string; equipe: string }[][];
  const parciais = (atual.parciais || []) as unknown[];
  if (parciais.length < lotes.length) {
    const lote = lotes[parciais.length];
    const pedido = lote.map((p, i) => `#${i + 1}\nMÉDICO: ${p.medico.replace(/\s+/g, " ")}\nEQUIPE: ${p.equipe.replace(/\s+/g, " ")}`).join("\n\n");
    const r = await pedirAoClaude(svc, TIPO, { instrucoes: INSTRUCOES_LOTE, pedido, formato: "json", prioridade: 0 },
      { limiteMs: 120_000, pegarMs: 60_000, limparResultado: true });
    const parcial = (r as any)?.json;
    if (!parcial || typeof parcial !== "object") return json({ ok: false, etapa: "lote", lote: parciais.length + 1, error: "o Claude não devolveu o lote (tenta na próxima rodada)" });
    await svc.from("ia_repertorio_equipe").update({ parciais: [...parciais, parcial] }).eq("id", atual.id);
    return json({ ok: true, etapa: "lote", lote: parciais.length + 1, de: lotes.length });
  }

  // 3) Junta tudo.
  const r = await pedirAoClaude(svc, TIPO, { instrucoes: INSTRUCOES_JUNTAR, pedido: JSON.stringify(parciais).slice(0, 22_000), formato: "json", prioridade: 0 },
    { limiteMs: 120_000, pegarMs: 60_000, limparResultado: true });
  const texto = String((r as any)?.json?.repertorio || "").trim();
  if (texto.length < 200) return json({ ok: false, etapa: "juntar", error: "o Claude não devolveu o repertório (tenta na próxima rodada)" });
  await svc.from("ia_repertorio_equipe").update({ status: "pronto", conteudo: texto.slice(0, 3500), lotes: null, concluido_em: new Date().toISOString() }).eq("id", atual.id);
  // os anteriores saem: fica só o último pronto
  await svc.from("ia_repertorio_equipe").delete().neq("id", atual.id).lt("criado_em", atual.criado_em);
  return json({ ok: true, etapa: "pronto", caracteres: texto.length });
});

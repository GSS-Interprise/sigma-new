// Envio da escala do mês seguinte por e-mail (Projeto Ramone 2 · Parte B; 06/12/2026). Tabelas e cron na migration
// 20261206180000_escala_envio_mensal.sql; tela em src/pages/EnvioEscalas.tsx.
//
// Ações (POST { acao, ... }):
//   rodada            (service role, cron das 8h) — no dia do envio de cada configuração ativa cria a execução do mês
//                     seguinte; com aprovação, avisa no sino quem aprova; sem aprovação, envia na hora.
//   opcoes                             — hospitais, setores e quem pode aprovar, para o formulário.
//   previa  {envio_id}               — números e a 1ª imagem do mês seguinte, para a tela mostrar antes de enviar.
//   teste   {envio_id}                 — manda o e-mail só para quem clicou, com "[Teste]" no assunto.
//   enviar  {execucao_id} | {envio_id} — aprova e envia (com envio_id cria a execução do mês seguinte, se não houver).
//   descartar {execucao_id}            — o mês não vai ser enviado.
//
// Pegadinhas:
// - A imagem leva até 6 setores (fica ilegível acima disso): hospital maior sai em mais de uma imagem.
// - "enviando" é gravado ANTES do Resend com update condicional: dois cliques (ou cron + clique) não mandam duas vezes.
// - Hora de Brasília em tudo (hojeBR): às 8h BRT o dia já é o mesmo do usuário.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import * as XLSX from "https://esm.sh/xlsx@0.18.5";
import { fimDoMes, faixaHoras, nomeMes, pngDeSvg, svgEscala, type PlantaoImagem } from "../_shared/agente/escala_imagem.ts";
import { diaBR, hojeBR, hora, momentoBR } from "../_shared/agente/tempo.ts";

const URL_SB = Deno.env.get("SUPABASE_URL")!;
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const RESEND = Deno.env.get("RESEND_API_KEY");
// Remetente fixo no domínio verificado (o mesmo dos avisos de licitação): a secret RESEND_FROM tem bytes corrompidos
// e o Resend recusou com 422 "Invalid `from` field" no 1º teste (06/12).
const FROM = "GSS Saude <escalas@gestaoservicosaude.com.br>";
const SETORES_POR_IMAGEM = 6;
const LINK_TELA = "/envio-de-escalas";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

type Envio = {
  id: string; nome: string; local_id: number; setores: string[] | null; destinatarios: { nome?: string; email: string }[];
  assunto: string; mensagem: string; formato: "imagem" | "planilha" | "ambos"; precisa_aprovacao: boolean;
  aprovador_id: string | null; dia_envio: number; ativo: boolean; criado_por: string | null;
};
type Plantao = PlantaoImagem & { id: number; profissional_crm: string | null; situacao: string | null };
type Anexo = { filename: string; content: string };

/** 1º dia do mês seguinte ao de hoje (AAAA-MM). */
function mesSeguinte(hoje: string): string {
  const a = Number(hoje.slice(0, 4)), m = Number(hoje.slice(5, 7));
  return m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, "0")}`;
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const arquivo = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 60);

/** Os plantões do hospital no mês, só dos setores escolhidos (vazio = todos). Paginado: o PostgREST corta em 1000. */
async function plantoesDoMes(svc: any, e: Envio, mes: string): Promise<{ hospital: string; rows: Plantao[]; sincronizado: string | null }> {
  const rows: Plantao[] = [];
  for (let de = 0; ; de += 1000) {
    const { data, error } = await svc.from("drescala_escala_v")
      .select("id,data,inicio,fim,setor,profissional_nome,profissional_crm,situacao,furo")
      .eq("local_id", e.local_id).gte("data", `${mes}-01`).lte("data", fimDoMes(mes))
      .order("setor").order("data").order("inicio").order("id").range(de, de + 999);
    if (error) throw error;
    rows.push(...((data || []) as Plantao[]));
    if ((data || []).length < 1000) break;
  }
  const filtro = (e.setores || []).filter(Boolean);
  const escolhidos = filtro.length ? rows.filter((r) => filtro.includes(r.setor ?? "Sem setor")) : rows;
  const { data: local } = await svc.from("drescala_locais").select("nome").eq("id", e.local_id).maybeSingle();
  const { data: sinc } = await svc.from("drescala_sincronizacoes").select("concluido_em").eq("status", "ok")
    .order("concluido_em", { ascending: false }).limit(1).maybeSingle();
  return { hospital: local?.nome ?? `Hospital ${e.local_id}`, rows: escolhidos, sincronizado: sinc?.concluido_em ?? null };
}

async function imagens(hospital: string, mes: string, rows: Plantao[], sincronizado: string | null): Promise<Uint8Array[]> {
  const setores = [...new Set(rows.map((r) => r.setor ?? "Sem setor"))];
  const rodape = `Fonte: Dr. Escala · sincronizado em ${sincronizado ? momentoBR(new Date(sincronizado)) : "?"} · Sigma GSS`;
  const out: Uint8Array[] = [];
  for (let i = 0; i < setores.length; i += SETORES_POR_IMAGEM) {
    const grupo = setores.slice(i, i + SETORES_POR_IMAGEM);
    const svg = svgEscala({ hospital, mes, rodape, setores: grupo.map((nome) => ({ nome, plantoes: rows.filter((r) => (r.setor ?? "Sem setor") === nome) })) });
    out.push(await pngDeSvg(svg));
  }
  return out;
}

const SEMANA = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
function planilha(hospital: string, mes: string, rows: Plantao[]): Uint8Array {
  const linhas = rows.map((r) => ({
    Data: diaBR(r.data),
    Dia: SEMANA[new Date(`${r.data}T12:00:00Z`).getUTCDay()],
    Horário: faixaHoras(r.inicio, r.fim),
    Início: hora(r.inicio),
    Fim: hora(r.fim),
    Setor: r.setor ?? "Sem setor",
    Médico: r.furo ? "SEM MÉDICO" : (r.profissional_nome ?? ""),
    CRM: r.furo ? "" : (r.profissional_crm ?? ""),
  }));
  const ws = XLSX.utils.json_to_sheet(linhas);
  ws["!cols"] = [{ wch: 11 }, { wch: 5 }, { wch: 16 }, { wch: 7 }, { wch: 7 }, { wch: 28 }, { wch: 36 }, { wch: 12 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, nomeMes(mes).slice(0, 31));
  wb.Props = { Title: `Escala ${hospital} ${nomeMes(mes)}` };
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
}

/** {hospital}, {mes}, {plantoes}, {furos} no assunto e na mensagem. */
function preencher(t: string, v: Record<string, string>): string {
  return t.replace(/\{(hospital|mes|plantoes|furos)\}/gi, (_, k) => v[k.toLowerCase()] ?? "");
}

async function montar(svc: any, e: Envio, mes: string) {
  const { hospital, rows, sincronizado } = await plantoesDoMes(svc, e, mes);
  const furos = rows.filter((r) => r.furo).length;
  const vars = { hospital, mes: nomeMes(mes), plantoes: String(rows.length), furos: String(furos) };
  const anexos: Anexo[] = [];
  const base = `escala-${arquivo(hospital)}-${mes}`;
  if (rows.length && e.formato !== "planilha") {
    const pngs = await imagens(hospital, mes, rows, sincronizado);
    pngs.forEach((p, i) => anexos.push({ filename: `${base}${pngs.length > 1 ? `-${i + 1}` : ""}.png`, content: base64(p) }));
  }
  if (rows.length && e.formato !== "imagem") anexos.push({ filename: `${base}.xlsx`, content: base64(planilha(hospital, mes, rows)) });
  return { hospital, plantoes: rows.length, furos, vars, anexos };
}

async function mandar(para: string[], assunto: string, mensagem: string, anexos: Anexo[]) {
  if (!RESEND) throw new Error("RESEND_API_KEY não configurada");
  const html = `<!doctype html><html><head><meta charset="UTF-8"></head><body style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a">` +
    `${esc(mensagem).replace(/\r?\n/g, "<br>")}</body></html>`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ from: FROM, to: para, subject: assunto, html, text: mensagem, attachments: anexos, tags: [{ name: "origem", value: "escala_envio" }] }),
  });
  const corpo = await r.text();
  if (!r.ok) throw new Error(`Resend ${r.status}: ${corpo.slice(0, 300)}`);
}

async function carregarEnvio(svc: any, id: string): Promise<Envio> {
  const { data, error } = await svc.from("escala_envios").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("configuração de envio não encontrada");
  return data as Envio;
}

/** Envia a execução. Só segue se conseguir passar o status para "enviando" (trava contra envio duplo). */
async function executar(svc: any, execId: string, aprovadoPor: string | null) {
  const { data: ex, error } = await svc.from("escala_envio_execucoes")
    .update({ status: "enviando", erro: null, ...(aprovadoPor ? { aprovado_por: aprovadoPor, aprovado_em: new Date().toISOString() } : {}) })
    .eq("id", execId).in("status", ["aguardando_aprovacao", "erro"]).select("id, envio_id, mes").maybeSingle();
  if (error) throw error;
  if (!ex) return { ok: false, erro: "Este mês já foi enviado, está sendo enviado ou foi descartado." };
  const mes = String(ex.mes).slice(0, 7);
  try {
    const e = await carregarEnvio(svc, ex.envio_id);
    const para = (e.destinatarios || []).map((d) => String(d.email || "").trim()).filter(Boolean);
    if (!para.length) throw new Error("nenhum destinatário com e-mail");
    const m = await montar(svc, e, mes);
    if (!m.plantoes) throw new Error(`o Dr. Escala ainda não tem plantões de ${nomeMes(mes)} para este hospital`);
    await mandar(para, preencher(e.assunto, m.vars), preencher(e.mensagem, m.vars), m.anexos);
    await svc.from("escala_envio_execucoes").update({
      status: "enviado", enviado_em: new Date().toISOString(), plantoes: m.plantoes, furos: m.furos, destinatarios: para,
    }).eq("id", execId);
    return { ok: true, plantoes: m.plantoes, furos: m.furos, destinatarios: para.length };
  } catch (err) {
    const msg = (err as Error).message;
    await svc.from("escala_envio_execucoes").update({ status: "erro", erro: msg }).eq("id", execId);
    return { ok: false, erro: msg };
  }
}

/** Cria (ou acha) a execução do mês para a configuração. */
async function execucaoDoMes(svc: any, envioId: string, mes: string, status: string) {
  await svc.from("escala_envio_execucoes").upsert({ envio_id: envioId, mes: `${mes}-01`, status }, { onConflict: "envio_id,mes", ignoreDuplicates: true });
  const { data, error } = await svc.from("escala_envio_execucoes").select("id, status").eq("envio_id", envioId).eq("mes", `${mes}-01`).single();
  if (error) throw error;
  return data as { id: string; status: string };
}

async function rodada(svc: any) {
  const hoje = hojeBR();
  const dia = Number(hoje.slice(8, 10));
  const mes = mesSeguinte(hoje);
  const { data, error } = await svc.from("escala_envios").select("*").eq("ativo", true).eq("dia_envio", dia).order("id");
  if (error) throw error;
  const saida: unknown[] = [];
  for (const e of (data || []) as Envio[]) {
    const { data: ja } = await svc.from("escala_envio_execucoes").select("id").eq("envio_id", e.id).eq("mes", `${mes}-01`).maybeSingle();
    if (ja) { saida.push({ envio: e.id, pulado: "já existe execução do mês" }); continue; }
    const ex = await execucaoDoMes(svc, e.id, mes, "aguardando_aprovacao");
    if (e.precisa_aprovacao) {
      // Números no aviso para quem aprova decidir sem abrir: quantos plantões e quantos sem médico.
      let resumo = "";
      try {
        const m = await plantoesDoMes(svc, e, mes);
        const furos = m.rows.filter((r) => r.furo).length;
        resumo = ` ${m.rows.length} plantões, ${furos} sem médico.`;
        await svc.from("escala_envio_execucoes").update({ plantoes: m.rows.length, furos }).eq("id", ex.id);
      } catch { /* o aviso sai mesmo sem os números */ }
      const quem = e.aprovador_id ?? e.criado_por;
      if (quem) {
        await svc.from("system_notifications").insert({
          user_id: quem, tipo: "escala_envio", titulo: `Escala de ${nomeMes(mes)} pronta para enviar`,
          mensagem: `${e.nome}: posso enviar?${resumo}`, link: LINK_TELA, referencia_id: ex.id, lida: false,
        });
      }
      saida.push({ envio: e.id, aguardando: ex.id });
    } else {
      saida.push({ envio: e.id, ...(await executar(svc, ex.id, null)) });
    }
  }
  return { hoje, mes, envios: saida };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const auth = req.headers.get("Authorization") ?? "";
    const svc = createClient(URL_SB, SR, { auth: { persistSession: false } });
    const corpo = await req.json().catch(() => ({}));
    const acao = String(corpo.acao ?? "");

    // Usuário logado ou service role (o JWT do service role deste projeto não é igual ao env, então a prova é ele
    // conseguir ler uma tabela que só o service role lê).
    const anon = createClient(URL_SB, ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: u } = await anon.auth.getUser();
    let userId: string | null = null, email: string | null = null;
    if (u?.user) {
      const { data: pode } = await svc.rpc("pode_gerir_envio_escala", { p_user: u.user.id });
      if (!pode) return json({ erro: "sem permissão para envio de escalas" }, 403);
      userId = u.user.id; email = u.user.email ?? null;
    } else {
      const comoServico = createClient(URL_SB, auth.replace(/^Bearer\s+/i, ""), { auth: { persistSession: false } });
      const { error } = await comoServico.from("integracao_segredos").select("nome").limit(1);
      if (error || !auth) return json({ erro: "não autorizado" }, 401);
    }

    if (acao === "rodada") return json(await rodada(svc));
    if (!userId) return json({ erro: "ação de usuário" }, 400);
    const mes = mesSeguinte(hojeBR());

    // Listas do formulário pela edge: drescala_locais só é legível por admin, diretoria e coordenador de escalas, e
    // quem tem só o módulo de escalas também configura envio.
    if (acao === "opcoes") {
      const [{ data: locais }, { data: setores }, { data: perfis }] = await Promise.all([
        svc.from("drescala_locais").select("id,nome").not("nome", "ilike", "%local teste%").order("nome").order("id"),
        svc.from("drescala_setores").select("local_id,nome").order("nome").order("id").limit(5000),
        svc.from("profiles").select("id,nome_completo,email").eq("status", "ativo").order("nome_completo").order("id"),
      ]);
      const pode = await Promise.all((perfis || []).map((p: { id: string }) => svc.rpc("pode_gerir_envio_escala", { p_user: p.id })));
      return json({
        locais: locais || [],
        setores: setores || [],
        aprovadores: (perfis || []).filter((_: unknown, i: number) => pode[i].data === true),
      });
    }
    if (acao === "previa") {
      // Com execucao_id, o mês é o da execução (aprovar no dia 1º ainda mostra o mês certo).
      let envioId = String(corpo.envio_id ?? ""), mesP = mes;
      if (corpo.execucao_id) {
        const { data: ex } = await svc.from("escala_envio_execucoes").select("envio_id, mes").eq("id", String(corpo.execucao_id)).maybeSingle();
        if (!ex) return json({ erro: "execução não encontrada" }, 404);
        envioId = ex.envio_id; mesP = String(ex.mes).slice(0, 7);
      }
      const e = await carregarEnvio(svc, envioId);
      const m = await plantoesDoMes(svc, e, mesP);
      const furos = m.rows.filter((r) => r.furo).length;
      const setores = [...new Set(m.rows.map((r) => r.setor ?? "Sem setor"))];
      let imgs: string[] = [];
      if (m.rows.length && e.formato !== "planilha") imgs = (await imagens(m.hospital, mesP, m.rows, m.sincronizado)).map(base64);
      return json({ mes: mesP, mes_nome: nomeMes(mesP), hospital: m.hospital, plantoes: m.rows.length, furos, setores, imagens: imgs });
    }
    if (acao === "teste") {
      if (!email) return json({ erro: "seu usuário não tem e-mail" }, 400);
      const e = await carregarEnvio(svc, String(corpo.envio_id));
      const m = await montar(svc, e, mes);
      if (!m.plantoes) return json({ erro: `O Dr. Escala ainda não tem plantões de ${nomeMes(mes)} para este hospital.` }, 400);
      await mandar([email], `[Teste] ${preencher(e.assunto, m.vars)}`, preencher(e.mensagem, m.vars), m.anexos);
      return json({ ok: true, email, plantoes: m.plantoes, furos: m.furos });
    }
    if (acao === "enviar") {
      let execId = corpo.execucao_id ? String(corpo.execucao_id) : null;
      if (!execId) {
        const e = await carregarEnvio(svc, String(corpo.envio_id));
        execId = (await execucaoDoMes(svc, e.id, mes, "aguardando_aprovacao")).id;
      }
      return json(await executar(svc, execId, userId));
    }
    if (acao === "descartar") {
      const { data, error } = await svc.from("escala_envio_execucoes").update({ status: "descartado", aprovado_por: userId, aprovado_em: new Date().toISOString() })
        .eq("id", String(corpo.execucao_id)).in("status", ["aguardando_aprovacao", "erro"]).select("id").maybeSingle();
      if (error) throw error;
      return json(data ? { ok: true } : { ok: false, erro: "Este mês já foi enviado ou descartado." });
    }
    return json({ erro: `ação desconhecida: ${acao}` }, 400);
  } catch (e) {
    console.error("escala-envio", e);
    return json({ erro: (e as Error).message }, 500);
  }
});

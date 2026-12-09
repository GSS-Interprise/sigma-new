// Domínio "escalas" do protocolo do agente: plantões do Dr. Escala sincronizados pelo robô da VPS
// (docs/arquitetura/claude-socios-gss.md §3a-3c). Regras puras em ../../escalas.ts (testadas em escalas_test.ts).
// Os nomes e o texto das 4 ferramentas são os mesmos de antes do protocolo (T1): o Claude do Heron não percebe a troca.
import type { Ctx, Dominio, Fonte, Resultado } from "../tipos.ts";
import {
  acharHospitais, agrupar, calendario, diaBR, diasEntre, filtroProfissional, furosPorHospital, MAX_DIAS_CALENDARIO, hojeBR, lerData, lerMomento, linhaPlantao, type Local, momentoBR,
  periodoValido, type Plantao, resolverBusca, resumoPorHospital, somaDias,
} from "../../escalas.ts";
import { ErroFerramenta } from "../tipos.ts";
import { fimDoMes, lerMes, nomeMes, pngDeSvg, svgEscala } from "../escala_imagem.ts";
import { semAcento } from "../tempo.ts";

const COLS = "id,data,inicio,fim,local_id,hospital,setor,profissional_nome,profissional_crm,situacao,tipo,furo";
const LIMITE_LINHAS = 400;
// Toda consulta termina em .order("id"): sem desempate, dois plantões no mesmo horário saíam em ordem diferente a cada
// sincronização, e o mesmo fato virava outro texto e outro hash (achado na T2, 14/11).
const FONTE = "Dr. Escala";

async function frescor(ctx: Ctx): Promise<Fonte> {
  const { data } = await ctx.svc.from("drescala_sincronizacoes").select("concluido_em")
    .eq("status", "ok").order("concluido_em", { ascending: false }).limit(1).maybeSingle();
  return { nome: FONTE, atualizado_em: data?.concluido_em ?? null };
}

// ---- leitura na hora da pergunta (08/12/2026) --------------------------------------------------------------------
// O cron lê os 111 hospitais (~10 min) e o Claude respondia com a leitura de até 6 h antes: a Ramone perguntou às
// 16:19 de 07/12 e recebeu a leitura das 12:10, com furos que já tinham sido preenchidos. Pergunta sobre hospital
// específico pede ao robô da VPS só aqueles hospitais (rotina_pedidos; ~7 s + até 10 s de fila) e espera.
// Pergunta sobre todos os hospitais continua com a leitura geral (cron a cada 2 h no horário comercial).
const FRESCO_MS = 15 * 60_000;
const ESPERA_MS = 30_000;
const MAX_LOCAIS_NA_HORA = 5;
const MAX_DIAS_ROBO = 62; // teto do drescala.sincronizar

type Sinc = { local_ids: number[] | null; periodo_inicio: string; periodo_fim: string; concluido_em: string };

/** Última leitura ok que cobre esses hospitais (leitura geral ou só deles) e, se dado, o período inteiro. */
async function frescorDe(ctx: Ctx, ids: number[], ini?: string, fim?: string): Promise<Fonte> {
  const { data } = await ctx.svc.from("drescala_sincronizacoes").select("local_ids,periodo_inicio,periodo_fim,concluido_em")
    .eq("status", "ok").order("concluido_em", { ascending: false }).order("id").limit(40);
  const ok = ((data || []) as Sinc[]).find((s) =>
    (!s.local_ids || ids.every((id) => s.local_ids!.includes(id))) &&
    (!ini || !fim || (s.periodo_inicio <= ini && s.periodo_fim >= fim)));
  return { nome: FONTE, atualizado_em: ok?.concluido_em ?? null };
}

/**
 * Garante leitura de no máximo 15 min para os hospitais perguntados. Fora do caso (bateria, todos os hospitais,
 * período só no passado) devolve a fonte de sempre. Se o robô não terminar em 30 s (ex.: leitura geral rodando),
 * responde com a última leitura: o rodapé mostra a hora dela.
 */
async function lerNaHora(ctx: Ctx, ids: number[] | null, ini: string, fim: string): Promise<Fonte> {
  const hoje = hojeBR(ctx.agora);
  // A bateria compara 3 chamadas iguais; pedir leitura no meio mudaria o dado entre elas.
  if (ctx.bateria || !ids || !ids.length || ids.length > MAX_LOCAIS_NA_HORA || fim < somaDias(hoje, -1)) {
    return ids && ids.length <= MAX_LOCAIS_NA_HORA ? await frescorDe(ctx, ids, ini, fim) : await frescor(ctx);
  }
  const iniR = ini < somaDias(hoje, -1) ? somaDias(hoje, -1) : ini;
  let fimR = fim;
  if (diasEntre(iniR, fimR).length > MAX_DIAS_ROBO) fimR = somaDias(iniR, MAX_DIAS_ROBO - 1);
  const antes = await frescorDe(ctx, ids, iniR, fimR);
  if (antes.atualizado_em && ctx.agora.getTime() - new Date(antes.atualizado_em).getTime() < FRESCO_MS) return antes;

  // Pedido igual já na fila (outro sócio perguntou o mesmo agora): espera esse em vez de pedir de novo.
  const { data: fila } = await ctx.svc.from("rotina_pedidos").select("id,payload").eq("tipo", "drescala_escalas")
    .in("status", ["pendente", "executando"]).order("criado_em").order("id").limit(10);
  const igual = (fila || []).find((p: { payload: Record<string, unknown> }) => {
    const l = (p.payload?.local_ids as number[] | undefined) ?? null;
    return l && ids.every((id) => l.includes(id)) && String(p.payload?.inicio ?? "") <= iniR;
  });
  let pedidoId: string | undefined = igual?.id;
  if (!pedidoId) {
    const { data: novo } = await ctx.svc.from("rotina_pedidos").insert({
      tipo: "drescala_escalas",
      payload: { inicio: iniR, dias: diasEntre(iniR, fimR).length, local_ids: [...ids].sort((a, b) => a - b) },
      pedido_por: ctx.userId,
    }).select("id").single();
    pedidoId = novo?.id;
  }
  if (!pedidoId) return antes;
  const limite = Date.now() + ESPERA_MS;
  while (Date.now() < limite) {
    await new Promise((r) => setTimeout(r, 1500));
    const { data: p } = await ctx.svc.from("rotina_pedidos").select("status").eq("id", pedidoId).maybeSingle();
    if (p?.status === "feito" || p?.status === "erro") break;
  }
  const depois = await frescorDe(ctx, ids, iniR, fimR);
  // Período que nenhuma leitura cobriu inteiro (robô fora): fica a hora da última leitura geral, não "nunca".
  return depois.atualizado_em ? depois : await frescor(ctx);
}

async function locais(ctx: Ctx): Promise<Local[]> {
  const { data, error } = await ctx.svc.from("drescala_locais").select("id,nome,cidade")
    .not("nome", "ilike", "%local teste%").order("nome");
  if (error) throw error;
  return data || [];
}

async function resolverHospital(ctx: Ctx, busca: unknown): Promise<{ ids: number[] | null; aviso?: string }> {
  if (!String(busca ?? "").trim()) return { ids: null };
  return resolverBusca(await locais(ctx), busca);
}

/** Nome não achado ou ambíguo: o fato é "não sei qual", e o guia manda o Claude perguntar ao usuário. */
const aviso = (texto: string, fonte: Fonte): Resultado => ({ resumo: texto, dados: { aviso: texto }, fonte });

/** Dado essencial de cada plantão para o hash (o texto é derivado dele). */
const fato = (rows: Plantao[]) => rows.map((r) => [r.id, r.data, r.inicio, r.fim, r.local_id, r.setor, r.profissional_crm ?? r.profissional_nome, r.furo]);

const cortado = (n: number, dica: string) => (n >= LIMITE_LINHAS ? { mostrados: LIMITE_LINHAS, dica } : undefined);

// O texto do corte vinha dentro do corpo antes do protocolo; agora é o `cortado` do Resultado (mesma frase).

async function escalasHospitais(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  // Período opcional (02/12, Ramone perguntou "quantos plantões hoje" e só havia os 7 dias fixos). Sem período, os
  // próximos 7 dias como antes: o texto e o hash da pergunta sem argumento não mudam.
  const hoje = hojeBR(ctx.agora);
  const ini = lerData(a.data_inicio, hoje, hoje);
  const fim = a.data_inicio ? lerData(a.data_fim, ini, hoje) : lerData(a.data_fim, somaDias(hoje, 6), hoje);
  if (!periodoValido(ini, fim, 31)) throw new ErroFerramenta("período inválido (data_fim antes do início ou mais de 31 dias)");
  const fonte = await frescor(ctx);
  let ls = await locais(ctx);
  if (a.busca) {
    const ids = new Set(acharHospitais(ls, String(a.busca)).map((l) => l.id));
    ls = ls.filter((l) => ids.has(l.id));
  }
  // Paginado: o PostgREST devolve no máximo 1000 linhas por chamada, e 31 dias passam disso.
  const cont = new Map<number, { t: number; f: number }>();
  for (let de = 0; ; de += 1000) {
    const { data, error } = await ctx.svc.from("drescala_plantoes").select("id,local_id,furo")
      .gte("data", ini).lte("data", fim).order("id").range(de, de + 999);
    if (error) throw error;
    for (const r of data || []) {
      const c = cont.get(r.local_id) || { t: 0, f: 0 };
      c.t++; if (r.furo) c.f++;
      cont.set(r.local_id, c);
    }
    if ((data || []).length < 1000) break;
  }
  const itens = ls.map((l) => ({ l, c: cont.get(l.id) || { t: 0, f: 0 } }))
    .filter((x) => a.busca || x.c.t > 0)
    .sort((x, y) => y.c.f - x.c.f || y.c.t - x.c.t);
  if (!itens.length) return { resumo: "Nenhum hospital encontrado.", dados: [], totais: { hospitais: 0 }, fonte };
  const linhas = itens.map((x) => `- ${x.l.nome}${x.l.cidade ? ` (${x.l.cidade})` : ""}: ${x.c.t} plantões, ${x.c.f} descobertos`);
  const plantoes = itens.reduce((s, x) => s + x.c.t, 0), descobertos = itens.reduce((s, x) => s + x.c.f, 0);
  const periodo = ini === fim ? `em ${diaBR(ini)}` : `de ${diaBR(ini)} a ${diaBR(fim)}`;
  return {
    resumo: a.data_inicio || a.data_fim
      ? `**${plantoes} plantões ${periodo}** em ${itens.length} hospitais; ${descobertos} descobertos. Por hospital:`
      : `Hospitais com plantão de ${diaBR(ini)} a ${diaBR(fim)}:`,
    corpo: "\n" + linhas.join("\n"),
    dados: a.data_inicio || a.data_fim
      ? { de: ini, ate: fim, hospitais: itens.map((x) => [x.l.id, x.c.t, x.c.f]) }
      : { de: ini, hospitais: itens.map((x) => [x.l.id, x.c.t, x.c.f]) },
    totais: { hospitais: itens.length, plantoes, descobertos },
    fonte,
  };
}

async function escalasDoHospital(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const hoje = hojeBR(ctx.agora);
  const ini = lerData(a.data_inicio, undefined, hoje);
  const fim = lerData(a.data_fim, ini, hoje);
  if (!periodoValido(ini, fim, 31)) throw new ErroFerramenta("período inválido (data_fim antes do início ou mais de 31 dias)");
  const h = await resolverHospital(ctx, a.hospital);
  if (!h.ids) throw new ErroFerramenta("informe o hospital");
  if (h.aviso) return aviso(h.aviso, await frescor(ctx));
  const fonte = await lerNaHora(ctx, h.ids, ini, fim);
  const { data, error } = await ctx.svc.from("drescala_escala_v").select(COLS).in("local_id", h.ids)
    .gte("data", ini).lte("data", fim).order("data").order("hospital").order("inicio").order("setor").order("id").limit(LIMITE_LINHAS);
  if (error) throw error;
  const rows = (data || []) as Plantao[];
  if (!rows.length) {
    return { resumo: `Nenhum plantão no Dr. Escala para esse hospital entre ${diaBR(ini)} e ${diaBR(fim)}.`, dados: { ini, fim, locais: h.ids, plantoes: [] }, totais: { plantoes: 0, descobertos: 0 }, fonte };
  }
  const furos = rows.filter((r) => r.furo).length;
  const nomes = [...new Set(rows.map((r) => r.hospital))].join("; ");
  return {
    resumo: `**${nomes}** — ${ini === fim ? diaBR(ini) : `${diaBR(ini)} a ${diaBR(fim)}`}: ${rows.length} plantões, ${furos} descobertos.`,
    // Até 7 dias sai em calendário (setor × dia), como a Ramone pediu; período maior continua em lista por dia.
    corpo: diasEntre(ini, fim).length <= MAX_DIAS_CALENDARIO && rows.length < LIMITE_LINHAS
      ? calendario(rows, diasEntre(ini, fim))
      : agrupar(rows, h.ids.length > 1),
    dados: { ini, fim, locais: h.ids, plantoes: fato(rows) },
    totais: { plantoes: rows.length, descobertos: furos },
    cortado: cortado(rows.length, "peça um período menor."),
    fonte,
  };
}

async function plantoesDescobertos(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const hoje = hojeBR(ctx.agora);
  const ini = lerData(a.data_inicio, hoje, hoje);
  const fim = lerData(a.data_fim, somaDias(ini, 7), hoje);
  if (!periodoValido(ini, fim, 62)) throw new ErroFerramenta("período inválido (máx. 62 dias)");
  const h = await resolverHospital(ctx, a.hospital);
  if (h.aviso) return aviso(h.aviso, await frescor(ctx));
  const fonte = await lerNaHora(ctx, h.ids, ini, fim);
  let q = ctx.svc.from("drescala_escala_v").select(COLS).eq("furo", true).gte("data", ini).lte("data", fim);
  if (h.ids) q = q.in("local_id", h.ids);
  const { data, error } = await q.order("data").order("hospital").order("inicio").order("setor").order("id").limit(LIMITE_LINHAS);
  if (error) throw error;
  const rows = (data || []) as Plantao[];
  if (!rows.length) return { resumo: `Nenhum plantão descoberto entre ${diaBR(ini)} e ${diaBR(fim)}.`, dados: { ini, fim, locais: h.ids, plantoes: [] }, totais: { descobertos: 0 }, fonte };
  return {
    resumo: `**${rows.length} plantões descobertos** de ${diaBR(ini)} a ${diaBR(fim)}. Por hospital: ${resumoPorHospital(rows)}.`,
    corpo: furosPorHospital(rows),
    dados: { ini, fim, locais: h.ids, plantoes: fato(rows) },
    totais: { descobertos: rows.length },
    cortado: cortado(rows.length, "peça um período menor."),
    fonte,
  };
}

async function quemEstaEscalado(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const h = await resolverHospital(ctx, a.hospital);
  if (h.aviso) return aviso(h.aviso, await frescor(ctx));
  const hoje = hojeBR(ctx.agora);
  if (a.profissional) {
    const p = String(a.profissional).trim();
    const ini = lerData(a.data_inicio, hoje, hoje);
    const fim = lerData(a.data_fim, somaDias(ini, 30), hoje);
    const fonte = await lerNaHora(ctx, h.ids, ini, fim);
    let q = ctx.svc.from("drescala_escala_v").select(COLS).gte("data", ini).lte("data", fim);
    const f = filtroProfissional(p);
    q = q.ilike(f.coluna, f.padrao);
    if (h.ids) q = q.in("local_id", h.ids);
    const { data, error } = await q.order("data").order("inicio").order("hospital").order("setor").order("id").limit(LIMITE_LINHAS);
    if (error) throw error;
    const rows = (data || []) as Plantao[];
    if (!rows.length) return { resumo: `Nenhum plantão de "${p}" entre ${diaBR(ini)} e ${diaBR(fim)}.`, dados: { p, ini, fim, plantoes: [] }, totais: { plantoes: 0 }, fonte };
    const nomes = [...new Set(rows.map((r) => r.profissional_nome))];
    return {
      resumo: `**${nomes.join("; ")}** — ${rows.length} plantões de ${diaBR(ini)} a ${diaBR(fim)}:`,
      corpo: agrupar(rows, true),
      dados: { p, ini, fim, plantoes: fato(rows) },
      totais: { plantoes: rows.length, profissionais: nomes.length },
      cortado: cortado(rows.length, "peça um período menor."),
      fonte,
    };
  }
  const quando = lerMomento(a.quando, ctx.agora);
  const iso = quando.toISOString();
  const diaQ = hojeBR(quando);
  const fonte = await lerNaHora(ctx, h.ids, somaDias(diaQ, -1), diaQ);
  // Plantão que começou até 1 dia antes e ainda não acabou.
  let q = ctx.svc.from("drescala_escala_v").select(COLS).gte("data", somaDias(diaQ, -1)).lte("data", diaQ)
    .lte("inicio", iso).gt("fim", iso);
  if (h.ids) q = q.in("local_id", h.ids);
  const { data, error } = await q.order("hospital").order("setor").order("inicio").order("id").limit(LIMITE_LINHAS);
  if (error) throw error;
  const rows = (data || []) as Plantao[];
  const momento = momentoBR(quando);
  if (!rows.length) {
    return { resumo: `Ninguém de plantão em ${momento}${h.ids ? " nesse hospital" : ""} segundo o Dr. Escala.`, dados: { iso, locais: h.ids, plantoes: [] }, totais: { medicos: 0, descobertos: 0 }, fonte };
  }
  const furos = rows.filter((r) => r.furo).length;
  let atual = "";
  const out: string[] = [];
  for (const r of rows) {
    if (r.hospital !== atual) { atual = r.hospital ?? ""; out.push(`\n### ${atual}`); }
    out.push(linhaPlantao(r));
  }
  return {
    resumo: `De plantão em ${momento}: ${rows.length - furos} médicos${furos ? `, ${furos} plantões descobertos` : ""}.`,
    corpo: out.join("\n"),
    dados: { iso, locais: h.ids, plantoes: fato(rows) },
    totais: { medicos: rows.length - furos, descobertos: furos },
    cortado: cortado(rows.length, "filtre por hospital."),
    fonte,
  };
}

// ---- imagem da escala (Heron, 03/12/2026: "o Claude gerar a foto da escala") --------------------------------

const BUCKET = "agente-imagens";
const MAX_SETORES_IMAGEM = 6;

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function escalasImagem(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const hoje = hojeBR(ctx.agora);
  let mes: string;
  try { mes = lerMes(a.mes, hoje); } catch (e) { throw new ErroFerramenta((e as Error).message); }
  const ini = `${mes}-01`, fim = fimDoMes(mes);
  let fonte = await frescor(ctx);
  const h = await resolverHospital(ctx, a.hospital);
  if (!h.ids) throw new ErroFerramenta("informe o hospital");
  if (h.aviso) return aviso(h.aviso, fonte);
  // "marieta" casa com o hospital e com "MARIETA - ELETIVOS": com o setor dito, fica o único que tem esse setor no mês.
  if (h.ids.length > 1 && String(a.setor ?? "").trim()) {
    const { data, error } = await ctx.svc.from("drescala_escala_v").select("local_id,setor").in("local_id", h.ids)
      .gte("data", ini).lte("data", fim).order("id").limit(5000);
    if (error) throw error;
    const q = semAcento(String(a.setor));
    const com = [...new Set((data || []).filter((r: { setor: string | null }) => semAcento(r.setor ?? "").includes(q)).map((r: { local_id: number }) => r.local_id))];
    if (com.length === 1) h.ids = com as number[];
  }
  if (h.ids.length > 1) {
    const nomes = (await locais(ctx)).filter((l) => h.ids!.includes(l.id)).map((l) => l.nome);
    return aviso(`"${a.hospital}" casa com ${nomes.length} hospitais; a imagem é de um só. Qual? ${nomes.join("; ")}`, fonte);
  }
  // O Heron manda a imagem para a equipe: ela sai da leitura de agora, não da das 6 h.
  fonte = await lerNaHora(ctx, h.ids, ini, fim);
  // Paginado: um hospital grande passa de 1000 plantões no mês (o PostgREST corta em 1000).
  const rows: Plantao[] = [];
  for (let de = 0; ; de += 1000) {
    const { data, error } = await ctx.svc.from("drescala_escala_v").select(COLS).eq("local_id", h.ids[0])
      .gte("data", ini).lte("data", fim).order("setor").order("data").order("inicio").order("id").range(de, de + 999);
    if (error) throw error;
    rows.push(...((data || []) as Plantao[]));
    if ((data || []).length < 1000) break;
  }
  const hospital = rows[0]?.hospital ?? (await locais(ctx)).find((l) => l.id === h.ids![0])?.nome ?? "Hospital";
  if (!rows.length) {
    return { resumo: `Nenhum plantão no Dr. Escala para ${hospital} em ${nomeMes(mes)}: não há escala para desenhar.`, dados: { local: h.ids[0], mes, plantoes: [] }, totais: { plantoes: 0 }, fonte };
  }
  const todos = [...new Set(rows.map((r) => r.setor ?? "Sem setor"))];
  let setores = todos;
  if (String(a.setor ?? "").trim()) {
    const q = semAcento(String(a.setor));
    setores = todos.filter((s) => semAcento(s).includes(q));
    if (!setores.length) return aviso(`Nenhum setor de ${hospital} em ${nomeMes(mes)} casa com "${a.setor}". Setores: ${todos.join("; ")}`, fonte);
  }
  if (setores.length > MAX_SETORES_IMAGEM) {
    return aviso(`${hospital} tem ${setores.length} setores em ${nomeMes(mes)}; a imagem leva até ${MAX_SETORES_IMAGEM}. Qual setor? ${setores.join("; ")}`, fonte);
  }
  const escolhidos = rows.filter((r) => setores.includes(r.setor ?? "Sem setor"));
  const furos = escolhidos.filter((r) => r.furo).length;
  const svg = svgEscala({
    hospital, mes,
    setores: setores.map((nome) => ({ nome, plantoes: escolhidos.filter((r) => (r.setor ?? "Sem setor") === nome) })),
    rodape: `Fonte: Dr. Escala · sincronizado em ${fonte.atualizado_em ? momentoBR(new Date(fonte.atualizado_em)) : "?"} · Sigma GSS`,
  });
  const png = await pngDeSvg(svg);
  // Link para baixar e mandar no WhatsApp: o bloco de imagem do MCP o Claude vê, mas nem todo app deixa salvar.
  const caminho = `escalas/${mes}/${h.ids[0]}-${crypto.randomUUID()}.png`;
  let link = "";
  const up = await ctx.svc.storage.from(BUCKET).upload(caminho, png, { contentType: "image/png" });
  if (!up.error) {
    const { data: assinado } = await ctx.svc.storage.from(BUCKET).createSignedUrl(caminho, 7 * 24 * 3600);
    link = assinado?.signedUrl ?? "";
  }
  return {
    resumo: `**Imagem da escala** — ${hospital}${setores.length < todos.length ? ` · ${setores.join(", ")}` : ""}, ${nomeMes(mes)}: ${escolhidos.length} plantões, ${furos} sem médico.`,
    corpo: link ? `\n\n[Baixar a imagem (PNG)](${link}) — o link vale 7 dias.` : "\n\n(A imagem vai junto nesta resposta; o link de download não pôde ser gerado agora.)",
    dados: { local: h.ids[0], mes, setores, plantoes: fato(escolhidos) },
    totais: { plantoes: escolhidos.length, descobertos: furos, setores: setores.length },
    fonte,
    imagem: { base64: base64(png), mime: "image/png" },
  };
}

// ---- quem do corpo clínico já trabalhou num hospital (09/12/2026) ------------------------------------------------
// Pedido do Raul: "quem do corpo clínico já trabalhou no hospital X?". O casamento médico ↔ plantão é o mesmo do
// histórico da ficha (RPC medicos_do_hospital = inverso de medico_historico_gss): nome sem homônimo no cadastro ou
// apelido do Dr. Escala. Junta as escalas antigas (até abr/2026) e o Dr. Escala (desde nov/2026); mai-out/2026 não
// está em nenhuma das duas fontes.
const MAX_MEDICOS_LISTA = 60;
type LinhaHosp = { medico_id: string; nome: string; hospital: string; plantoes: number; horas: number; primeiro: string; ultimo: string };
const dataBR = (iso: string) => iso.split("-").reverse().join("/");

async function medicosDoHospital(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const busca = String(a.hospital ?? "").trim();
  if (semAcento(busca).length < 3) throw new ErroFerramenta("informe ao menos 3 letras do nome do hospital");
  const fonte = await frescor(ctx);
  const [{ data, error }, cnesR] = await Promise.all([
    ctx.svc.rpc("medicos_do_hospital", { p_hospital: busca, p_limite: 500 }),
    ctx.svc.rpc("medicos_vinculo_cnes", { p_hospital: busca, p_limite: 500 }),
  ]);
  if (error) throw error;
  if (cnesR.error) throw cnesR.error;
  const ls = (data || []) as LinhaHosp[];
  // Vínculo no CNES (09/12/2026): onde o médico trabalha em qualquer lugar, não só pela GSS. Fica separado do plantão
  // (não soma nos totais de plantão): vínculo no CNES não diz quando nem quantos plantões. A busca do CNES tolera a
  // grafia sem "h" ("Bahia Sul Mulher" = "BAIA SUL MULHER" no CNES).
  const cnesLs = (cnesR.data || []) as Array<{ medico_id: string; nome: string; estabelecimento: string; municipio: string; uf: string }>;
  const cnesPorMedico = new Map<string, { nome: string; est: string[] }>();
  for (const c of cnesLs) {
    const m = cnesPorMedico.get(c.medico_id) || { nome: c.nome, est: [] };
    m.est.push(`${c.estabelecimento} (${c.municipio}/${c.uf})`);
    cnesPorMedico.set(c.medico_id, m);
  }
  const cnes = [...cnesPorMedico.entries()].sort((x, y) => x[1].nome.localeCompare(y[1].nome, "pt-BR") || x[0].localeCompare(y[0]));
  const estabCnes = [...new Set(cnesLs.map((c) => `${c.estabelecimento} (${c.municipio}/${c.uf})`))].sort();
  const blocoCnes = cnes.length
    ? `\n\nNo CNES, ${cnes.length} ${cnes.length === 1 ? "médico do corpo clínico tem" : "médicos do corpo clínico têm"} vínculo com ${estabCnes.join(", ")} (trabalham lá, não necessariamente pela GSS; última consulta do CNES de cada médico):\n` +
      cnes.slice(0, MAX_MEDICOS_LISTA).map(([, m]) => `- ${m.nome}${estabCnes.length > 1 ? ` (${[...new Set(m.est)].join("; ")})` : ""}`).join("\n") +
      (cnes.length > MAX_MEDICOS_LISTA ? `\n- e mais ${cnes.length - MAX_MEDICOS_LISTA} médicos` : "")
    : "";
  const dadosCnes = { estabelecimentos: estabCnes, medicos: cnes.map(([id]) => id) };
  const hospitais = [...new Set(ls.map((l) => l.hospital))].sort();
  // Um médico pode ter trabalhado em mais de um hospital que casa com a busca ("gaspar" = hospital e policlínica).
  const porMedico = new Map<string, { nome: string; plantoes: number; primeiro: string; ultimo: string; hosp: string[] }>();
  for (const l of ls) {
    const m = porMedico.get(l.medico_id) || { nome: l.nome, plantoes: 0, primeiro: l.primeiro, ultimo: l.ultimo, hosp: [] };
    m.plantoes += Number(l.plantoes);
    if (l.primeiro < m.primeiro) m.primeiro = l.primeiro;
    if (l.ultimo > m.ultimo) m.ultimo = l.ultimo;
    m.hosp.push(l.hospital);
    porMedico.set(l.medico_id, m);
  }
  const medicos = [...porMedico.entries()]
    .sort((x, y) => (y[1].ultimo.localeCompare(x[1].ultimo)) || (y[1].plantoes - x[1].plantoes) || x[0].localeCompare(y[0]));
  const totais = { medicos: medicos.length, plantoes: medicos.reduce((s, [, m]) => s + m.plantoes, 0), hospitais: hospitais.length, medicos_cnes: cnes.length };
  if (!medicos.length) {
    const texto = `Nenhum médico do corpo clínico tem plantão pela GSS num hospital que case com "${busca}" (escalas no Sigma: até abr/2026 e desde nov/2026).`;
    return { resumo: texto, corpo: blocoCnes || "\nNo CNES também não há vínculo de médico do corpo clínico com esse nome.", dados: { busca, medicos: [], cnes: dadosCnes }, totais, fonte };
  }
  const linhas = medicos.slice(0, MAX_MEDICOS_LISTA).map(([, m]) =>
    `- ${m.nome}: ${m.plantoes} ${m.plantoes === 1 ? "plantão" : "plantões"}, de ${dataBR(m.primeiro)} a ${dataBR(m.ultimo)}${hospitais.length > 1 ? ` (${[...new Set(m.hosp)].join("; ")})` : ""}`);
  const resto = medicos.length > MAX_MEDICOS_LISTA ? `\n- e mais ${medicos.length - MAX_MEDICOS_LISTA} médicos` : "";
  return {
    resumo: `${totais.medicos} ${totais.medicos === 1 ? "médico do corpo clínico já trabalhou" : "médicos do corpo clínico já trabalharam"} em ${hospitais.join(", ")}: ${totais.plantoes} plantões ao todo, do mais recente ao mais antigo.`,
    corpo: "\n" + linhas.join("\n") + resto + blocoCnes,
    dados: { busca, hospitais, medicos: medicos.map(([id, m]) => [id, m.plantoes, m.primeiro, m.ultimo]), cnes: dadosCnes },
    totais,
    fonte,
  };
}

export const escalas: Dominio = {
  id: "escalas",
  titulo: "Escalas e plantões (Dr. Escala)",
  versao: "1.6.0",
  status: "ativo",
  resumo: "plantões dos hospitais que a GSS escala, plantões descobertos (furos), quem está de plantão e a agenda de um médico.",
  frescor,
  guia: {
    proposito: "Responde sobre as escalas de plantão dos hospitais que a GSS atende, com o dado do Dr. Escala (o software de escalas da GSS), copiado para o Sigma pelo robô: todos os hospitais a cada 2 h no horário comercial (6h às 20h) e, quando a pergunta é sobre um hospital específico (até 5), o hospital é relido na hora (leitura de no máximo 15 min).",
    glossario: [
      { termo: "Plantão", definicao: "um turno de um setor de um hospital num dia, com início e fim, que pode ter um médico escalado ou não." },
      { termo: "Plantão descoberto (furo)", definicao: "plantão sem médico alocado no Dr. Escala (\"Sem Profissional Alocado\"). É o que a operação precisa preencher." },
      { termo: "Hospital", definicao: "um \"local\" do Dr. Escala. Os locais de teste do Dr. Escala nunca aparecem." },
      { termo: "De plantão agora", definicao: "plantão que já começou e ainda não terminou no momento perguntado, em hora de Brasília." },
      { termo: "Hoje, amanhã, esta semana", definicao: "contados em hora de Brasília pelo servidor. \"Próximos 7 dias\" inclui hoje." },
    ],
    rotas: [
      { pergunta: "Quais hospitais a GSS escala / qual o nome certo de um hospital", ferramenta: "escalas_hospitais", observacao: "mostra plantões e furos dos próximos 7 dias" },
      { pergunta: "Quantos plantões há hoje / amanhã / num dia ou período, somando todos os hospitais", ferramenta: "escalas_hospitais", observacao: "data_inicio e data_fim (até 31 dias); o total vem no resumo" },
      { pergunta: "Como está a escala do hospital X num dia ou período", ferramenta: "escalas_do_hospital", observacao: "até 31 dias" },
      { pergunta: "Quais plantões estão descobertos", ferramenta: "plantoes_descobertos", observacao: "padrão de hoje a 7 dias; até 62 dias" },
      { pergunta: "Quem está de plantão agora / num horário", ferramenta: "quem_esta_escalado", observacao: "sem 'profissional'" },
      { pergunta: "Quais plantões o médico X tem", ferramenta: "quem_esta_escalado", observacao: "com 'profissional' (nome ou CRM)" },
      { pergunta: "Quem do corpo clínico já trabalhou / fez plantão no hospital X", ferramenta: "escalas_medicos_do_hospital", observacao: "plantões pela GSS (escalas até abr/2026 e Dr. Escala desde nov/2026) e, à parte, vínculo no CNES (onde o médico trabalha em qualquer lugar)" },
      { pergunta: "Imagem / foto / print da escala do hospital X no mês Y (para mandar no WhatsApp)", ferramenta: "escalas_imagem", observacao: "um hospital por vez; setor opcional; até 6 setores numa imagem" },
    ],
    regras: [
      "Hospital pode ser pedido por sigla ou parte do nome (\"hro\", \"gaspar\", \"cepon\"). Se a ferramenta disser que casa com vários, pergunte qual.",
      "Diga sempre a hora da última sincronização quando falar da situação atual: o Dr. Escala pode ter mudado depois dela.",
      "Pergunta sobre a situação de um hospital: passe o hospital na ferramenta (não filtre a lista geral), porque assim ele é relido no Dr. Escala na hora. A lista de todos os hospitais usa a última leitura geral (até 2 h).",
      "Totais (plantões, descobertos, médicos) já vêm contados no resumo: repita-os, não reconte a lista.",
      "Todo plantão descoberto (furo) que você citar vai com dia, horário, hospital e setor, copiados da linha da ferramenta. Nunca diga só \"1 furo no hospital X\": a operação precisa saber quando e onde para cobrir.",
      "Escala de um hospital em até 7 dias: mostre a tabela em formato de calendário que vem na resposta (setores nas linhas, dias nas colunas), sem trocar por lista. Mês inteiro: ofereça a imagem (escalas_imagem).",
      "Pediram a escala em imagem: chame escalas_imagem e entregue o link de download que vem na resposta (é o arquivo para mandar no WhatsApp). Não redesenhe a escala em texto nem em artefato.",
    ],
    limites: [
      "Não tem valor de plantão nem pagamento ao médico (isso é do financeiro).",
      "Não tem troca de plantão, confirmação de presença nem histórico de quem saiu da escala.",
      "Não tem conversa com os médicos escalistas (fase 2 do Claude dos sócios).",
    ],
  },
  ferramentas: [
    {
      nome: "escalas_hospitais",
      titulo: "Hospitais com escala no Dr. Escala",
      descricao: "Lista os hospitais/unidades que a GSS escala pelo Dr. Escala, com quantos plantões e quantos plantões descobertos (furos) há no período (padrão: próximos 7 dias). Use para descobrir o nome certo de um hospital ou para o total de plantões de hoje, de um dia ou de um período.",
      inputSchema: {
        type: "object",
        properties: {
          busca: { type: "string", description: "Parte do nome ou da cidade (opcional)" },
          data_inicio: { type: "string", description: "AAAA-MM-DD, DD/MM/AAAA, 'hoje' ou 'amanhã' (opcional; padrão: hoje)" },
          data_fim: { type: "string", description: "Último dia (opcional; com data_inicio, padrão = data_inicio; sem período, 7 dias; máx. 31 dias)" },
        },
      },
      executar: escalasHospitais,
    },
    {
      nome: "escalas_do_hospital",
      titulo: "Escala de um hospital",
      descricao: "Plantões de um hospital num dia ou período, por setor, com quem está escalado e os plantões descobertos. Aceita parte do nome ou sigla do hospital (ex.: 'hro', 'gaspar', 'cepon').",
      inputSchema: {
        type: "object",
        properties: {
          hospital: { type: "string", description: "Nome, parte do nome, cidade ou sigla do hospital" },
          data_inicio: { type: "string", description: "AAAA-MM-DD, DD/MM/AAAA, 'hoje' ou 'amanhã'" },
          data_fim: { type: "string", description: "Último dia (opcional; padrão = data_inicio; máx. 31 dias)" },
        },
        required: ["hospital", "data_inicio"],
      },
      executar: escalasDoHospital,
    },
    {
      nome: "plantoes_descobertos",
      titulo: "Plantões descobertos (furos)",
      descricao: "Plantões sem médico escalado num período, agrupados por dia e hospital. Padrão: de hoje a 7 dias.",
      inputSchema: {
        type: "object",
        properties: {
          data_inicio: { type: "string", description: "Padrão: hoje" },
          data_fim: { type: "string", description: "Padrão: data_inicio + 7 dias (máx. 62 dias)" },
          hospital: { type: "string", description: "Filtra um hospital (opcional)" },
        },
      },
      executar: plantoesDescobertos,
    },
    {
      nome: "quem_esta_escalado",
      titulo: "Quem está escalado",
      descricao: "Sem 'profissional': quem está de plantão num momento (padrão: agora), opcionalmente num hospital. Com 'profissional': os plantões desse médico no período.",
      inputSchema: {
        type: "object",
        properties: {
          quando: { type: "string", description: "Data e hora AAAA-MM-DDTHH:MM em hora de Brasília (padrão: agora)" },
          hospital: { type: "string", description: "Filtra um hospital (opcional)" },
          profissional: { type: "string", description: "Nome (ou parte) ou CRM do médico" },
          data_inicio: { type: "string", description: "Com profissional: início do período (padrão: hoje)" },
          data_fim: { type: "string", description: "Com profissional: fim do período (padrão: +30 dias)" },
        },
      },
      executar: quemEstaEscalado,
    },
    {
      nome: "escalas_medicos_do_hospital",
      titulo: "Quem já trabalhou num hospital",
      descricao: "Médicos do corpo clínico da GSS que já fizeram plantão num hospital, com quantos plantões e o primeiro e o último. Usa o histórico inteiro das escalas no Sigma (escalas antigas até abr/2026 e Dr. Escala desde nov/2026) e, à parte, quem tem vínculo com o estabelecimento no CNES (trabalha lá, não necessariamente pela GSS). Aceita parte do nome ou cidade do hospital; a busca no CNES tolera grafia sem h (Bahia/Baia).",
      inputSchema: {
        type: "object",
        properties: { hospital: { type: "string", description: "Nome, parte do nome ou cidade do hospital" } },
        required: ["hospital"],
      },
      executar: medicosDoHospital,
    },
    {
      nome: "escalas_imagem",
      titulo: "Imagem da escala do mês",
      descricao: "Gera a imagem (PNG) da escala mensal de um hospital: um calendário por setor, com o médico de cada plantão e os plantões sem médico em vermelho, igual à escala mensal do Dr. Escala. Devolve a imagem e um link para baixar e mandar no WhatsApp.",
      inputSchema: {
        type: "object",
        properties: {
          hospital: { type: "string", description: "Nome, parte do nome, cidade ou sigla do hospital (um só)" },
          mes: { type: "string", description: "AAAA-MM, MM/AAAA, nome do mês ('outubro'), 'este mês' ou 'próximo mês' (padrão: este mês)" },
          setor: { type: "string", description: "Parte do nome do setor (opcional; sem setor vão todos, até 6)" },
        },
        required: ["hospital"],
      },
      executar: escalasImagem,
    },
  ],
  prompts: [
    {
      nome: "escalas_situacao_hoje",
      titulo: "Situação das escalas hoje",
      descricao: "Plantões descobertos de hoje e amanhã e quem está de plantão agora, por hospital.",
      texto: () => "Use o Sigma. Chame sigma_guia com dominio=escalas, depois plantoes_descobertos com data_inicio=hoje e data_fim=amanhã, e quem_esta_escalado sem argumentos. Responda com: total de furos por hospital, os furos de hoje primeiro, e quantos médicos estão de plantão agora. Cite a hora da sincronização.",
    },
    {
      nome: "escalas_furos_semana",
      titulo: "Furos da semana",
      descricao: "Plantões descobertos de hoje a 7 dias, por hospital.",
      argumentos: [{ name: "hospital", description: "Filtra um hospital (opcional)" }],
      texto: (a) => `Use o Sigma. Chame sigma_guia com dominio=escalas, depois plantoes_descobertos com data_inicio=hoje${a.hospital ? ` e hospital=${a.hospital}` : ""}. Responda com o total, a divisão por hospital e a lista por dia. Cite a hora da sincronização.`,
    },
    {
      nome: "escalas_hospital_periodo",
      titulo: "Escala de um hospital",
      descricao: "A escala de um hospital num dia ou período.",
      argumentos: [
        { name: "hospital", description: "Nome ou sigla do hospital", required: true },
        { name: "data", description: "Dia (hoje, amanhã, DD/MM)", required: true },
      ],
      texto: (a) => `Use o Sigma. Chame sigma_guia com dominio=escalas, depois escalas_do_hospital com hospital=${a.hospital} e data_inicio=${a.data}. Se o hospital for ambíguo, pergunte qual antes de responder. Responda com os totais e a escala por setor.`,
    },
  ],
};

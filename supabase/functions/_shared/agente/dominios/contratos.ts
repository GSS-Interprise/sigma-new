// Domínio "contratos" do protocolo do agente (docs/arquitetura/protocolo-agente-sigma.md §3i; assistente do Sigma,
// fase 3, 22/11/2026). Mesmas regras dos cartões da tela de Contratos (ContratosMetrics.tsx); consultas em
// supabase/migrations/20261122100000_agente_contratos.sql. Definições:
//   - término = o do último aditivo de prazo, se houver; senão a data de término do contrato;
//   - vencido = contrato Ativo com término até hoje; a vencer = Ativo com término de amanhã até hoje + N dias;
//   - pendência = status Pendente/Aguardando ou assinatura pendente.
// Dentro do Sigma, quem só tem papel de licitação (licitador, líder de licitação) não vê a lista de contratos na tela,
// então também não recebe este domínio (regra na edge sigma-assistente, função veContratos).
import type { Ctx, Dominio, Fonte, Resultado } from "../tipos.ts";
import { ErroFerramenta } from "../tipos.ts";
import { diaBR, hojeBR, semAcento, somaDias } from "../tempo.ts";

const FONTE = "Sigma (Contratos)";
const MAX_LISTA = 25;
// Listas de contratos (não de itens) vão inteiras: a GSS tem ~110 contratos e a Ramone pediu "a lista de todos"
// (07/12); o corte em 25 escondia 38 contratos dos vencimentos. Itens e trechos seguem em MAX_LISTA.
const MAX_CONTRATOS = 200;

export type Base = {
  id: string; codigo_interno: number | null; codigo_contrato: string | null; cliente: string; uf: string | null;
  status_contrato: string; assinado: string | null; objeto: string | null; especialidade: string | null;
  valor_estimado: number | null; data_inicio: string | null; fim_efetivo: string | null; tem_anexo: boolean;
  itens: number; aditivos: number;
};
export type Item = { id: string; contrato_id: string; codigo_interno: number | null; cliente: string; item: string; quantidade: number | null; valor_item: number | null };

async function frescor(ctx: Ctx): Promise<Fonte> {
  const { data } = await ctx.svc.from("contratos").select("updated_at").order("updated_at", { ascending: false }).order("id").limit(1).maybeSingle();
  return { nome: `${FONTE}, última alteração de contrato`, atualizado_em: data?.updated_at ?? null };
}

async function base(ctx: Ctx): Promise<Base[]> {
  const { data, error } = await ctx.svc.rpc("agente_contratos_base");
  if (error) throw error;
  return (data || []) as Base[];
}

export const reais = (v: number | null | undefined, centavos = false) =>
  v == null || !Number(v) ? "valor não informado"
    : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: centavos ? 2 : 0, maximumFractionDigits: centavos ? 2 : 0 }).replace(/\s/g, " ");

/** Situação de vencimento, igual aos cartões da tela. `hoje` = dia de Brasília (AAAA-MM-DD). */
export function situacao(c: Pick<Base, "status_contrato" | "fim_efetivo">, hoje: string, dias = 30): "vencido" | "a_vencer" | null {
  if (c.status_contrato !== "Ativo" || !c.fim_efetivo) return null;
  if (c.fim_efetivo <= hoje) return "vencido";
  if (c.fim_efetivo <= somaDias(hoje, dias)) return "a_vencer";
  return null;
}
export const pendente = (c: Pick<Base, "status_contrato" | "assinado">) =>
  c.status_contrato === "Pendente" || c.status_contrato === "Aguardando" || c.assinado === "Pendente";

export const nomeContrato = (c: Pick<Base, "codigo_interno" | "cliente">) => `${c.codigo_interno != null ? `nº ${c.codigo_interno} · ` : ""}${c.cliente.replace(/\s+/g, " ").trim()}`;

/** Uma linha de contrato, sempre no mesmo formato. */
export function linhaContrato(c: Base): string {
  const partes = [c.fim_efetivo ? `término ${diaBR(c.fim_efetivo)}${c.aditivos ? " (com aditivo)" : ""}` : "sem data de término"];
  if (c.especialidade?.trim()) partes.push(c.especialidade.trim());
  if (c.uf) partes.push(c.uf);
  partes.push(reais(c.valor_estimado));
  return `- **${nomeContrato(c)}**: ${partes.join(" · ")}`;
}

async function panorama(ctx: Ctx): Promise<Resultado> {
  const cs = await base(ctx);
  const hoje = hojeBR(ctx.agora);
  const conta = (f: (c: Base) => boolean) => cs.filter(f).length;
  const t = {
    ativos: conta((c) => c.status_contrato === "Ativo"),
    inativos: conta((c) => c.status_contrato === "Inativo" || c.status_contrato === "Encerrado"),
    a_vencer_30: conta((c) => situacao(c, hoje) === "a_vencer"),
    vencidos: conta((c) => situacao(c, hoje) === "vencido"),
    pendencia: conta(pendente),
    ativos_sem_anexo: conta((c) => c.status_contrato === "Ativo" && !c.tem_anexo),
  };
  const outros = new Map<string, number>();
  for (const c of cs) if (!["Ativo", "Inativo", "Encerrado"].includes(c.status_contrato)) outros.set(c.status_contrato, (outros.get(c.status_contrato) ?? 0) + 1);
  const outrosTxt = [...outros].sort((a, b) => a[0].localeCompare(b[0])).map(([s, n]) => `${s} ${n}`).join(", ");
  return {
    resumo: `**Contratos**: ${t.ativos} ativos, ${t.vencidos} vencidos sem renovação registrada e ${t.a_vencer_30} vencendo nos próximos 30 dias.`,
    corpo: [
      "",
      `- Ativos: ${t.ativos} · Inativos/encerrados: ${t.inativos}${outrosTxt ? ` · Outros: ${outrosTxt}` : ""}`,
      `- Vencidos (ativos com término passado): ${t.vencidos}`,
      `- A vencer em 30 dias: ${t.a_vencer_30}`,
      `- Com pendência (assinatura ou status): ${t.pendencia}`,
      `- Ativos sem documento anexado: ${t.ativos_sem_anexo}`,
    ].join("\n"),
    dados: { hoje, ...t, outros: [...outros].sort((a, b) => a[0].localeCompare(b[0])) },
    totais: t,
    fonte: await frescor(ctx),
  };
}

async function vencimentos(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const dias = Math.round(Number(a.dias ?? 30));
  if (!Number.isFinite(dias) || dias < 1 || dias > 365) throw new ErroFerramenta("dias deve ser de 1 a 365");
  const cs = await base(ctx);
  const hoje = hojeBR(ctx.agora);
  const porFim = (x: Base, y: Base) => (x.fim_efetivo! < y.fim_efetivo! ? -1 : x.fim_efetivo! > y.fim_efetivo! ? 1 : x.id < y.id ? -1 : 1);
  const aVencer = cs.filter((c) => situacao(c, hoje, dias) === "a_vencer").sort(porFim);
  const vencidos = cs.filter((c) => situacao(c, hoje, dias) === "vencido").sort(porFim);
  const fonte = await frescor(ctx);
  const periodo = `nos próximos ${dias} dias`;
  const blocos: string[] = [];
  if (aVencer.length) blocos.push(`\n### Vencem ${periodo}\n${aVencer.slice(0, MAX_CONTRATOS).map(linhaContrato).join("\n")}`);
  if (vencidos.length) blocos.push(`\n### Já vencidos (ativos sem aditivo ou renovação depois do término)\n${vencidos.slice(0, MAX_CONTRATOS).map(linhaContrato).join("\n")}`);
  const cortou = aVencer.length > MAX_CONTRATOS || vencidos.length > MAX_CONTRATOS;
  return {
    resumo: aVencer.length || vencidos.length
      ? `**${aVencer.length} contratos ativos vencem ${periodo}** e ${vencidos.length} já passaram do término sem aditivo registrado.`
      : `Nenhum contrato ativo vence ${periodo} e nenhum está vencido.`,
    corpo: blocos.join("\n") || undefined,
    dados: { hoje, dias, a_vencer: aVencer.map((c) => [c.id, c.fim_efetivo]), vencidos: vencidos.map((c) => [c.id, c.fim_efetivo]) },
    totais: { a_vencer: aVencer.length, vencidos: vencidos.length },
    cortado: cortou ? { mostrados: MAX_CONTRATOS, dica: "a tela de Contratos tem a lista completa (cartões A vencer e Vencidos)" } : undefined,
    fonte,
  };
}

const STATUS_LISTA: Record<string, (c: Base) => boolean> = {
  ativos: (c) => c.status_contrato === "Ativo",
  inativos: (c) => c.status_contrato === "Inativo" || c.status_contrato === "Encerrado",
  todos: () => true,
};

/** Ordem por término (sem data vai para o fim) ou por número interno; desempate pelo id para o hash não mudar. */
export function ordenarContratos(cs: Base[], ordem: "termino" | "numero"): Base[] {
  const chave = (c: Base) => ordem === "numero"
    ? String(c.codigo_interno ?? 999999).padStart(6, "0")
    : c.fim_efetivo ?? "9999-12-31";
  return [...cs].sort((x, y) => (chave(x) < chave(y) ? -1 : chave(x) > chave(y) ? 1 : x.id < y.id ? -1 : 1));
}

async function lista(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const status = String(a.status ?? "ativos");
  const filtro = STATUS_LISTA[status];
  if (!filtro) throw new ErroFerramenta("status deve ser ativos, inativos ou todos");
  const ordem = String(a.ordem ?? "termino");
  if (ordem !== "termino" && ordem !== "numero") throw new ErroFerramenta("ordem deve ser termino ou numero");
  const cs = ordenarContratos((await base(ctx)).filter(filtro), ordem);
  const hoje = hojeBR(ctx.agora);
  const marca = (c: Base) => {
    const s = situacao(c, hoje);
    const extra = status === "ativos" ? "" : ` · ${c.status_contrato}`;
    return linhaContrato(c) + extra + (s === "vencido" ? " · **vencido**" : "");
  };
  const nome = { ativos: "contratos ativos", inativos: "contratos inativos/encerrados", todos: "contratos" }[status as "ativos"];
  return {
    resumo: `**${cs.length} ${nome}**, ordenados por ${ordem === "numero" ? "número interno" : "data de término (mais próxima primeiro)"}.`,
    corpo: cs.length ? "\n" + cs.slice(0, MAX_CONTRATOS).map(marca).join("\n") : undefined,
    dados: { hoje, status, ordem, contratos: cs.map((c) => [c.id, c.fim_efetivo]) },
    totais: { contratos: cs.length },
    cortado: cs.length > MAX_CONTRATOS ? { mostrados: MAX_CONTRATOS, dica: "filtre por status (ativos ou inativos)" } : undefined,
    fonte: await frescor(ctx),
  };
}

/** Busca do jeito que a pessoa fala: número interno, código do contrato, nome do cliente, objeto ou especialidade. */
export function acharContratos<T extends Pick<Base, "codigo_interno" | "codigo_contrato" | "cliente" | "objeto" | "especialidade">>(lista: T[], busca: string): T[] {
  const q = semAcento(busca).replace(/^(n[ºo°.]?\s*|contrato\s+)/, "").trim();
  if (!q) return [];
  if (/^\d+$/.test(q)) {
    const n = lista.filter((c) => String(c.codigo_interno ?? "") === q);
    if (n.length) return n;
  }
  const cod = lista.filter((c) => c.codigo_contrato && semAcento(c.codigo_contrato) === q);
  if (cod.length) return cod;
  const palavras = q.split(/\s+/).filter(Boolean);
  return lista.filter((c) => {
    const texto = semAcento([c.cliente, c.codigo_contrato, c.objeto, c.especialidade, c.codigo_interno].filter((x) => x != null).join(" "));
    return palavras.every((p) => texto.includes(p));
  });
}

/**
 * Um contrato pela busca da pessoa, ou o aviso em texto (nenhum ou vários: pergunte qual). Usado por contratos_contrato
 * e pelo "abrir tela" do assistente do Sigma (sigma_abrir_tela): a mesma busca acha o mesmo contrato nos dois.
 */
export async function resolverContrato(ctx: Ctx, busca: string): Promise<Base | string> {
  let achados = acharContratos(await base(ctx), busca);
  const ativos = achados.filter((c) => c.status_contrato === "Ativo");
  if (ativos.length === 1) achados = ativos;
  if (achados.length === 1) return achados[0];
  return achados.length === 0
    ? `Nenhum contrato casa com "${busca}".`
    : `"${busca}" casa com ${achados.length} contratos. Pergunte qual: ${achados.slice(0, 8).map((c) => `${nomeContrato(c)} (${c.status_contrato}${c.especialidade ? `, ${c.especialidade.trim()}` : ""})`).join("; ")}`;
}

async function contrato(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const busca = String(a.busca ?? "").trim();
  if (!busca) throw new ErroFerramenta("informe o número do contrato, o cliente (hospital, prefeitura) ou o objeto");
  const c = await resolverContrato(ctx, busca);
  if (typeof c === "string") return { resumo: c, dados: { aviso: c }, fonte: await frescor(ctx) };
  const hoje = hojeBR(ctx.agora);
  const [{ data: itens }, { data: adit }, { data: renov }] = await Promise.all([
    ctx.svc.from("contrato_itens").select("item, quantidade, valor_item").eq("contrato_id", c.id).order("id"),
    ctx.svc.from("contrato_aditivos_tempo").select("data_inicio, data_termino, prazo_meses").eq("contrato_id", c.id).order("data_termino").order("id"),
    ctx.svc.from("contrato_renovacoes").select("data_vigencia, percentual_reajuste, valor").eq("contrato_id", c.id).order("data_vigencia").order("id"),
  ]);
  const is = (itens || []) as { item: string; quantidade: number | null; valor_item: number | null }[];
  const ad = (adit || []) as { data_inicio: string | null; data_termino: string | null; prazo_meses: number | null }[];
  const rn = (renov || []) as { data_vigencia: string | null; percentual_reajuste: number | null; valor: number | null }[];
  const sit = situacao(c, hoje);
  const vig = `${c.data_inicio ? diaBR(c.data_inicio) : "?"} a ${c.fim_efetivo ? diaBR(c.fim_efetivo) : "?"}${sit === "vencido" ? " (vencido)" : sit === "a_vencer" ? " (vence em até 30 dias)" : ""}`;
  const partes = [
    `\n- Situação: ${c.status_contrato}${c.assinado ? ` · assinatura ${c.assinado.toLowerCase()}` : ""}${c.tem_anexo ? "" : " · sem documento anexado"}`,
    `- Vigência: ${vig}`,
    `- Código: ${c.codigo_contrato || "sem código"} · valor estimado ${reais(c.valor_estimado)}${c.uf ? ` · ${c.uf}` : ""}`,
  ];
  if (c.objeto?.trim()) partes.push(`- Objeto: ${c.objeto.replace(/\s+/g, " ").trim().slice(0, 400)}`);
  partes.push(is.length
    ? `\n### Itens (${is.length})\n${is.slice(0, 30).map((i) => `- ${i.item.replace(/\s+/g, " ").trim().slice(0, 140)}: ${i.quantidade ?? "?"} × ${reais(i.valor_item, true)}`).join("\n")}${is.length > 30 ? `\n(mais ${is.length - 30} na tela)` : ""}`
    : "\nSem itens cadastrados.");
  if (ad.length) partes.push(`\n### Aditivos de prazo\n${ad.map((x) => `- até ${x.data_termino ? diaBR(x.data_termino) : "?"}${x.prazo_meses ? ` (${x.prazo_meses} meses)` : ""}`).join("\n")}`);
  if (rn.length) partes.push(`\n### Renovações e reajustes\n${rn.map((x) => `- ${x.data_vigencia ? diaBR(x.data_vigencia) : "?"}${x.percentual_reajuste != null ? ` · reajuste ${Number(x.percentual_reajuste).toLocaleString("pt-BR")}%` : ""}${x.valor ? ` · ${reais(x.valor)}` : ""}`).join("\n")}`);
  return {
    resumo: `**Contrato ${nomeContrato(c)}**: ${c.status_contrato}, vigência ${vig}.`,
    corpo: partes.join("\n"),
    dados: { id: c.id, status: c.status_contrato, fim: c.fim_efetivo, situacao: sit, itens: is.map((i) => [i.item, i.quantidade, i.valor_item]), aditivos: ad.length, renovacoes: rn.length },
    totais: { itens: is.length, aditivos: ad.length, renovacoes: rn.length },
    fonte: await frescor(ctx),
  };
}

/** Itens de contrato ativo que casam com a busca (todas as palavras, sem acento e sem caixa). */
export function acharItens<T extends Pick<Item, "item" | "cliente">>(lista: T[], busca: string): T[] {
  const palavras = semAcento(busca).split(/\s+/).filter(Boolean);
  if (!palavras.length) return [];
  return lista.filter((i) => { const t = semAcento(i.item); return palavras.every((p) => t.includes(p)); });
}

async function itensBusca(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const busca = String(a.busca ?? "").trim();
  if (busca.length < 3) throw new ErroFerramenta("informe o serviço ou procedimento (3 letras ou mais), ex.: ultrassom, plantão UTI");
  const { data, error } = await ctx.svc.rpc("agente_contratos_itens");
  if (error) throw error;
  let lista = (data || []) as Item[];
  if (a.cliente) {
    const q = semAcento(String(a.cliente));
    lista = lista.filter((i) => semAcento(i.cliente).includes(q));
  }
  const achados = acharItens(lista, busca);
  const fonte = await frescor(ctx);
  if (!achados.length) return { resumo: `Nenhum item de contrato ativo casa com "${busca}".`, dados: { busca, ids: [] }, totais: { itens: 0, contratos: 0 }, fonte };
  const contratos = new Set(achados.map((i) => i.contrato_id)).size;
  const valores = achados.map((i) => Number(i.valor_item)).filter((v) => v > 0).sort((x, y) => x - y);
  const faixa = !valores.length ? "" : valores[0] === valores[valores.length - 1]
    ? ` Valor unitário ${reais(valores[0], true)}.`
    : ` Valor unitário de ${reais(valores[0], true)} a ${reais(valores[valores.length - 1], true)}.`;
  const n = achados.length;
  const ordenados = [...achados].sort((x, y) => x.cliente.localeCompare(y.cliente, "pt-BR") || (x.id < y.id ? -1 : 1));
  return {
    resumo: `**${n} ${n === 1 ? "item" : "itens"} em ${contratos} ${contratos === 1 ? "contrato ativo" : "contratos ativos"}** ${n === 1 ? "casa" : "casam"} com "${busca}".${faixa}`,
    corpo: "\n" + ordenados.slice(0, MAX_LISTA).map((i) => `- **${nomeContrato(i)}**: ${i.item.replace(/\s+/g, " ").trim().slice(0, 140)} · ${i.quantidade ?? "?"} × ${reais(i.valor_item, true)}`).join("\n"),
    dados: { busca, cliente: a.cliente ?? null, ids: ordenados.map((i) => i.id) },
    totais: { itens: achados.length, contratos },
    cortado: achados.length > MAX_LISTA ? { mostrados: MAX_LISTA, dica: "refine a busca (ex.: o nome do hospital em cliente)" } : undefined,
    fonte,
  };
}

// Cláusulas (27/11/2026): o texto dos PDFs anexados ao contrato, extraído em contrato_texto_trechos. Pedido do Maikon,
// que perguntou "Braço do Norte: o particular no PS é nosso ou do hospital?" e a IA não soube. A busca é por palavras
// (português, sem acento); a resposta cita o trecho e o arquivo, e o agente não interpreta além do texto.
const MAX_TRECHOS = 6;
// O jeito de perguntar não é o jeito do contrato: "o particular no PS é nosso?" está na cláusula "Proibição de
// Cobrança Direta aos Pacientes" (Braço do Norte, 7.27). A busca cai para "qualquer palavra" e ranqueia por quantas
// casam, então somar os termos do contrato traz o trecho certo para cima.
const SINONIMOS: [RegExp, string][] = [
  [/particular|cobrar|cobranca|quem fica com o valor/, "cobrança direta paciente honorários"],
  [/multa|penalidade|punicao/, "multa penalidade sanção"],
  [/rescis|cancelar|encerrar|romper|distrato/, "rescisão rescindir aviso prévio"],
  [/pagamento|pagar|nota fiscal|faturamento|repasse/, "pagamento nota fiscal prazo"],
  [/reajuste|aumento|correcao/, "reajuste correção índice"],
  [/sobreaviso/, "sobreaviso plantão"],
  [/falta|ausencia|substitu/, "ausência substituição profissional"],
];
export function expandirConsulta(pergunta: string): string {
  const q = semAcento(pergunta);
  const extra = SINONIMOS.filter(([re]) => re.test(q)).map(([, t]) => t);
  return [pergunta, ...extra].join(" ");
}
type Trecho = { contrato_id: string; anexo_id: string; arquivo: string; pagina: number | null; trecho: string; relevancia: number };

// O trecho guardado tem até 1.500 caracteres e a resposta mostra até 900: cortar do começo escondia a cláusula que
// responde (01/12: a 7.27 de Braço do Norte fica depois do caractere 1.000, e a IA leu "Proibição d..."). Mostra a
// janela que começa um pouco antes da primeira palavra da consulta que aparece no trecho.
const PALAVRAS_VAZIAS = new Set(["para", "como", "qual", "quais", "nosso", "nossa", "dele", "dela", "hospital", "contrato", "sobre"]);
export function janelaDoTrecho(texto: string, consulta: string, max = 900, antes = 200): string {
  const t = texto.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const base = semAcento(t).toLowerCase();
  const termos = [...new Set(semAcento(consulta).toLowerCase().split(/[^a-z0-9]+/))]
    .filter((x) => x.length >= 5 && !PALAVRAS_VAZIAS.has(x)).map((x) => x.slice(0, 7));
  const posicoes = termos.map((x) => base.indexOf(x)).filter((i) => i >= 0);
  if (!posicoes.length) return t.slice(0, max) + "…";
  const ini = Math.max(0, Math.min(Math.min(...posicoes) - antes, t.length - max));
  return (ini > 0 ? "…" : "") + t.slice(ini, ini + max) + (ini + max < t.length ? "…" : "");
}

async function clausulas(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const pergunta = String(a.pergunta ?? "").trim();
  if (pergunta.length < 3) throw new ErroFerramenta("informe o assunto da cláusula (ex.: atendimento particular no pronto-socorro)");
  const cs = await base(ctx);
  let ids: string[] | null = null;
  let alvo = "";
  const buscaContrato = String(a.contrato ?? "").trim();
  if (buscaContrato) {
    let achados = acharContratos(cs, buscaContrato);
    const ativos = achados.filter((c) => c.status_contrato === "Ativo");
    if (ativos.length) achados = ativos;
    if (!achados.length) {
      const texto = `Nenhum contrato casa com "${buscaContrato}".`;
      return { resumo: texto, dados: { aviso: texto }, fonte: await frescorTexto(ctx) };
    }
    if (achados.length > 8) {
      const texto = `"${buscaContrato}" casa com ${achados.length} contratos. Pergunte qual: ${achados.slice(0, 8).map((c) => nomeContrato(c)).join("; ")}`;
      return { resumo: texto, dados: { aviso: texto }, fonte: await frescorTexto(ctx) };
    }
    ids = achados.map((c) => c.id).sort();
    alvo = achados.length === 1 ? ` no contrato ${nomeContrato(achados[0])}` : ` em ${achados.length} contratos de "${buscaContrato}"`;
  }
  const { data, error } = await ctx.svc.rpc("contratos_buscar_trechos", { p_consulta: expandirConsulta(pergunta), p_contrato_ids: ids, p_limite: MAX_TRECHOS });
  if (error) throw error;
  const ts = (data || []) as Trecho[];
  const porId = new Map(cs.map((c) => [c.id, c]));
  const fonte = await frescorTexto(ctx);
  if (!ts.length) {
    return {
      resumo: `Nenhum trecho dos PDFs${alvo} fala de "${pergunta}". O contrato pode não tratar disso, ou estar só como imagem (PDF escaneado).`,
      dados: { pergunta, contratos: ids, trechos: [] }, totais: { trechos: 0 }, fonte,
    };
  }
  const corpo = ts.map((t) => {
    const c = porId.get(t.contrato_id);
    const onde = `${c ? nomeContrato(c) : "contrato"} · ${t.arquivo.replace(/\s+/g, " ").trim()}${t.pagina ? `, pág. ${t.pagina}` : ""}`;
    return `- **${onde}**\n  > ${janelaDoTrecho(t.trecho, expandirConsulta(pergunta))}`;
  }).join("\n");
  return {
    resumo: `**${ts.length} ${ts.length === 1 ? "trecho" : "trechos"} dos contratos**${alvo} ${ts.length === 1 ? "fala" : "falam"} de "${pergunta}", do mais ao menos relevante.`,
    corpo: "\n" + corpo,
    dados: { pergunta, contratos: ids, trechos: ts.map((t) => [t.anexo_id, t.pagina]) },
    totais: { trechos: ts.length },
    fonte,
  };
}

// Contrato de um médico (06/12/2026, Projeto Ramone 5): o texto dos contratos dos médicos (medico_documentos do tipo
// contrato_aditivo, extraído dos PDFs) em medico_contrato_trechos, com a mesma busca das cláusulas dos hospitais.
// Sem pergunta, traz o essencial (objeto, valores, vigência, rescisão). Médico pedido pelo nome; vários = pergunta qual.
const MAX_TRECHOS_MEDICO = 6;
const ESSENCIAL_MEDICO = "objeto valor remuneração pagamento prazo vigência rescisão";
type MedicoComContrato = { medico_id: string; nome: string; contratos: number; com_texto: number };
type TrechoMedico = { medico_id: string; documento_id: string; arquivo: string; ordem: number; trecho: string; relevancia: number };

async function frescorMedico(ctx: Ctx): Promise<Fonte> {
  const { data } = await ctx.svc.from("medico_documentos").select("updated_at").eq("tipo_documento", "contrato_aditivo")
    .order("updated_at", { ascending: false }).order("id").limit(1).maybeSingle();
  return { nome: `${FONTE}, contratos dos médicos (PDFs)`, atualizado_em: data?.updated_at ?? null };
}

async function contratoMedico(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const busca = String(a.medico ?? "").trim();
  if (busca.length < 3) throw new ErroFerramenta("informe o nome do médico");
  const pergunta = String(a.pergunta ?? "").trim();
  const fonte = await frescorMedico(ctx);
  const { data: ms, error: em } = await ctx.svc.rpc("agente_medicos_com_contrato", { p_busca: busca });
  if (em) throw em;
  const medicos = (ms || []) as MedicoComContrato[];
  if (!medicos.length) {
    const texto = `Nenhum médico com contrato no Sigma casa com "${busca}". O contrato dele pode ainda não ter sido anexado (os do Drive da GSS ainda estão entrando).`;
    return { resumo: texto, dados: { aviso: texto }, totais: { contratos: 0, trechos: 0 }, fonte };
  }
  if (medicos.length > 1) {
    const texto = `"${busca}" casa com ${medicos.length} médicos com contrato. Pergunte qual: ${medicos.slice(0, 8).map((m) => m.nome).join("; ")}`;
    return { resumo: texto, dados: { aviso: texto, medicos: medicos.map((m) => m.medico_id) }, fonte };
  }
  const m = medicos[0];
  const consulta = pergunta.length >= 3 ? expandirConsulta(pergunta) : ESSENCIAL_MEDICO;
  const { data, error } = await ctx.svc.rpc("medico_contrato_buscar_trechos", { p_consulta: consulta, p_medico_ids: [m.medico_id], p_limite: MAX_TRECHOS_MEDICO });
  if (error) throw error;
  const ts = (data || []) as TrechoMedico[];
  const totais = { contratos: m.contratos, trechos: ts.length };
  const semTexto = m.contratos - m.com_texto;
  const avisoScan = semTexto > 0 ? ` ${semTexto} ${semTexto === 1 ? "arquivo é PDF escaneado" : "arquivos são PDF escaneado"} e não entra na busca.` : "";
  if (!ts.length) {
    return {
      resumo: `${m.nome} tem ${m.contratos} ${m.contratos === 1 ? "contrato" : "contratos"} no Sigma, e nenhum trecho fala de "${pergunta || "objeto e valores"}".${avisoScan}`,
      dados: { medico: m.medico_id, pergunta, trechos: [] }, totais, fonte,
    };
  }
  const corpo = ts.map((t) => `- **${t.arquivo.replace(/\s+/g, " ").trim()}**\n  > ${janelaDoTrecho(t.trecho, consulta)}`).join("\n");
  return {
    resumo: `**${m.nome}**: ${ts.length} ${ts.length === 1 ? "trecho" : "trechos"} dos ${m.contratos} contratos no Sigma${pergunta ? ` sobre "${pergunta}"` : " (objeto, valores, vigência e rescisão)"}, do mais ao menos relevante.${avisoScan}`,
    corpo: "\n" + corpo,
    dados: { medico: m.medico_id, pergunta, trechos: ts.map((t) => [t.documento_id, t.ordem]) },
    totais,
    fonte,
  };
}

// Documentos da empresa (09/12/2026, pedido do Raul para a Ramone): certidões e documentos de habilitação da GSS com
// validade, os mesmos da tela Documentos da empresa (EmpresaDocumentosTab.tsx). Só os vigentes (substituido_em nulo:
// "Renovar" guarda a versão antiga com substituido_em). Mesmas faixas dos cartões: vencido = validade antes de hoje;
// vencendo = de hoje até hoje + N dias (a tela usa 30); válido = depois disso; sem validade = validade nula.
type DocEmpresa = { id: string; tipo: string; nome: string | null; emissor: string | null; validade: string | null };

async function documentosEmpresa(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const dias = Math.round(Number(a.dias ?? 30));
  if (!Number.isFinite(dias) || dias < 1 || dias > 365) throw new ErroFerramenta("dias deve ser de 1 a 365");
  const todos = a.todos === true;
  const { data, error } = await ctx.svc.from("empresa_documentos").select("id, tipo, nome, emissor, validade")
    .is("substituido_em", null).order("validade", { ascending: true, nullsFirst: false }).order("id");
  if (error) throw error;
  const docs = (data || []) as DocEmpresa[];
  const { data: ult } = await ctx.svc.from("empresa_documentos").select("updated_at").order("updated_at", { ascending: false }).order("id").limit(1).maybeSingle();
  const fonte: Fonte = { nome: `${FONTE}, Documentos da empresa`, atualizado_em: ult?.updated_at ?? null };
  const hoje = hojeBR(ctx.agora);
  const limite = somaDias(hoje, dias);
  const faixa = (d: DocEmpresa) => !d.validade ? "sem" : d.validade < hoje ? "vencido" : d.validade <= limite ? "vencendo" : "valido";
  const linha = (d: DocEmpresa) => {
    const nome = `${d.tipo.replace(/\s+/g, " ").trim()}${d.nome?.trim() ? ` (${d.nome.replace(/\s+/g, " ").trim()})` : ""}`;
    return `- **${nome}**: ${d.validade ? `validade ${diaBR(d.validade)}` : "sem validade"}${d.emissor?.trim() ? ` · ${d.emissor.trim()}` : ""}`;
  };
  const vencidos = docs.filter((d) => faixa(d) === "vencido");
  const vencendo = docs.filter((d) => faixa(d) === "vencendo");
  const totais = { vigentes: docs.length, vencidos: vencidos.length, vencendo: vencendo.length, validos: docs.filter((d) => faixa(d) === "valido").length, sem_validade: docs.filter((d) => faixa(d) === "sem").length };
  const blocos: string[] = [];
  if (vencidos.length) blocos.push(`\n### Vencidos\n${vencidos.map(linha).join("\n")}`);
  if (vencendo.length) blocos.push(`\n### Vencem nos próximos ${dias} dias\n${vencendo.map(linha).join("\n")}`);
  if (todos) {
    const resto = docs.filter((d) => faixa(d) === "valido" || faixa(d) === "sem");
    if (resto.length) blocos.push(`\n### Demais vigentes\n${resto.map(linha).join("\n")}`);
  }
  return {
    resumo: `**Documentos da empresa**: ${totais.vigentes} vigentes. ${totais.vencidos} vencidos, ${totais.vencendo} vencem nos próximos ${dias} dias, ${totais.validos} válidos depois disso e ${totais.sem_validade} sem validade.`,
    corpo: blocos.join("\n") || undefined,
    dados: { hoje, dias, todos, vencidos: vencidos.map((d) => [d.id, d.validade]), vencendo: vencendo.map((d) => [d.id, d.validade]), vigentes: todos ? docs.map((d) => d.id) : undefined },
    totais,
    fonte,
  };
}

async function frescorTexto(ctx: Ctx): Promise<Fonte> {
  const { data } = await ctx.svc.from("contrato_anexo_leitura").select("lido_em").order("lido_em", { ascending: false }).order("anexo_id").limit(1).maybeSingle();
  return { nome: `${FONTE}, texto dos PDFs lido`, atualizado_em: data?.lido_em ?? null };
}

export const contratos: Dominio = {
  id: "contratos",
  titulo: "Contratos",
  versao: "1.3.0",
  status: "ativo",
  resumo: "contratos com clientes: panorama, vencimentos, situação de um contrato (itens, aditivos, reajustes), itens por serviço e o texto das cláusulas (PDFs anexados); e o contrato de cada médico (valores, obrigações, rescisão); e a validade das certidões e documentos da empresa.",
  frescor,
  guia: {
    proposito: "Responde sobre os contratos da GSS com clientes (hospitais, prefeituras) cadastrados na tela de Contratos do Sigma. Os números batem com os cartões da tela: ativos, vencidos, a vencer em 30 dias, pendência e sem anexo.",
    glossario: [
      { termo: "Término", definicao: "data final do contrato; se houver aditivo de prazo, vale a do último aditivo." },
      { termo: "Vencido", definicao: "contrato ainda marcado como Ativo cujo término já passou e não tem aditivo registrado depois. Pode ser renovação que ninguém lançou no Sigma." },
      { termo: "A vencer", definicao: "contrato Ativo com término de amanhã até N dias (a tela usa 30)." },
      { termo: "Pendência", definicao: "contrato com status Pendente ou Aguardando, ou com assinatura pendente." },
      { termo: "Item", definicao: "linha de serviço do contrato (plantão, consulta, laudo, exame) com quantidade e valor unitário." },
      { termo: "Aditivo de prazo", definicao: "prorrogação do contrato; muda o término." },
      { termo: "Renovação", definicao: "nova vigência com reajuste percentual e valor." },
    ],
    rotas: [
      { pergunta: "Como estão os contratos / quantos ativos, vencidos, com pendência", ferramenta: "contratos_panorama" },
      { pergunta: "Quais contratos vencem nos próximos dias / quais estão vencidos", ferramenta: "contratos_vencimentos", observacao: "dias: padrão 30" },
      { pergunta: "Lista de todos os contratos / todos os ativos por data de término / por número", ferramenta: "contratos_lista", observacao: "status: ativos (padrão), inativos ou todos; ordem: termino (padrão) ou numero" },
      { pergunta: "Como está o contrato de X / quais os itens e valores do contrato nº N", ferramenta: "contratos_contrato" },
      { pergunta: "Quanto cobramos de X / quais contratos têm o serviço Y", ferramenta: "contratos_itens" },
      { pergunta: "O que o contrato diz sobre X / de quem é o valor de Y / qual a regra de multa, rescisão, pagamento, particular", ferramenta: "contratos_clausulas", observacao: "pergunta = o assunto em poucas palavras; contrato = cliente ou número, se a pessoa citou" },
      { pergunta: "O que diz o contrato do médico X / quanto o Dr. X recebe / o que ele pode e não pode / multa, rescisão, exclusividade do médico", ferramenta: "contratos_medico", observacao: "medico = nome; pergunta = o assunto (vazio = objeto, valores, vigência e rescisão)" },
      { pergunta: "Alguma certidão ou documento da empresa vencendo / vencido / validade da CND, alvará, CRM, RQE", ferramenta: "contratos_documentos_empresa", observacao: "dias: padrão 30; todos=true para a lista inteira" },
    ],
    regras: [
      "Contrato vencido é o que a tela mostra como vencido: diga que pode ser renovação não lançada, não afirme que o serviço parou.",
      "Valores são os cadastrados no contrato (estimado e unitário por item); não some faturamento nem calcule margem.",
      "Contrato pedido por parte do nome ou número; se a ferramenta disser que casa com vários, pergunte qual.",
      "Cláusula: responda só com o que o trecho diz, citando o contrato e o arquivo; se nenhum trecho responde, diga que o contrato não trata disso (ou que pode ser PDF escaneado) e não deduza.",
      "Contrato de médico: responda com o trecho e o nome do arquivo; se o médico não aparece, diga que o contrato dele ainda não está no Sigma, sem afirmar que ele não tem contrato.",
    ],
    limites: [
      "Não tem faturamento, notas, pagamentos nem margem (isso é do Financeiro).",
      "Não tem as abas Dr. Escala nem Dr. Oportunidade. Contratos dos médicos: só os anexados no Sigma (os do Drive da GSS ainda estão entrando).",
      "Lê o texto dos PDFs anexados ao contrato (cláusulas); PDF escaneado só como imagem ainda fica de fora.",
      "Não cria, edita nem renova contrato: só leitura.",
    ],
  },
  ferramentas: [
    {
      nome: "contratos_panorama",
      titulo: "Panorama dos contratos",
      descricao: "Os mesmos números dos cartões da tela de Contratos: ativos, inativos, vencidos, a vencer em 30 dias, com pendência e ativos sem documento.",
      inputSchema: { type: "object", properties: {} },
      executar: (ctx) => panorama(ctx),
    },
    {
      nome: "contratos_vencimentos",
      titulo: "Vencimentos de contratos",
      descricao: "Contratos ativos que vencem nos próximos N dias (término considerando aditivos) e os que já passaram do término. Padrão: 30 dias.",
      inputSchema: { type: "object", properties: { dias: { type: "integer", description: "1 a 365 (padrão 30)" } } },
      executar: vencimentos,
    },
    {
      nome: "contratos_lista",
      titulo: "Lista de contratos",
      descricao: "Lista completa dos contratos (sem corte), com número, cliente, término (considerando aditivos), especialidade, UF e valor estimado. Padrão: só os ativos, do término mais próximo ao mais distante.",
      inputSchema: { type: "object", properties: {
        status: { type: "string", enum: ["ativos", "inativos", "todos"], description: "Padrão: ativos" },
        ordem: { type: "string", enum: ["termino", "numero"], description: "termino (padrão) ou numero interno" },
      } },
      executar: lista,
    },
    {
      nome: "contratos_contrato",
      titulo: "Situação de um contrato",
      descricao: "Situação de um contrato: status, assinatura, vigência, valor estimado, objeto, itens com quantidade e valor unitário, aditivos e reajustes. Busca por número interno, código, cliente ou objeto.",
      inputSchema: { type: "object", properties: { busca: { type: "string", description: "Número interno, código, nome do cliente (hospital, prefeitura) ou objeto" } }, required: ["busca"] },
      executar: contrato,
    },
    {
      nome: "contratos_itens",
      titulo: "Itens por serviço",
      descricao: "Itens dos contratos ativos que casam com um serviço ou procedimento (ex.: ultrassom, plantão UTI, laudo de raio-X), com cliente, quantidade e valor unitário.",
      inputSchema: { type: "object", properties: { busca: { type: "string", description: "Serviço ou procedimento" }, cliente: { type: "string", description: "Opcional: só os contratos deste cliente" } }, required: ["busca"] },
      executar: itensBusca,
    },
    {
      nome: "contratos_clausulas",
      titulo: "O que o contrato diz",
      descricao: "Trechos do texto dos contratos (PDFs anexados) sobre um assunto: atendimento particular, multa, rescisão, pagamento, reajuste, responsabilidades. Opcional: só os contratos de um cliente ou número.",
      inputSchema: { type: "object", properties: {
        pergunta: { type: "string", description: "Assunto em poucas palavras (ex.: atendimento particular pronto-socorro)" },
        contrato: { type: "string", description: "Opcional: cliente (hospital, prefeitura, cidade) ou número do contrato" },
      }, required: ["pergunta"] },
      executar: clausulas,
    },
    {
      nome: "contratos_medico",
      titulo: "Contrato de um médico",
      descricao: "Trechos do contrato de um médico com a GSS (PDFs anexados na ficha dele): valores, obrigações, o que pode e não pode, multa, rescisão. Sem pergunta, traz objeto, valores, vigência e rescisão.",
      inputSchema: { type: "object", properties: {
        medico: { type: "string", description: "Nome do médico (pode ser parte do nome)" },
        pergunta: { type: "string", description: "Opcional: assunto em poucas palavras (ex.: valor por laudo, exclusividade, rescisão)" },
      }, required: ["medico"] },
      executar: contratoMedico,
    },
    {
      nome: "contratos_documentos_empresa",
      titulo: "Documentos da empresa",
      descricao: "Certidões e documentos de habilitação da GSS (tela Documentos da empresa) com validade: vencidos, os que vencem nos próximos N dias, válidos e sem validade. Padrão: 30 dias, mesma faixa dos cartões da tela.",
      inputSchema: { type: "object", properties: {
        dias: { type: "integer", description: "1 a 365 (padrão 30)" },
        todos: { type: "boolean", description: "true lista também os válidos e os sem validade" },
      } },
      executar: documentosEmpresa,
    },
  ],
  prompts: [
    {
      nome: "contratos_vencendo",
      titulo: "Contratos vencendo",
      descricao: "O que vence nos próximos 60 dias e o que já venceu.",
      texto: () => "Use o Sigma. Chame sigma_guia com dominio=contratos, depois contratos_vencimentos com dias=60. Responda com os que vencem (cliente, término) e quantos já passaram do término sem aditivo.",
    },
    {
      nome: "contratos_situacao",
      titulo: "Situação de um contrato",
      descricao: "Vigência, itens e reajustes de um contrato.",
      argumentos: [{ name: "busca", description: "Número, cliente ou objeto", required: true }],
      texto: (a) => `Use o Sigma. Chame sigma_guia com dominio=contratos, depois contratos_contrato com busca=${a.busca}. Se casar com vários, pergunte qual antes de responder.`,
    },
  ],
};

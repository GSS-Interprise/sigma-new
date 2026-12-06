// Domínio "conhecimento" do protocolo do agente (Projeto Ramone 10, 06/12/2026): as reuniões gravadas, as atas e os
// documentos que os sócios sobem na Base de conhecimento do Sigma (conhecimento_documentos, migration
// 20261206160000_base_conhecimento.sql). A busca é a mesma da tela (RPC conhecimento_buscar, português sem acento).
// Regra da Ramone (02/12): o que sai de conversa ("a Bahia não paga em dia") é sinal de atenção, não verdade absoluta.
// Nasce sem papel nenhum: reunião de diretoria é sigilosa, o admin libera em Configurações › Agente do Sigma.
import type { Ctx, Dominio, Fonte, Resultado } from "../tipos.ts";
import { ErroFerramenta } from "../tipos.ts";
import { diaBR } from "../tempo.ts";
import { expandirConsulta, janelaDoTrecho } from "./contratos.ts";

const MAX_TRECHOS = 6;
const MAX_LISTA = 20;
const TIPOS: Record<string, string> = { reuniao: "reunião", ata: "ata", contrato: "contrato", outro: "documento" };

type Trecho = { documento_id: string; titulo: string; tipo: string; data_evento: string | null; medico_id: string | null; ordem: number; trecho: string; relevancia: number };
type Doc = { id: string; titulo: string; tipo: string; data_evento: string | null; leitura_status: string; medico_id: string | null; participantes: string | null };

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

async function frescor(ctx: Ctx): Promise<Fonte> {
  const { data } = await ctx.svc.from("conhecimento_documentos").select("updated_at")
    .order("updated_at", { ascending: false }).order("id").limit(1).maybeSingle();
  return { nome: "Sigma (Base de conhecimento: reuniões e atas)", atualizado_em: data?.updated_at ?? null };
}

const rotulo = (d: { titulo: string; tipo: string; data_evento: string | null }) =>
  `${TIPOS[d.tipo] ?? d.tipo} · ${d.titulo.replace(/\s+/g, " ").trim()}${d.data_evento ? ` · ${diaBR(d.data_evento)}` : ""}`;

/** Médico pelo nome, entre os que têm algum item na base. Devolve o id, uma mensagem de ambiguidade ou nada. */
async function medicoDaBase(ctx: Ctx, nome: string): Promise<{ id: string; nome: string } | string> {
  const { data, error } = await ctx.svc.from("conhecimento_documentos").select("medico_id, medicos(nome_completo)")
    .not("medico_id", "is", null).order("medico_id").limit(1000);
  if (error) throw error;
  const partes = semAcento(nome).split(/\s+/).filter((p) => p.length >= 2);
  const achados = new Map<string, string>();
  // deno-lint-ignore no-explicit-any
  for (const r of (data || []) as any[]) {
    const n = String(r.medicos?.nome_completo ?? "");
    if (partes.every((p) => semAcento(n).includes(p))) achados.set(r.medico_id, n);
  }
  if (!achados.size) return `Nenhuma reunião ou ata na base está ligada a um médico com o nome "${nome}".`;
  if (achados.size > 1) return `"${nome}" casa com ${achados.size} médicos na base. Pergunte qual: ${[...achados.values()].slice(0, 8).join("; ")}`;
  const [id, n] = [...achados.entries()][0];
  return { id, nome: n };
}

async function buscar(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const pergunta = String(a.pergunta ?? "").trim();
  if (pergunta.length < 3) throw new ErroFerramenta("pergunta: o assunto em poucas palavras");
  const tipo = a.tipo ? String(a.tipo) : null;
  if (tipo && !TIPOS[tipo]) throw new ErroFerramenta("tipo: reuniao, ata, contrato ou outro");
  const fonte = await frescor(ctx);
  let medico: { id: string; nome: string } | null = null;
  if (a.medico) {
    const m = await medicoDaBase(ctx, String(a.medico));
    if (typeof m === "string") return { resumo: m, dados: { aviso: m }, totais: { trechos: 0 }, fonte };
    medico = m;
  }
  const consulta = expandirConsulta(pergunta);
  const { data, error } = await ctx.svc.rpc("conhecimento_buscar", { p_consulta: consulta, p_tipo: tipo, p_medico_id: medico?.id ?? null, p_limite: MAX_TRECHOS });
  if (error) throw error;
  const ts = (data || []) as Trecho[];
  const alvo = `${tipo ? ` (${TIPOS[tipo]})` : ""}${medico ? ` ligados a ${medico.nome}` : ""}`;
  if (!ts.length) {
    return {
      resumo: `Nada nas reuniões e atas da base${alvo} fala de "${pergunta}". Pode ser que a reunião ainda não tenha sido subida no Sigma.`,
      dados: { pergunta, tipo, medico: medico?.id ?? null, trechos: [] }, totais: { trechos: 0 }, fonte,
    };
  }
  const corpo = ts.map((t) => `- **${rotulo(t)}**\n  > ${janelaDoTrecho(t.trecho, consulta)}`).join("\n");
  return {
    resumo: `**${ts.length} ${ts.length === 1 ? "trecho" : "trechos"}** das reuniões e atas${alvo} ${ts.length === 1 ? "fala" : "falam"} de "${pergunta}", do mais ao menos relevante. O que foi dito em reunião é sinal de atenção, não fato confirmado.`,
    corpo: "\n" + corpo,
    dados: { pergunta, tipo, medico: medico?.id ?? null, trechos: ts.map((t) => [t.documento_id, t.ordem]) },
    totais: { trechos: ts.length },
    fonte,
  };
}

async function recentes(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const tipo = a.tipo ? String(a.tipo) : null;
  if (tipo && !TIPOS[tipo]) throw new ErroFerramenta("tipo: reuniao, ata, contrato ou outro");
  let q = ctx.svc.from("conhecimento_documentos").select("id, titulo, tipo, data_evento, leitura_status, medico_id, participantes");
  if (tipo) q = q.eq("tipo", tipo);
  const { data, error } = await q.order("data_evento", { ascending: false, nullsFirst: false }).order("id").limit(500);
  if (error) throw error;
  const ds = (data || []) as Doc[];
  const fonte = await frescor(ctx);
  const lidos = ds.filter((d) => d.leitura_status === "ok").length;
  if (!ds.length) return { resumo: "A base de conhecimento ainda está vazia: nenhuma reunião ou ata foi subida no Sigma.", dados: { tipo, ids: [] }, totais: { itens: 0, lidos: 0 }, fonte };
  return {
    resumo: `**${ds.length} ${ds.length === 1 ? "item" : "itens"}** na base${tipo ? ` (${TIPOS[tipo]})` : ""}, ${lidos} com o texto lido. Do mais recente ao mais antigo:`,
    corpo: "\n" + ds.slice(0, MAX_LISTA).map((d) =>
      `- ${rotulo(d)}${d.participantes ? ` · ${d.participantes.replace(/\s+/g, " ").trim().slice(0, 80)}` : ""}${d.leitura_status !== "ok" ? " (texto ainda não lido)" : ""}`).join("\n"),
    dados: { tipo, itens: ds.map((d) => [d.id, d.data_evento, d.leitura_status]) },
    totais: { itens: ds.length, lidos },
    cortado: ds.length > MAX_LISTA ? { mostrados: MAX_LISTA, dica: "filtre por tipo ou busque pelo assunto com conhecimento_buscar" } : undefined,
    fonte,
  };
}

export const conhecimento: Dominio = {
  id: "conhecimento",
  titulo: "Reuniões e atas",
  versao: "1.0.0",
  status: "ativo",
  resumo: "o que foi falado e decidido nas reuniões gravadas e nas atas que os sócios sobem no Sigma (Base de conhecimento).",
  frescor,
  guia: {
    proposito: "Busca nas reuniões (gravação transcrita), atas e documentos que os sócios sobem na Base de conhecimento do Sigma: \"o que decidimos sobre X\", \"o que foi falado do hospital Y\", \"o que ficou combinado com o Dr. Z\".",
    glossario: [
      { termo: "Reunião", definicao: "gravação de reunião transcrita (fala por fala, com o minuto)." },
      { termo: "Ata", definicao: "registro escrito da reunião, com as decisões." },
      { termo: "Ligado a um médico", definicao: "reunião ou ata com um médico; aparece também na ficha dele no Sigma." },
    ],
    rotas: [
      { pergunta: "O que decidimos / falamos sobre X / o que foi combinado em reunião sobre Y", ferramenta: "conhecimento_buscar", observacao: "pergunta = o assunto em poucas palavras; tipo = ata para só decisões registradas" },
      { pergunta: "O que foi combinado com o Dr. X em reunião", ferramenta: "conhecimento_buscar", observacao: "medico = nome; o contrato do médico é no domínio contratos (contratos_medico)" },
      { pergunta: "Quais reuniões e atas estão no Sigma / a última reunião de diretoria", ferramenta: "conhecimento_recentes" },
    ],
    regras: [
      "O que foi dito em reunião (\"a Bahia não paga em dia\") é sinal de atenção, não fato: diga de qual reunião e de quando veio, e não trate como verdade absoluta.",
      "Cite a reunião ou ata e a data de cada trecho que usar.",
      "Se nada for achado, diga que não está na base; não complete com conhecimento geral.",
    ],
    limites: [
      "Só sabe das reuniões e atas que alguém subiu no Sigma: as gravações que ainda estão no e-mail não entram sozinhas.",
      "Gravação acima de 50 MB não é transcrita (precisa subir só o áudio ou a transcrição).",
    ],
  },
  ferramentas: [
    {
      nome: "conhecimento_buscar",
      titulo: "Buscar nas reuniões e atas",
      descricao: "Os trechos das reuniões, atas e documentos da Base de conhecimento que falam do assunto, com o título e a data. Opcional: tipo (reuniao, ata, contrato, outro) e medico (nome).",
      inputSchema: {
        type: "object",
        properties: {
          pergunta: { type: "string", description: "O assunto em poucas palavras" },
          tipo: { type: "string", enum: ["reuniao", "ata", "contrato", "outro"], description: "Opcional" },
          medico: { type: "string", description: "Opcional: nome do médico ligado à reunião ou ata" },
        },
        required: ["pergunta"],
      },
      executar: buscar,
    },
    {
      nome: "conhecimento_recentes",
      titulo: "Reuniões e atas no Sigma",
      descricao: "Lista o que está na Base de conhecimento, do mais recente ao mais antigo, e quantos têm o texto lido. Opcional: tipo.",
      inputSchema: { type: "object", properties: { tipo: { type: "string", enum: ["reuniao", "ata", "contrato", "outro"], description: "Opcional" } } },
      executar: recentes,
    },
  ],
  prompts: [
    {
      nome: "conhecimento_decisoes",
      titulo: "O que decidimos sobre…",
      descricao: "Busca nas atas e reuniões o que foi decidido sobre um assunto.",
      texto: () => "Use o Sigma. Chame sigma_guia com dominio=conhecimento e pergunte ao usuário o assunto, se ele não disse. Depois conhecimento_buscar com o assunto; cite a reunião e a data de cada trecho.",
    },
  ],
};

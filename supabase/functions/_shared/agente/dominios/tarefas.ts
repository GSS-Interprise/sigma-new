// Domínio "tarefas" do protocolo do agente (reunião com a Ramone, 02/12/2026): "eu vou criando tarefa para mim na
// semana, no Excel [...] daí eu peço no meu Claude e ele traz para cá" — e o Maikon quer "agendar tarefa para ele mesmo".
// A tarefa pessoal é uma demanda (worklist_tarefas, modulo 'demandas') com escopo 'pessoal', criada e atribuída à
// própria pessoa: aparece no "Hoje para você" da Home dela e só ela vê (RLS em 20261203120000_tarefas_pessoais.sql,
// nem admin). O agente usa service role, então TODA consulta aqui filtra por ctx.userId.
import type { Ctx, Dominio, Fonte, Resultado } from "../tipos.ts";
import { ErroFerramenta } from "../tipos.ts";
import { diaBR, hojeBR, lerData } from "../tempo.ts";

const fonte = (ctx: Ctx): Fonte => ({ nome: "Sigma (Demandas: suas tarefas)", atualizado_em: ctx.agora.toISOString() });
const MAX_LISTA = 30;

type Tarefa = {
  id: string; titulo: string; descricao: string | null; data_limite: string | null; data_limite_hora: string | null;
  escopo: string; created_by: string | null; responsavel_id: string | null; urgencia: string | null;
};

const quando = (t: Tarefa) =>
  t.data_limite ? `${diaBR(t.data_limite)}${t.data_limite_hora ? ` às ${t.data_limite_hora.slice(0, 5)}` : ""}` : "sem data";

/** Tarefas abertas em que a pessoa é responsável (as pessoais e as que receberam dela ou de outros). */
async function minhas(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const hoje = hojeBR(ctx.agora);
  const ate = a.ate ? lerData(a.ate, undefined, hoje) : null;
  let q = ctx.svc.from("worklist_tarefas")
    .select("id, titulo, descricao, data_limite, data_limite_hora, escopo, created_by, responsavel_id, urgencia")
    .eq("modulo", "demandas").is("deleted_at", null).neq("status", "concluida").eq("responsavel_id", ctx.userId);
  if (ate) q = q.lte("data_limite", ate);
  const { data, error } = await q.order("data_limite", { ascending: true, nullsFirst: false }).order("id").limit(500);
  if (error) throw error;
  const ts = (data || []) as Tarefa[];
  const atrasadas = ts.filter((t) => t.data_limite && t.data_limite < hoje);
  const deHoje = ts.filter((t) => t.data_limite === hoje);
  const periodo = ate ? `até ${diaBR(ate)}` : "abertas";
  if (!ts.length) {
    return { resumo: `Nenhuma tarefa ${periodo} com você.`, dados: { ate, ids: [] }, totais: { abertas: 0, atrasadas: 0, hoje: 0 }, fonte: fonte(ctx) };
  }
  return {
    resumo: `**${ts.length} tarefas ${periodo}** com você: ${atrasadas.length} atrasadas, ${deHoje.length} para hoje.`,
    corpo: "\n" + ts.slice(0, MAX_LISTA).map((t) =>
      `- **${t.titulo.replace(/\s+/g, " ").trim().slice(0, 90)}** · ${quando(t)}${t.data_limite && t.data_limite < hoje ? " (atrasada)" : ""}${t.escopo === "pessoal" ? " · pessoal" : ""} · id \`${t.id}\``).join("\n"),
    dados: { ate, tarefas: ts.map((t) => [t.id, t.titulo, t.data_limite, t.data_limite_hora]) },
    totais: { abertas: ts.length, atrasadas: atrasadas.length, hoje: deHoje.length },
    cortado: ts.length > MAX_LISTA ? { mostrados: MAX_LISTA, dica: "peça com uma data limite (ate) ou veja em Demandas" } : undefined,
    fonte: fonte(ctx),
  };
}

async function criar(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const titulo = String(a.titulo ?? "").replace(/\s+/g, " ").trim();
  if (titulo.length < 3) throw new ErroFerramenta("titulo obrigatório (o que fazer, em poucas palavras)");
  if (titulo.length > 200) throw new ErroFerramenta("titulo até 200 caracteres; o detalhe vai em descricao");
  const hoje = hojeBR(ctx.agora);
  let data: string | null = null;
  if (a.data) {
    try { data = lerData(a.data, undefined, hoje); } catch (e) { throw new ErroFerramenta((e as Error).message); }
  }
  const horaTxt = String(a.hora ?? "").trim();
  if (horaTxt && !/^([01]\d|2[0-3]):[0-5]\d$/.test(horaTxt)) throw new ErroFerramenta("hora no formato HH:MM (ex.: 14:30)");
  if (horaTxt && !data) throw new ErroFerramenta("hora precisa de data");
  const descricao = a.descricao ? String(a.descricao).trim().slice(0, 2000) : null;
  const urgencia = ["baixa", "media", "alta"].includes(String(a.urgencia)) ? String(a.urgencia) : "media";
  const { data: nova, error } = await ctx.svc.from("worklist_tarefas").insert({
    modulo: "demandas", titulo, descricao, status: "aberta", tipo: "tarefa", escopo: "pessoal",
    urgencia, prioridade: urgencia, created_by: ctx.userId, responsavel_id: ctx.userId,
    data_limite: data, data_limite_hora: horaTxt || null,
  }).select("id, titulo, data_limite, data_limite_hora, escopo, descricao, created_by, responsavel_id, urgencia").single();
  if (error) throw error;
  const t = nova as Tarefa;
  return {
    resumo: `Tarefa criada para você: **${t.titulo}** · ${quando(t)}. Aparece no "Hoje para você" da Home e só você vê.`,
    dados: { criada: t.id },
    totais: { criadas: 1 },
    fonte: fonte(ctx),
  };
}

async function concluir(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const id = String(a.tarefa ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ErroFerramenta("tarefa: o id da tarefa (de tarefas_minhas)");
  const { data: t, error } = await ctx.svc.from("worklist_tarefas").select("id, titulo, status, responsavel_id, created_by")
    .eq("id", id).is("deleted_at", null).maybeSingle();
  if (error) throw error;
  // só a própria pessoa conclui: o agente não mexe em tarefa de outro
  if (!t || (t.responsavel_id !== ctx.userId && t.created_by !== ctx.userId)) throw new ErroFerramenta("tarefa não encontrada entre as suas");
  if (t.status !== "concluida") {
    const { error: e2 } = await ctx.svc.from("worklist_tarefas")
      .update({ status: "concluida", concluida_em: ctx.agora.toISOString() }).eq("id", id);
    if (e2) throw e2;
  }
  return { resumo: `Tarefa concluída: **${t.titulo}**.`, dados: { concluida: id }, totais: { concluidas: 1 }, fonte: fonte(ctx) };
}

export const tarefas: Dominio = {
  id: "tarefas",
  titulo: "Minhas tarefas",
  versao: "1.0.0",
  status: "ativo",
  resumo: "as tarefas da própria pessoa: listar, criar para si (com data e hora) e concluir.",
  guia: {
    proposito: "Agenda pessoal de quem pergunta, dentro do Sigma: \"cria uma tarefa para mim\", \"o que tenho essa semana\", \"conclui a tarefa X\". A tarefa criada aqui aparece no \"Hoje para você\" da Home e só a pessoa vê.",
    glossario: [
      { termo: "Tarefa pessoal", definicao: "demanda criada pela pessoa para ela mesma (escopo pessoal). Ninguém mais vê, nem o admin." },
      { termo: "Atrasada", definicao: "tarefa aberta com data antes de hoje (Brasília)." },
    ],
    rotas: [
      { pergunta: "O que eu tenho para fazer / minhas tarefas / tarefas da semana", ferramenta: "tarefas_minhas", observacao: "ate: data limite (ex.: sexta = a data AAAA-MM-DD); sem ate = todas abertas" },
      { pergunta: "Cria / agenda uma tarefa para mim, me lembra de X no dia Y", ferramenta: "tarefas_criar", observacao: "data: AAAA-MM-DD, DD/MM, hoje ou amanhã; hora opcional HH:MM" },
      { pergunta: "Conclui / marca como feita a tarefa X", ferramenta: "tarefas_concluir", observacao: "pegue o id em tarefas_minhas" },
    ],
    regras: [
      "Crie a tarefa direto quando a pessoa pedir (é dela e só ela vê); confirme o título e a data na resposta.",
      "Várias tarefas num pedido: chame tarefas_criar uma vez para cada.",
      "Dia da semana (\"sexta\") vira a próxima data com esse dia, em Brasília; diga a data que usou.",
      "Não crie tarefa para outra pessoa: este domínio só cuida das tarefas de quem pergunta.",
    ],
    limites: [
      "Não cria tarefa para outra pessoa nem para um setor (isso é em Demandas, na tela).",
      "Não manda lembrete por WhatsApp: a tarefa aparece na Home e em Demandas.",
    ],
  },
  ferramentas: [
    {
      nome: "tarefas_minhas",
      titulo: "Minhas tarefas abertas",
      descricao: "As tarefas abertas em que a pessoa é responsável (pessoais e recebidas), com data, atrasadas e id. Opcional: ate = só até essa data.",
      inputSchema: { type: "object", properties: { ate: { type: "string", description: "Opcional: data limite (AAAA-MM-DD, DD/MM, hoje, amanhã)" } } },
      executar: minhas,
    },
    {
      nome: "tarefas_criar",
      titulo: "Criar tarefa para mim",
      descricao: "Cria uma tarefa pessoal para quem pergunta (só ela vê), com data e hora opcionais. Aparece no \"Hoje para você\" da Home.",
      escrita: true,
      inputSchema: {
        type: "object",
        properties: {
          titulo: { type: "string", description: "O que fazer, em poucas palavras (até 200 caracteres)" },
          data: { type: "string", description: "Opcional: AAAA-MM-DD, DD/MM, hoje ou amanhã" },
          hora: { type: "string", description: "Opcional: HH:MM (precisa de data)" },
          descricao: { type: "string", description: "Opcional: detalhe" },
          urgencia: { type: "string", enum: ["baixa", "media", "alta"], description: "Opcional (padrão media)" },
        },
        required: ["titulo"],
      },
      executar: criar,
    },
    {
      nome: "tarefas_concluir",
      titulo: "Concluir tarefa",
      descricao: "Marca como concluída uma tarefa da própria pessoa (id de tarefas_minhas).",
      escrita: true,
      inputSchema: { type: "object", properties: { tarefa: { type: "string", description: "Id da tarefa" } }, required: ["tarefa"] },
      executar: concluir,
    },
  ],
  prompts: [
    {
      nome: "tarefas_semana",
      titulo: "Minhas tarefas da semana",
      descricao: "O que você tem para fazer até o fim da semana.",
      texto: () => "Use o Sigma. Chame sigma_guia com dominio=tarefas, depois tarefas_minhas com ate = o domingo desta semana (AAAA-MM-DD, Brasília). Mostre as atrasadas primeiro.",
    },
  ],
};

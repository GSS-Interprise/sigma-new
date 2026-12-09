// Domínio "tarefas" do protocolo do agente (reunião com a Ramone, 02/12/2026): "eu vou criando tarefa para mim na
// semana, no Excel [...] daí eu peço no meu Claude e ele traz para cá" — e o Maikon quer "agendar tarefa para ele mesmo".
// A tarefa pessoal é uma demanda (worklist_tarefas, modulo 'demandas') com escopo 'pessoal', criada para a própria
// pessoa ou para quem ela marcar (08/12: "quando a Ramone marcar alguém vire uma tarefa para a pessoa"). Só quem criou e
// quem foi marcado veem (RLS, nem admin); o aviso no sino sai do gatilho tg_tarefa_pessoal_atribuida
// (20261208190000_tarefas_pessoais_v2.sql), não daqui. O agente usa service role, então TODA consulta aqui filtra
// por ctx.userId.
import type { Ctx, Dominio, Fonte, Resultado } from "../tipos.ts";
import { ErroFerramenta } from "../tipos.ts";
import { diaBR, hojeBR, lerData } from "../tempo.ts";

const fonte = (ctx: Ctx): Fonte => ({ nome: "Sigma (Demandas: suas tarefas)", atualizado_em: ctx.agora.toISOString() });
const MAX_LISTA = 30;
const CAMPOS = "id, titulo, descricao, data_limite, data_limite_hora, escopo, created_by, responsavel_id, urgencia";

type Tarefa = {
  id: string; titulo: string; descricao: string | null; data_limite: string | null; data_limite_hora: string | null;
  escopo: string; created_by: string | null; responsavel_id: string | null; urgencia: string | null;
};

const titulo1 = (t: Tarefa) => t.titulo.replace(/\s+/g, " ").trim().slice(0, 90);
const nomeCurto = (n: string | null | undefined) =>
  (n || "").trim().split(/\s+/).filter(Boolean).slice(0, 2)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(" ") || "Alguém";

const quando = (t: Tarefa) =>
  t.data_limite ? `${diaBR(t.data_limite)}${t.data_limite_hora ? ` às ${t.data_limite_hora.slice(0, 5)}` : ""}` : "sem data";

async function nomes(ctx: Ctx, ids: (string | null)[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean) as string[])];
  if (!uniq.length) return new Map();
  const { data, error } = await ctx.svc.from("profiles").select("id, nome_completo").in("id", uniq).order("id");
  if (error) throw error;
  return new Map((data || []).map((p: { id: string; nome_completo: string | null }) => [p.id, nomeCurto(p.nome_completo)]));
}

/** Acha a pessoa ativa pelo nome. Mais de uma: recusa com os nomes, para o agente perguntar qual (nunca escolhe sozinho). */
async function acharPessoa(ctx: Ctx, termo: string): Promise<{ id: string; nome: string }> {
  const t = termo.replace(/\s+/g, " ").trim();
  if (t.length < 2) throw new ErroFerramenta("para: o nome da pessoa (ex.: Evelyn)");
  // a equipe ativa cabe numa consulta (~40 pessoas); o filtro é aqui para ignorar acento ("Antonia" acha "Antônia")
  const { data, error } = await ctx.svc.from("profiles").select("id, nome_completo")
    .eq("status", "ativo").not("nome_completo", "is", null).order("nome_completo").order("id").limit(500);
  if (error) throw error;
  const sem = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const termos = sem(t).split(" ");
  // cada palavra do pedido tem de ser o começo de uma palavra do nome: "Ana" acha "Ana Paula", não "Mariana"
  let ps = ((data || []) as { id: string; nome_completo: string }[]).filter((p) => {
    const palavras = sem(p.nome_completo).split(/\s+/);
    return termos.every((x) => palavras.some((w) => w.startsWith(x)));
  });
  const exato = ps.filter((p) => sem(p.nome_completo).replace(/\s+/g, " ").trim() === termos.join(" "));
  if (exato.length === 1) ps = exato;
  if (!ps.length) throw new ErroFerramenta(`ninguém ativo no Sigma com o nome "${t}"; confirme o nome com a pessoa`);
  if (ps.length > 1) {
    throw new ErroFerramenta(
      `mais de uma pessoa com "${t}": ${ps.slice(0, 8).map((p) => p.nome_completo).join("; ")}. Pergunte qual e chame de novo com o nome completo`,
    );
  }
  return { id: ps[0].id, nome: nomeCurto(ps[0].nome_completo) };
}

/** Tarefas abertas em que a pessoa é responsável, mais as que ela marcou para outros (à parte, fora do total). */
async function minhas(ctx: Ctx, a: Record<string, unknown>): Promise<Resultado> {
  const hoje = hojeBR(ctx.agora);
  const ate = a.ate ? lerData(a.ate, undefined, hoje) : null;
  let q = ctx.svc.from("worklist_tarefas").select(CAMPOS)
    .eq("modulo", "demandas").is("deleted_at", null).neq("status", "concluida").eq("responsavel_id", ctx.userId);
  if (ate) q = q.lte("data_limite", ate);
  const { data, error } = await q.order("data_limite", { ascending: true, nullsFirst: false }).order("id").limit(500);
  if (error) throw error;
  const ts = (data || []) as Tarefa[];

  let qo = ctx.svc.from("worklist_tarefas").select(CAMPOS)
    .eq("modulo", "demandas").eq("escopo", "pessoal").is("deleted_at", null).neq("status", "concluida")
    .eq("created_by", ctx.userId).neq("responsavel_id", ctx.userId);
  if (ate) qo = qo.lte("data_limite", ate);
  const { data: dOutros, error: eOutros } = await qo.order("data_limite", { ascending: true, nullsFirst: false }).order("id").limit(200);
  if (eOutros) throw eOutros;
  const outros = (dOutros || []) as Tarefa[];

  const nm = await nomes(ctx, [...ts.map((t) => t.created_by), ...outros.map((t) => t.responsavel_id)]);
  const atraso = (t: Tarefa) => t.data_limite && t.data_limite < hoje ? " (atrasada)" : "";
  const deOutro = (t: Tarefa) =>
    t.escopo === "pessoal" && t.created_by && t.created_by !== ctx.userId ? ` · de ${nm.get(t.created_by) ?? "Alguém"}` : "";
  const blocoOutros = outros.length
    ? `\n\n**Marcadas por você para outros (${outros.length}):**\n` + outros.slice(0, MAX_LISTA).map((t) =>
      `- **${titulo1(t)}** · para ${nm.get(t.responsavel_id ?? "") ?? "Alguém"} · ${quando(t)}${atraso(t)} · id \`${t.id}\``).join("\n")
    : "";
  const paraOutros = outros.map((t) => [t.id, t.titulo, t.responsavel_id, t.data_limite]);

  const atrasadas = ts.filter((t) => t.data_limite && t.data_limite < hoje);
  const deHoje = ts.filter((t) => t.data_limite === hoje);
  const periodo = ate ? `até ${diaBR(ate)}` : "abertas";
  if (!ts.length) {
    return {
      resumo: `Nenhuma tarefa ${periodo} com você.${outros.length ? ` ${outros.length} ${outros.length === 1 ? "marcada" : "marcadas"} por você para outros.` : ""}`,
      corpo: blocoOutros || undefined,
      dados: { ate, ids: [], para_outros: paraOutros },
      totais: { abertas: 0, atrasadas: 0, hoje: 0, para_outros: outros.length },
      fonte: fonte(ctx),
    };
  }
  return {
    resumo: `**${ts.length} tarefas ${periodo}** com você: ${atrasadas.length} atrasadas, ${deHoje.length} para hoje.`,
    corpo: "\n" + ts.slice(0, MAX_LISTA).map((t) =>
      `- **${titulo1(t)}** · ${quando(t)}${atraso(t)}${t.escopo === "pessoal" ? " · pessoal" : ""}${deOutro(t)} · id \`${t.id}\``).join("\n") + blocoOutros,
    dados: { ate, tarefas: ts.map((t) => [t.id, t.titulo, t.data_limite, t.data_limite_hora]), para_outros: paraOutros },
    totais: { abertas: ts.length, atrasadas: atrasadas.length, hoje: deHoje.length, para_outros: outros.length },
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
  const paraTxt = String(a.para ?? "").trim();
  const pessoa = paraTxt ? await acharPessoa(ctx, paraTxt) : null;
  const outro = pessoa && pessoa.id !== ctx.userId ? pessoa : null;
  const { data: nova, error } = await ctx.svc.from("worklist_tarefas").insert({
    modulo: "demandas", titulo, descricao, status: "aberta", tipo: "tarefa", escopo: "pessoal",
    urgencia, prioridade: urgencia, created_by: ctx.userId, responsavel_id: outro?.id ?? ctx.userId,
    data_limite: data, data_limite_hora: horaTxt || null,
  }).select(CAMPOS).single();
  if (error) throw error;
  const t = nova as Tarefa;
  return {
    resumo: outro
      ? `Tarefa criada para **${outro.nome}**: **${t.titulo}** · ${quando(t)}. ${outro.nome} recebeu o aviso no sino; só você e ${outro.nome} veem.`
      : `Tarefa criada para você: **${t.titulo}** · ${quando(t)}. Aparece no "Hoje para você" da Home e só você vê.`,
    dados: { criada: t.id, para: outro?.id ?? ctx.userId },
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
  // só quem criou ou quem foi marcado conclui: o agente não mexe em tarefa de terceiros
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
  versao: "1.1.0",
  status: "ativo",
  resumo: "as tarefas da própria pessoa: listar, criar para si ou para alguém da equipe (com data e hora) e concluir.",
  guia: {
    proposito: "Agenda pessoal de quem pergunta, dentro do Sigma: \"cria uma tarefa para mim\", \"o que tenho essa semana\", \"conclui a tarefa X\". Também \"cria uma tarefa para a Evelyn\": vira tarefa dela, com aviso no sino. A tarefa aparece no \"Hoje para você\" da Home e só quem criou e quem foi marcado veem.",
    glossario: [
      { termo: "Tarefa pessoal", definicao: "demanda de escopo pessoal, para a própria pessoa ou para quem ela marcou. Só as duas veem, nem o admin." },
      { termo: "Marcada para outro", definicao: "tarefa pessoal que a pessoa criou para alguém da equipe: vira tarefa de quem foi marcado, que recebe o aviso no sino." },
      { termo: "Atrasada", definicao: "tarefa aberta com data antes de hoje (Brasília)." },
    ],
    rotas: [
      { pergunta: "O que eu tenho para fazer / minhas tarefas / tarefas da semana", ferramenta: "tarefas_minhas", observacao: "ate: data limite (ex.: sexta = a data AAAA-MM-DD); sem ate = todas abertas" },
      { pergunta: "Cria / agenda uma tarefa para mim, me lembra de X no dia Y", ferramenta: "tarefas_criar", observacao: "data: AAAA-MM-DD, DD/MM, hoje ou amanhã; hora opcional HH:MM" },
      { pergunta: "Cria uma tarefa para a Fulana / marca o Fulano numa tarefa", ferramenta: "tarefas_criar", observacao: "para: o nome da pessoa; com mais de uma pessoa com o nome, a ferramenta devolve os nomes: pergunte qual" },
      { pergunta: "Conclui / marca como feita a tarefa X", ferramenta: "tarefas_concluir", observacao: "pegue o id em tarefas_minhas" },
    ],
    regras: [
      "Crie a tarefa direto quando a pessoa pedir; confirme o título, a data e para quem na resposta.",
      "Várias tarefas num pedido: chame tarefas_criar uma vez para cada.",
      "Dia da semana (\"sexta\") vira a próxima data com esse dia, em Brasília; diga a data que usou.",
      "Tarefa para outra pessoa: use para com o nome que a pessoa disse. Se vier a lista de nomes parecidos, pergunte qual e não escolha sozinho.",
      "tarefas_minhas traz à parte as tarefas que a pessoa marcou para outros; o total abertas conta só as que estão com ela.",
    ],
    limites: [
      "Não cria tarefa para um setor (isso é em Demandas, na tela) nem com repetição (a repetição é na Home).",
      "Não manda lembrete por WhatsApp: a tarefa aparece na Home e em Demandas.",
    ],
  },
  ferramentas: [
    {
      nome: "tarefas_minhas",
      titulo: "Minhas tarefas abertas",
      descricao: "As tarefas abertas em que a pessoa é responsável (pessoais e recebidas), com data, atrasadas e id, mais as que ela marcou para outros. Opcional: ate = só até essa data.",
      inputSchema: { type: "object", properties: { ate: { type: "string", description: "Opcional: data limite (AAAA-MM-DD, DD/MM, hoje, amanhã)" } } },
      executar: minhas,
    },
    {
      nome: "tarefas_criar",
      titulo: "Criar tarefa",
      descricao: "Cria uma tarefa pessoal para quem pergunta ou, com para, para alguém da equipe (vira tarefa dela, com aviso no sino). Data e hora opcionais. Aparece no \"Hoje para você\" da Home.",
      escrita: true,
      inputSchema: {
        type: "object",
        properties: {
          titulo: { type: "string", description: "O que fazer, em poucas palavras (até 200 caracteres)" },
          data: { type: "string", description: "Opcional: AAAA-MM-DD, DD/MM, hoje ou amanhã" },
          hora: { type: "string", description: "Opcional: HH:MM (precisa de data)" },
          descricao: { type: "string", description: "Opcional: detalhe" },
          urgencia: { type: "string", enum: ["baixa", "media", "alta"], description: "Opcional (padrão media)" },
          para: { type: "string", description: "Opcional: nome de quem vai fazer (alguém ativo no Sigma). Sem para = a própria pessoa" },
        },
        required: ["titulo"],
      },
      executar: criar,
    },
    {
      nome: "tarefas_concluir",
      titulo: "Concluir tarefa",
      descricao: "Marca como concluída uma tarefa da própria pessoa ou que ela marcou para outro (id de tarefas_minhas).",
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

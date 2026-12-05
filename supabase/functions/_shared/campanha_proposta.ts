// Proposta de campanha nova, montada pela IA e confirmada pela pessoa (assistente do Sigma e Claude dos sócios).
// Mora aqui desde 05/12/2026 (Projeto Ramone 2, "criar campanha pelo próprio Claude"): antes só a edge sigma-assistente
// sabia montar, e o MCP precisa montar a MESMA proposta para a campanha nascer igual nos dois caminhos.
//
// A permissão é sempre a das RPCs do assistente (campanha_assistente_numeros/modelos/previa, por auth.uid()):
// - no assistente, com o cliente do login da pessoa (fonteDoLogin);
// - no MCP, que só tem service role, pelas versões *_para(p_user), que rodam a mesma RPC como a pessoa (fonteComo).
// A IA nunca grava a campanha: grava só a proposta; quem cria é assistente_confirmar, no clique da pessoa.
import { ErroFerramenta } from "./agente/tipos.ts";
import { semAcento } from "./agente/tempo.ts";

export type Cartao = { titulo: string; linhas: { rotulo: string; antes: string | null; depois: string }[]; aviso?: string };
type Numero = { sender_id: string; phone_e164: string; display_name: string | null; disponibilidade: string | null; templates: string[] };
type Modelo = { friendly_name: string; body: string; variables: Record<string, string> | null };

export type FonteCampanha = {
  numeros(): Promise<Numero[]>;
  modelos(): Promise<Modelo[]>;
  previa(especialidadeIds: string[], ufs: string[] | null): Promise<number>;
};

// deno-lint-ignore no-explicit-any
type Cliente = any;

const ok = <T>(r: { data: unknown; error: { message: string } | null }): T => {
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
};

export function fonteDoLogin(usr: Cliente): FonteCampanha {
  return {
    numeros: async () => ok<Numero[] | null>(await usr.rpc("campanha_assistente_numeros")) ?? [],
    modelos: async () => ok<Modelo[] | null>(await usr.rpc("campanha_assistente_modelos")) ?? [],
    previa: async (esp, ufs) => {
      const { data } = await usr.rpc("campanha_assistente_previa", { p_especialidade_ids: esp, p_ufs: ufs });
      return Number((data as { entram?: number } | null)?.entram ?? 0);
    },
  };
}

export function fonteComo(svc: Cliente, userId: string): FonteCampanha {
  return {
    numeros: async () => ok<Numero[] | null>(await svc.rpc("campanha_assistente_numeros_para", { p_user: userId })) ?? [],
    modelos: async () => ok<Modelo[] | null>(await svc.rpc("campanha_assistente_modelos_para", { p_user: userId })) ?? [],
    previa: async (esp, ufs) => {
      const { data } = await svc.rpc("campanha_assistente_previa_para", { p_user: userId, p_especialidade_ids: esp, p_ufs: ufs });
      return Number((data as { entram?: number } | null)?.entram ?? 0);
    },
  };
}

const UFS = ["AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT", "PA", "PB", "PE", "PI", "PR", "RJ", "RN",
  "RO", "RR", "RS", "SC", "SE", "SP", "TO"];

/** Mesma busca de nome das campanhas: exato, trecho, todas as palavras. */
function acharPorNome<T extends { nome: string }>(lista: T[], busca: string): T[] {
  const q = semAcento(busca);
  if (!q) return [];
  const exato = lista.filter((c) => semAcento(c.nome) === q);
  if (exato.length) return exato;
  const contem = lista.filter((c) => semAcento(c.nome).includes(q));
  if (contem.length) return contem;
  const palavras = q.split(/\s+/);
  return lista.filter((c) => palavras.every((p) => semAcento(c.nome).includes(p)));
}

async function especialidadesPorNome(svc: Cliente, nomes: string[]) {
  const { data } = await svc.from("especialidades").select("id, nome").eq("ativo", true).order("nome").order("id");
  const todas = (data ?? []) as { id: string; nome: string }[];
  const out: { id: string; nome: string }[] = [];
  for (const n of nomes) {
    const achadas = acharPorNome(todas, n);
    const exata = achadas.find((x) => semAcento(x.nome) === semAcento(n));
    if (exata || achadas.length === 1) out.push(exata ?? achadas[0]);
    else if (!achadas.length) throw new ErroFerramenta(`especialidade não encontrada: "${n}". Pergunte o nome certo.`);
    else throw new ErroFerramenta(`"${n}" casa com várias especialidades: ${achadas.slice(0, 8).map((x) => x.nome).join("; ")}. Pergunte qual.`);
  }
  return out;
}

/** Modelos aprovados e números oficiais, em texto para a IA escolher. */
export async function opcoesCriacao(f: FonteCampanha): Promise<string> {
  const [modelos, numeros] = await Promise.all([f.modelos(), f.numeros()]);
  const ms = modelos.filter((m) => Object.keys(m.variables || {}).length <= 3)
    .map((m) => `- **${m.friendly_name}**: "${m.body.replace(/\s+/g, " ").slice(0, 160)}"`);
  const ns = numeros.map((n) => `- ${n.display_name || n.phone_e164} (${n.phone_e164}): ${n.disponibilidade ?? "sem teste"}; modelos: ${n.templates.join(", ") || "nenhum"}`);
  return `Modelos aprovados (variáveis: {{1}} nome do médico, {{2}} especialidade, {{3}} cidade ou região):\n${ms.join("\n") || "- nenhum"}\n\nNúmeros oficiais:\n${ns.join("\n") || "- nenhum"}`;
}

/** Monta o payload (o mesmo do assistente de tela, NovaCampanhaAssistente.tsx) e o cartão "Confere?". Não grava. */
export async function montarCriacao(svc: Cliente, f: FonteCampanha, a: Record<string, unknown>): Promise<{ payload: Record<string, unknown>; resumo: Cartao }> {
  const esp = await especialidadesPorNome(svc, (Array.isArray(a.especialidades) ? a.especialidades : []).map(String).filter(Boolean));
  if (!esp.length) throw new ErroFerramenta("informe ao menos uma especialidade");
  const ufs = (Array.isArray(a.ufs) ? a.ufs : []).map((u) => String(u).trim().toUpperCase());
  const ufErrada = ufs.find((u) => !UFS.includes(u));
  if (ufErrada) throw new ErroFerramenta(`UF inválida: ${ufErrada}`);
  const modelo = String(a.modelo ?? "").trim();
  if (!modelo) throw new ErroFerramenta("informe o modelo da mensagem (veja as opções de criação)");
  const numeros = await f.numeros();
  const pedidos = (Array.isArray(a.numeros) ? a.numeros : []).map((x) => semAcento(String(x)).replace(/\D/g, "") || semAcento(String(x)));
  const comModelo = numeros.filter((n) => n.templates.includes(modelo) && n.disponibilidade !== "indisponivel");
  const escolhidos = pedidos.length
    ? comModelo.filter((n) => pedidos.some((p) => n.phone_e164.replace(/\D/g, "").endsWith(p) || semAcento(n.display_name || "").includes(p)))
    : comModelo;
  if (!escolhidos.length) throw new ErroFerramenta(`nenhum número disponível tem o modelo "${modelo}" aprovado. Veja as opções de criação.`);
  const vaga = (a.vaga && typeof a.vaga === "object" ? a.vaga : {}) as Record<string, unknown>;
  const cidade = String(vaga.cidade ?? "").trim();
  const limite = Math.max(1, Math.min(250, Number(a.limite_por_numero) || 50));
  const nome = String(a.nome ?? "").trim() || [esp[0].nome, cidade].filter(Boolean).join(" — ");
  const conversa = a.conversa === "equipe" ? "manual" : "ia";
  const comecar = a.comecar === true;
  const payload = {
    nome, especialidade_ids: esp.map((x) => x.id), ufs, lista_id: null, template_name: modelo,
    template_variables: { "1": "{{lead.nome}}", "2": esp[0].nome, "3": cidade },
    sender_ids: escolhidos.map((n) => n.sender_id), tipo_envio: conversa, primeiro_contato: "sigma", texto_celular: null,
    alerta_destinos: [], limite_por_numero: limite, comecar,
    briefing: {
      nome_servico: esp[0].nome, hospital: String(vaga.hospital ?? "").trim(), cidade,
      locais: [{ hospital: String(vaga.hospital ?? "").trim(), cidade, uf: ufs[0] || "" }],
      tipo_servico: String(vaga.tipo_servico ?? "").trim(), valor_min: vaga.valor_min ?? null, valor_max: vaga.valor_max ?? null,
      valor_por: String(vaga.valor_por ?? "").trim(), contratacao: "PJ",
    },
  };
  const entram = await f.previa(payload.especialidade_ids, ufs.length ? ufs : null);
  const resumo: Cartao = {
    titulo: `Criar a campanha ${nome}`,
    linhas: [
      { rotulo: "Público", antes: null, depois: `${esp.map((x) => x.nome).join(", ")} · ${ufs.length ? ufs.join(", ") : "Brasil todo"}` },
      { rotulo: "Médicos que entram", antes: null, depois: entram.toLocaleString("pt-BR") },
      { rotulo: "Mensagem", antes: null, depois: modelo },
      { rotulo: "Números", antes: null, depois: escolhidos.map((n) => n.display_name || n.phone_e164).join(", ") },
      { rotulo: "Envios por número por dia", antes: null, depois: String(limite) },
      { rotulo: "Depois do 1º contato", antes: null, depois: conversa === "ia" ? "A IA conversa" : "A equipe conversa" },
      { rotulo: "Começa", antes: null, depois: comecar ? "Já disparando (7h às 17h, dias úteis)" : "Pausada; você liga quando quiser" },
    ],
    aviso: entram === 0 ? "Nenhum médico entra com esse público: confira especialidade e estado." : undefined,
  };
  return { payload, resumo };
}

export const ESQ_CRIAR = {
  type: "object",
  properties: {
    especialidades: { type: "array", items: { type: "string" }, description: "Nomes das especialidades (ex.: Pediatria)" },
    ufs: { type: "array", items: { type: "string" }, description: "Siglas dos estados (ex.: RS). Vazio = Brasil todo" },
    modelo: { type: "string", description: "Nome do modelo aprovado (veja as opções de criação)" },
    numeros: { type: "array", items: { type: "string" }, description: "Números ou nomes dos números; vazio = todos os disponíveis com o modelo" },
    nome: { type: "string", description: "Nome da campanha; vazio = especialidade e cidade" },
    limite_por_numero: { type: "integer", description: "Envios por número por dia, 1 a 250 (padrão 50)" },
    conversa: { type: "string", enum: ["ia", "equipe"], description: "Quem conversa depois do 1º contato" },
    comecar: { type: "boolean", description: "true = já começa disparando; false = nasce pausada (padrão)" },
    vaga: {
      type: "object",
      properties: {
        hospital: { type: "string" }, cidade: { type: "string" }, tipo_servico: { type: "string", description: "Plantão, Ambulatório, Vaga fixa ou Sobreaviso" },
        valor_min: { type: "number" }, valor_max: { type: "number" }, valor_por: { type: "string", description: "ex.: por plantão de 12 h" },
      },
    },
  },
  required: ["especialidades", "modelo"],
};

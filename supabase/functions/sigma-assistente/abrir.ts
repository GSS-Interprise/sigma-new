// Ferramenta sigma_abrir_tela do assistente do Sigma (item 6 da reunião com a Ramone, 02/12/2026).
// "Abre o contrato de Gaspar" → a edge acha o registro com o MESMO resolvedor do domínio (resolverContrato,
// resolverLicitacao, resolver de campanhas) e devolve a rota; o front navega (resposta JSON `navegar`).
// Só existe no assistente: o Claude dos sócios roda fora do Sigma e não tem tela para abrir.
// Permissão: registro só de domínio liberado para a pessoa; tela só se ela vê o módulo (o mesmo do PermissionRoute).
import type { Ctx } from "../_shared/agente/tipos.ts";
import { ErroFerramenta } from "../_shared/agente/tipos.ts";
import { nomeContrato, resolverContrato } from "../_shared/agente/dominios/contratos.ts";
import { resolverLicitacao } from "../_shared/agente/dominios/licitacoes.ts";
import { resolver as resolverCampanha } from "../_shared/agente/dominios/campanhas.ts";
import { numerosPermitidos } from "../_shared/agente/dominios/conversas.ts";
import { acharTela, type AlvoRegistro, rotaDoRegistro, TELAS_ABRIVEIS } from "../_shared/assistente.ts";

export type Navegar = { rota: string; rotulo: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMINIO_DO_ALVO: Record<AlvoRegistro, string> = { contrato: "contratos", licitacao: "licitacoes", campanha: "campanhas", conversa: "conversas" };

export const ESQ_ABRIR = {
  type: "object",
  properties: {
    alvo: { type: "string", enum: ["contrato", "licitacao", "campanha", "conversa", "tela"], description: "O que abrir" },
    busca: {
      type: "string",
      description: `Contrato: número, cliente ou objeto. Licitação: número do edital, órgão ou título. Campanha: nome. Conversa: id de conversas_buscar. Tela: ${TELAS_ABRIVEIS.map((t) => t.nome).join(", ")}.`,
    },
  },
  required: ["alvo", "busca"],
};

/**
 * Resolve o pedido. Devolve o texto para o modelo e, quando achou exatamente um, a rota para o front.
 * `pode(modulo)` = pode_modulo da pessoa; `liberados` = domínios que ela consulta neste assistente.
 */
export async function abrirTela(
  ctx: Ctx, args: Record<string, unknown>, liberados: Set<string>, pode: (modulo: string) => Promise<boolean>,
): Promise<{ texto: string; navegar?: Navegar }> {
  const alvo = String(args.alvo ?? "").trim() as AlvoRegistro | "tela";
  const busca = String(args.busca ?? "").trim();
  if (!busca) throw new ErroFerramenta("informe o que abrir em busca");

  if (alvo === "tela") {
    const telas = acharTela(busca);
    if (!telas.length) return { texto: `Não conheço uma tela "${busca}". As que eu abro: ${TELAS_ABRIVEIS.map((t) => t.nome).join(", ")}.` };
    if (telas.length > 1) return { texto: `"${busca}" pode ser: ${telas.map((t) => t.nome).join("; ")}. Pergunte qual.` };
    const t = telas[0];
    if (!(await pode(t.modulo))) return { texto: `A pessoa não tem acesso à tela ${t.nome}. Diga isso a ela.` };
    return { texto: `Abri a tela ${t.nome}.`, navegar: { rota: t.rota, rotulo: t.nome } };
  }

  const dominio = DOMINIO_DO_ALVO[alvo as AlvoRegistro];
  if (!dominio) throw new ErroFerramenta("alvo deve ser contrato, licitacao, campanha, conversa ou tela");
  if (!liberados.has(dominio)) return { texto: `A pessoa não tem acesso a ${dominio} no Sigma. Diga isso a ela.` };

  if (alvo === "contrato") {
    const c = await resolverContrato(ctx, busca);
    if (typeof c === "string") return { texto: c };
    const rotulo = `Contrato ${nomeContrato(c)}`;
    return { texto: `Abri o ${rotulo} (${c.status_contrato}).`, navegar: { rota: rotaDoRegistro("contrato", c.id), rotulo } };
  }
  if (alvo === "licitacao") {
    const l = await resolverLicitacao(ctx, busca);
    if (typeof l === "string") return { texto: l };
    const rotulo = `Licitação ${l.numero_edital || "sem número"} · ${(l.orgao || l.titulo || "").replace(/\s+/g, " ").trim().slice(0, 60)}`;
    return { texto: `Abri a ${rotulo}.`, navegar: { rota: rotaDoRegistro("licitacao", l.id), rotulo } };
  }
  if (alvo === "campanha") {
    const c = await resolverCampanha(ctx, busca);
    if ("resumo" in c) return { texto: c.resumo };
    const rotulo = `Campanha ${c.nome.trim()}`;
    return { texto: `Abri a ${rotulo} (${c.status}).`, navegar: { rota: rotaDoRegistro("campanha", c.id), rotulo } };
  }
  // Conversa: só pelo id que conversas_buscar devolveu, e só de número oficial liberado (a mesma regra de conversas_ler).
  if (!UUID.test(busca)) return { texto: "Para abrir uma conversa, chame antes conversas_buscar e passe o id da conversa em busca." };
  const { data: conv, error } = await ctx.svc.from("sigzap_conversations").select("id, instance_id").eq("id", busca).maybeSingle();
  if (error) throw error;
  const numero = conv ? (await numerosPermitidos(ctx)).find((n) => n.instancia === conv.instance_id) : undefined;
  if (!conv || !numero) return { texto: "Conversa não encontrada nos números oficiais liberados." };
  return { texto: `Abri a conversa (número ${numero.nome}).`, navegar: { rota: rotaDoRegistro("conversa", conv.id), rotulo: `Conversa · ${numero.nome}` } };
}

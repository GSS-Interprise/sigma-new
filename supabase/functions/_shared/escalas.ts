// Regras puras das escalas do Dr. Escala no MCP dos sócios (docs/arquitetura/claude-socios-gss.md §3c).
// Sem banco: datas em hora de Brasília, busca de hospital pelo jeito que o sócio fala e o texto
// que volta para o Claude. Usado por supabase/functions/sigma-mcp. Testes: escalas_test.ts (deno test).

// Tempo e acento moraram aqui até o protocolo do agente (T1); seguem exportados daqui para quem já importa.
import { diaBR, hora, semAcento } from "./agente/tempo.ts";
export { diaBR, hojeBR, hora, lerData, lerMomento, momentoBR, periodoValido, semAcento, somaDias, TZ } from "./agente/tempo.ts";

// ---- hospitais -------------------------------------------------------------------------------------------

const PARTICULAS = new Set(["de", "do", "da", "dos", "das", "e"]);

export type Local = { id: number; nome: string; cidade: string | null };

/** Local de teste do Dr. Escala ("LOCAL TESTE ...") nunca aparece para o sócio: tinha furos falsos. */
export const ehLocalTeste = (nome: string) => semAcento(nome).includes("local teste");

/**
 * Acha o hospital pelo jeito que o sócio fala, do mais preciso para o mais solto:
 * nome exato → trecho do nome/cidade → todas as palavras → iniciais ("hro" = Hospital Regional do Oeste).
 * Devolve todos os que casam no primeiro nível que achar algo.
 */
export function acharHospitais(locais: Local[], busca: string): Local[] {
  const q = semAcento(busca);
  if (!q) return [];
  const texto = (l: Local) => semAcento(`${l.nome} ${l.cidade ?? ""}`);
  const exato = locais.filter((l) => semAcento(l.nome) === q);
  if (exato.length) return exato;
  const contem = locais.filter((l) => texto(l).includes(q));
  if (contem.length) return contem;
  const palavras = q.split(/\s+/);
  const todas = locais.filter((l) => palavras.every((p) => texto(l).includes(p)));
  if (todas.length) return todas;
  const sigla = q.replace(/\s/g, "");
  if (sigla.length < 2) return [];
  return locais.filter((l) => {
    const ini = semAcento(l.nome).split(/[\s\-.]+/).filter((w) => w && !PARTICULAS.has(w)).map((w) => w[0]).join("");
    return ini.startsWith(sigla);
  });
}

export const MAX_HOSPITAIS = 6;

/** null = sem filtro; [] + aviso = nada a consultar (não achou ou ambíguo demais). */
export function resolverBusca(locais: Local[], busca: unknown): { ids: number[] | null; aviso?: string } {
  const b = String(busca ?? "").trim();
  if (!b) return { ids: null };
  const achados = acharHospitais(locais, b);
  if (achados.length === 0) {
    return { ids: [], aviso: `Nenhum hospital do Dr. Escala casa com "${b}". Use escalas_hospitais para ver a lista.` };
  }
  if (achados.length > MAX_HOSPITAIS) {
    return {
      ids: [],
      aviso: `"${b}" casa com ${achados.length} hospitais. Seja mais específico. Alguns: ${achados.slice(0, 10).map((l) => l.nome).join("; ")}`,
    };
  }
  return { ids: achados.map((l) => l.id) };
}

// ---- texto da resposta ----------------------------------------------------------------------------------

export type Plantao = {
  id: number; data: string; inicio: string; fim: string | null; local_id: number; hospital: string | null;
  setor: string | null; profissional_nome: string | null; profissional_crm: string | null; situacao: string | null;
  tipo: string | null; furo: boolean;
};

export function linhaPlantao(p: Plantao, comHospital = false): string {
  const quem = p.furo ? "**DESCOBERTO**" : `${p.profissional_nome ?? "sem nome"}${p.profissional_crm ? ` (CRM ${p.profissional_crm})` : ""}`;
  const extra = [p.tipo, p.situacao && !p.furo ? p.situacao : null].filter(Boolean).join(", ");
  return `- ${hora(p.inicio)}–${hora(p.fim)}${comHospital ? ` · ${p.hospital}` : ""} · ${p.setor ?? "sem setor"}: ${quem}${extra ? ` (${extra})` : ""}`;
}

/** Plantões já ordenados por data (e hospital) viram blocos "### dia [· hospital]". */
export function agrupar(rows: Plantao[], comHospitalNoTitulo: boolean): string {
  const out: string[] = [];
  let chave = "";
  for (const p of rows) {
    const k = comHospitalNoTitulo ? `${p.data}|${p.hospital}` : p.data;
    if (k !== chave) {
      chave = k;
      out.push(`\n### ${diaBR(p.data)}${comHospitalNoTitulo ? ` · ${p.hospital}` : ""}`);
    }
    out.push(linhaPlantao(p));
  }
  return out.join("\n");
}

/** Contagem por hospital para o resumo dos descobertos, do que tem mais para o que tem menos. */
export function resumoPorHospital(rows: Plantao[]): string {
  const porHosp = new Map<string, number>();
  for (const r of rows) porHosp.set(r.hospital ?? "?", (porHosp.get(r.hospital ?? "?") || 0) + 1);
  return [...porHosp.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([n, c]) => `${n}: ${c}`).join("; ");
}

/** Busca por médico: 3+ dígitos e no máximo a UF em letras ("12.345/SC") é CRM; o resto é nome sem curinga do ilike. */
export function filtroProfissional(p: string): { coluna: "profissional_crm" | "profissional_nome"; padrao: string } {
  const s = String(p || "").trim();
  if (s.replace(/\D/g, "").length >= 3 && s.replace(/[^a-z]/gi, "").length <= 2) return { coluna: "profissional_crm", padrao: `%${s.replace(/\D/g, "")}%` };
  return { coluna: "profissional_nome", padrao: `%${s.replace(/[%_]/g, "")}%` };
}

// ---- furo e calendário (pendência da reunião com Heron e Ramone, 01/12/2026) ------------------------------
// O Claude resumia o furo como "1 furo no Marieta" e o sócio precisava perguntar de novo quando e onde. Cada linha
// de furo agora carrega dia, horário, hospital e setor sozinha: se o Claude copiar só a linha, a informação vai junto.

/** "- dom 07/12/2026, 19:00–07:00 · Marieta · Sobreaviso Tomografia (Sobreaviso)" */
export function linhaFuro(p: Plantao): string {
  return `- ${diaBR(p.data)}, ${hora(p.inicio)}–${hora(p.fim)} · ${p.hospital ?? "?"} · ${p.setor ?? "sem setor"}${p.tipo ? ` (${p.tipo})` : ""}`;
}

/** Furos (já ordenados por data) agrupados por hospital, cada linha completa. */
export function furosPorHospital(rows: Plantao[]): string {
  const porHosp = new Map<string, Plantao[]>();
  for (const r of rows) {
    const k = r.hospital ?? "?";
    porHosp.set(k, [...(porHosp.get(k) || []), r]);
  }
  return [...porHosp.entries()].sort((x, y) => x[0].localeCompare(y[0]))
    .map(([h, ps]) => `\n### ${h} (${ps.length})\n${ps.map(linhaFuro).join("\n")}`).join("\n");
}

export const MAX_DIAS_CALENDARIO = 7;
const celula = (s: string) => s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
const primeiroEUltimo = (n: string | null) => {
  const p = String(n ?? "").trim().split(/\s+/).filter(Boolean);
  return p.length <= 2 ? p.join(" ") : `${p[0]} ${p[p.length - 1]}`;
};

/**
 * Escala em formato de calendário (pedido da Ramone): uma tabela por hospital, setores nas linhas e dias nas
 * colunas, com o horário e o médico em cada célula e o furo em destaque. Só até 7 dias: mais que isso a tabela
 * fica larga demais para ler no chat, e o mês inteiro vai pela imagem (escalas_imagem).
 */
export function calendario(rows: Plantao[], dias: string[]): string {
  const porHosp = new Map<string, Plantao[]>();
  for (const r of rows) porHosp.set(r.hospital ?? "?", [...(porHosp.get(r.hospital ?? "?") || []), r]);
  const cab = `| Setor | ${dias.map((d) => diaBR(d).slice(0, 9)).join(" | ")} |\n|---|${dias.map(() => "---").join("|")}|`;
  const blocos: string[] = [];
  for (const [h, ps] of [...porHosp.entries()].sort((x, y) => x[0].localeCompare(y[0]))) {
    const setores = [...new Set(ps.map((p) => p.setor ?? "sem setor"))].sort((a, b) => a.localeCompare(b));
    const linhas = setores.map((s) => {
      const cels = dias.map((d) => ps.filter((p) => (p.setor ?? "sem setor") === s && p.data === d)
        .sort((a, b) => a.inicio.localeCompare(b.inicio) || a.id - b.id)
        .map((p) => `${hora(p.inicio)}–${hora(p.fim)} ${p.furo ? "**FURO**" : primeiroEUltimo(p.profissional_nome) || "sem nome"}`)
        .join("<br>") || "—");
      return `| ${celula(s)} | ${cels.map(celula).join(" | ")} |`;
    });
    blocos.push(`\n### ${h}\n${cab}\n${linhas.join("\n")}`);
  }
  return blocos.join("\n");
}

/** Dias de ini a fim (inclusive), AAAA-MM-DD. */
export function diasEntre(ini: string, fim: string): string[] {
  const out: string[] = [];
  for (let d = new Date(ini + "T12:00:00Z"); d.toISOString().slice(0, 10) <= fim; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

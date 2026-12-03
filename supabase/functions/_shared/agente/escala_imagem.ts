// Imagem da escala mensal de um hospital (pedido do Heron: "o Claude gerar a foto da escala"). 03/12/2026.
// Duas partes: `svgEscala` (puro, testado em escala_imagem_test.ts) desenha a grade do mês igual à "escala mensal" do
// Dr. Escala, um calendário por setor; `pngDeSvg` converte em PNG com o resvg (WebAssembly), porque o WhatsApp e o
// Claude mostram PNG e não SVG.
//
// Pegadinhas:
// - O resvg em WebAssembly não enxerga fonte do sistema: sem `fontBuffers` o texto some da imagem. A fonte (Inter) e o
//   .wasm vêm do jsDelivr na 1ª chamada da instância e ficam em memória; versões fixas para a imagem não mudar sozinha.
// - Hora sempre em Brasília (hora() do tempo.ts): o plantão das 19h é 22h em UTC.
import { hora } from "./tempo.ts";

export type PlantaoImagem = {
  data: string; inicio: string; fim: string | null; setor: string | null; profissional_nome: string | null; furo: boolean;
};

const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const SEMANA = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

const COR = { tinta: "#0f172a", fraco: "#64748b", linha: "#e2e8f0", fundoDia: "#ffffff", foraMes: "#f8fafc", titulo: "#011D31",
  furo: "#b91c1c", fundoFuro: "#fee2e2", cabecalho: "#f1f5f9", fimDeSemana: "#fbfcfe" };
const LARGURA = 1400, MARGEM = 32, COL = (LARGURA - 2 * MARGEM) / 7;
const ALT_LINHA = 18, TOPO_CELULA = 30, MAX_LINHAS = 8;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "Viviane Cawahisa Celidonio" vira "Viviane Celidonio": a célula tem ~24 caracteres. */
export function nomeCurto(nome: string | null, max = 17): string {
  const p = String(nome ?? "").trim().split(/\s+/).filter(Boolean);
  if (!p.length) return "sem nome";
  let s = p.length > 1 ? `${p[0]} ${p[p.length - 1]}` : p[0];
  // Sobrenome é o que a equipe usa para achar o médico: abrevia o primeiro nome antes de cortar.
  if (s.length > max && p.length > 1) s = `${p[0][0]}. ${p[p.length - 1]}`;
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** "08h–17:30"; início e fim na mesma hora (00h–00h, 08h–08h) é plantão de 24 h. */
export function faixaHoras(inicio: string, fim: string | null): string {
  const i = hora(inicio), f = hora(fim);
  if (fim && i === f) return `24h (${i.replace(":00", "h")})`;
  return `${i.replace(":00", "h")}–${f.replace(":00", "h")}`;
}

/** "AAAA-MM", "MM/AAAA", "outubro", "outubro de 2026", "este mês", "próximo mês". Sem ano: o ano de hoje. */
export function lerMes(v: unknown, hoje: string): string {
  const s = String(v ?? "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const anoHoje = Number(hoje.slice(0, 4)), mesHoje = Number(hoje.slice(5, 7));
  const fmt = (a: number, m: number) => `${a}-${String(m).padStart(2, "0")}`;
  if (!s || s === "este mes" || s === "mes atual") return fmt(anoHoje, mesHoje);
  if (s.startsWith("proximo")) return mesHoje === 12 ? fmt(anoHoje + 1, 1) : fmt(anoHoje, mesHoje + 1);
  if (s.startsWith("mes passado") || s.startsWith("ultimo")) return mesHoje === 1 ? fmt(anoHoje - 1, 12) : fmt(anoHoje, mesHoje - 1);
  let m = s.match(/^(\d{4})-(\d{1,2})$/);
  if (m && +m[2] >= 1 && +m[2] <= 12) return fmt(+m[1], +m[2]);
  m = s.match(/^(\d{1,2})\/(\d{4})$/);
  if (m && +m[1] >= 1 && +m[1] <= 12) return fmt(+m[2], +m[1]);
  const semAc = MESES.map((x) => x.normalize("NFD").replace(/[̀-ͯ]/g, ""));
  const i = semAc.findIndex((x) => s.startsWith(x) || (s.length >= 3 && x.startsWith(s.slice(0, 3)) && /^[a-z]+/.test(s)));
  if (i >= 0) {
    const ano = s.match(/(\d{4})/);
    return fmt(ano ? +ano[1] : anoHoje, i + 1);
  }
  throw new Error(`mês inválido: ${v} (use AAAA-MM, MM/AAAA ou o nome do mês)`);
}

export const nomeMes = (mes: string) => `${MESES[Number(mes.slice(5, 7)) - 1]} de ${mes.slice(0, 4)}`;

/** Último dia do mês (AAAA-MM-DD). */
export function fimDoMes(mes: string): string {
  const [a, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
}

/** Semanas do mês (domingo a sábado); null = dia de outro mês. */
function semanas(mes: string): (string | null)[][] {
  const [a, m] = mes.split("-").map(Number);
  const dias = Number(fimDoMes(mes).slice(8));
  const primeiro = new Date(Date.UTC(a, m - 1, 1)).getUTCDay();
  const celulas: (string | null)[] = Array(primeiro).fill(null);
  for (let d = 1; d <= dias; d++) celulas.push(`${mes}-${String(d).padStart(2, "0")}`);
  while (celulas.length % 7) celulas.push(null);
  const out: (string | null)[][] = [];
  for (let i = 0; i < celulas.length; i += 7) out.push(celulas.slice(i, i + 7));
  return out;
}

function texto(x: number, y: number, s: string, o: { tam?: number; peso?: number; cor?: string; ancora?: string } = {}) {
  return `<text x="${x}" y="${y}" font-family="Inter" font-size="${o.tam ?? 13}" font-weight="${o.peso ?? 400}" fill="${o.cor ?? COR.tinta}"${o.ancora ? ` text-anchor="${o.ancora}"` : ""}>${esc(s)}</text>`;
}

/** Um calendário do mês para um setor; devolve o SVG do bloco e a altura usada. */
function blocoSetor(setor: string, mes: string, plantoes: PlantaoImagem[], y0: number): { svg: string; altura: number } {
  const porDia = new Map<string, PlantaoImagem[]>();
  for (const p of plantoes) porDia.set(p.data, [...(porDia.get(p.data) || []), p]);
  const furos = plantoes.filter((p) => p.furo).length;
  const partes: string[] = [];
  let y = y0;
  partes.push(texto(MARGEM, y + 22, setor, { tam: 20, peso: 700, cor: COR.titulo }));
  partes.push(texto(LARGURA - MARGEM, y + 22, `${plantoes.length} plantões${furos ? ` · ${furos} sem médico` : ""}`,
    { tam: 14, cor: furos ? COR.furo : COR.fraco, peso: furos ? 700 : 400, ancora: "end" }));
  y += 36;
  partes.push(`<rect x="${MARGEM}" y="${y}" width="${LARGURA - 2 * MARGEM}" height="28" fill="${COR.cabecalho}"/>`);
  SEMANA.forEach((d, i) => partes.push(texto(MARGEM + i * COL + COL / 2, y + 19, d, { tam: 13, peso: 700, cor: COR.fraco, ancora: "middle" })));
  y += 28;
  for (const semana of semanas(mes)) {
    const linhasSemana = Math.max(2, ...semana.map((d) => Math.min((d && porDia.get(d)?.length) || 0, MAX_LINHAS + 1)));
    const alt = TOPO_CELULA + linhasSemana * ALT_LINHA + 8;
    semana.forEach((dia, i) => {
      const x = MARGEM + i * COL;
      const fundo = dia ? (i === 0 || i === 6 ? COR.fimDeSemana : COR.fundoDia) : COR.foraMes;
      partes.push(`<rect x="${x}" y="${y}" width="${COL}" height="${alt}" fill="${fundo}" stroke="${COR.linha}"/>`);
      if (!dia) return;
      partes.push(texto(x + 10, y + 21, String(Number(dia.slice(8))), { tam: 15, peso: 700 }));
      const lista = [...(porDia.get(dia) || [])].sort((p, q) => p.inicio.localeCompare(q.inicio) || Number(p.furo) - Number(q.furo));
      const mostra = lista.length > MAX_LINHAS + 1 ? lista.slice(0, MAX_LINHAS) : lista;
      mostra.forEach((p, k) => {
        const ly = y + TOPO_CELULA + k * ALT_LINHA;
        const faixa = faixaHoras(p.inicio, p.fim);
        if (p.furo) partes.push(`<rect x="${x + 4}" y="${ly + 1}" width="${COL - 8}" height="${ALT_LINHA - 2}" rx="3" fill="${COR.fundoFuro}"/>`);
        partes.push(texto(x + 8, ly + 14, faixa, { tam: 12, cor: p.furo ? COR.furo : COR.fraco }));
        partes.push(texto(x + 8 + 72, ly + 14, p.furo ? "SEM MÉDICO" : nomeCurto(p.profissional_nome),
          { tam: 12, peso: p.furo ? 700 : 500, cor: p.furo ? COR.furo : COR.tinta }));
      });
      if (mostra.length < lista.length) {
        partes.push(texto(x + 8, y + TOPO_CELULA + MAX_LINHAS * ALT_LINHA + 14, `+${lista.length - mostra.length} plantões`, { tam: 12, peso: 700, cor: COR.fraco }));
      }
    });
    y += alt;
  }
  return { svg: partes.join(""), altura: y - y0 };
}

/** SVG da escala do mês: cabeçalho, um calendário por setor e o rodapé com a fonte e a hora da sincronização. */
export function svgEscala(o: { hospital: string; mes: string; setores: { nome: string; plantoes: PlantaoImagem[] }[]; rodape: string }): string {
  const partes: string[] = [];
  let y = MARGEM;
  partes.push(texto(MARGEM, y + 26, o.hospital, { tam: 26, peso: 700, cor: COR.titulo }));
  const titulo = `Escala de ${nomeMes(o.mes)}`;
  partes.push(texto(MARGEM, y + 54, titulo.charAt(0).toUpperCase() + titulo.slice(1), { tam: 16, cor: COR.fraco }));
  y += 76;
  for (const s of o.setores) {
    const b = blocoSetor(s.nome, o.mes, s.plantoes, y);
    partes.push(b.svg);
    y += b.altura + 28;
  }
  partes.push(texto(MARGEM, y + 4, o.rodape, { tam: 12, cor: COR.fraco }));
  const altura = y + 24;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${LARGURA}" height="${altura}" viewBox="0 0 ${LARGURA} ${altura}">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>${partes.join("")}</svg>`;
}

// ---- SVG -> PNG -------------------------------------------------------------------------------------------

const WASM = "https://cdn.jsdelivr.net/npm/@resvg/resvg-wasm@2.6.2/index_bg.wasm";
const FONTES = [
  "https://cdn.jsdelivr.net/fontsource/fonts/inter@5.1.0/latin-400-normal.ttf",
  "https://cdn.jsdelivr.net/fontsource/fonts/inter@5.1.0/latin-500-normal.ttf",
  "https://cdn.jsdelivr.net/fontsource/fonts/inter@5.1.0/latin-700-normal.ttf",
];
let pronto: Promise<{ Resvg: any; fontes: Uint8Array[] }> | null = null;

async function preparar() {
  // esm.sh e não npm: o repositório tem package.json, e o `deno test` procuraria o pacote no node_modules.
  const mod = await import("https://esm.sh/@resvg/resvg-wasm@2.6.2");
  await mod.initWasm(fetch(WASM));
  const fontes = await Promise.all(FONTES.map(async (u) => {
    const r = await fetch(u);
    if (!r.ok) throw new Error(`fonte da imagem indisponível (${r.status})`);
    return new Uint8Array(await r.arrayBuffer());
  }));
  return { Resvg: mod.Resvg, fontes };
}

export async function pngDeSvg(svg: string): Promise<Uint8Array> {
  pronto ??= preparar().catch((e) => { pronto = null; throw e; });
  const { Resvg, fontes } = await pronto;
  return new Resvg(svg, { font: { fontBuffers: fontes, defaultFontFamily: "Inter", loadSystemFonts: false } }).render().asPng();
}

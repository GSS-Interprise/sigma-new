// Lê prazo e rescisão do texto de um contrato de médico (Projeto Ramone 5, 10/12/2026).
// Pedido da Ramone (reunião 08/12): "alerta desses contratos que estão vencendo" e "cada um é uma negociação diferente em
// relação à rescisão". Os contratos da GSS seguem o modelo com "CLÁUSULA QUARTA – PRAZO E RESCISÃO", em três formas:
//   "firmado pelo prazo inicial de 12 (doze) meses ... renovando-se automaticamente"  -> prazo + renovação
//   "firmado até 28/02/2027"                                                          -> data final
//   "firmado pelo prazo das 00hrs do dia 02/04/2025 e finalizando às 07hrs 02/04/2025" -> plantão único
// Leitura por regra, não por IA: o modelo é fixo e o resultado precisa ser o mesmo toda vez (a cláusula inteira vai
// junto para a tela, então quem decide é a pessoa lendo o texto, não o número extraído).
// Usado por medico-contrato-ler (contrato novo) e pelo script de carga inicial.

const MESES: Record<string, number> = {
  janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6,
  julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
};

export type PrazoContrato = {
  doc_tipo: "contrato" | "aditivo" | "distrato" | "rescisao" | "outro";
  codigo: string | null; // identificação do contrato (ex.: RD93-102025); no aditivo/distrato, a do contrato original
  inicio: string | null; // data de assinatura (AAAA-MM-DD)
  fim: string | null; // fim do prazo inicial (AAAA-MM-DD)
  prazo_qtd: number | null;
  prazo_unidade: "dias" | "meses" | "anos" | null;
  indeterminado: boolean;
  renova_auto: boolean | null;
  aviso_previo: string | null; // "60 dias", "24 horas"
  clausula: string | null; // trecho da cláusula de prazo e rescisão, para mostrar na tela
};

const norm = (s: string) =>
  (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ");

const iso = (a: number, m: number, d: number) =>
  `${a}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

function dataValida(a: number, m: number, d: number) {
  return a >= 2015 && a <= 2040 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

function somar(inicio: string, qtd: number, unidade: "dias" | "meses" | "anos"): string {
  const [a, m, d] = inicio.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  if (unidade === "dias") dt.setUTCDate(dt.getUTCDate() + qtd);
  else if (unidade === "meses") dt.setUTCMonth(dt.getUTCMonth() + qtd);
  else dt.setUTCFullYear(dt.getUTCFullYear() + qtd);
  return dt.toISOString().slice(0, 10);
}

// Tira do trecho o carimbo da assinatura eletrônica e o código de página que o PDF intercala no meio da cláusula.
function limparClausula(s: string) {
  // O código da página (RD185-112026) sai antes: senão o resto do código de validação o engole pela metade.
  return s
    .replace(/\b[A-Z]{2,4}\d{1,4}-\d{6}\b/g, " ")
    .replace(/\d*\s*Esse documento foi assinado por[\s\S]{0,300}?validate\/[A-Z0-9-]+(?:\s+[A-Z0-9]{5}\b)?/gi, " ")
    .replace(/GEST[AÃ]O\s+SERVI[CÇ]OS\s+SA[UÚ]DE/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function lerPrazoContrato(texto: string, arquivoNome: string): PrazoContrato {
  const x = norm(texto);
  const n = norm(arquivoNome);
  const cabeca = x.slice(0, 1500);

  const doc_tipo: PrazoContrato["doc_tipo"] =
    /procura[cç]|procurac_a_o|cess.o de cotas|dados dos profissionais|termo de compromisso|termo de substitui/.test(n) ? "outro"
      : /distrat/.test(n) || /\bdistrato\b/.test(cabeca) ? "distrato"
      : /rescis|aviso/.test(n) ? "rescisao"
      : /^ad\s?\d/.test(n) || /^ad\d/.test(n.replace(/^contrato assinado - /, "")) || /^aditivo|termo aditivo|\baditivo ao instrumento/.test(cabeca) ? "aditivo"
      : "contrato";

  // Código: no aditivo/distrato é o do contrato original ("sob identificação GN272-022026").
  const ref = x.match(/sob identifica[cç]?ao ([a-z]{2,4}\d{1,4}-?\d{2}-?\d{4})/);
  const proprio = (n + " " + cabeca).match(/\b([a-z]{2,4}\d{1,4}-\d{6})\b/);
  const codigo = (doc_tipo === "contrato" ? proprio?.[1] : ref?.[1] ?? proprio?.[1])?.toUpperCase() ?? null;

  // Assinatura: última data por extenso do texto (fica no fecho "Itajaí, 3 de novembro de 2025").
  let inicio: string | null = null;
  const porExtenso = [...x.matchAll(/(\d{1,2}) de (janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro) de (20\d\d)/g)];
  for (let i = porExtenso.length - 1; i >= 0 && !inicio; i--) {
    const [, d, mes, a] = porExtenso[i];
    if (dataValida(+a, MESES[mes], +d)) inicio = iso(+a, MESES[mes], +d);
  }
  // O código traz mês e ano (RD93-102025 = outubro de 2025). Vale sem data por extenso, ou quando a data achada é de mais
  // de um ano antes do código (o GN327 cita uma data de 2018 no corpo e foi assinado em 2026).
  const c = proprio?.[1].match(/-(\d{2})(20\d\d)$/);
  if (c && +c[1] >= 1 && +c[1] <= 12) {
    const doCodigo = iso(+c[2], +c[1], 1);
    const meses = (s: string) => +s.slice(0, 4) * 12 + +s.slice(5, 7);
    if (!inicio || meses(doCodigo) - meses(inicio) > 12) inicio = doCodigo;
  }

  let prazo_qtd: number | null = null;
  let prazo_unidade: PrazoContrato["prazo_unidade"] = null;
  let fim: string | null = null;
  const indeterminado = /prazo indeterminado/.test(x);

  // "firmado até 28/02/2027", "firmado até a data de 28/02/2026", "pelo prazo de 14/11/2025 até 16/11/2025",
  // "finalizando às 07hrs 02/04/2025".
  const ate = x.match(/firmad[oa] (?:ate|pelo prazo de \d{1,2}\/\d{1,2}\/20\d\d ate) (?:a data de |o dia )?(\d{1,2})\/(\d{1,2})\/(20\d\d)/)
    || x.match(/finalizando[^.]{0,40}?(\d{1,2})\/(\d{1,2})\/(20\d\d)/);
  if (ate && dataValida(+ate[3], +ate[2], +ate[1])) fim = iso(+ate[3], +ate[2], +ate[1]);
  // "vigorará da data de sua assinatura até o dia 15 de fevereiro de 2027"
  const ateExtenso = x.match(/(?:vigorara|firmad[oa])[^.]{0,80}? ate (?:o dia |a data de )?(\d{1,2}) de (janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro) de (20\d\d)/);
  if (!fim && ateExtenso && dataValida(+ateExtenso[3], MESES[ateExtenso[2]], +ateExtenso[1])) {
    fim = iso(+ateExtenso[3], MESES[ateExtenso[2]], +ateExtenso[1]);
  }

  const p = x.match(/firmad[oa] (?:pelo prazo (?:inicial )?de|por(?: um)?(?: prazo(?: inicial)? de)?)\s*(\d+)\s*(?:\([^)]*\))?\s*(meses|mes|dias|anos|ano)\b/)
    || x.match(/(?:prazo|vigencia) (?:inicial |determinada? )?de (\d+)\s*(?:\([^)]*\))?\s*(meses|mes|dias|anos|ano)\b/);
  if (p) {
    prazo_qtd = +p[1];
    prazo_unidade = p[2].startsWith("mes") ? "meses" : p[2].startsWith("ano") ? "anos" : "dias";
    if (!fim && inicio) fim = somar(inicio, prazo_qtd, prazo_unidade);
  }

  const renova_auto = /renovando-se automaticamente|renovad[oa] automaticamente|renovacao automatica|prorrogad[oa] automaticamente|prorrogando-se automaticamente/.test(x)
    ? true
    : /encerrando-se automaticamente|encerrad[oa] automaticamente/.test(x) ? false : null;

  const av = x.match(/antecedencia (?:minima )?de (\d+)\s*(?:\([^)]*\))?\s*(dias|horas|meses)/)
    || x.match(/aviso previo (?:minimo )?de (\d+)\s*(?:\([^)]*\))?\s*(dias|horas|meses)/);
  const aviso_previo = av ? `${av[1]} ${av[2]}` : null;

  // Trecho original (com acento) da cláusula de prazo e rescisão, até a próxima cláusula.
  let clausula: string | null = null;
  const ini = texto.search(/CL[AÁ]USULA\s+\S+\s*[–-]\s*(DO\s+)?PRAZO/i);
  if (ini >= 0) {
    const resto = texto.slice(ini);
    const prox = resto.slice(20).search(/CL[AÁ]USULA\s+\S+\s*[–-]/i);
    clausula = limparClausula(resto.slice(0, prox > 0 ? prox + 20 : 2000)).slice(0, 2000);
  }

  return { doc_tipo, codigo, inicio, fim, prazo_qtd, prazo_unidade, indeterminado, renova_auto, aviso_previo, clausula };
}

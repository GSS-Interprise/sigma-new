import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { escolherPaginas, historicoDoLugar, lerResposta, montarPedido, palavrasChave, termosDoLugar, perguntaDoComentario, temMarca, textoDoCard, type Pagina } from "./licitacao_agente.ts";

Deno.test("marca e pergunta: @agente em qualquer lugar, sem confundir com e-mail", () => {
  assertEquals(temMarca("@agente exige RQE?"), true);
  assertEquals(temMarca("Bianca, pergunta pro @Agente: paga retorno?"), true);
  assertEquals(temMarca("mandei para fulano@agente.com"), false);
  assertEquals(perguntaDoComentario("@agente: exige RQE?"), "exige RQE?");
});

Deno.test("palavras-chave: sem acento, sem palavra vazia, raiz curta", () => {
  assertEquals(palavrasChave("O edital exige RQE do médico?"), ["rqe", "medico"]);
  assertEquals(palavrasChave("qual o prazo de impugnação"), ["prazo", "impugn"]);
});

const pg = (arquivo: string, pagina: number, texto: string): Pagina => ({ arquivo, pagina, texto });

Deno.test("edital pequeno vai inteiro", () => {
  const ps = [pg("Edital", 1, "objeto"), pg("TR", 1, "RQE")];
  assertEquals(escolherPaginas(ps, "exige RQE?", 1000), { paginas: ps, inteiro: true });
});

Deno.test("edital grande: páginas do assunto e a seguinte, na ordem do arquivo", () => {
  const enche = "x".repeat(300);
  const ps = [pg("Edital", 1, enche), pg("Edital", 2, enche + " RQE exigido"), pg("Edital", 3, enche), pg("Edital", 4, enche), pg("TR", 1, enche + " rqe rqe")];
  const r = escolherPaginas(ps, "exige RQE?", 1000);
  assertEquals(r.inteiro, false);
  assertEquals(r.paginas.map((p) => `${p.arquivo}${p.pagina}`), ["Edital2", "Edital3", "TR1"]);
  // poucas páginas casam: o resto do espaço vai para o começo do arquivo
  assertEquals(escolherPaginas(ps, "exige RQE?", 1300).paginas.map((p) => `${p.arquivo}${p.pagina}`), ["Edital1", "Edital2", "Edital3", "TR1"]);
});

Deno.test("pergunta que não casa: começo dos arquivos até o limite", () => {
  const ps = [1, 2, 3, 4].map((n) => pg("Edital", n, "y".repeat(400)));
  assertEquals(escolherPaginas(ps, "zzz?", 900).paginas.map((p) => p.pagina), [1, 2]);
});

Deno.test("pedido marca arquivo e página de cada trecho", () => {
  const t = montarPedido({ titulo: "PE 5", numero_edital: "5/2026", orgao: "PM X" }, "exige RQE?", { paginas: [pg("TR", 7, "RQE")], inteiro: true });
  assertEquals(t.includes("=== TR · p. 7 ===\nRQE"), true);
  assertEquals(t.includes("PERGUNTA: exige RQE?"), true);
});

Deno.test("resposta: aceita texto com JSON, limpa citação e recusa vazio", () => {
  const r = lerResposta('aqui: {"encontrou": true, "resposta": "Sim, exige RQE.", "citacoes": [{"arquivo": "TR", "item": "5.2", "pagina": "12"}, {"x": 1}]}');
  assertEquals(r, { encontrou: true, resposta: "Sim, exige RQE.", citacoes: [{ arquivo: "TR", item: "5.2", pagina: 12 }] });
  assertThrows(() => lerResposta({ resposta: " " }));
  assertEquals(textoDoCard(r, "exige RQE?"), "Pergunta: exige RQE?\n\nSim, exige RQE.\n\nFonte: TR, item 5.2, p. 12");
});

Deno.test("lugar do card: só palavras que identificam o órgão", () => {
  assertEquals(termosDoLugar("Prefeitura Municipal de Pelotas", "Pelotas/RS"), ["pelotas"]);
  assertEquals(termosDoLugar("Secretaria da Saúde do Estado da Bahia", null), ["bahia"]);
  assertEquals(termosDoLugar("Hospital Regional", ""), []);
});

Deno.test("histórico: só trecho que cita o lugar, no máximo 4, cortado", () => {
  const t = (trecho: string) => ({ titulo: "Reunião diretoria", tipo: "reuniao", data_evento: "2026-12-02", trecho });
  const r = historicoDoLugar([t("A prefeitura de Itajaí paga em dia"), t("Em Pelotas o pagamento atrasou 90 dias"), t("p".repeat(1000) + " pelotas")], ["pelotas"]);
  assertEquals(r.length, 2);
  assertEquals(r[0].trecho, "Em Pelotas o pagamento atrasou 90 dias");
  assertEquals(r[1].trecho.length, 901);
  assertEquals(historicoDoLugar([t("Pelotas")], []), []);
});

Deno.test("histórico vai num bloco separado do edital, com documento e data", () => {
  const h = [{ titulo: "Ata diretoria", tipo: "ata", data_evento: "2026-12-02", trecho: "Pelotas atrasa" }];
  const t = montarPedido({ orgao: "PM Pelotas" }, "prazo?", { paginas: [pg("Edital", 1, "prazo")], inteiro: true }, h);
  assertEquals(t.includes("HISTÓRICO INTERNO DA GSS"), true);
  assertEquals(t.includes("--- Ata diretoria · ata · 02/12/2026 ---\nPelotas atrasa"), true);
  assertEquals(montarPedido({}, "prazo?", { paginas: [pg("Edital", 1, "prazo")], inteiro: true }).includes("HISTÓRICO"), false);
});

Deno.test("atenção sai em linha própria, depois da fonte", () => {
  const r = lerResposta({ encontrou: true, resposta: "10 dias.", citacoes: [{ arquivo: "Edital", pagina: 3 }], atencao: "Ata de 02/12: Pelotas atrasou pagamento." });
  assertEquals(textoDoCard(r, "prazo?"), "Pergunta: prazo?\n\n10 dias.\n\nFonte: Edital, p. 3\n\nAtenção (histórico interno da GSS, não é o edital): Ata de 02/12: Pelotas atrasou pagamento.");
  assertEquals(lerResposta({ resposta: "x", atencao: "null" }).atencao, undefined);
});

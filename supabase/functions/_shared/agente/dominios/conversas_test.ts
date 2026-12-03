import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { casarNumeros, conversas, devedores, donoPainel, filtrarNumeros, escolherPessoa, gerarCodigo, grupoPendente, hashCodigo, janelaAberta, type LinhaPainel, lerPeriodo, nomePendente, quando, remetente, textoMensagem } from "./conversas.ts";
import { ErroFerramenta } from "../tipos.ts";
import { validarRegistro } from "../registro.ts";

const insts = [
  { id: "i1", phone_number: "5547999990001" },
  { id: "i2", phone_number: "+55 47 99999-0002" },
  { id: "i3", phone_number: "5547999990003" },
  { id: "i4", phone_number: "5547999990004" },
];
const conexoes = [
  { id: "c1", phone_e164: "+5547999990001", display_name: "Escalas  GSS", uso: "escalas", responsavel_id: "p1" },
  { id: "c2", phone_e164: "+5547999990002", display_name: "Prospecção 2", uso: "prospeccao", responsavel_id: null },
  { id: "c3", phone_e164: "+5547999990003", display_name: "Celular do Fulano", uso: "pessoal", responsavel_id: "p1" },
  { id: "c4", phone_e164: "+5547999990004", display_name: "Ambulatório", uso: "ambulatorio", responsavel_id: null },
];
const nomes = new Map([["p1", "Danilo Souza"]]);

Deno.test("números: pessoal e sem cadastro ficam de fora, ambulatório entra; ordem por nome", () => {
  const ns = casarNumeros(insts, conexoes, nomes);
  assertEquals(ns.map((n) => n.instancia), ["i4", "i1", "i2"]);
  assertEquals(ns[1], { instancia: "i1", nome: "Escalas GSS", uso: "escalas", responsavel: "Danilo Souza", final: "0001" });
  assertEquals(ns[2].responsavel, null);
});

Deno.test("números: filtro por uso, nome, final e responsável; uso inválido é erro claro", () => {
  const ns = casarNumeros(insts, conexoes, nomes);
  assertEquals(filtrarNumeros(ns, { uso: "escalas" }).map((n) => n.instancia), ["i1"]);
  assertEquals(filtrarNumeros(ns, { uso: "Prospecção" }).map((n) => n.instancia), ["i2"]);
  assertEquals(filtrarNumeros(ns, { numero: "escalas" }).map((n) => n.instancia), ["i1"]);
  assertEquals(filtrarNumeros(ns, { numero: "0002" }).map((n) => n.instancia), ["i2"]);
  assertEquals(filtrarNumeros(ns, { pessoa: "danilo" }).map((n) => n.instancia), ["i1"]);
  assertEquals(filtrarNumeros(ns, {}).length, 3);
  assertThrows(() => filtrarNumeros(ns, { uso: "pessoal" }), ErroFerramenta);
  assertEquals(filtrarNumeros(ns, { uso: "ambulatório" }).map((n) => n.instancia), ["i4"]);
});

Deno.test("texto: áudio não é transcrito, mídia leva legenda, uma linha e corte em 600", () => {
  assertEquals(textoMensagem("audio", "[Mensagem de voz]"), "[áudio]");
  assertEquals(textoMensagem("audio", "[audio]", null, "Pode mandar\n os detalhes"), "[áudio] (transcrição) Pode mandar os detalhes");
  assertEquals(textoMensagem("audio", null, null, "[sem fala]"), "[áudio]");
  assertEquals(textoMensagem("image", "[Imagem]", "escala de dezembro"), "[Imagem] escala de dezembro");
  assertEquals(textoMensagem("image", "", null), "[imagem]");
  assertEquals(textoMensagem("document", "[Documento: nf.pdf]"), "[Documento: nf.pdf]");
  assertEquals(textoMensagem("text", "oi\n\n  tudo   bem?"), "oi tudo bem?");
  assertEquals(textoMensagem("text", ""), "[mensagem vazia]");
  const longo = textoMensagem("text", "a".repeat(700));
  assertEquals(longo.length, 600);
  assertEquals(longo.endsWith("…"), true);
});

Deno.test("hora: absoluta em Brasília (nada de 'há X min', que muda entre chamadas)", () => {
  assertEquals(quando("2026-11-24T02:30:00Z"), "23/11 23:30");
  assertEquals(quando("2026-11-24T15:05:00Z"), "24/11 12:05");
});

Deno.test("período: dias de Brasília; passado é fechado, até hoje é ao vivo; limite de 90 dias", () => {
  const agora = new Date("2026-11-24T02:00:00Z"); // 23/11 23:00 em Brasília
  const h = lerPeriodo({}, agora, 1);
  assertEquals([h.de, h.ate, h.aoVivo, h.rotulo], ["2026-11-23", "2026-11-23", true, "hoje"]);
  assertEquals(h.deIso, "2026-11-23T03:00:00.000Z");
  assertEquals(h.ateIso, agora.toISOString());
  const o = lerPeriodo({ de: "ontem", ate: "ontem" }, agora, 1);
  assertEquals([o.de, o.ate, o.aoVivo, o.deIso, o.ateIso, o.rotulo], ["2026-11-22", "2026-11-22", false, "2026-11-22T03:00:00.000Z", "2026-11-23T03:00:00.000Z", "em 22/11"]);
  const t = lerPeriodo({}, agora, 30);
  assertEquals([t.de, t.ate, t.rotulo], ["2026-10-25", "2026-11-23", "de 25/10 a hoje"]);
  assertThrows(() => lerPeriodo({ de: "2026-01-01" }, agora, 1), ErroFerramenta);
  assertThrows(() => lerPeriodo({ de: "2026-11-23", ate: "2026-11-20" }, agora, 1), ErroFerramenta);
  assertThrows(() => lerPeriodo({ de: "31/02" }, agora, 1), ErroFerramenta);
});

Deno.test("remetente: contato, pessoa da equipe, campanha ou GSS sem autor", () => {
  const p = new Map([["u1", "Ana"]]);
  assertEquals(remetente({ from_me: false, sent_by_user_id: null, campanha_lead_id: null }, "Dr. X", p), "Dr. X");
  assertEquals(remetente({ from_me: true, sent_by_user_id: "u1", campanha_lead_id: null }, "Dr. X", p), "GSS · Ana");
  assertEquals(remetente({ from_me: true, sent_by_user_id: null, campanha_lead_id: "c" }, "Dr. X", p), "GSS · campanha");
  assertEquals(remetente({ from_me: true, sent_by_user_id: null, campanha_lead_id: null }, "Dr. X", p), "GSS");
});

Deno.test("domínio conversas: prefixo, rotas para ferramentas que existem e só leitura", () => {
  validarRegistro([conversas]);
  const nomesF = new Set(conversas.ferramentas.map((f) => f.nome));
  for (const r of conversas.guia.rotas) assertEquals(nomesF.has(r.ferramenta), true, r.ferramenta);
  assertEquals([...nomesF].every((n) => n.startsWith("conversas_")), true);
});

// ---- conversas_pendentes (01/12/2026) ----
const linhaBase: LinhaPainel = {
  conversation_id: "c1", contato_nome: "Dra. Ana", contato_telefone: "5547999990009", numero: "5547936183416", numero_nome: null,
  dono_numero: "Carla", assumido_por: null, ultima_em: "2026-12-01T12:00:00Z", ultima_texto: "Qual o valor?", ultima_nossa: false,
  esperando_desde: "2026-12-01T12:00:00Z", ia_atuando: false, campanha: null, etapa_lead: null, resultado: null, resumo: null,
  objecao: null, meta_min: 10, fonte: "sigma", sugestao_id: null, sugestao_texto: null,
};
Deno.test("grupoPendente: urgente passou de 6x a meta; antes disso, esperando", () => {
  assertEquals(grupoPendente(linhaBase, new Date("2026-12-01T13:00:00Z")), "urgentes");
  assertEquals(grupoPendente(linhaBase, new Date("2026-12-01T12:30:00Z")), "esperando");
});
Deno.test("grupoPendente: lead quente sem dono vem antes; IA atuando e última nossa não são pendência", () => {
  assertEquals(grupoPendente({ ...linhaBase, resultado: "interessado" }, new Date("2026-12-01T13:00:00Z")), "lead_quente");
  assertEquals(grupoPendente({ ...linhaBase, resultado: "interessado", assumido_por: "Bruno" }, new Date("2026-12-01T13:00:00Z")), "urgentes");
  assertEquals(grupoPendente({ ...linhaBase, ia_atuando: true }, new Date("2026-12-01T13:00:00Z")), null);
  assertEquals(grupoPendente({ ...linhaBase, esperando_desde: null, ultima_nossa: true }, new Date("2026-12-01T13:00:00Z")), null);
});
// ---- conversas_devendo (03/12/2026): a faixa "Devendo resposta" do Painel ----
Deno.test("donoPainel: quem assumiu; situação (Médico do quadro, Respondido por...) volta ao dono do número", () => {
  assertEquals(donoPainel({ ...linhaBase, assumido_por: "Bruno" }), "Bruno");
  assertEquals(donoPainel({ ...linhaBase, assumido_por: "Médico do quadro" }), "Carla");
  assertEquals(donoPainel({ ...linhaBase, assumido_por: "Respondido por Josi" }), "Carla");
  assertEquals(donoPainel({ ...linhaBase, dono_numero: null }), "Sem dono");
  assertEquals(donoPainel({ ...linhaBase, dono_numero: null, fonte: "zenvia" }), "Zenvia");
});
Deno.test("devedores: só passou da meta, sem IA, sem Zenvia/Sem dono; ordem pela espera mais longa", () => {
  const agora = new Date("2026-12-01T14:00:00Z");
  const ls: LinhaPainel[] = [
    { ...linhaBase, conversation_id: "a", esperando_desde: "2026-12-01T13:55:00Z" }, // 5 min < meta 10: fora
    { ...linhaBase, conversation_id: "b", esperando_desde: "2026-12-01T13:00:00Z" }, // Carla 60 min
    { ...linhaBase, conversation_id: "c", esperando_desde: "2026-12-01T12:00:00Z", assumido_por: "Bruno" }, // Bruno 120
    { ...linhaBase, conversation_id: "d", esperando_desde: "2026-12-01T10:00:00Z", ia_atuando: true }, // IA: fora
    { ...linhaBase, conversation_id: "e", esperando_desde: "2026-12-01T10:00:00Z", dono_numero: null }, // sem dono: fora
    { ...linhaBase, conversation_id: "f", esperando_desde: "2026-12-01T13:30:00Z" }, // Carla 30
  ];
  assertEquals(devedores(ls, agora), [
    { quem: "Bruno", qtd: 1, maior_min: 120, desde: "2026-12-01T12:00:00Z" },
    { quem: "Carla", qtd: 2, maior_min: 60, desde: "2026-12-01T13:00:00Z" },
  ]);
});
Deno.test("nomePendente: telefone nunca sai inteiro", () => {
  assertEquals(nomePendente({ ...linhaBase, contato_nome: "+5547999990009" }), "contato final 0009");
  assertEquals(nomePendente({ ...linhaBase, contato_nome: "  Dra.   Ana  " }), "Dra. Ana");
});

// ---- envio pelo Claude (01/12/2026) ----
Deno.test("gerarCodigo: 6 caracteres sem 0, O, 1 e I", () => {
  const c = gerarCodigo(new Uint8Array([0, 1, 2, 3, 31, 255]));
  assertEquals(c.length, 6);
  assertEquals(/[01OI]/.test(c), false);
});
Deno.test("hashCodigo: ignora espaço e caixa", async () => {
  assertEquals(await hashCodigo(" abc234 "), await hashCodigo("ABC234"));
});
Deno.test("janelaAberta: 24 h da última fala ou a data da Meta, com 2 min de folga", () => {
  const agora = new Date("2026-12-01T12:00:00Z");
  assertEquals(janelaAberta(null, "2026-11-30T12:30:00Z", agora), true);
  assertEquals(janelaAberta(null, "2026-11-30T11:59:00Z", agora), false);
  assertEquals(janelaAberta("2026-12-01T12:01:00Z", null, agora), false);
  assertEquals(janelaAberta("2026-12-01T13:00:00Z", null, agora), true);
});

Deno.test("escolherPessoa: nome exato primeiro, depois começo de palavra, sem acento", () => {
  const l = [{ nome: "Kauany Souza", fone: "5547999990001" }, { nome: "Josiane Lima", fone: "5547999990002" }, { nome: "Josi", fone: "5547999990003" }];
  assertEquals(escolherPessoa(l, "kauany").map((p) => p.nome), ["Kauany Souza"]);
  assertEquals(escolherPessoa(l, "Josi").map((p) => p.nome), ["Josi"]);
  assertEquals(escolherPessoa(l, "jos").length, 2);
  assertEquals(escolherPessoa(l, "").length, 0);
});

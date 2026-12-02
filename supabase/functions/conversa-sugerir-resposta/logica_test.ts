import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  escolhaDoModelo, janelaAberta, lerSugestao, lerUsosLiberados, limparSugestao, modeloDeRetomada, oportunidadeDoBriefing, promptModelo, promptRetomada, promptTexto, textoParaVariavel,
  transcricao, usoDoNumero,
} from "./logica.ts";

const AGORA = Date.parse("2026-11-25T15:00:00Z");
const horasAtras = (h: number) => new Date(AGORA - h * 3600_000).toISOString();

Deno.test("janela: aberta pelo expires_at da conversa", () => {
  assert(janelaAberta(new Date(AGORA + 60_000).toISOString(), null, AGORA));
});

Deno.test("janela: expires_at vencido, mas o médico escreveu há menos de 24 h (mesma recuperação do envio)", () => {
  assert(janelaAberta(horasAtras(1), horasAtras(23), AGORA));
});

Deno.test("janela: fechada depois de 24 h e quando o médico nunca escreveu", () => {
  assertEquals(janelaAberta(null, horasAtras(25), AGORA), false);
  assertEquals(janelaAberta(null, null, AGORA), false);
});

Deno.test("portão LGPD: padrão é só prospecção; valor ilegível não libera nada além do padrão", () => {
  assertEquals(lerUsosLiberados(null), ["prospeccao"]);
  assertEquals(lerUsosLiberados("isso não é json"), ["prospeccao"]);
  assertEquals(lerUsosLiberados('{"a":1}'), ["prospeccao"]);
  assertEquals(lerUsosLiberados('["prospeccao","escalas"]'), ["prospeccao", "escalas"]);
  assertEquals(lerUsosLiberados("[]"), []);
});

Deno.test("número sem tipo conta como prospecção (igual à RPC conversas_numeros)", () => {
  assertEquals(usoDoNumero(null), "prospeccao");
  assertEquals(usoDoNumero(""), "prospeccao");
  assertEquals(usoDoNumero("financeiro"), "financeiro");
});

Deno.test("transcrição: ordem dada, quem falou, hora de Brasília e mídia como marcador", () => {
  const t = transcricao([
    { from_me: true, message_text: "Posso enviar os detalhes?", message_type: "text", media_caption: null, sent_at: "2026-11-24T12:00:00Z" },
    { from_me: false, message_text: null, message_type: "audio", media_caption: null, sent_at: "2026-11-24T12:05:00Z" },
    { from_me: false, message_text: null, message_type: "image", media_caption: "meu CRM", sent_at: "2026-11-24T12:06:00Z" },
  ]);
  const linhas = t.split("\n");
  assertEquals(linhas[0], "[24/11 09:00] GSS: Posso enviar os detalhes?");
  assertEquals(linhas[1], "[24/11 09:05] Contato: [áudio]");
  assertEquals(linhas[2], "[24/11 09:06] Contato: [imagem] meu CRM");
});

Deno.test("transcrição: áudio transcrito entra com o texto falado; [sem fala] fica só o marcador", () => {
  const t = transcricao([
    { from_me: false, message_text: "[audio]", message_type: "audio", media_caption: null, transcricao: "Pode mandar os detalhes", sent_at: "2026-11-24T12:05:00Z" },
    { from_me: false, message_text: null, message_type: "audio", media_caption: null, transcricao: "[sem fala]", sent_at: "2026-11-24T12:06:00Z" },
  ]).split("\n");
  assertEquals(t[0], "[24/11 09:05] Contato: [áudio] (transcrição) Pode mandar os detalhes");
  assertEquals(t[1], "[24/11 09:06] Contato: [áudio]");
});

Deno.test("prompt de texto: leva contato, campanha, regras de sigilo e a conversa; proíbe inventar", () => {
  const p = promptTexto({
    uso: "prospeccao", remetente: "Danilo",
    contato: { nome: "Ana Souza", especialidade: "Anestesiologia", cidade: "Chapecó", uf: "SC" },
    campanha: { nome: "Anestesio Chapecó", oportunidade: ["Cidade: Chapecó"], regras: "<regras_da_campanha>x</regras_da_campanha>" },
  }, "[24/11 09:00] Contato: qual o valor?");
  assertStringIncludes(p.sistema, "NÃO invente fato");
  assertStringIncludes(p.pedido, "Especialidade no cadastro: Anestesiologia");
  assertStringIncludes(p.pedido, "Cidade no cadastro: Chapecó/SC");
  assertStringIncludes(p.pedido, '<campanha nome="Anestesio Chapecó">');
  assertStringIncludes(p.pedido, "<regras_da_campanha>");
  assertStringIncludes(p.pedido, "Quem vai enviar: Danilo");
  assertStringIncludes(p.pedido, "qual o valor?");
});

Deno.test("prompt de texto: sem cadastro nem campanha não cria blocos vazios", () => {
  const p = promptTexto({ uso: "prospeccao", remetente: null, contato: null, campanha: null }, "[24/11 09:00] Contato: oi");
  assertEquals(p.pedido.includes("<contato>"), false);
  assertEquals(p.pedido.includes("<campanha"), false);
  assertEquals(p.pedido.includes("<remetente>"), false);
});

Deno.test("prompt de modelo: lista os ids aprovados", () => {
  const p = promptModelo({ uso: "prospeccao", remetente: null, contato: null, campanha: null }, "", [
    { template_id: "t1", friendly_name: "retomada", body: "Oi {{1}}, tudo bem?" },
  ]);
  assertStringIncludes(p.pedido, "id: t1 | nome: retomada");
  assertStringIncludes(p.pedido, "(a conversa ainda não tem mensagens)");
});

Deno.test("limpar sugestão: tira aspas, rótulo, markdown e cerca de código", () => {
  assertEquals(limparSugestao('"Bom dia, Dr. Posso te ligar?"'), "Bom dia, Dr. Posso te ligar?");
  assertEquals(limparSugestao("Resposta: **Claro**, Dra."), "Claro, Dra.");
  assertEquals(limparSugestao("```\nOi\n```"), "Oi");
  assertEquals(limparSugestao("a\n\n\n\nb"), "a\n\nb");
});

Deno.test("escolha do modelo: id válido passa; id inventado ou JSON quebrado cai no primeiro da lista", () => {
  const ms = [
    { template_id: "a", friendly_name: "A", body: "a" },
    { template_id: "b", friendly_name: "B", body: "b" },
  ];
  assertEquals(escolhaDoModelo('{"template_id":"b","motivo":"retoma a vaga"}', ms)?.modelo.template_id, "b");
  assertEquals(escolhaDoModelo('{"template_id":"b","motivo":"retoma a vaga"}', ms)?.motivo, "retoma a vaga");
  assertEquals(escolhaDoModelo('{"template_id":"zzz"}', ms)?.modelo.template_id, "a");
  assertEquals(escolhaDoModelo("lixo", ms)?.modelo.template_id, "a");
  assertEquals(escolhaDoModelo("{}", []), null);
  // campos do modelo (01/12): só as posições do texto, sem quebra de linha; session_id do Hermes não atrapalha
  const comCampos = [{ template_id: "v", friendly_name: "Vaga", body: "Olá, Dr(a). {{1}}! Vaga de {{2}} em {{3}}." }];
  const e = escolhaDoModelo('{"template_id":"v","valores":{"1":"Marcelo","2":"Anestesiologia\\n","3":"Joinville - SC","9":"x"}}\nsession_id: 1_2_3', comCampos);
  assertEquals(e?.valores, { "1": "Marcelo", "2": "Anestesiologia", "3": "Joinville - SC" });
});

Deno.test("oportunidade: valor só quando a campanha libera a IA a informar", () => {
  const base = { nome_servico: "Anestesia", cidade: "Chapecó", valor_min: 1500, valor_max: 1800 };
  assertStringIncludes(oportunidadeDoBriefing({ ...base, ia_informa_valor: true }).join("\n"), "R$ 1500 a R$ 1800 por plantão");
  const sem = oportunidadeDoBriefing(base).join("\n");
  assertEquals(sem.includes("1500"), false);
  assertStringIncludes(sem, "Valor: não liberado para mensagem");
  assertEquals(oportunidadeDoBriefing(null), []);
});

Deno.test("limparSugestao: tira o session_id que o Hermes põe no fim", () => {
  assertEquals(limparSugestao("Ótimo, obrigado!\n\nsession_id: 20261201_142019_a39a6e"), "Ótimo, obrigado!");
});

Deno.test("retomada: acha o modelo gss_retomada_* com {{2}} e deixa o texto numa linha só", () => {
  const ms = [
    { template_id: "a", friendly_name: "gss_vaga_perfil_20261112", body: "Olá {{1}}, vaga de {{2}}" },
    { template_id: "b", friendly_name: "gss_retomada_resposta_v1", body: "Olá, Dr(a). {{1}}! Aqui é a equipe da GSS Saúde: {{2}} Pode responder aqui." },
  ];
  assertEquals(modeloDeRetomada(ms)?.template_id, "b");
  assertEquals(modeloDeRetomada([ms[0]]), null);
  const geral = { template_id: "g", friendly_name: "gss_retomada_geral_v1", body: "Olá, {{1}}! Aqui é a equipe da GSS Saúde: {{2}} Pode responder aqui." };
  assertEquals(modeloDeRetomada([geral, ms[1]], true)?.template_id, "b");
  assertEquals(modeloDeRetomada([geral, ms[1]], false)?.template_id, "g");
  assertEquals(modeloDeRetomada([geral], true)?.template_id, "g");
  assertEquals(textoParaVariavel("Desculpe a demora!\n\nA vaga é    de TC."), "Desculpe a demora! A vaga é de TC.");
  const longo = textoParaVariavel("Frase um bem comprida. ".repeat(60), 300);
  assert(longo.length <= 300 && longo.endsWith("."));
  assertStringIncludes(promptRetomada({ uso: "prospeccao", remetente: null, contato: null, campanha: null }, "x", ms[1]).pedido, "não cumprimente");
});

Deno.test("sugestão com entendimento: lê o JSON, valida intenção e passo; nao_responder zera o texto", () => {
  const e = lerSugestao('```json\n{"entendimento":"Recusou com educação.","intencao":"recusou","proximo_passo":"encerrar_com_agradecimento","texto":"Compreendo, Dr. Agradeço sua atenção!"}\n```');
  assertEquals(e.intencao, "recusou");
  assertEquals(e.proximo_passo, "encerrar_com_agradecimento");
  assertEquals(e.texto, "Compreendo, Dr. Agradeço sua atenção!");
  const n = lerSugestao('{"entendimento":"Resposta automática do consultório.","intencao":"resposta_automatica","proximo_passo":"nao_responder","texto":"Olá"}');
  assertEquals(n.texto, "");
  assertEquals(lerSugestao('{"entendimento":"x","intencao":"inventada","proximo_passo":"responder","texto":"Oi"}').intencao, null);
  // motor que devolve só o texto: vale como mensagem
  assertEquals(lerSugestao("Bom dia, Dr. Posso te ligar?").texto, "Bom dia, Dr. Posso te ligar?");
});

Deno.test("prompt leva o jeito do time, a situação no Sigma e quem falou em cada número", () => {
  const p = promptTexto({
    uso: "prospeccao", remetente: null, contato: null, situacao: ["Este médico JÁ ESTÁ no corpo clínico da GSS."],
    campanha: { nome: "GO - Braço do Norte", oportunidade: [], regras: "", handoff: "Vinícius" },
  }, transcricao([{ from_me: false, message_text: "qual o valor?", message_type: "text", media_caption: null, sent_at: "2026-12-01T12:00:00Z", quem: "Médico, pelo número Zenvia" }]));
  assertStringIncludes(p.sistema, "São Miguel do Oeste e Braço do Norte");
  assertStringIncludes(p.pedido, "<situacao>");
  assertStringIncludes(p.pedido, "<handoff>Vinícius</handoff>");
  assertStringIncludes(p.pedido, "Médico, pelo número Zenvia: qual o valor?");
});

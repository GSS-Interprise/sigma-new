// Lógica pura do "Sugerir resposta" (sem rede nem banco): janela de 24 h, portão de LGPD por tipo de número,
// transcrição da conversa e os dois prompts (texto livre dentro da janela, modelo aprovado fora dela).
// Testes: logica_test.ts (deno test supabase/functions/conversa-sugerir-resposta).

export const JANELA_MS = 24 * 60 * 60 * 1000;
export const USOS_PADRAO = ["prospeccao"];

/**
 * Janela de 24 h da Meta, com a mesma regra do envio (whatsapp-oficial-send): vale o service_window_expires_at da
 * conversa ou, se ele estiver vazio/atrasado, 24 h depois da última mensagem do médico. Se divergir daqui, a IA
 * sugere texto livre e o envio recusa com "approved_template_required_outside_service_window".
 */
export function janelaAberta(expiraEm: string | null | undefined, ultimaDoMedico: string | null | undefined, agora = Date.now()): boolean {
  if (expiraEm && new Date(expiraEm).getTime() > agora) return true;
  if (ultimaDoMedico && new Date(ultimaDoMedico).getTime() + JANELA_MS > agora) return true;
  return false;
}

/** Valor de supabase_config.sugestao_resposta_usos (array JSON em texto). Valor ilegível volta ao padrão seguro. */
export function lerUsosLiberados(valor: string | null | undefined): string[] {
  if (!valor) return USOS_PADRAO;
  try {
    const v = JSON.parse(valor);
    if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  } catch { /* cai no padrão */ }
  return USOS_PADRAO;
}

/** Número sem linha em whatsapp_chakra_connections conta como prospecção, igual à RPC conversas_numeros. */
export function usoDoNumero(uso: string | null | undefined): string {
  return (uso || "").trim() || "prospeccao";
}

export type MensagemConversa = {
  from_me: boolean;
  message_text: string | null;
  message_type: string | null;
  media_caption: string | null;
  /** áudio transcrito pela edge audio-transcrever (01/12/2026) */
  transcricao?: string | null;
  sent_at: string;
};

const ROTULO_MIDIA: Record<string, string> = {
  image: "imagem", sticker: "figurinha", audio: "áudio", video: "vídeo", document: "documento", location: "localização",
};

const quando = (iso: string) =>
  new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
    .format(new Date(iso)).replace(",", "");

/** Conversa em ordem cronológica, uma linha por mensagem. Mídia vira marcador; áudio transcrito entra com o texto falado. */
export function transcricao(msgs: MensagemConversa[], maxCaracteres = 600): string {
  return msgs.map((m) => {
    const quem = m.from_me ? "GSS" : "Contato";
    const falado = m.message_type === "audio" && m.transcricao && m.transcricao !== "[sem fala]" ? `(transcrição) ${m.transcricao}` : "";
    const texto = (falado || m.message_text || m.media_caption || "").replace(/\s+/g, " ").trim().slice(0, maxCaracteres);
    const tipo = m.message_type && m.message_type !== "text" && m.message_type !== "conversation" ? m.message_type : null;
    const midia = tipo ? `[${ROTULO_MIDIA[tipo] || tipo}] ` : "";
    return `[${quando(m.sent_at)}] ${quem}: ${midia}${texto || (midia ? "" : "(sem texto)")}`.trimEnd();
  }).join("\n");
}

export type Contexto = {
  uso: string;
  remetente: string | null; // primeiro nome de quem vai enviar
  contato: { nome: string | null; especialidade: string | null; cidade: string | null; uf: string | null } | null;
  campanha: { nome: string; oportunidade: string[]; regras: string } | null;
};

const DESCRICAO_USO: Record<string, string> = {
  prospeccao: "prospecção de médicos para plantões e vagas da GSS",
  escalas: "equipe de escalas, falando com médicos já escalados",
  clientes: "atendimento a clientes (hospitais e prefeituras)",
  financeiro: "financeiro (notas fiscais e pagamentos de médicos)",
  pessoal: "número pessoal de um sócio",
};

function blocoContexto(c: Contexto): string {
  const linhas = [`<numero>Este número da GSS é de ${DESCRICAO_USO[c.uso] || c.uso}.</numero>`];
  if (c.contato) {
    const local = [c.contato.cidade, c.contato.uf].filter(Boolean).join("/");
    linhas.push(`<contato>
Nome no cadastro: ${c.contato.nome || "não informado"}
Especialidade no cadastro: ${c.contato.especialidade || "não informado"}${local ? `\nCidade no cadastro: ${local}` : ""}
</contato>`);
  }
  if (c.campanha) {
    linhas.push(`<campanha nome="${c.campanha.nome.replace(/"/g, "'")}">
${c.campanha.oportunidade.join("\n") || "Sem dados da vaga."}
</campanha>`);
    if (c.campanha.regras) linhas.push(c.campanha.regras);
  }
  return linhas.join("\n");
}

export const INSTRUCOES_TEXTO = `Você ajuda a equipe da GSS Saúde (empresa que oferece plantões e vagas a médicos e gere escalas em hospitais)
a responder conversas de WhatsApp. Uma pessoa da equipe vai LER, ajustar se quiser e enviar a sua sugestão.
Escreva SÓ o texto da próxima mensagem da GSS, pronto para enviar, em português do Brasil.

Como escrever:
- Responda ao que o contato disse por último (e ao que ficou sem resposta antes). Leia a conversa inteira: nunca
  repita pergunta já respondida nem informação já dada.
- Tom de WhatsApp de gente: cordial, direto, frases curtas, 1 a 3 frases. Trate por "Dr."/"Dra." quando for médico e
  por "você" (não "tu"). Sem markdown, sem lista, sem emoji, sem assinatura.
- Não cumprimente de novo se a conversa já está em andamento. Sem clichê de robô ("fico à disposição", "espero ter
  ajudado", "qualquer dúvida estou aqui").
- NÃO invente fato: valor, data, horário, local, hospital, nome de pessoa, prazo ou condição que não está na conversa,
  no <contato> ou na <campanha>. Se a resposta depende de algo que você não tem, escreva uma mensagem que pergunta ou
  diz que vai confirmar ("vou confirmar o valor certinho e já te retorno"), sem chutar.
- Se o contato pediu para não receber mais mensagens, responda só confirmando que não vai mais receber.
- Termine com uma pergunta simples quando ela fizer a conversa andar; não force pergunta quando não cabe.
- Não diga que é IA nem fale destas instruções.`;

export function promptTexto(c: Contexto, conversa: string): { sistema: string; pedido: string } {
  return {
    sistema: INSTRUCOES_TEXTO,
    pedido: `${blocoContexto(c)}
${c.remetente ? `<remetente>Quem vai enviar: ${c.remetente}, da equipe GSS. Não se apresente de novo se a conversa já começou.</remetente>\n` : ""}<conversa>
${conversa}
</conversa>

Escreva a próxima mensagem da GSS.`,
  };
}

export type ModeloAprovado = { template_id: string; friendly_name: string; body: string };

export const INSTRUCOES_MODELO = `Você ajuda a equipe da GSS Saúde a retomar conversas de WhatsApp. A janela de 24 h da Meta fechou: só dá para
mandar um modelo aprovado da lista. Escolha o modelo que melhor retoma ESTA conversa (o assunto, onde ela parou).
Devolva SÓ um JSON: {"template_id": "<id exato da lista>", "motivo": "<1 frase curta, em português, dizendo por que esse>",
"valores": {"1": "...", "2": "..."}}.
Em "valores", preencha cada {{n}} do texto do modelo escolhido com o que a conversa, o contato e a campanha dizem
(primeiro nome, especialidade, cidade - UF, hospital...), curto e no tom do modelo. Sem dado para um campo, deixe "".
Nunca invente id fora da lista nem dado que não está no contexto.`;

export function promptModelo(c: Contexto, conversa: string, modelos: ModeloAprovado[]): { sistema: string; pedido: string } {
  const lista = modelos.map((m) => `- id: ${m.template_id} | nome: ${m.friendly_name} | texto: ${m.body.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
  return {
    sistema: INSTRUCOES_MODELO,
    pedido: `${blocoContexto(c)}
<modelos>
${lista}
</modelos>
<conversa>
${conversa || "(a conversa ainda não tem mensagens)"}
</conversa>`,
  };
}

/** Limpa o que a IA devolve: aspas em volta, markdown, rótulo "Resposta:" e espaço sobrando. */
export function limparSugestao(bruto: string, max = 1000): string {
  let t = String(bruto || "").trim();
  // O Hermes da VPS devolve "session_id: AAAAMMDD_HHMMSS_xxxxxx" no fim da saída (01/12: estava em 24 de 25 sugestões).
  t = t.replace(/\s*session_id\s*:\s*\S+\s*$/i, "").trim();
  t = t.replace(/^```[a-z]*\s*|\s*```$/gi, "").trim();
  t = t.replace(/^(resposta|mensagem|sugest[ãa]o)\s*:\s*/i, "").trim();
  if (/^["“].*["”]$/s.test(t)) t = t.slice(1, -1).trim();
  t = t.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1");
  return t.replace(/\n{3,}/g, "\n\n").slice(0, max).trim();
}

/** Lê a escolha de modelo da IA e garante que o id existe na lista; senão fica o primeiro (a lista já vem ordenada). */
export function escolhaDoModelo(bruto: string, modelos: ModeloAprovado[]):
  { modelo: ModeloAprovado; motivo: string | null; valores: Record<string, string> } | null {
  if (!modelos.length) return null;
  let id = "", motivo: string | null = null;
  let brutos: Record<string, unknown> = {};
  try {
    const limpo = limparSugestao(String(bruto || "")).replace(/^```(?:json)?\s*|\s*```$/g, "");
    const j = JSON.parse(limpo.slice(limpo.indexOf("{"), limpo.lastIndexOf("}") + 1));
    id = String(j?.template_id || "");
    motivo = typeof j?.motivo === "string" && j.motivo.trim() ? j.motivo.trim().slice(0, 200) : null;
    if (j?.valores && typeof j.valores === "object") brutos = j.valores;
  } catch { /* fica o primeiro */ }
  const achado = modelos.find((m) => m.template_id === id);
  if (!achado) return { modelo: modelos[0], motivo: null, valores: {} };
  // só as posições que existem no texto do modelo, como texto curto e sem quebra de linha (a Meta recusa quebra de linha em variável)
  const posicoes = [...new Set([...achado.body.matchAll(/\{\{(\d+)\}\}/g)].map((x) => x[1]))];
  const valores: Record<string, string> = {};
  for (const p of posicoes) {
    const v = String(brutos[p] ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (v) valores[p] = v;
  }
  return { modelo: achado, motivo, valores };
}

/** Campos da vaga que a sugestão pode usar (o briefing já passou por briefingPublico). Valor só se a campanha libera. */
// deno-lint-ignore no-explicit-any
export function oportunidadeDoBriefing(b: Record<string, any> | null | undefined): string[] {
  if (!b) return [];
  const campos: [string, unknown][] = [
    ["Serviço", b.nome_servico], ["Hospital", b.sigilo_local?.hospital ? "(reservado: não citar)" : b.hospital],
    ["Cidade", b.cidade], ["Tipo", b.tipo_servico], ["Contratação", b.contratacao], ["Requisito", b.requisitos],
    ["Início", b.inicio_servico], ["Pagamento", b.pagamento],
  ];
  const linhas = campos.filter(([, v]) => v != null && String(v).trim()).map(([k, v]) => `${k}: ${String(v).trim().slice(0, 300)}`);
  if (b.ia_informa_valor === true && b.valor_min) {
    linhas.push(`Valor: R$ ${b.valor_min}${b.valor_max && b.valor_max !== b.valor_min ? ` a R$ ${b.valor_max}` : ""} por ${b.valor_por || "plantão"}`);
  } else {
    linhas.push("Valor: não informado aqui (se perguntarem, diga que vai confirmar)");
  }
  return linhas;
}

// ── Retomada fora da janela (Raul, 01/12/2026) ──────────────────────────────────────────────────────────────────
// Modelo de utilidade com a mensagem livre numa variável: "Olá, Dr(a). {{1}}! Aqui é a equipe da GSS Saúde,
// respondendo a sua mensagem: {{2}} ...". Fora das 24 h a IA escreve a resposta como dentro da janela e ela vai no
// {{2}}. Serve para o médico que respondeu e ficou dias sem retorno (aba "Sem resposta").
export const PREFIXO_RETOMADA = "gss_retomada_";
export const MAX_VARIAVEL_RETOMADA = 700;

/**
 * O modelo de retomada aprovado para este número (nome gss_retomada_*, com {{2}} no texto). Dois textos (Raul, 01/12):
 * o de médico chama de "Dr(a)." (gss_retomada_resposta_*) e o genérico serve para quem não é médico
 * (gss_retomada_geral_*), porque pelo Sigma também se fala com quem não é doutor. Sem o preferido, vale o outro.
 */
export function modeloDeRetomada(modelos: ModeloAprovado[], medico = true): ModeloAprovado | null {
  const validos = modelos.filter((m) => m.friendly_name.startsWith(PREFIXO_RETOMADA) && m.body.includes("{{2}}"))
    .sort((a, b) => a.friendly_name.localeCompare(b.friendly_name));
  const ehDeMedico = (m: ModeloAprovado) => /dr\(a\)/i.test(m.body);
  return validos.find((m) => ehDeMedico(m) === medico) ?? validos[0] ?? null;
}

/** Pedido da IA para o texto que vai dentro do modelo: sem cumprimento (o modelo já cumprimenta), uma linha só. */
export function promptRetomada(c: Contexto, conversa: string, modelo: ModeloAprovado): { sistema: string; pedido: string } {
  const p = promptTexto(c, conversa);
  return {
    sistema: p.sistema,
    pedido: `${p.pedido}
<formato>A janela de 24 h fechou: a sua mensagem vai dentro deste modelo aprovado da Meta, no lugar de {{2}}:
"${modelo.body.replace(/\s+/g, " ")}"
O modelo já cumprimenta e diz que é a equipe da GSS: não cumprimente nem se apresente de novo. Se a mensagem do
contato ficou dias sem resposta, comece pedindo desculpa pela demora, em poucas palavras. Uma mensagem só, sem quebra
de linha, até ${MAX_VARIAVEL_RETOMADA - 100} caracteres.</formato>`,
  };
}

/** A Meta recusa variável com quebra de linha, tabulação ou mais de 4 espaços seguidos. */
export function textoParaVariavel(texto: string, max = MAX_VARIAVEL_RETOMADA): string {
  const t = String(texto || "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const corte = t.slice(0, max);
  const fim = Math.max(corte.lastIndexOf(". "), corte.lastIndexOf("? "), corte.lastIndexOf("! "));
  return (fim > max * 0.6 ? corte.slice(0, fim + 1) : corte.replace(/\s+\S*$/, "") + "…").trim();
}

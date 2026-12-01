// Transcrição de áudio do WhatsApp pelo Gemini (01/12/2026, pedido do Heron: "preciso que a IA transcreva e interprete
// áudios também"). Mesmo caminho do campanha-ia-responder: a API nativa do Gemini aceita o ogg/opus do WhatsApp direto
// em inline_data. Grava em sigzap_messages.transcricao, que a sugestão da IA e a tela de Conversas leem.
// deno-lint-ignore-file no-explicit-any

const GEMINI_NATIVO = "https://generativelanguage.googleapis.com/v1beta/models";
// flash-lite de reserva: em 01/12 o flash voltou 429 (cota) e cada modelo tem a sua cota
const MODELOS = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
const LIMITE_BYTES = 15 * 1024 * 1024; // inline_data do Gemini aceita até 20 MB; áudio de WhatsApp fica bem abaixo

function paraBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Baixa o áudio e devolve a transcrição (ou null se não deu). Não grava nada. */
export async function transcreverAudio(mediaUrl: string, mime?: string | null): Promise<string | null> {
  const chave = Deno.env.get("GEMINI_API_KEY");
  if (!chave) throw new Error("GEMINI_API_KEY não configurada");
  const arq = await fetch(mediaUrl);
  if (!arq.ok) throw new Error(`download ${arq.status}`);
  const bytes = new Uint8Array(await arq.arrayBuffer());
  if (bytes.length === 0 || bytes.length > LIMITE_BYTES) throw new Error(`tamanho ${bytes.length}`);
  const tipo = (mime || arq.headers.get("content-type") || "audio/ogg").split(";")[0].trim() || "audio/ogg";
  return await transcreverBase64(paraBase64(bytes), tipo);
}

/** Transcreve um áudio já em base64 (o campanha-ia-responder baixa pela Evolution ou pela URL). */
export async function transcreverBase64(base64: string, mime: string): Promise<string | null> {
  const chave = Deno.env.get("GEMINI_API_KEY");
  if (!chave) throw new Error("GEMINI_API_KEY não configurada");
  const tipo = (mime || "audio/ogg").split(";")[0].trim() || "audio/ogg";
  const corpo = JSON.stringify({
      contents: [{
        parts: [
          { text: "Transcreva este áudio em português, palavra por palavra. Responda só com a transcrição. Se não houver fala, responda [sem fala]." },
          { inline_data: { mime_type: tipo, data: base64 } },
        ],
      }],
    });
  let r: Response | null = null;
  let erro = "";
  for (const modelo of MODELOS) {
    r = await fetch(`${GEMINI_NATIVO}/${modelo}:generateContent?key=${chave}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: corpo });
    if (r.ok) break;
    erro = `gemini ${modelo} ${r.status}: ${(await r.text()).slice(0, 400)}`;
    r = null;
  }
  if (!r) throw new Error(erro);
  const texto = (((await r.json()).candidates?.[0]?.content?.parts ?? []) as any[]).map((p) => p.text || "").join("").trim();
  return texto || null;
}

/** Transcreve e grava. Em falha marca transcricao_em para a fila tentar de novo só depois de 1 h. */
export async function transcreverEGravar(svc: any, m: { id: string; media_url: string; media_mime_type?: string | null }): Promise<string | null> {
  try {
    const t = await transcreverAudio(m.media_url, m.media_mime_type);
    await svc.from("sigzap_messages").update({ transcricao: t ?? "[sem fala]", transcricao_em: new Date().toISOString() }).eq("id", m.id);
    return t;
  } catch (e) {
    console.warn(`[transcricao] ${m.id}: ${e instanceof Error ? e.message : e}`);
    await svc.from("sigzap_messages").update({ transcricao_em: new Date().toISOString() }).eq("id", m.id);
    return null;
  }
}

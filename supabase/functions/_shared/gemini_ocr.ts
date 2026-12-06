// OCR de PDF escaneado (ou imagem) pelo Gemini, pela Files API. Saiu de contratos-ler-anexos em 06/12/2026 para a
// leitura dos contratos dos médicos (medico-contrato-ler) usar o mesmo caminho. Quem chama monta o prompt.
// deno-lint-ignore-file no-explicit-any

const G = "https://generativelanguage.googleapis.com";
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Cota diária do plano gratuito é por modelo. O gemini-3.5-flash-lite é da conversas-classificar (27/11 o OCR dos 36
// escaneados esgotou a cota dele e parou a classificação). OCR usa outros modelos, na ordem; 429 passa para o próximo.
export const MODELOS_OCR = ["gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-flash-lite-latest"];
// Files API aceita até 2 GB; o teto é para o OCR caber no tempo da rodada.
export const MAX_BYTES_OCR = 50 * 1024 * 1024;

// 429 do Gemini (cota por minuto, a mesma da conversas-classificar): não conta como tentativa, volta na próxima rodada.
export class CotaGemini extends Error {}

// Arquivo vai pela Files API (upload resumable, corpo binário). Inline em base64 estourava o limite de CPU e memória da
// edge (546) nos PDFs de 5 MB para cima e não aceita arquivo acima de 20 MB.
async function subir(chave: string, arq: Blob, mime: string): Promise<{ uri: string; name: string }> {
  const ini = await fetch(`${G}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": chave, "Content-Type": "application/json", "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start", "X-Goog-Upload-Header-Content-Length": String(arq.size),
      "X-Goog-Upload-Header-Content-Type": mime,
    },
    body: JSON.stringify({ file: { display_name: "documento" } }),
  });
  const destino = ini.headers.get("x-goog-upload-url");
  if (!ini.ok || !destino) throw new Error(`gemini upload ${ini.status}: ${(await ini.text()).slice(0, 160)}`);
  const up = await fetch(destino, {
    method: "POST",
    headers: { "Content-Length": String(arq.size), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: arq,
  });
  const j = await up.json().catch(() => ({}));
  if (!up.ok || !j?.file?.uri) throw new Error(`gemini upload ${up.status}: ${JSON.stringify(j).slice(0, 160)}`);
  let f = j.file;
  for (let i = 0; i < 10 && f.state === "PROCESSING"; i++) {
    await espera(2_000);
    f = await (await fetch(`${G}/v1beta/${f.name}`, { headers: { "x-goog-api-key": chave } })).json();
  }
  if (f.state && f.state !== "ACTIVE") throw new Error(`gemini arquivo ${f.state}`);
  return { uri: f.uri, name: f.name };
}

/** Transcreve o arquivo. Lança CotaGemini se todos os modelos deram 429. minTexto: resposta menor conta como vazia. */
export async function ocrGemini(chave: string, arq: Blob, prompt: string, minTexto: number, mime = "application/pdf"): Promise<string> {
  const f = await subir(chave, arq, mime);
  try {
    let ultimo = "";
    let cota = false;
    for (const modelo of MODELOS_OCR) {
      const r = await fetch(`${G}/v1beta/models/${modelo}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": chave, "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ file_data: { mime_type: mime, file_uri: f.uri } }, { text: prompt }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 65536 },
        }),
        signal: AbortSignal.timeout(110_000),
      });
      const corpo = await r.json().catch(() => ({}));
      // Em 429 o nome da cota (por minuto, por dia, tokens) vem em details[].violations[].quotaId.
      const cotas = (corpo?.error?.details ?? []).flatMap((d: any) => d?.violations ?? []).map((v: any) => v?.quotaId).filter(Boolean);
      const msg = `gemini ${corpo?.error?.status || r.status}${cotas.length ? ` [${cotas.join(", ")}]` : ""}: ${String(corpo?.error?.message || "").slice(0, 120)}`;
      if (r.status === 429) { ultimo = msg; cota = true; continue; }
      // 503 (pico de demanda) e resposta vazia (finishReason RECITATION/SAFETY em transcrição literal): tenta o próximo.
      if (r.status === 503) { ultimo = msg; continue; }
      if (!r.ok) throw new Error(msg);
      const c = corpo.candidates?.[0];
      const txt = c?.content?.parts?.map((p: any) => p.text || "").join("") || "";
      if (txt.replace(/\s/g, "").length >= minTexto) return txt;
      ultimo = `ocr vazio (${modelo}: ${c?.finishReason || corpo?.promptFeedback?.blockReason || "sem motivo"})`;
    }
    if (cota) throw new CotaGemini(ultimo);
    throw new Error(ultimo);
  } finally {
    // Arquivo some sozinho em 48 h; apaga antes para o documento não ficar guardado no Google.
    await fetch(`${G}/v1beta/${f.name}`, { method: "DELETE", headers: { "x-goog-api-key": chave } }).catch(() => {});
  }
}

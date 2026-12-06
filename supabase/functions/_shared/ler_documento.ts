// Texto de um arquivo anexado, para a IA buscar depois (06/12/2026). Comum a medico-contrato-ler (contratos dos
// médicos) e conhecimento-ler (reuniões e atas da base de conhecimento).
// PDF com texto: unpdf. DOCX: word/document.xml. TXT/MD/VTT/SRT: o próprio texto. PDF escaneado e imagem: OCR pelo
// Gemini. Áudio e vídeo (gravação de reunião): transcrição pelo Gemini. .doc antigo (binário) não se lê.
import { extractText, getDocumentProxy } from "npm:unpdf@0.12.1";
import { strFromU8, unzipSync } from "npm:fflate@0.8.2";
import { MAX_BYTES_OCR, ocrGemini } from "./gemini_ocr.ts";

const PROMPT_OCR_DOC = `Transcreva todo o texto deste documento exatamente como está escrito, em português, sem resumir, corrigir ou comentar.
Separe as páginas e os blocos com uma linha em branco. Tabela: uma linha por linha da tabela, colunas separadas por " | ".
Ignore carimbos, rubricas e assinaturas manuscritas que não tenham texto legível.`;

const PROMPT_AUDIO = `Transcreva esta gravação de reunião em português, completa, sem resumir.
Uma fala por parágrafo (linha em branco entre falas), começando com "[mm:ss] Nome:" quando der para saber quem fala
(o nome dito na reunião) ou "[mm:ss] Pessoa 1:" quando não der. Não invente o que não dá para ouvir: escreva [inaudível].`;

const MIMES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", aac: "audio/aac",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};
const TEXTO_PURO = new Set(["txt", "md", "vtt", "srt", "csv"]);

export type Leitura =
  | { status: "ok"; texto: string; metodo: "texto" | "docx" | "ocr" | "audio" }
  | { status: "sem_texto"; metodo: string | null; motivo: string };

// Os PDFs exportados do Google Docs vêm com U+200B entre as palavras, o que quebrava a busca em português.
export function limpar(t: string): string {
  return t.replace(/[​‌‍﻿\u0000]/g, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function docx(bytes: Uint8Array): string {
  const xml = strFromU8(unzipSync(bytes, { filter: (f) => f.name === "word/document.xml" })["word/document.xml"] ?? new Uint8Array());
  return xml.replace(/<\/w:p>/g, "\n").replace(/<w:tab\/>/g, " ").replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

/**
 * Lê o arquivo. minTexto: abaixo disso conta como sem texto (escaneado). chave vazia = sem OCR nem transcrição.
 * Lança erro em falha de rede/Gemini (CotaGemini quando é cota), para quem chama contar tentativa.
 */
export async function lerDocumento(arq: Blob, nome: string, chave: string, minTexto: number): Promise<Leitura> {
  const ext = nome.toLowerCase().split(".").pop() || "";
  let texto = "";
  let metodo: "texto" | "docx" = "texto";
  if (ext === "doc") return { status: "sem_texto", metodo: null, motivo: "arquivo .doc antigo: salve como PDF ou DOCX e anexe de novo" };
  if (ext === "docx") { texto = docx(new Uint8Array(await arq.arrayBuffer())); metodo = "docx"; }
  else if (TEXTO_PURO.has(ext)) texto = await arq.text();
  else if (ext === "pdf") {
    const doc = await getDocumentProxy(new Uint8Array(await arq.arrayBuffer()));
    texto = ((await extractText(doc, { mergePages: false })).text as string[]).join("\n\n");
  }
  if (limpar(texto).replace(/\s/g, "").length >= minTexto) return { status: "ok", texto: limpar(texto), metodo };

  const mime = ext === "pdf" ? "application/pdf" : MIMES[ext];
  if (!mime) return { status: "sem_texto", metodo, motivo: `formato .${ext} não lido` };
  if (!chave) return { status: "sem_texto", metodo, motivo: "sem chave do Gemini para OCR ou transcrição" };
  if (arq.size > MAX_BYTES_OCR) {
    return { status: "sem_texto", metodo, motivo: `arquivo de ${Math.round(arq.size / 1048576)} MB passa do limite de 50 MB: envie só o áudio (mp3/m4a) ou a transcrição` };
  }
  const audio = /^(audio|video)\//.test(mime);
  const lido = limpar(await ocrGemini(chave, arq, audio ? PROMPT_AUDIO : PROMPT_OCR_DOC, minTexto, mime));
  if (lido.length < minTexto) return { status: "sem_texto", metodo: audio ? "audio" : "ocr", motivo: "a leitura não achou texto" };
  return { status: "ok", texto: lido, metodo: audio ? "audio" : "ocr" };
}

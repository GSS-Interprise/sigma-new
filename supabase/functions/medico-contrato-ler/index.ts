// Lê o texto do contrato anexado na ficha do médico e grava em medico_documentos.texto_extraido (Projeto Ramone 5,
// 06/12/2026). O gatilho trg_medico_contrato_fatiar corta o texto em trechos, e a IA (ferramenta contratos_medico,
// _shared/agente/dominios/contratos.ts) passa a responder sobre o contrato. Sem isto, contrato anexado depois da carga
// de 06/12 ficava invisível para a IA.
//
// PDF com texto: unpdf. DOCX: word/document.xml. PDF escaneado ou imagem: OCR pelo Gemini (_shared/gemini_ocr.ts).
// .doc antigo (binário) não se lê: fica 'sem_texto' com o motivo.
//
// Quem chama:
// - o front, logo depois de anexar ({ documento_ids: [id] }), com o JWT de quem anexou (papéis de
//   pode_marcar_nao_contratar, os mesmos que podem inserir em medico_documentos);
// - o cron medico-contratos-ler a cada 10 min, com o service role, para o que escapou (fila medico_contratos_para_ler).
// deno-lint-ignore-file no-explicit-any
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { extractText, getDocumentProxy } from "npm:unpdf@0.12.1";
import { unzipSync, strFromU8 } from "npm:fflate@0.8.2";
import { CotaGemini, MAX_BYTES_OCR, ocrGemini } from "../_shared/gemini_ocr.ts";
import { MIN_TEXTO, PROMPT_OCR } from "../_shared/contratos_texto.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const BUCKET = "medicos-documentos";
const IMAGENS: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic" };

// Mesma limpeza do script da carga de 06/12. Os PDFs exportados do Google Docs vêm com U+200B entre as palavras, o que
// quebrava a busca em português: sai junto.
function limpar(t: string): string {
  return t.replace(/[​‌‍﻿\u0000]/g, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function docx(bytes: Uint8Array): string {
  const xml = strFromU8(unzipSync(bytes, { filter: (f) => f.name === "word/document.xml" })["word/document.xml"] ?? new Uint8Array());
  return xml.replace(/<\/w:p>/g, "\n").replace(/<w:tab\/>/g, " ").replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const svc = createClient(url, serviceKey);
  const body = await req.json().catch(() => ({}));
  const ids: string[] = Array.isArray(body?.documento_ids) ? body.documento_ids.filter((x: unknown) => typeof x === "string").slice(0, 5) : [];

  // Service role: o JWT do cron pode não ser a env (self-hosted), mesmo critério de contratos-ler-anexos.
  const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  let servico = !!auth && auth === serviceKey;
  if (!servico && auth) {
    const { data, error } = await createClient(url, auth, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
    servico = !error && Array.isArray(data);
  }
  // Usuário: só documentos específicos, e só com o papel de quem pode anexar contrato.
  if (!servico) {
    if (!auth || !ids.length) return json({ ok: false, error: "sem_permissao" }, 401);
    const { data: { user } } = await createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!).auth.getUser(auth);
    const { data: pode } = user ? await svc.rpc("pode_marcar_nao_contratar", { p_user: user.id }) : { data: false };
    if (pode !== true) return json({ ok: false, error: "sem_permissao" }, 401);
  }

  const chave = Deno.env.get("GEMINI_API_KEY") || "";
  let fila: any[] = [];
  if (ids.length) {
    const { data, error } = await svc.from("medico_documentos").select("id, arquivo_path, arquivo_nome")
      .in("id", ids).eq("tipo_documento", "contrato_aditivo").order("id");
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  } else {
    const limite = Math.min(Math.max(Number(body?.limite) || 3, 1), 10);
    const { data, error } = await svc.rpc("medico_contratos_para_ler", { p_limite: limite, p_ocr: !!chave });
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  }

  const inicio = Date.now();
  const resultado: any[] = [];
  for (const d of fila) {
    // Rodada do cron tem 150 s e o OCR leva até ~110 s: com pouco tempo sobrando, o resto fica para a próxima.
    if (Date.now() - inicio > 30_000) break;
    const { data: ant } = await svc.from("medico_contrato_leitura").select("tentativas").eq("documento_id", d.id).maybeSingle();
    const gravar = (campos: Record<string, unknown>) =>
      svc.from("medico_contrato_leitura").upsert({
        documento_id: d.id, lido_em: new Date().toISOString(), erro: null, metodo: null, caracteres: null,
        tentativas: ant?.tentativas ?? 0, ...campos,
      }, { onConflict: "documento_id" });
    try {
      const { data: arq, error: eArq } = await svc.storage.from(BUCKET).download(d.arquivo_path);
      if (eArq || !arq) throw new Error(`arquivo não achado no Storage: ${eArq?.message ?? d.arquivo_path}`);
      const ext = String(d.arquivo_nome || d.arquivo_path).toLowerCase().split(".").pop() || "";
      let texto = "";
      let metodo: "texto" | "docx" | "ocr" = "texto";
      if (ext === "docx") {
        texto = docx(new Uint8Array(await arq.arrayBuffer()));
        metodo = "docx";
      } else if (ext === "doc") {
        await gravar({ status: "sem_texto", erro: "arquivo .doc antigo: salve como PDF ou DOCX e anexe de novo" });
        resultado.push({ id: d.id, status: "sem_texto", motivo: "doc" });
        continue;
      } else if (ext === "pdf") {
        const doc = await getDocumentProxy(new Uint8Array(await arq.arrayBuffer()));
        texto = ((await extractText(doc, { mergePages: false })).text as string[]).join("\n\n");
      }
      if (limpar(texto).replace(/\s/g, "").length < MIN_TEXTO) {
        const mime = ext === "pdf" ? "application/pdf" : IMAGENS[ext];
        if (!mime || !chave) {
          await gravar({ status: "sem_texto", metodo, caracteres: 0, erro: mime ? "sem chave do Gemini para OCR" : `formato .${ext} não lido` });
          resultado.push({ id: d.id, status: "sem_texto" });
          continue;
        }
        if (arq.size > MAX_BYTES_OCR) throw new Error(`arquivo grande demais para OCR (${Math.round(arq.size / 1048576)} MB)`);
        // Marcadores de página do prompt viram quebra de parágrafo (o fatiamento é por parágrafo).
        texto = (await ocrGemini(chave, arq, PROMPT_OCR, MIN_TEXTO, mime)).replace(/^\s*=+\s*P[ÁA]GINA\s+\d+\s*=+\s*$/gim, "\n");
        metodo = "ocr";
      }
      texto = limpar(texto);
      if (texto.length < MIN_TEXTO) {
        await gravar({ status: "sem_texto", metodo, caracteres: texto.length });
        resultado.push({ id: d.id, status: "sem_texto" });
        continue;
      }
      // O gatilho trg_medico_contrato_fatiar refaz os trechos da busca.
      const { error: eUp } = await svc.from("medico_documentos").update({ texto_extraido: texto }).eq("id", d.id);
      if (eUp) throw new Error(eUp.message);
      await gravar({ status: "ok", metodo, caracteres: texto.length });
      resultado.push({ id: d.id, status: "ok", metodo, caracteres: texto.length });
    } catch (e) {
      const erro = String((e as Error)?.message || e).slice(0, 300);
      const cota = e instanceof CotaGemini;
      // Cota estourada não gasta tentativa e encerra a rodada.
      await gravar({ status: "erro", erro, tentativas: (ant?.tentativas ?? 0) + (cota ? 0 : 1) });
      resultado.push({ id: d.id, status: "erro", erro });
      if (cota) break;
    }
  }
  return json({ ok: true, lidos: resultado.length, resultado });
});

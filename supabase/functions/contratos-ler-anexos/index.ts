// Lê o texto dos PDFs anexados aos contratos e grava em contrato_texto_trechos, onde a IA dos contratos busca as
// cláusulas (ferramenta contratos_clausulas, _shared/agente/dominios/contratos.ts). PDF com texto: extração direta
// (unpdf). PDF escaneado (só imagem, menos de 200 caracteres): OCR pelo Gemini. Fila: RPC contratos_anexos_para_ler.
// Cron a cada 10 min, 3 por rodada. Só service role (cron) ou admin. { anexo_ids: [...] } relê anexos específicos.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { extractText, getDocumentProxy } from "npm:unpdf@0.12.1";
import { CotaGemini, MAX_BYTES_OCR, ocrGemini } from "../_shared/gemini_ocr.ts";
import { BUCKETS, MIN_TEXTO, PROMPT_OCR, entradaOcr, gravarTexto, local, paginasDoOcr } from "../_shared/contratos_texto.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
// OCR pelo Gemini: _shared/gemini_ocr.ts (o mesmo da leitura dos contratos dos médicos).
const ocr = (chave: string, pdf: Blob) => ocrGemini(chave, pdf, PROMPT_OCR, MIN_TEXTO);
const G = "https://generativelanguage.googleapis.com";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const svc = createClient(url, serviceKey);

  // Mesmo critério de conversas-classificar: o JWT do cron pode não ser a env (self-hosted).
  const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  let ok = !!auth && auth === serviceKey;
  if (!ok && auth) {
    const { data, error } = await createClient(url, auth, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
    ok = !error && Array.isArray(data);
  }
  if (!ok && auth) {
    const { data: { user } } = await createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!).auth.getUser(auth);
    if (user) {
      const { data: papeis } = await svc.from("user_roles").select("role").eq("user_id", user.id);
      ok = (papeis ?? []).some((p: any) => p.role === "admin");
    }
  }
  if (!ok) return json({ ok: false, error: "sem_permissao" }, 401);

  const chave = Deno.env.get("GEMINI_API_KEY") || "";
  // Motor Hermes (27/11): com ocr_contrato em 'hermes', o escaneado vai para a fila ia_trabalho (o Hermes da VPS faz o
  // OCR com o Claude da assinatura e entrega pelo sigma-mcp) e a leitura fica 'na_fila'. Texto direto segue aqui.
  const { data: motor } = await svc.from("ia_motor").select("motor").eq("tipo", "ocr_contrato").maybeSingle();
  const hermes = motor?.motor === "hermes";
  const fazOcr = hermes || !!chave;
  const body = await req.json().catch(() => ({}));
  // Diagnóstico: modelos que a chave aceita (cada modelo tem a sua cota diária no plano gratuito).
  if (body?.modelos === true && chave) {
    const m = await (await fetch(`${G}/v1beta/models?pageSize=200`, { headers: { "x-goog-api-key": chave } })).json();
    return json({ ok: true, modelos: (m?.models ?? []).filter((x: any) => x.supportedGenerationMethods?.includes("generateContent")).map((x: any) => x.name) });
  }
  const limite = Math.min(Math.max(Number(body?.limite) || 3, 1), 10);
  const ids: string[] = Array.isArray(body?.anexo_ids) ? body.anexo_ids.slice(0, 10) : [];

  let fila: any[] = [];
  if (ids.length) {
    const { data, error } = await svc.from("contrato_anexos").select("id, contrato_id, arquivo_url, arquivo_nome").in("id", ids);
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  } else {
    const { data, error } = await svc.rpc("contratos_anexos_para_ler", { p_limite: limite, p_ocr: fazOcr });
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  }

  const inicio = Date.now();
  const resultado: any[] = [];
  for (const a of fila) {
    // Rodada do cron tem 150 s; OCR leva até ~110 s. Sobrou pouco tempo: o resto fica para a próxima.
    if (Date.now() - inicio > 30_000) break;
    const { data: ant } = await svc.from("contrato_anexo_leitura").select("status, metodo, tentativas").eq("anexo_id", a.id).maybeSingle();
    // Já se sabe que é escaneado: vai direto ao OCR, sem abrir o PDF aqui (pdf.js em escaneado pesado dava 546).
    const diretoOcr = fazOcr && (ant?.status === "sem_texto" || ant?.metodo === "ocr");
    const gravar = (campos: Record<string, unknown>) =>
      svc.from("contrato_anexo_leitura").upsert({
        anexo_id: a.id, contrato_id: a.contrato_id, lido_em: new Date().toISOString(),
        paginas: null, caracteres: null, erro: null, metodo: null, ...campos,
      }, { onConflict: "anexo_id" });
    try {
      const { bucket, key: bruto } = local(a.arquivo_url || "");
      // Nomes gravados com %20: o objeto no Storage tem espaço.
      let key = bruto;
      try { key = decodeURIComponent(bruto); } catch { /* nome com % solto: usa como está */ }
      let arq: Blob | null = null;
      let achado = bucket;
      for (const b of [bucket, ...BUCKETS.filter((x) => x !== bucket)]) {
        const { data } = await svc.storage.from(b).download(key);
        if (data) { arq = data; achado = b; break; }
      }
      if (!arq) throw new Error(`arquivo não achado no Storage (${bucket})`);

      let paginas: string[] = [];
      let totalPages: number | null = null;
      let metodo = "ocr";
      if (!diretoOcr) {
        const doc = await getDocumentProxy(new Uint8Array(await arq.arrayBuffer()));
        const ext = await extractText(doc, { mergePages: false });
        totalPages = ext.totalPages;
        paginas = (ext.text as string[]).map((t) => t ?? "");
        metodo = "texto";
      }
      if (paginas.join("").replace(/\s/g, "").length < MIN_TEXTO) {
        if (hermes) {
          const { data: r, error: e } = await svc.rpc("ia_trabalho_enfileirar", { p_tipo: "ocr_contrato", p_chave: `ocr:${a.id}`, p_entrada: entradaOcr(a, achado, key, arq.size) });
          if (e || r?.state === "blocked") throw new Error(`fila do Hermes: ${e?.message ?? r?.reason}`);
          await gravar({ status: "na_fila", paginas: totalPages, caracteres: 0, metodo: "ocr" });
          resultado.push({ id: a.id, status: "na_fila", item: r?.item_id });
          continue;
        }
        if (!chave) { await gravar({ status: "sem_texto", paginas: totalPages, caracteres: 0, metodo: "texto" }); resultado.push({ id: a.id, status: "sem_texto" }); continue; }
        if (arq.size > MAX_BYTES_OCR) throw new Error(`escaneado grande demais para OCR (${Math.round(arq.size / 1048576)} MB)`);
        paginas = paginasDoOcr(await ocr(chave, arq));
        totalPages ??= paginas.length;
        metodo = "ocr";
      }
      const g = await gravarTexto(svc, a, paginas, totalPages, metodo as "texto" | "ocr");
      resultado.push({ id: a.id, status: g.status, metodo, trechos: g.trechos });
    } catch (e) {
      const erro = String((e as Error)?.message || e).slice(0, 300);
      const cota = e instanceof CotaGemini;
      // metodo "ocr" no erro: na volta vai direto ao OCR. Cota estourada não gasta tentativa e encerra a rodada.
      await gravar({ status: "erro", erro, metodo: diretoOcr || cota ? "ocr" : null, tentativas: (ant?.tentativas ?? 0) + (cota ? 0 : 1) });
      resultado.push({ id: a.id, status: "erro", erro });
      if (cota) break;
    }
  }
  return json({ ok: true, lidos: resultado.length, resultado });
});

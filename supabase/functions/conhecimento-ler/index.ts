// Lê o arquivo de um item da base de conhecimento (reunião, ata, contrato) e grava o texto em
// conhecimento_documentos.texto; o gatilho trg_conhecimento_fatiar faz os trechos da busca (Projeto Ramone 10,
// 06/12/2026). Áudio e vídeo de reunião são transcritos pelo Gemini; PDF, DOCX, texto e imagem pelo
// _shared/ler_documento.ts.
//
// Quem chama: a tela da Base de conhecimento logo depois de subir ({ documento_ids: [id] }, JWT de sócio: admin ou
// diretoria) e o cron conhecimento-ler a cada 10 min (service role, fila conhecimento_para_ler).
// deno-lint-ignore-file no-explicit-any
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { CotaGemini } from "../_shared/gemini_ocr.ts";
import { lerDocumento } from "../_shared/ler_documento.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const BUCKET = "conhecimento";
// Ata curta ("Reunião cancelada.") ainda é ata; o mínimo só separa o escaneado sem texto.
const MIN_TEXTO = 50;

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
  if (!servico) {
    if (!auth || !ids.length) return json({ ok: false, error: "sem_permissao" }, 401);
    const { data: { user } } = await createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!).auth.getUser(auth);
    const { data: pode } = user ? await svc.rpc("pode_ver_conhecimento", { p_user: user.id }) : { data: false };
    if (pode !== true) return json({ ok: false, error: "sem_permissao" }, 401);
  }

  const chave = Deno.env.get("GEMINI_API_KEY") || "";
  let fila: any[] = [];
  if (ids.length) {
    const { data, error } = await svc.from("conhecimento_documentos").select("id, arquivo_path, arquivo_nome, tentativas")
      .in("id", ids).not("arquivo_path", "is", null).order("id");
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  } else {
    const limite = Math.min(Math.max(Number(body?.limite) || 2, 1), 5);
    const { data, error } = await svc.rpc("conhecimento_para_ler", { p_limite: limite });
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  }

  const inicio = Date.now();
  const resultado: any[] = [];
  for (const d of fila) {
    // Transcrição de uma reunião leva até ~110 s; a rodada do cron tem 150 s. Com pouco tempo, fica para a próxima.
    if (Date.now() - inicio > 30_000) break;
    const { data: ant } = await svc.from("conhecimento_documentos").select("tentativas").eq("id", d.id).maybeSingle();
    const tentativas = ant?.tentativas ?? 0;
    const gravar = (campos: Record<string, unknown>) =>
      svc.from("conhecimento_documentos").update({ lido_em: new Date().toISOString(), leitura_erro: null, ...campos }).eq("id", d.id);
    try {
      const { data: arq, error: eArq } = await svc.storage.from(BUCKET).download(d.arquivo_path);
      if (eArq || !arq) throw new Error(`arquivo não achado no Storage: ${eArq?.message ?? d.arquivo_path}`);
      const lido = await lerDocumento(arq, String(d.arquivo_nome || d.arquivo_path), chave, MIN_TEXTO);
      if (lido.status === "sem_texto") {
        await gravar({ leitura_status: "sem_texto", leitura_metodo: lido.metodo, leitura_erro: lido.motivo });
        resultado.push({ id: d.id, status: "sem_texto", motivo: lido.motivo });
        continue;
      }
      // O gatilho trg_conhecimento_fatiar refaz os trechos da busca.
      const { error } = await gravar({ texto: lido.texto, leitura_status: "ok", leitura_metodo: lido.metodo });
      if (error) throw new Error(error.message);
      resultado.push({ id: d.id, status: "ok", metodo: lido.metodo, caracteres: lido.texto.length });
    } catch (e) {
      const erro = String((e as Error)?.message || e).slice(0, 300);
      const cota = e instanceof CotaGemini;
      // Cota estourada não gasta tentativa e encerra a rodada.
      await gravar({ leitura_status: "erro", leitura_erro: erro, tentativas: tentativas + (cota ? 0 : 1) });
      resultado.push({ id: d.id, status: "erro", erro });
      if (cota) break;
    }
  }
  return json({ ok: true, lidos: resultado.length, resultado });
});

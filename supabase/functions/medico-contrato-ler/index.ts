// Lê o texto do contrato anexado na ficha do médico e grava em medico_documentos.texto_extraido (Projeto Ramone 5,
// 06/12/2026). O gatilho trg_medico_contrato_fatiar corta o texto em trechos, e a IA (ferramenta contratos_medico,
// _shared/agente/dominios/contratos.ts) passa a responder sobre o contrato. Sem isto, contrato anexado depois da carga
// de 06/12 ficava invisível para a IA.
//
// Leitura do arquivo: _shared/ler_documento.ts (PDF, DOCX, OCR pelo Gemini de escaneado e imagem). .doc antigo (binário)
// não se lê: fica 'sem_texto' com o motivo.
//
// Quem chama:
// - o front, logo depois de anexar ({ documento_ids: [id] }), com o JWT de quem anexou (papéis de
//   pode_marcar_nao_contratar, os mesmos que podem inserir em medico_documentos);
// - o cron medico-contratos-ler a cada 10 min, com o service role, para o que escapou (fila medico_contratos_para_ler).
// deno-lint-ignore-file no-explicit-any
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { CotaGemini } from "../_shared/gemini_ocr.ts";
import { lerDocumento } from "../_shared/ler_documento.ts";
import { MIN_TEXTO } from "../_shared/contratos_texto.ts";
import { lerPrazoContrato } from "../_shared/contrato_prazo.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const BUCKET = "medicos-documentos";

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
      const lido = await lerDocumento(arq, String(d.arquivo_nome || d.arquivo_path), chave, MIN_TEXTO);
      if (lido.status === "sem_texto") {
        await gravar({ status: "sem_texto", metodo: lido.metodo, caracteres: 0, erro: lido.motivo });
        resultado.push({ id: d.id, status: "sem_texto", motivo: lido.motivo });
        continue;
      }
      const { texto, metodo } = lido;
      // O gatilho trg_medico_contrato_fatiar refaz os trechos da busca. Prazo e rescisão saem do mesmo texto, para o
      // contrato novo entrar no alerta de vencimento (vw_medico_contratos_prazo, 10/12/2026).
      const p = lerPrazoContrato(texto, String(d.arquivo_nome || d.arquivo_path));
      const { error: eUp } = await svc.from("medico_documentos").update({
        texto_extraido: texto, doc_tipo: p.doc_tipo, contrato_codigo: p.codigo, contrato_inicio: p.inicio,
        contrato_fim: p.fim, prazo_qtd: p.prazo_qtd, prazo_unidade: p.prazo_unidade, renova_auto: p.renova_auto,
        aviso_previo: p.aviso_previo, clausula_prazo: p.clausula, prazo_lido_em: new Date().toISOString(),
      }).eq("id", d.id);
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

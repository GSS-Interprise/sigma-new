// Fila de transcrição dos áudios dos médicos (01/12/2026). Cron de 2 min (20261201220000): pega até 10 áudios dos últimos
// 7 dias sem transcrição (audios_para_transcrever) e grava o texto em sigzap_messages.transcricao.
// Também aceita { message_id } para transcrever um áudio na hora.
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { transcreverAudio, transcreverEGravar } from "../_shared/transcrever_audio.ts";
import { guardarMidiaChakra } from "../_shared/chakra.ts";

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const svc = createClient(url, chave);
  if (jwt !== chave) {
    const { error } = await createClient(url, jwt, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
    if (error) return json({ ok: false, error: "só a rotina chama esta função" }, 401);
  }
  const body = await req.json().catch(() => ({}));
  let fila: any[] = [];
  if (body.message_id) {
    const { data } = await svc.from("sigzap_messages").select("id, media_url, media_mime_type")
      .eq("id", body.message_id).eq("message_type", "audio").not("media_url", "is", null).maybeSingle();
    fila = data ? [data] : [];
  } else {
    const { data, error } = await svc.rpc("audios_para_transcrever", { p_limite: 15 });
    if (error) return json({ ok: false, error: error.message }, 500);
    fila = data ?? [];
  }
  // diagnóstico: { message_id, testar: true } transcreve sem gravar e devolve o erro, se houver
  if (body.testar && fila[0]) {
    try { return json({ ok: true, texto: await transcreverAudio(fila[0].media_url, fila[0].media_mime_type) }); }
    catch (e) { return json({ ok: false, error: e instanceof Error ? e.message : String(e) }); }
  }
  // Áudio sem arquivo (download do webhook falhou): baixa de novo pela Chakra e grava a URL antes de transcrever.
  const feitas = await Promise.all(fila.map(async (m) => {
    if (!m.media_url) {
      try {
        m.media_url = await guardarMidiaChakra(svc, {
          mediaId: m.media_id, dica: m.dica || "", instanceId: m.instance_id, conversationId: m.conversation_id,
          messageId: m.wa_message_id, mime: m.media_mime_type || "audio/ogg",
        });
        await svc.from("sigzap_messages").update({ media_url: m.media_url }).eq("id", m.id);
      } catch (e) {
        await svc.from("sigzap_messages").update({ transcricao_em: new Date().toISOString() }).eq("id", m.id);
        return { id: m.id, ok: false, erro: e instanceof Error ? e.message : String(e) };
      }
    }
    const ok = !!(await transcreverEGravar(svc, m));
    // Sugestão gerada antes da transcrição foi escrita sem ouvir o áudio ("não consegui ouvir"): apaga a que ninguém
    // enviou, e o cron conversas-sugestoes-auto (ou a tela, ao abrir) gera outra já com o texto do áudio.
    if (ok && m.conversation_id) {
      await svc.from("conversa_sugestoes").delete().eq("conversation_id", m.conversation_id).is("sent_at", null).eq("tipo", "texto");
    }
    return { id: m.id, ok };
  }));
  return json({ ok: true, feitas });
});

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// 24 h da Meta menos uma folga: fora dela a IA não pode mandar texto livre.
const JANELA_MS = 23 * 60 * 60_000;
// 1 tentativa original + 3 novas.
const MAX_TENTATIVAS = 4;
// Erro que passa sozinho: modelo lotado ou fora do ar, limite de envio, envio que caiu, processamento que expirou.
const ERRO_PASSAGEIRO =
  /(429|500|502|503|504)|UNAVAILABLE|RESOURCE_EXHAUSTED|rate_limit|official_sender_rate_limited|chakra_send_failed|official_ai_send_failed|recovery_window_expired|timed? ?out|fetch failed|connection/i;

serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const recoveryKey = Deno.env.get("AI_RECOVERY_INTERNAL_KEY") || "";
  const hasInternalKey =
    recoveryKey.length >= 32 &&
    req.headers.get("x-recovery-key") === recoveryKey;
  if (req.headers.get("Authorization") !== `Bearer ${serviceRole}` && !hasInternalKey) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const supabase = createClient(supabaseUrl, serviceRole);
  const { data: stuck, error } = await supabase
    .from("campanha_ia_processed_messages")
    .select("msg_id, claimed_at")
    .eq("status", "processing")
    .lt("claimed_at", new Date(Date.now() - 5 * 60_000).toISOString())
    .order("claimed_at", { ascending: true })
    .limit(10);
  if (error) return json({ ok: false, error: error.message }, 500);

  const results: Array<Record<string, unknown>> = [];
  for (const item of stuck || []) {
    if (Date.now() - new Date(item.claimed_at).getTime() > 30 * 60_000) {
      await supabase
        .from("campanha_ia_processed_messages")
        .update({
          status: "failed",
          result: { error: "recovery_window_expired" },
          updated_at: new Date().toISOString(),
        })
        .eq("msg_id", item.msg_id)
        .eq("status", "processing");
      results.push({ msg_id: item.msg_id, ok: false, reason: "recovery_window_expired" });
      continue;
    }

    const { data: message } = await supabase
      .from("sigzap_messages")
      .select(`
        message_text, message_type, media_url, conversation_id,
        conversation:sigzap_conversations!inner(
          contact:sigzap_contacts!inner(contact_phone),
          instance:sigzap_instances!inner(name)
        )
      `)
      .eq("wa_message_id", item.msg_id)
      .maybeSingle();

    const conversation = Array.isArray(message?.conversation)
      ? message?.conversation[0]
      : message?.conversation;
    const contact = Array.isArray(conversation?.contact)
      ? conversation?.contact[0]
      : conversation?.contact;
    const instance = Array.isArray(conversation?.instance)
      ? conversation?.instance[0]
      : conversation?.instance;

    if (!message || !contact?.contact_phone || !instance?.name) {
      await supabase
        .from("campanha_ia_processed_messages")
        .update({
          status: "failed",
          result: { error: "recovery_source_message_not_found" },
          updated_at: new Date().toISOString(),
        })
        .eq("msg_id", item.msg_id)
        .eq("status", "processing");
      results.push({ msg_id: item.msg_id, ok: false, reason: "source_not_found" });
      continue;
    }

    // Marca como failed para que o claim idempotente permita uma única retomada.
    await supabase
      .from("campanha_ia_processed_messages")
      .update({
        status: "failed",
        result: { recovery: "automatic_retry_after_timeout" },
        updated_at: new Date().toISOString(),
      })
      .eq("msg_id", item.msg_id)
      .eq("status", "processing");

    const { data, error: invokeError } = await supabase.functions.invoke("campanha-ia-responder", {
      body: {
        phone: contact.contact_phone,
        message_text: message.message_text,
        message_type: message.message_type || "text",
        media_url: message.media_url,
        instance_name: instance.name,
        msg_id: item.msg_id,
        // Sem a conversa, o responder da Chakra pulava o envio e registrava "enviou" (02/12: Márcio Bortone e
        // Maria Gerislania receberam a resposta só no histórico do card, não no WhatsApp).
        conversation_id: message.conversation_id,
      },
    });
    results.push({
      msg_id: item.msg_id,
      ok: !invokeError && data?.ok !== false,
      reason: data?.reason || data?.error || invokeError?.message || null,
    });
  }

  // ── Falha passageira ganha nova tentativa (02/12/2026) ──
  // Antes, OpenAI/Gemini lotado (429/503) ou o limite de envio do número deixavam a mensagem do médico em 'failed'
  // para sempre: em 30 dias, 163 médicos responderam "pode enviar" e ninguém respondeu (lista do Vinícius, SMO).
  // Regras: só dentro das 24 h da Meta (texto livre), no máximo 3 novas tentativas com espera crescente
  // (5, 10, 20 min), e só se ninguém falou com o médico depois e ele não mandou mensagem mais nova (essa tem a
  // própria linha e a própria tentativa).
  const { data: falhas, error: falhasErro } = await supabase
    .from("campanha_ia_processed_messages")
    .select("msg_id, tentativas, primeira_em, updated_at, result")
    .eq("status", "failed")
    .lt("tentativas", MAX_TENTATIVAS)
    .gt("primeira_em", new Date(Date.now() - JANELA_MS).toISOString())
    .order("primeira_em", { ascending: true })
    .limit(30);
  if (falhasErro) return json({ ok: false, error: falhasErro.message, results }, 500);

  let retomadas = 0;
  for (const item of falhas || []) {
    if (retomadas >= 5) break; // poucas por rodada: a rotina roda a cada 5 min e o modelo pode estar lotado
    const erro = String((item.result as any)?.error ?? "");
    if (!ERRO_PASSAGEIRO.test(erro)) continue;
    const espera = 5 * 60_000 * 2 ** Math.max(0, (item.tentativas ?? 1) - 1);
    if (Date.now() - new Date(item.updated_at).getTime() < espera) continue;

    const { data: message } = await supabase
      .from("sigzap_messages")
      .select(`
        message_text, message_type, media_url, conversation_id, sent_at,
        conversation:sigzap_conversations!inner(
          contact:sigzap_contacts!inner(contact_phone),
          instance:sigzap_instances!inner(name)
        )
      `)
      .eq("wa_message_id", item.msg_id)
      .maybeSingle();
    const conversation = Array.isArray(message?.conversation) ? message?.conversation[0] : message?.conversation;
    const contact = Array.isArray(conversation?.contact) ? conversation?.contact[0] : conversation?.contact;
    const instance = Array.isArray(conversation?.instance) ? conversation?.instance[0] : conversation?.instance;
    if (!message || !contact?.contact_phone || !instance?.name) continue;
    if (Date.now() - new Date(message.sent_at).getTime() > JANELA_MS) continue;

    // Alguém (equipe ou IA) já falou com o médico depois, ou ele mandou mensagem mais nova: não retoma esta.
    const { count: depois } = await supabase
      .from("sigzap_messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", message.conversation_id)
      .gt("sent_at", message.sent_at)
      .neq("wa_message_id", item.msg_id);
    if ((depois ?? 0) > 0) {
      await supabase.from("campanha_ia_processed_messages").update({
        result: { ...(item.result as Record<string, unknown>), sem_nova_tentativa: "conversa_andou" },
        tentativas: MAX_TENTATIVAS,
      }).eq("msg_id", item.msg_id).eq("status", "failed");
      continue;
    }

    retomadas++;
    const { data, error: invokeError } = await supabase.functions.invoke("campanha-ia-responder", {
      body: {
        phone: contact.contact_phone,
        message_text: message.message_text,
        message_type: message.message_type || "text",
        media_url: message.media_url,
        instance_name: instance.name,
        msg_id: item.msg_id,
        conversation_id: message.conversation_id,
      },
    });
    results.push({
      msg_id: item.msg_id,
      nova_tentativa: (item.tentativas ?? 1) + 1,
      ok: !invokeError && data?.ok !== false,
      reason: data?.reason || data?.error || invokeError?.message || null,
    });
  }

  return json({ ok: true, recovered: results.length, results });
});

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
// Retomada pelo modelo aprovado (fora das 24 h): só falhas dos últimos 14 dias, o período do Painel de conversas.
const RETOMADA_DIAS = 14;
// Erro que passa sozinho: modelo lotado ou fora do ar, limite de envio, envio que caiu, processamento que expirou.
const ERRO_PASSAGEIRO =
  /\b(429|500|502|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|rate_limit|official_sender_rate_limited|chakra_send_failed|official_ai_send_failed|recovery_window_expired|timed? ?out|fetch failed|connection/i;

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

  // ── Retomada fora das 24 h (03/12/2026) ──
  // Raul: o Marcelo Oliveira Vicentini respondeu "Pode enviar" em 23/11, a IA falhou (Gemini 503) e passaram 10 dias
  // sem nada. Fora da janela a IA não pode mandar texto livre, mas pode mandar o modelo de retomada aprovado
  // (gss_retomada_*) com a resposta dela no {{2}}. Vale para campanha da IA ativa e automática, ninguém assumiu,
  // ninguém falou com o médico depois, e só nos últimos 14 dias (o mesmo período do Painel de conversas).
  // A resposta vem de conversa-sugerir-resposta (mesma leitura do Painel): "nao_responder" e "agradecer e encerrar"
  // não mandam nada.
  const { data: foraJanela } = await supabase
    .from("campanha_ia_processed_messages")
    .select("msg_id, tentativas, result")
    .eq("status", "failed")
    .lt("tentativas", MAX_TENTATIVAS)
    .lt("primeira_em", new Date(Date.now() - JANELA_MS).toISOString())
    .gt("primeira_em", new Date(Date.now() - RETOMADA_DIAS * 86_400_000).toISOString())
    .order("primeira_em", { ascending: false })
    .limit(20);
  let retomadasModelo = 0;
  const encerrar = (item: { msg_id: string; result: unknown }, motivo: Record<string, unknown>) =>
    supabase.from("campanha_ia_processed_messages").update({
      result: { ...(item.result as Record<string, unknown> || {}), ...motivo }, tentativas: MAX_TENTATIVAS, updated_at: new Date().toISOString(),
    }).eq("msg_id", item.msg_id).eq("status", "failed");
  for (const item of foraJanela || []) {
    if (retomadasModelo >= 3) break; // cada uma pede a leitura ao Claude (uns 10 s): poucas por rodada
    const erro = String((item.result as any)?.error ?? "");
    if (!ERRO_PASSAGEIRO.test(erro)) continue;
    const { data: message } = await supabase.from("sigzap_messages")
      .select("conversation_id, sent_at, conversation:sigzap_conversations!inner(lead_id)")
      .eq("wa_message_id", item.msg_id).maybeSingle();
    const conv = Array.isArray(message?.conversation) ? message?.conversation[0] : message?.conversation;
    if (!message || !conv?.lead_id) { await encerrar(item, { sem_nova_tentativa: "sem_conversa" }); continue; }
    const { count: depois } = await supabase.from("sigzap_messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", message.conversation_id).gt("sent_at", message.sent_at).neq("wa_message_id", item.msg_id);
    if ((depois ?? 0) > 0) { await encerrar(item, { sem_nova_tentativa: "conversa_andou" }); continue; }
    const { data: cls } = await supabase.from("campanha_leads")
      .select("id, humano_assumiu, status, campanha:campanha_id(status, tipo_envio, ia_modo)")
      .eq("lead_id", conv.lead_id).order("updated_at", { ascending: false }).limit(5);
    const daIa = (cls || []).find((c: any) => {
      const ca = Array.isArray(c.campanha) ? c.campanha[0] : c.campanha;
      return ca?.status === "ativa" && ["ia", "ambos", null].includes(ca?.tipo_envio ?? null) && ca?.ia_modo !== "rascunho"
        && !c.humano_assumiu && ["contatado", "em_conversa", "aquecido"].includes(c.status);
    });
    if (!daIa) { await encerrar(item, { sem_nova_tentativa: "sem_campanha_da_ia" }); continue; }

    retomadasModelo++;
    const sug = await fetch(`${supabaseUrl}/functions/v1/conversa-sugerir-resposta`, {
      method: "POST", headers: { Authorization: `Bearer ${serviceRole}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_id: message.conversation_id, automatico: true }),
    }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
    const modelo = sug?.modelo_sugerido;
    const passo = String(sug?.proximo_passo || "");
    // Sem passo, a IA não devolveu o JSON e o texto não é confiável para sair sozinho (o Painel ainda mostra a leitura).
    if (!modelo?.template_id || !String(modelo?.valores?.["2"] || "").trim() || !passo || ["nao_responder", "encerrar_com_agradecimento"].includes(passo)) {
      // sem modelo de retomada no número, ou a IA concluiu que não há o que mandar: o Painel mostra a leitura
      await encerrar(item, { sem_nova_tentativa: "retomada_sem_mensagem", passo: passo || null, erro_sugestao: sug?.error ?? null });
      results.push({ msg_id: item.msg_id, retomada: false, passo: passo || null, reason: sug?.error ?? "sem_modelo_ou_nada_a_responder" });
      continue;
    }
    const envio = await fetch(`${supabaseUrl}/functions/v1/whatsapp-oficial-send`, {
      method: "POST", headers: { Authorization: `Bearer ${serviceRole}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_id: message.conversation_id, template_id: modelo.template_id, template_variables: modelo.valores }),
    }).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e) }));
    if (envio?.ok) {
      if (sug?.sugestao_id) {
        await supabase.from("conversa_sugestoes").update({ sent_at: new Date().toISOString(), texto_enviado: modelo.valores["2"], enviado_sem_edicao: true })
          .eq("id", sug.sugestao_id).is("sent_at", null);
      }
      await encerrar(item, { retomada: "modelo_enviado", passo, template_id: modelo.template_id });
    } else {
      // falha no envio conta como tentativa: na próxima rodada tenta de novo, até MAX_TENTATIVAS
      await supabase.from("campanha_ia_processed_messages").update({
        result: { ...(item.result as Record<string, unknown> || {}), retomada_erro: envio?.error ?? "envio_falhou" },
        tentativas: (item.tentativas ?? 1) + 1, updated_at: new Date().toISOString(),
      }).eq("msg_id", item.msg_id).eq("status", "failed");
    }
    results.push({ msg_id: item.msg_id, retomada: !!envio?.ok, passo, reason: envio?.ok ? null : envio?.error ?? null });
  }

  return json({ ok: true, recovered: results.length, results });
});

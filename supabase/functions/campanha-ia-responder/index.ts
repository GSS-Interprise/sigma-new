import { transcreverAudio, transcreverBase64 } from "../_shared/transcrever_audio.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendWhatsAppText } from "../_shared/evo-sender.ts";
import { briefingPublico, regrasDaCampanha } from "../_shared/sigilo.ts";

// Gemini: endpoint compatível com OpenAI (chat, visão) e nativo (áudio). Ver o comentário em "Processar multimodal".
const GEMINI_CHAT = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const GEMINI_NATIVO = "https://generativelanguage.googleapis.com/v1beta/models";
const MODELO_IA = "gemini-3.5-flash";
// Reserva quando o principal responde 429/503 ("high demand", visto em 12/11 logo na troca).
const MODELOS_RESERVA = ["gemini-3.5-flash-lite"]; // gemini-2.5-flash: 404 "no longer available to new users"

// fetch no endpoint de chat com nova tentativa e troca de modelo: 503/429/500 tenta de novo em 2 s com o mesmo
// modelo e depois passa para a reserva. Outros erros voltam na hora (o chamador trata).
async function geminiChat(url: string, init: RequestInit): Promise<Response> {
  const corpo = JSON.parse(String(init.body ?? "{}"));
  let ultima: Response | null = null;
  for (const modelo of [corpo.model ?? MODELO_IA, MODELO_IA, ...MODELOS_RESERVA].filter((m, i, a) => a.indexOf(m) === i)) {
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      const r = await fetch(url, { ...init, body: JSON.stringify({ ...corpo, model: modelo }) });
      if (r.ok || ![404, 429, 500, 503].includes(r.status)) return r;
      // guarda o corpo numa resposta nova: a original já foi lida e devolvê-la daria "Body already consumed"
      ultima = new Response(await r.text().catch(() => ""), { status: r.status });
      if (r.status === 404) break; // modelo indisponível para esta conta: vai direto para a reserva
      await new Promise((ok) => setTimeout(ok, 2000));
    }
  }
  return ultima!;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function repairMojibake(value: unknown): string {
  let current = String(value ?? "");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!/[ÃÂâð�\u0080-\u009f]/.test(current)) break;
    try {
      const bytes = Uint8Array.from(
        [...current].map((character) => character.charCodeAt(0) & 0xff),
      );
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (decoded === current) break;
      current = decoded;
    } catch {
      break;
    }
  }
  return current;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  let supabase: any = createClient(supabaseUrl, supabaseKey);
  let claimedMessageId: string | null = null;

  try {
    const {
      phone,
      message_text,
      instance_name,
      message_type = "text",
      media_url,
      msg_id,
      conversation_id: conversationIdRecebido,
      aggregated_texts,
      previa = false,
    } = await req.json();

    // Prévia (12/11): gera a resposta que a IA mandaria, sem enviar nem gravar nada (revisão humana antes de
    // reprocessar mensagens que ficaram sem resposta). Só service_role: devolve nome e texto da conversa.
    if (previa) {
      if (!ehServiceRole(req.headers.get("Authorization") || "")) return new Response(JSON.stringify({ ok: false, reason: "sem_permissao" }), { status: 401 });
      supabase = somenteLeitura(supabase);
    }

    if (!phone) throw new Error("phone obrigatório");

    const finalText = repairMojibake(aggregated_texts || message_text || "");
    const hasMedia = (message_type === "audio" || message_type === "image") &&
      msg_id;
    if (!finalText && !hasMedia) {
      throw new Error("message_text ou mídia obrigatórios");
    }

    console.log(
      `[ia] 📩 ${phone}: ${finalText.slice(0, 100)} (type=${message_type})`,
    );

    // ── 1. Identificar lead ──
    const phoneDigits = phone.replace(/\D/g, "");
    let lead: any = null;

    for (const pv of [`+${phoneDigits}`, `+55${phoneDigits}`, phoneDigits]) {
      const { data } = await supabase.from("leads")
        .select("id, nome, phone_e164, especialidade, uf, cidade")
        .eq("phone_e164", pv).is("merged_into_id", null).limit(1).maybeSingle();
      if (data) {
        lead = data;
        break;
      }
    }

    // Sem o número exato (WhatsApp manda alguns celulares sem o 9º dígito), o lead da própria conversa vem antes do
    // atalho dos 8 últimos dígitos: esse atalho pegava o 1º lead de vários com o mesmo final (09/12, 9 conversas).
    if (!lead && conversationIdRecebido) {
      const { data: conv } = await supabase.from("sigzap_conversations").select("lead_id").eq("id", conversationIdRecebido).maybeSingle();
      if (conv?.lead_id) {
        const { data } = await supabase.from("leads")
          .select("id, nome, phone_e164, especialidade, uf, cidade")
          .eq("id", conv.lead_id).is("merged_into_id", null).maybeSingle();
        if (data) lead = data;
      }
    }

    if (!lead) {
      const last8 = phoneDigits.slice(-8);
      const { data } = await supabase.from("leads")
        .select("id, nome, phone_e164, especialidade, uf, cidade")
        .like("phone_e164", `%${last8}`).is("merged_into_id", null).limit(1)
        .maybeSingle();
      if (data) lead = data;
    }

    if (!lead) return json({ ok: false, reason: "lead_not_found" });

    // Conversa da mensagem. A recuperação e a retomada manual chamavam sem ela, e o envio pela API oficial exige a
    // conversa: o envio era pulado e o resultado dizia "messages_sent: 1" (02/12: Márcio Bortone e Maria Gerislania
    // ficaram com a resposta só no histórico do card). Sem conversa achada, o envio falha em vez de sumir.
    let conversation_id: string | null = conversationIdRecebido || null;
    if (!conversation_id && instance_name) {
      const { data: inst } = await supabase.from("sigzap_instances").select("id").eq("name", instance_name).maybeSingle();
      if (inst?.id) {
        const { data: conv } = await supabase.from("sigzap_conversations").select("id")
          .eq("instance_id", inst.id).eq("lead_id", lead.id)
          .order("last_message_at", { ascending: false }).order("id").limit(1).maybeSingle();
        conversation_id = conv?.id ?? null;
      }
    }
    // O nome pode ter sido armazenado com UTF-8 interpretado como Latin-1 em
    // uma importação antiga. Corrigir na borda evita que a IA repita o erro no
    // WhatsApp e nas notificações internas, sem alterar a base neste momento.
    lead = { ...lead, nome: repairMojibake(lead.nome) };
    console.log(`[ia] Lead: ${lead.nome} (${lead.id})`);

    // ── 2. Buscar campanha ativa ──
    // Um mesmo medico pode estar em mais de uma campanha. Escolher apenas a
    // linha mais recente fazia campanha pausada/manual esconder uma IA ativa.
    const { data: campLeadCandidates } = await supabase.from("campanha_leads")
      .select(
        "id, campanha_id, status, humano_assumiu, aguarda_resposta_humana, historico_conversa, conversa_id, campanha:campanha_id(id, nome, status, briefing_ia, responsaveis, tipo_envio, whatsapp_provider, ia_modo)",
      )
      .eq("lead_id", lead.id).in("status", [
        "contatado",
        "em_conversa",
        "aquecido",
      ])
      .order("data_ultimo_contato", { ascending: false }).limit(25);

    const campLead = (campLeadCandidates || []).find((candidate: any) => {
      const campaign = candidate.campanha as any;
      const status = String(campaign?.status || "").toLowerCase();
      const type = String(campaign?.tipo_envio || "ia").toLowerCase();
      return status === "ativa" && ["ia", "ambos"].includes(type);
    }) as any;

    if (!campLead) {
      return json({ ok: false, reason: "not_in_active_ai_campaign" });
    }
    if (campLead.humano_assumiu) {
      return json({ ok: true, reason: "humano_assumiu" });
    }

    const campanha = campLead.campanha as any;
    const tipoEnvio = String(campanha?.tipo_envio || "ia").toLowerCase();
    if (!["ia", "ambos"].includes(tipoEnvio)) {
      return json({ ok: true, reason: "campanha_manual" });
    }

    // ── Guard: o chip que recebeu a mensagem precisa estar na campanha do lead ──
    // Sem isso, a IA responde por QUALQUER chip que o lead messagear (ex: chip
    // pessoal de um operador), independente da campanha — incidente 18/05 com
    // chip da Amanda, que ela cadastrou pra outro fim mas a IA usou pra
    // continuar conversa de prospecção.
    if (instance_name) {
      const { data: receivingChip } = await supabase
        .from("chips")
        .select("id")
        .eq("instance_name", instance_name)
        .maybeSingle();
      const receivingChipId = receivingChip?.id;

      const isChakraCampaign =
        String(campLead.campanha?.whatsapp_provider || "").toLowerCase() ===
          "chakra";
      if (!receivingChipId && !isChakraCampaign) {
        console.log(
          `[ia] ⚠️ instance ${instance_name} não corresponde a nenhum chip. Ignorando.`,
        );
        return json({ ok: false, reason: "instance_not_a_chip" });
      }

      // Coexistência Chakra não cria um chip Evolution. Para campanhas Chakra
      // o remetente oficial e o phone_number_id do webhook são a autoridade;
      // exigir chip_id aqui descartaria todas as respostas válidas.
      if (isChakraCampaign) {
        console.log(
          `[ia] ✅ conversa Chakra autorizada pelo remetente oficial (${instance_name})`,
        );
      }

      const { data: campChips } = await supabase
        .from("campanhas")
        .select("chip_id, chip_ids")
        .eq("id", campLead.campanha_id)
        .maybeSingle();

      const allowed = new Set<string>();
      if (campChips?.chip_id) allowed.add(campChips.chip_id);
      if (Array.isArray(campChips?.chip_ids)) {
        for (const id of campChips!.chip_ids as string[]) {
          if (id) allowed.add(id);
        }
      }

      if (!isChakraCampaign && !allowed.has(receivingChipId)) {
        console.log(
          `[ia] 🚫 chip ${receivingChipId} (${instance_name}) recebeu msg do lead ${lead.nome}, mas não pertence à campanha ${campLead.campanha_id}. IA NÃO responde.`,
        );
        // Registra a mensagem no histórico pra rastreabilidade, mas não responde
        const histTmp: any[] = campLead.historico_conversa || [];
        histTmp.push({
          role: "medico",
          text: finalText,
          ts: new Date().toISOString(),
          chip_fora_da_campanha: instance_name,
        });
        await supabase.from("campanha_leads")
          .update(
            mergeConversationId({
              historico_conversa: histTmp,
              data_ultimo_contato: new Date().toISOString(),
            }, conversation_id),
          )
          .eq("id", campLead.id);
        await addOperationalTags(supabase, lead.id, [
          OPERATIONAL_TAGS.incoming,
        ]);
        return json({
          ok: false,
          reason: "chip_not_in_campaign",
          chip: receivingChipId,
        });
      }
    }

    // Telefone já marcado como errado, do consultório ou que pediu para sair (contato inteligente, 12/11): a IA não
    // conversa por ele. A mensagem fica registrada na conversa; o lead segue pelo telefone principal.
    {
      const { data: situacaoFone } = await supabase.from("lead_telefone_situacao")
        .select("situacao").eq("lead_id", lead.id)
        .eq("telefone", phoneDigits.startsWith("55") ? phoneDigits : `55${phoneDigits}`).maybeSingle();
      if (situacaoFone && ["errado", "consultorio", "saiu"].includes(situacaoFone.situacao)) {
        await addOperationalTags(supabase, lead.id, [OPERATIONAL_TAGS.incoming]);
        return json({ ok: true, reason: `telefone_${situacaoFone.situacao}` });
      }
    }

    // Segunda barreira contra reentrega/retry: mesmo que outro webhook tente
    // processar a mensagem, apenas um worker recebe o lease do msg_id.
    if (msg_id) {
      const { data: claimed, error: claimError } = await supabase.rpc(
        "campanha_ia_claim_message",
        {
          p_msg_id: msg_id,
          p_phone: phoneDigits,
          p_instance_name: instance_name || null,
        },
      );
      if (claimError) {
        throw new Error(`idempotency_claim: ${claimError.message}`);
      }
      if (!claimed) {
        return json({ ok: true, reason: "duplicate_msg_id", msg_id });
      }
      claimedMessageId = msg_id;
    }

    // Se o médico recusou a oportunidade, encerra imediatamente a campanha.
    // Esse guard roda antes do LLM para que uma resposta negativa nunca vire
    // uma nova pergunta, e também cancela uma rodada concorrente já gerada.
    const encerrarPorDesinteresse = async (texto: string) => {
      const agora = new Date().toISOString();
      const { data: estadoAtual } = await supabase.from("campanha_leads")
        .select("historico_conversa")
        .eq("id", campLead.id)
        .maybeSingle();
      const historicoAtual: any[] = estadoAtual?.historico_conversa ||
        campLead.historico_conversa || [];
      const jaRegistrado = historicoAtual.some((item: any) =>
        item?.role === "medico" && item?.text === texto
      );
      const historicoEncerramento: any[] = jaRegistrado
        ? historicoAtual
        : [...historicoAtual, { role: "medico", text: texto, ts: agora }];
      const metadados = {
        motivo: "sem_interesse_oportunidade",
        origem: "ia",
        encerrado_em: agora,
      };
      const { error: statusError } = await supabase.rpc(
        "atualizar_status_lead_campanha",
        {
          p_campanha_id: campLead.campanha_id,
          p_lead_id: lead.id,
          p_novo_status: "descartado",
          p_canal: "whatsapp",
          p_metadados: metadados,
        },
      );
      if (statusError) {
        console.warn(`[ia] falha ao registrar desinteresse: ${statusError.message}`);
      }
      await supabase.from("campanha_leads").update(
        mergeConversationId({
          historico_conversa: historicoEncerramento,
          data_ultimo_contato: agora,
          resultado_final: "perdido",
          motivo_perdido: "sem_interesse_oportunidade",
          proximo_touch_em: null,
          proximo_passo_id: null,
          aguarda_resposta_humana: false,
          ai_response_lease_token: null,
          ai_response_lease_until: null,
          updated_at: agora,
        }, conversation_id),
      ).eq("id", campLead.id);
      await addOperationalTags(supabase, lead.id, [
        OPERATIONAL_TAGS.incoming,
        OPERATIONAL_TAGS.noInterest,
        OPERATIONAL_TAGS.aiPaused,
      ]);
      return {
        ok: true,
        reason: "desinteresse_detectado",
        status: "descartado",
        messages_sent: 0,
      };
    };

    const recentNegative = conversation_id
      ? (await supabase.from("sigzap_messages")
        .select("message_text")
        .eq("conversation_id", conversation_id)
        .eq("from_me", false)
        .order("sent_at", { ascending: false })
        .limit(12)).data?.find((item: any) => isNegativeIntent(item.message_text))
      : null;
    const negativeText = isNegativeIntent(finalText)
      ? finalText
      : recentNegative?.message_text;
    if (negativeText) {
      const negativeResult = await encerrarPorDesinteresse(negativeText);
      if (claimedMessageId) {
        await supabase.from("campanha_ia_processed_messages").update({
          status: "completed",
          completed_at: new Date().toISOString(),
          result: negativeResult,
          updated_at: new Date().toISOString(),
        }).eq("msg_id", claimedMessageId);
      }
      return json(negativeResult);
    }

    // Respostas automáticas explícitas são registradas, mas não qualificam o
    // lead nem iniciam um loop entre robôs.
    if (isExplicitAutoReply(finalText)) {
      const histTmp: any[] = campLead.historico_conversa || [];
      histTmp.push({
        role: "medico",
        text: finalText,
        ts: new Date().toISOString(),
        resposta_automatica: true,
      });
      await supabase.from("campanha_leads")
        .update(
          mergeConversationId({
            historico_conversa: histTmp,
            data_ultimo_contato: new Date().toISOString(),
          }, conversation_id),
        )
        .eq("id", campLead.id);
      await addOperationalTags(supabase, lead.id, [
        OPERATIONAL_TAGS.incoming,
        OPERATIONAL_TAGS.automatic,
      ]);
      const autoReplyResult = {
        ok: true,
        reason: "resposta_automatica_ignorada",
      };
      if (claimedMessageId) {
        await supabase.from("campanha_ia_processed_messages").update({
          status: "completed",
          completed_at: new Date().toISOString(),
          result: autoReplyResult,
          updated_at: new Date().toISOString(),
        }).eq("msg_id", claimedMessageId);
      }
      return json(autoReplyResult);
    }

    // Se lead está aguardando resposta do responsável, registra msg no histórico mas não responde ainda
    if (campLead.aguarda_resposta_humana) {
      const histTmp: any[] = campLead.historico_conversa || [];
      histTmp.push({
        role: "medico",
        text: finalText,
        ts: new Date().toISOString(),
        pendente_humano: true,
      });
      await supabase.from("campanha_leads").update(
        mergeConversationId({
          historico_conversa: histTmp,
          data_ultimo_contato: new Date().toISOString(),
        }, conversation_id),
      ).eq("id", campLead.id);
      await addOperationalTags(supabase, lead.id, [
        OPERATIONAL_TAGS.incoming,
        OPERATIONAL_TAGS.waitingTeam,
      ]);
      console.log(
        `[ia] ⏸️ lead aguardando resposta humana — msg registrada mas IA não responde`,
      );
      return json({
        ok: true,
        reason: "aguardando_resposta_humana",
        msg: "IA pausada até responsável responder pergunta pendente",
      });
    }

    const briefing = campanha?.briefing_ia || {};
    const briefingIssues = validateCampaignBriefing(briefing);
    if (briefingIssues.errors.length > 0) {
      await addOperationalTags(supabase, lead.id, [
        OPERATIONAL_TAGS.briefingReview,
      ]);
      console.warn(
        `[ia] briefing incompleto na campanha ${campLead.campanha_id}: ${
          briefingIssues.errors.join("; ")
        }`,
      );
      return json({
        ok: false,
        reason: "briefing_incompleto",
        errors: briefingIssues.errors,
      });
    }
    if (briefingIssues.warnings.length > 0) {
      await addOperationalTags(supabase, lead.id, [
        OPERATIONAL_TAGS.briefingReview,
      ]);
      console.warn(
        `[ia] briefing com pontos para revisar na campanha ${campLead.campanha_id}: ${
          briefingIssues.warnings.join("; ")
        }`,
      );
    }

    // ── 2b. Buscar perfil unificado (Trilha B) ──
    const { data: perfilInteresse } = await supabase
      .from("banco_interesse_leads")
      .select("*")
      .eq("lead_id", lead.id)
      .maybeSingle();

    // Timeline cross-canal (últimas 20 interações em OUTRAS campanhas ou chats manuais)
    const { data: timelineCross } = await supabase
      .from("vw_lead_timeline")
      .select("ts, origem, operador, canal, conteudo, metadados")
      .eq("lead_id", lead.id)
      .in("operador", ["lead", "ia", "humano"])
      .not("conteudo", "is", null)
      .order("ts", { ascending: false })
      .limit(30);

    // Filtra só interações de OUTROS contextos (não desta mesma campanha_lead)
    const timelineOutros = (timelineCross || []).filter((m: any) => {
      const clid = m.metadados?.campanha_lead_id;
      return !clid || clid !== campLead.id;
    }).slice(0, 15);

    // ── 3. Credenciais Evolution (precisa pra decrypt + envio) ──
    const { data: evoConfig } = await supabase.from("config_lista_items")
      .select("campo_nome, valor").in("campo_nome", [
        "evolution_api_url",
        "evolution_api_key",
      ]);
    const evoUrl = evoConfig?.find((c: any) =>
      c.campo_nome === "evolution_api_url"
    )?.valor?.replace(/\/+$/, "");
    const evoKey = evoConfig?.find((c: any) =>
      c.campo_nome === "evolution_api_key"
    )?.valor;

    // ── 4. Processar multimodal ──
    let processedText = finalText;
    // IA = Gemini desde 12/11/2026: a conta da OpenAI ficou sem crédito ("429 no credits remaining") desde 09/11 e
    // 92 respostas a 77 médicos falharam. Mesma GEMINI_API_KEY do conversas-classificar (conta bi@, projeto bi-gss).
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) throw new Error("GEMINI_API_KEY não configurada");

    // Áudio do número oficial (Chakra): a mídia já está gravada em sigzap_messages pelo receiver (02/12/2026; antes o
    // áudio nem chegava aqui). A mídia pode gravar alguns segundos depois do aviso, então tenta 3 vezes.
    let audioOficial = false;
    if (message_type === "audio" && msg_id) {
      for (let i = 0; i < 3 && !audioOficial; i++) {
        const { data: m } = await supabase.from("sigzap_messages")
          .select("id, media_url, media_mime_type, transcricao").eq("wa_message_id", msg_id).limit(1).maybeSingle();
        if (m?.transcricao || m?.media_url) {
          audioOficial = true;
          try {
            const t = m.transcricao && m.transcricao !== "[sem fala]" ? m.transcricao : m.media_url ? await transcreverAudio(m.media_url, m.media_mime_type) : null;
            if (t && t !== "[sem fala]") {
              processedText = finalText && finalText !== "[audio]" ? `${finalText}\n[Áudio do médico]: ${t}` : `[Áudio do médico]: ${t}`;
              if (!m.transcricao) await supabase.from("sigzap_messages").update({ transcricao: t, transcricao_em: new Date().toISOString() }).eq("id", m.id);
            }
          } catch (e: any) {
            console.warn(`[ia] ⚠️ Transcrição do áudio oficial: ${e.message}`);
          }
        } else {
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    }

    // Áudio: decrypt via Evolution → Whisper
    if (
      !audioOficial && message_type === "audio" && msg_id &&
      ((instance_name && evoUrl && evoKey) || media_url)
    ) {
      console.log(`[ia] 🎙️ Decrypt áudio (msg ${msg_id})`);
      try {
        const media = media_url && !instance_name
          ? await baixarMidiaPorUrl(media_url)
          : await decryptMedia(evoUrl, evoKey, instance_name, msg_id, phone);
        if (media) {
          const ext = media.mimetype.includes("ogg")
            ? "ogg"
            : media.mimetype.includes("mp3")
            ? "mp3"
            : "m4a";
          // Transcrição pelo Gemini com reserva flash-lite (_shared/transcrever_audio.ts; em 01/12 o flash voltou 429).
          const transcript = await transcreverBase64(media.base64, media.mimetype.split(";")[0] || `audio/${ext}`);
          if (transcript && transcript !== "[sem fala]") {
            processedText = finalText && finalText !== "[audio]"
              ? `${finalText}\n[Áudio do médico]: ${transcript}`
              : `[Áudio do médico]: ${transcript}`;
            console.log(`[ia] 🎙️ Transcrição: ${transcript.slice(0, 100)}`);
            if (msg_id) await supabase.from("sigzap_messages").update({ transcricao: transcript, transcricao_em: new Date().toISOString() }).eq("wa_message_id", msg_id);
          }
        }
      } catch (audioErr: any) {
        console.warn(`[ia] ⚠️ Erro áudio: ${audioErr.message}`);
      }
    }

    // Imagem: decrypt via Evolution → Vision (data URL)
    if (
      message_type === "image" && msg_id && instance_name && evoUrl && evoKey
    ) {
      console.log(`[ia] 🖼️ Decrypt imagem (msg ${msg_id})`);
      try {
        const media = await decryptMedia(
          evoUrl,
          evoKey,
          instance_name,
          msg_id,
          phone,
        );
        if (media) {
          const dataUrl = `data:${media.mimetype};base64,${media.base64}`;
          const visionResp = await geminiChat(
            GEMINI_CHAT,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: MODELO_IA,
                // o modelo pensa antes de responder e o pensamento conta no limite: folga para não vir vazio
                max_tokens: 2000,
                reasoning_effort: "low",
                messages: [{
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text:
                        "Descreva esta imagem de forma objetiva em português, em 1-2 frases. Se for documento médico (CRM, RQE, diploma, comprovante), extraia números e dados visíveis.",
                    },
                    { type: "image_url", image_url: { url: dataUrl } },
                  ],
                }],
              }),
            },
          );

          if (visionResp.ok) {
            const desc =
              ((await visionResp.json()).choices?.[0]?.message?.content || "")
                .trim();
            if (desc) {
              processedText = finalText && finalText !== "[imagem]"
                ? `${finalText}\n[Imagem do médico]: ${desc}`
                : `[Imagem do médico]: ${desc}`;
              console.log(`[ia] 🖼️ Análise: ${desc.slice(0, 100)}`);
            }
          } else {
            console.warn(
              `[ia] ⚠️ Vision ${visionResp.status}: ${
                (await visionResp.text()).slice(0, 200)
              }`,
            );
          }
        }
      } catch (imgErr: any) {
        console.warn(`[ia] ⚠️ Erro imagem: ${imgErr.message}`);
      }
    }

    // ── 4. Histórico ──
    const historico: Array<{ role: string; text: string; ts: string }> =
      campLead.historico_conversa || [];
    historico.push({
      role: "medico",
      text: processedText,
      ts: new Date().toISOString(),
    });
    await addOperationalTags(supabase, lead.id, [OPERATIONAL_TAGS.incoming]);

    const historicoTexto = historico
      .map((m: any) => `${m.role === "medico" ? "Médico" : "GSS"}: ${m.text}`)
      .join("\n");

    // ── 5. Prompt + IA ──
    // Quanto tempo a mensagem do médico esperou (reprocessamento de mensagens antigas, fila atrasada): acima de
    // 12 h a IA reconhece a demora.
    let atrasoHoras = 0;
    if (msg_id) {
      const { data: original } = await supabase.from("sigzap_messages").select("sent_at").eq("wa_message_id", msg_id).maybeSingle();
      if (original?.sent_at) atrasoHoras = (Date.now() - new Date(original.sent_at).getTime()) / 3_600_000;
    }
    // Campanha com local em sigilo (17/11): a IA recebe o briefing sem hospital/cidade; não tem como vazar.
    const promptBase = buildPrompt(briefingPublico(briefing), lead, perfilInteresse, timelineOutros, { atrasoHoras });
    // Repertório da equipe (03/12/2026, Raul e Heron): o jeito real de a prospecção responder, aprendido das conversas
    // (ia-repertorio-equipe). Sem hospital, cidade nem valor: o briefing continua mandando nos dados da vaga.
    const { data: repertorio } = await supabase.from("ia_repertorio_equipe").select("conteudo").eq("status", "pronto")
      .order("concluido_em", { ascending: false }).limit(1).maybeSingle();
    const prompt = repertorio?.conteudo
      ? `${promptBase}

<repertorio_da_equipe>
É assim que a equipe de prospecção da GSS costuma responder; siga o tom e o padrão, sempre com os dados do briefing acima:
${String(repertorio.conteudo).slice(0, 3500)}
</repertorio_da_equipe>`
      : promptBase;

    const aiResponse = await geminiChat(
      GEMINI_CHAT,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: MODELO_IA,
          max_tokens: 4000,
          reasoning_effort: "low",
          temperature: 0.7,
          messages: [
            { role: "system", content: prompt },
            {
              role: "user",
              content:
                `[HISTÓRICO COMPLETO DA CONVERSA]\n${historicoTexto}\n\n[RESPONDA APENAS A ÚLTIMA MENSAGEM DO MÉDICO. NÃO REPITA PERGUNTAS JÁ RESPONDIDAS.]`,
            },
          ],
        }),
      },
    );

    if (!aiResponse.ok) {
      throw new Error(
        `Gemini ${aiResponse.status}: ${
          (await aiResponse.text()).slice(0, 200)
        }`,
      );
    }

    const rawOutput =
      (await aiResponse.json()).choices?.[0]?.message?.content || "";

    // ── 6. Parsear JSON (robusto — NUNCA mandar JSON cru pro médico) ──
    // Bug 16/06: parse falhava (modelo prefixava "JSON:\njson\n{...}") e o fallback
    // mandava o rawOutput inteiro pro médico, vazando a estrutura interna.
    const extrairJson = (raw: string): any | null => {
      const limpo = raw.replace(/^\s*json\s*:?/i, "").replace(
        /^```json\s*/i,
        "",
      ).replace(/^```\s*/i, "").replace(/```$/i, "").trim();
      for (const cand of [limpo, raw]) {
        try {
          return JSON.parse(cand);
        } catch { /* tenta extrair o objeto */ }
        const i = cand.indexOf("{"), j = cand.lastIndexOf("}");
        if (i >= 0 && j > i) {
          try {
            return JSON.parse(cand.slice(i, j + 1));
          } catch { /* segue */ }
        }
      }
      // último recurso: extrai só o array "messages"
      const m = raw.match(/"messages"\s*:\s*(\[[\s\S]*?\])/);
      if (m) {
        try {
          return { messages: JSON.parse(m[1]) };
        } catch { /* nada */ }
      }
      return null;
    };

    let parsed: any = extrairJson(rawOutput);
    const parseFalhou = !parsed || !Array.isArray(parsed.messages);
    if (parseFalhou) {
      // NÃO manda nada cru pro médico — escala pra humano.
      console.error(
        "[ia] ⚠️ parse FALHOU — NÃO enviando raw. raw:",
        rawOutput.slice(0, 300),
      );
      parsed = {
        messages: [],
        AGUARDA_RESPOSTA_HUMANA: true,
        pergunta_para_responsavel:
          "IA não conseguiu formatar a resposta — responder manualmente.",
      };
    }

    // Anti-vazamento: descarta qualquer "mensagem" que pareça JSON/estrutura interna.
    const pareceJson = (t: string) =>
      /^\s*[{[]/.test(t) ||
      /"(maturidade_lead|ALERTA_LEAD|conversa_encerrada|AGUARDA_RESPOSTA_HUMANA|messages)"\s*:/
        .test(t) ||
      /^\s*json\b/i.test(t);
    const messages: string[] =
      (Array.isArray(parsed.messages) ? parsed.messages : [])
        .filter((x: any) => typeof x === "string" && x.trim() && !pareceJson(x))
        .map((message: string) => sanitizeExternalMessage(message))
        // Uma rodada consolidada gera uma única bolha. Isso evita rajadas mesmo
        // quando o modelo tenta fragmentar a resposta em várias mensagens.
        .slice(0, 1);

    // A resposta negativa pode ter chegado enquanto o modelo gerava texto (~30 s).
    // Revalida antes de qualquer envio para cancelar essa rodada obsoleta. Vale sempre: antes só rodava com
    // conversation_id, que o Chakra não manda — em 12/11 o médico mandou "Sir" e "Sair" 3 s depois, o descadastro
    // rodou e a IA respondeu ao "Sir" mesmo assim. Confere também o bloqueio (blacklist, com e sem o 9).
    {
      const { data: latestLeadState } = await supabase
        .from("campanha_leads")
        .select("status")
        .eq("id", campLead.id)
        .maybeSingle();
      const semPais = phoneDigits.replace(/^55/, "");
      const variantes = [semPais, semPais.length === 10 ? semPais.slice(0, 2) + "9" + semPais.slice(2) : semPais.length === 11 ? semPais.slice(0, 2) + semPais.slice(3) : semPais]
        .map((d) => `+55${d}`);
      const { data: bloqueado } = await supabase.from("blacklist").select("id").in("phone_e164", variantes).limit(1);
      const { data: optOut } = await supabase.from("leads").select("opt_out").eq("id", lead.id).maybeSingle();
      if (latestLeadState?.status === "descartado" || (bloqueado?.length ?? 0) > 0 || optOut?.opt_out === true) {
        const cancelledResult = {
          ok: true,
          reason: "rodada_cancelada_lead_encerrado",
          messages_sent: 0,
        };
        if (claimedMessageId) {
          await supabase.from("campanha_ia_processed_messages").update({
            status: "completed",
            completed_at: new Date().toISOString(),
            result: cancelledResult,
            updated_at: new Date().toISOString(),
          }).eq("msg_id", claimedMessageId);
        }
        return json(cancelledResult);
      }
    }
    const respostaRepetida = messages.length > 0 &&
      isNearDuplicate(messages[0], historico);
    if (respostaRepetida) {
      console.warn(`[ia] resposta repetida bloqueada para ${lead.id}`);
      messages.splice(0, messages.length);
      await addOperationalTags(supabase, lead.id, [OPERATIONAL_TAGS.incoming]);
    }
    if (previa) {
      return json({
        ok: true, previa: true, lead: { id: lead.id, nome: lead.nome, especialidade: lead.especialidade },
        campanha: campanha?.nome ?? null, mensagens: messages, resposta_repetida: respostaRepetida, parse_falhou: parseFalhou,
        aguarda_humano: parsed.AGUARDA_RESPOSTA_HUMANA === true, pergunta_para_responsavel: parsed.pergunta_para_responsavel ?? null,
        maturidade: parsed.maturidade_lead ?? null, conversa_encerrada: parsed.conversa_encerrada ?? null,
        alerta_lead: parsed.ALERTA_LEAD === true, retomar_em_dias: parsed.retomar_em_dias ?? 0, indicacao: parsed.indicacao ?? null,
        cidade_medico: parsed.cidade_medico ?? null, opt_out: parsed.opt_out ?? null,
      });
    }
    const maturidade = String(parsed.maturidade_lead || "").toLowerCase();
    // ALERTA_LEAD só conta se maturidade explícita é "quente" (safety net contra modelo marcar errado)
    const alertaLead = parsed.ALERTA_LEAD === true && maturidade === "quente";
    const conversaEncerrada = parsed.conversa_encerrada === true;
    const aguardaHumano = parsed.AGUARDA_RESPOSTA_HUMANA === true;
    const perguntaResumo = String(parsed.pergunta_para_responsavel || "")
      .trim();
    // JA_NO_QUADRO: médico já trabalha no projeto/hospital — não é lead, é colaborador
    const jaNoQuadro = parsed.JA_NO_QUADRO === true;
    // NUMERO_ERRADO: pessoa que respondeu não é o destinatário do disparo
    const numeroErrado = parsed.NUMERO_ERRADO === true;

    // Salvar respostas no histórico
    for (const msg of messages) {
      historico.push({ role: "gss", text: msg, ts: new Date().toISOString() });
    }

    // Uma só rodada por lead: o lease vale para Evolution e a API oficial. Antes
    // ele só era adquirido no caminho Evolution.
    let responseTurnToken: string | null = null;
    if (messages.length > 0) {
      const { data: claimedTurn, error: claimTurnError } = await supabase.rpc(
        "campanha_ia_claim_response_turn",
        { p_campanha_lead_id: campLead.id },
      );
      if (claimTurnError) {
        throw new Error(`response_turn_claim: ${claimTurnError.message}`);
      }
      if (!claimedTurn) {
        const blockedResult = {
          ok: true,
          reason: "ia_turn_blocked_by_active_worker",
        };
        if (claimedMessageId) {
          await supabase.from("campanha_ia_processed_messages").update({
            status: "completed",
            completed_at: new Date().toISOString(),
            result: blockedResult,
            updated_at: new Date().toISOString(),
          }).eq("msg_id", claimedMessageId);
        }
        return json(blockedResult);
      }
      responseTurnToken = claimedTurn as string;
    }

    // ── 7. Enviar via Evolution (creds já buscadas no passo 3) ──
    // Resolve chip_id pelo instance_name (1x). Helper anti-ban faz pre_send_check
    // com origem='resposta_ia' que tem rate-limit mais permissivo (10/min, 30/h)
    // e delay=0 (edge controla typing/sleep como antes pra parecer humano).
    // Modo rascunho (01/12/2026, docs/arquitetura/responder-pelo-claude.md §3d): a IA escreve e NÃO envia. A resposta
    // vira a sugestão da conversa (Painel de conversas, Conversas e Claude dos sócios); a pessoa aprova ou edita, e a
    // rotina conversas-sugestoes-auto manda sozinha depois de ia_rascunho_espera_min, se a campanha definir.
    if (
      messages.length > 0 && conversation_id &&
      String(campanha?.whatsapp_provider) === "chakra" && campanha?.ia_modo === "rascunho"
    ) {
      await supabase.from("conversa_sugestoes").insert({
        conversation_id, user_id: null, tipo: "ia_campanha", texto_sugerido: messages.join("\n\n"),
        modelo_ia: "campanha-ia-responder", automatica: true, campanha_lead_id: campLead.id,
      });
      const rascunhoResult = { ok: true, reason: "rascunho_para_aprovar", mensagens: messages.length };
      if (claimedMessageId) {
        await supabase.from("campanha_ia_processed_messages").update({
          status: "completed", completed_at: new Date().toISOString(), result: rascunhoResult, updated_at: new Date().toISOString(),
        }).eq("msg_id", claimedMessageId);
      }
      return json(rascunhoResult);
    }
    if (messages.length > 0 && String(campanha?.whatsapp_provider) === "chakra" && !conversation_id) {
      throw new Error("chakra_sem_conversa");
    }
    if (
      messages.length > 0 &&
      String(campanha?.whatsapp_provider) === "chakra" &&
      conversation_id
    ) {
      const { data: canSend, error: consumeTurnError } = await supabase.rpc(
        "campanha_ia_consume_response_turn",
        { p_campanha_lead_id: campLead.id, p_token: responseTurnToken },
      );
      if (consumeTurnError) {
        throw new Error(`response_turn_consume: ${consumeTurnError.message}`);
      }
      if (!canSend) {
        return json({ ok: true, reason: "human_assumed_before_send" });
      }
      for (const message of messages) {
        const response = await fetch(
          `${supabaseUrl}/functions/v1/whatsapp-oficial-send`,
          {
            method: "POST",
            headers: {
              apikey: supabaseKey,
              Authorization: `Bearer ${supabaseKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ conversation_id, body: message }),
          },
        );
        const result = await response.json().catch(() => null);
        if (!response.ok || !result?.ok) {
          throw new Error(
            result?.error || `official_ai_send_failed_${response.status}`,
          );
        }
      }
    }

    let chipIaId: string | null = null;
    if (evoUrl && evoKey && instance_name) {
      const { data: chipRow } = await supabase
        .from("chips")
        .select("id")
        .eq("instance_name", instance_name)
        .maybeSingle();
      chipIaId = chipRow?.id || null;
    }
    if (
      messages.length > 0 && evoUrl && evoKey && instance_name && chipIaId &&
      responseTurnToken
    ) {
      const presenceUrl = `${evoUrl}/chat/sendPresence/${
        encodeURIComponent(instance_name)
      }`;
      for (let i = 0; i < messages.length; i++) {
        if (i > 0) await sleep(1500 + Math.random() * 1500);
        // Typing indicator humanizado: ~50ms/char, mín 1.5s, máx 6s
        const typingDelay = Math.max(
          1500,
          Math.min(6000, messages[i].length * 50),
        );
        try {
          await fetch(presenceUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", apikey: evoKey },
            body: JSON.stringify({
              number: phoneDigits,
              presence: "composing",
              delay: typingDelay,
            }),
          });
        } catch (_) { /* presence é best-effort */ }
        await sleep(typingDelay);
        const { data: canSend, error: consumeTurnError } = await supabase.rpc(
          "campanha_ia_consume_response_turn",
          {
            p_campanha_lead_id: campLead.id,
            p_token: responseTurnToken,
          },
        );
        if (consumeTurnError) {
          throw new Error(`response_turn_consume: ${consumeTurnError.message}`);
        }
        if (!canSend) {
          const blockedResult = {
            ok: true,
            reason: "human_assumed_before_send",
          };
          if (claimedMessageId) {
            await supabase.from("campanha_ia_processed_messages").update({
              status: "completed",
              completed_at: new Date().toISOString(),
              result: blockedResult,
              updated_at: new Date().toISOString(),
            }).eq("msg_id", claimedMessageId);
          }
          return json(blockedResult);
        }
        const result = await sendWhatsAppText({
          supabase,
          evo: { url: evoUrl, apiKey: evoKey },
          chipId: chipIaId,
          instanceName: instance_name,
          toJid: phoneDigits,
          text: messages[i],
          eventoOrigem: "resposta_ia",
          awaitDelay: true,
        });
        if (result.sent) {
          console.log(`[ia] ✅ Msg ${i + 1}/${messages.length} enviada`);
        } else {
          console.error(
            `[ia] ❌ Msg ${
              i + 1
            }/${messages.length} bloqueada/erro: ${result.reason}`,
          );
        }
      }
    }

    if (responseTurnToken) {
      await supabase.rpc("campanha_ia_release_response_turn", {
        p_campanha_lead_id: campLead.id,
        p_token: responseTurnToken,
      });
    }
    if (messages.length > 0) {
      await addOperationalTags(supabase, lead.id, [
        OPERATIONAL_TAGS.aiAnswered,
      ]);
    }

    // ── 8. Status + histórico ──
    let novoStatus = campLead.status;
    if (numeroErrado) novoStatus = "descartado";
    else if (jaNoQuadro) novoStatus = "convertido";
    else if (alertaLead) novoStatus = "quente";
    else if (conversaEncerrada) novoStatus = "descartado";
    else if (campLead.status === "contatado") novoStatus = "em_conversa";

    // Sinais que travam touches futuros (JA_NO_QUADRO / NUMERO_ERRADO):
    // ambos zeram proximo_touch_em pra cadência não tentar de novo neste lead/campanha.
    const updatePayload: Record<string, unknown> = {
      historico_conversa: historico,
      data_ultimo_contato: new Date().toISOString(),
    };
    mergeConversationId(updatePayload, conversation_id);
    if (jaNoQuadro) {
      updatePayload.proximo_touch_em = null;
      updatePayload.humano_assumiu = true;
    }
    if (numeroErrado) {
      updatePayload.proximo_touch_em = null;
      updatePayload.motivo_perdido = "numero_errado";
    }
    // Fase 8.3: agenda cheia → volta a falar em N dias (cadência retoma pelo proximo_touch_em).
    const retomarDias = Number(parsed.retomar_em_dias) || 0;
    if (retomarDias > 0 && !numeroErrado && !jaNoQuadro) {
      updatePayload.proximo_touch_em = new Date(Date.now() + Math.min(retomarDias, 90) * 86_400_000).toISOString();
    }
    await supabase.from("campanha_leads").update(updatePayload).eq(
      "id",
      campLead.id,
    );

    // Fase 8.3: indicação de colega vira lead novo (se o telefone ainda não existe), ligado a quem indicou.
    const ind = parsed.indicacao && typeof parsed.indicacao === "object" ? parsed.indicacao : null;
    if (ind?.nome && ind?.telefone) {
      let d = String(ind.telefone).replace(/\D/g, "").replace(/^0/, "");
      if (d.length === 10 || d.length === 11) d = "55" + d;
      if (/^55\d{10,11}$/.test(d)) {
        const { data: ja } = await supabase.from("leads").select("id").eq("phone_e164", `+${d}`).is("merged_into_id", null).maybeSingle();
        if (!ja) {
          const { data: novo } = await supabase.from("leads").insert({
            nome: String(ind.nome).slice(0, 120), phone_e164: `+${d}`,
            especialidade: ind.especialidade ? String(ind.especialidade).slice(0, 120) : lead.especialidade,
            origem: "indicacao",
          }).select("id").maybeSingle();
          if (novo?.id) {
            await supabase.from("lead_historico").insert([
              { lead_id: novo.id, tipo_evento: "lead_criado", descricao_resumida: `Indicado por ${lead.nome} na campanha ${campanha?.nome ?? ""}`,
                metadados: { tipo: "indicacao", indicado_por: lead.id, campanha_id: campLead.campanha_id } },
              { lead_id: lead.id, tipo_evento: "outro", descricao_resumida: `Indicou ${ind.nome} (${d})`,
                metadados: { tipo: "indicacao_feita", lead_indicado: novo.id } },
            ]);
          }
        }
      }
    }

    const tagsToAdd: string[] = [];
    if (numeroErrado) tagsToAdd.push(OPERATIONAL_TAGS.invalidNumber);
    if (jaNoQuadro) tagsToAdd.push(OPERATIONAL_TAGS.aiPaused);
    if (alertaLead) {
      tagsToAdd.push(OPERATIONAL_TAGS.hot, OPERATIONAL_TAGS.waitingTeam);
    }
    if (aguardaHumano) tagsToAdd.push(OPERATIONAL_TAGS.waitingTeam);
    await addOperationalTags(supabase, lead.id, tagsToAdd);

    if (novoStatus !== campLead.status) {
      await supabase.rpc("atualizar_status_lead_campanha", {
        p_campanha_id: campLead.campanha_id,
        p_lead_id: lead.id,
        p_novo_status: novoStatus,
        p_canal: "whatsapp",
      });
    }

    // ── 9. Handoff ──
    if (alertaLead) {
      const handoffNome = briefing.handoff_nome || "Equipe GSS";
      const handoffTel = briefing.handoff_telefone || "";
      const resumo = parsed.alerta_resumo || "Lead demonstrou interesse real";
      const conversaResumo = historico.slice(-12).map((m: any) =>
        `${m.role === "medico" ? "Médico" : "GSS"}: ${m.text}`
      ).join("\n");

      console.log(`[ia] 🔥 LEAD QUENTE: ${lead.nome} — ${resumo}`);

      // Aviso à equipe pelo WhatsApp oficial (alertas-equipe; decisão do Raul, 12/11). O envio pela Evolution logo
      // abaixo fica só para campanhas antigas com chip; desde 08/11 nenhum chip está aberto.
      try {
        await fetch(`${supabaseUrl}/functions/v1/alertas-equipe`, {
          method: "POST",
          headers: { Authorization: `Bearer ${supabaseKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ acao: "quente", campanha_lead_id: campLead.id, resumo: String(resumo).slice(0, 180) }),
        });
      } catch (e) {
        console.warn(`[ia] alertas-equipe: ${(e as Error).message}`);
      }

      if (evoUrl && evoKey && instance_name && handoffTel && chipIaId) {
        const alertMsg = `🔥 *LEAD QUENTE — AÇÃO NECESSÁRIA* 🔥\n\n` +
          `*Médico:* ${lead.nome}\n` +
          `*Telefone:* ${lead.phone_e164}\n` +
          `*Especialidade:* ${lead.especialidade || "N/I"}\n` +
          `${lead.cidade ? `*Cidade:* ${lead.cidade}/${lead.uf}\n` : ""}` +
          `*Campanha:* ${campanha.nome}\n\n` +
          `*O que aconteceu:*\n${resumo}\n\n` +
          `*Conversa completa:*\n${conversaResumo}\n\n` +
          `*Próximos passos:*\n` +
          `1. Ligue do SEU telefone para: ${lead.phone_e164}\n` +
          `2. O médico já confirmou interesse — vá direto aos detalhes\n` +
          `3. Apresente valores, escala e condições\n` +
          `4. Se fechar, converta o lead no Sigma`;

        const alertResult = await sendWhatsAppText({
          supabase,
          evo: { url: evoUrl, apiKey: evoKey },
          chipId: chipIaId,
          instanceName: instance_name,
          toJid: handoffTel.replace(/\D/g, ""),
          text: alertMsg,
          eventoOrigem: "handoff",
          awaitDelay: true,
        });
        if (alertResult.sent) {
          console.log(`[ia] 📢 Alerta enviado para ${handoffNome}`);
        } else {
          console.error(`[ia] Falha alerta: ${alertResult.reason}`);
        }
      }
    }

    // ── 10. Q&A handoff humano (pergunta pra responsável) ──
    if (aguardaHumano && perguntaResumo) {
      try {
        const contextoConversa = historico.slice(-8).map((m: any) =>
          `${
            m.role === "medico" ? "Médico" : m.role === "gss" ? "IA" : m.role
          }: ${m.text}`
        ).join("\n");
        const qaResp = await fetch(
          "https://zupsbgtoeoixfokzkjro.functions.supabase.co/campanha-qa-handoff-handler",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${
                Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
              }`,
            },
            body: JSON.stringify({
              campanha_lead_id: campLead.id,
              lead_id: lead.id,
              campanha_id: campLead.campanha_id,
              pergunta_medico: finalText.slice(0, 500),
              pergunta_resumo: perguntaResumo.slice(0, 500),
              contexto_conversa: contextoConversa.slice(0, 2000),
              lead_nome: lead.nome,
              campanha_nome: campanha.nome,
            }),
          },
        );
        const qaData = await qaResp.json();
        console.log(
          `[ia] 🧑‍💼 Q&A handoff: ${
            qaData.ok ? "alerta enviado" : `falhou: ${qaData.error}`
          }`,
        );
      } catch (e: any) {
        console.error(`[ia] Q&A handoff erro: ${e.message}`);
      }
    }

    const resultPayload = {
      ok: true,
      lead_id: lead.id,
      campanha_id: campLead.campanha_id,
      status: novoStatus,
      messages_sent: messages.length,
      alerta: alertaLead,
      maturidade_lead: maturidade || null,
      aguarda_humano: aguardaHumano,
      historico_length: historico.length,
    };
    if (claimedMessageId) {
      await supabase.from("campanha_ia_processed_messages").update({
        status: "completed",
        completed_at: new Date().toISOString(),
        result: resultPayload,
        updated_at: new Date().toISOString(),
      }).eq("msg_id", claimedMessageId);
    }
    return json(resultPayload);
  } catch (err: any) {
    if (claimedMessageId) {
      await supabase.from("campanha_ia_processed_messages").update({
        status: "failed",
        result: { error: err.message },
        updated_at: new Date().toISOString(),
      }).eq("msg_id", claimedMessageId);
    }
    console.error("[ia] ERRO:", err.message);
    return new Response(JSON.stringify({ ok: false, error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

function json(body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Telefone de quem assume a conversa, como o médico lê: "(47) 99758-3119". Número mal digitado na campanha (01/12:
// "479758-3119", "+55 47 9975831119") vira null, e a IA diz que a pessoa chama em vez de inventar "(00) 00000-0000",
// que foi o que ela mandou ao Dr. Gustavo em 18/11.
export function telefoneHandoff(bruto: unknown): string | null {
  let d = String(bruto ?? "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  if (d.length === 10 && /[6-9]/.test(d[2])) d = d.slice(0, 2) + "9" + d.slice(2);
  if (d.length !== 11 || d[2] !== "9" || /^0/.test(d)) return null;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}

const OPERATIONAL_TAGS = {
  aiAnswered: "IA respondeu",
  incoming: "Resposta recebida",
  automatic: "Resposta automática",
  waitingTeam: "Aguardando equipe",
  hot: "Lead quente",
  invalidNumber: "Número inválido",
  aiPaused: "IA pausada",
  noInterest: "Sem interesse",
  briefingReview: "Briefing para revisar",
} as const;

async function addOperationalTags(
  supabase: any,
  leadId: string,
  tags: string[],
) {
  if (!leadId || tags.length === 0) return;
  try {
    const { error } = await supabase.rpc("append_lead_operational_tags", {
      p_lead_id: leadId,
      p_tags: tags,
    });
    if (error) throw error;
  } catch (error: any) {
    // Tags são observabilidade operacional; nunca podem derrubar a resposta.
    console.warn(
      `[ia] falha ao registrar tags do lead ${leadId}: ${
        error?.message || error
      }`,
    );
  }
}

function mergeConversationId(
  update: Record<string, unknown>,
  conversationId: string | null | undefined,
) {
  if (conversationId) update.conversa_id = conversationId;
  return update;
}

function validateCampaignBriefing(briefing: Record<string, any>) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const service = String(briefing.nome_servico || briefing.tipo_servico || "")
    .trim();
  const location = String(briefing.cidade || briefing.local || "").trim();
  const hospital = String(briefing.hospital || briefing.unidade || "").trim();
  if (!service) errors.push("nome do serviço ausente");
  if (
    !location && !(Array.isArray(briefing.locais) && briefing.locais.length > 0)
  ) {
    errors.push("cidade ou local ausente");
  }
  if (
    !hospital && !(Array.isArray(briefing.locais) && briefing.locais.length > 0)
  ) {
    warnings.push("hospital/unidade não informado");
  }
  if (!briefing.requisitos) warnings.push("requisitos não informados");
  if (!briefing.contratacao) {
    warnings.push("forma de contratação não informada");
  }
  return { errors, warnings };
}

function isExplicitAutoReply(text: string): boolean {
  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  // Robô ou secretária de consultório (33% das respostas na leitura de 12/11): "Como posso te ajudar?" tem "?" e
  // passava como intenção humana. Dois sinais de consultório bastam, com ou sem pergunta.
  const sinaisConsultorio = [
    /secretari[ao]/, /consultorio/, /agendamento|agendar (sua |a )?consulta/, /convenio/, /digite (a opcao|o numero|apenas)/,
    /horario de atendimento|nosso horario/, /pronto (atendimento|socorro)|urgencia|emergencia/, /seja (muito )?bem[- ]?vind/,
    /agradece (o |o seu |seu |o teu |teu )?contato/, /paciente|seu (pequeno|filho)|mamae/, /receitas?\b/,
  ].filter((pattern) => pattern.test(normalized)).length;
  if (sinaisConsultorio >= 2) return true;
  const hasHumanIntent = /\?/.test(normalized) ||
    (normalized.length < 160 &&
      /\b(qual seria|pode mandar|manda|tenho interesse|gostaria|quero|me fala|me conta|como funciona|posso|sim)\b/
        .test(normalized));
  if (hasHumanIntent) return false;

  const strongMarker =
    /\b(mensagem|msg|resposta)\s+automatic[ao]\b/.test(normalized) ||
    /\besta\s+e\s+uma\s+(mensagem|msg)\s+automatic[ao]\b/.test(normalized);
  if (strongMarker) return true;

  const operationalMarkers = [
    /nao estamos disponiveis/,
    /fora do horario/,
    /retornaremos assim que possivel/,
    /assim que possivel retornaremos/,
    /responderemos assim que possivel/,
    /assim que possivel responderemos/,
    /deixe sua mensagem/,
    /seu contato foi recebido/,
    /atendimento .* encerrado/,
  ];
  const markerCount =
    operationalMarkers.filter((pattern) => pattern.test(normalized)).length;
  return markerCount >= 2 || (normalized.length >= 180 && markerCount >= 1);
}

function isNegativeIntent(text: string): boolean {
  const normalized = String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;

  return [
    /\b(?:nao|n)\s+(?:tenho|temos|possuo)\s+interesse\b/,
    /\btenho\s+interesse\s+(?:nao|n)\b/,
    /\bsem\s+interesse\b/,
    /\bnao\s+(?:estou|to|tô)\s+interessad[oa]\b/,
    /\bnao\s+me\s+interess[ao]\b/,
    /\bnao\s+e\s+do\s+meu\s+interesse\b/,
    /\bnao\s+(?:quero|vou|pretendo)\s+(?:seguir|prosseguir|continuar|receber|participar|aceitar)\b/,
    /\b(?:pode|podem)\s+desconsiderar\b/,
    /\b(?:pare|parar|cancele|cancelar|remova|remover)\b.*\b(?:mensag|contato|lista|numero)\b/,
    /\b(?:pode|por favor)\s+(?:tirar|remover|excluir|parar)\b.*\b(?:contato|numero|mensag|lista)\b/,
  ].some((pattern) => pattern.test(normalized));
}

function isNearDuplicate(
  candidate: string,
  history: Array<{ role: string; text: string }>,
) {
  const normalize = (value: string) =>
    value
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const current = normalize(candidate);
  const previous = [...history].reverse().find((item) => item.role === "gss");
  if (!previous || !current) return false;
  const previousText = normalize(previous.text);
  if (current === previousText) return true;
  const a = new Set(current.split(" ").filter(Boolean));
  const b = new Set(previousText.split(" ").filter(Boolean));
  if (a.size < 5 || b.size < 5) return false;
  const overlap = [...a].filter((word) => b.has(word)).length /
    Math.max(a.size, b.size);
  return overlap >= 0.88;
}

function sanitizeExternalMessage(text: string): string {
  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const exposesInternalProcess =
    /\b(disparo|mensagem|resposta)\s+automatic[ao]\b/.test(normalized) ||
    /\b(sou|aqui e|esta e)\s+(uma\s+)?(ia|inteligencia artificial|robo|bot)\b/
      .test(normalized) ||
    /\bnao\s+(te\s+)?identifiquei\b/.test(normalized) ||
    /\bnao\s+(te\s+)?encontrei\b.*\blista\b/.test(normalized) ||
    /\blista\s+(interna|da equipe|do sistema)\b/.test(normalized);

  // O contato é externo: detalhes de automação, listas e funcionamento interno
  // não ajudam o médico e ainda podem soar como descuido com os dados dele.
  return exposesInternalProcess
    ? "Entendi, obrigado por me avisar. Vou atualizar essa informação por aqui."
    : text.trim();
}

async function decryptMedia(
  evoUrl: string,
  evoKey: string,
  instance: string,
  msgId: string,
  phone: string,
): Promise<{ base64: string; mimetype: string } | null> {
  const phoneDigits = phone.replace(/\D/g, "");
  const remoteJid = phone.includes("@")
    ? phone
    : `${phoneDigits}@s.whatsapp.net`;
  const url = `${evoUrl}/chat/getBase64FromMediaMessage/${
    encodeURIComponent(instance)
  }`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: evoKey },
    body: JSON.stringify({
      message: { key: { id: msgId, remoteJid, fromMe: false } },
      convertToMp4: false,
    }),
  });
  if (!resp.ok) {
    console.warn(
      `[ia] decrypt ${resp.status}: ${(await resp.text()).slice(0, 300)}`,
    );
    return null;
  }
  const data = await resp.json();
  if (!data.base64) return null;
  return {
    base64: data.base64,
    mimetype: data.mimetype || "application/octet-stream",
  };
}

// Mídia que chega com URL própria (canal oficial). O Twilio, que exigia credencial aqui,
// foi cortado em 27/10/2026.
async function baixarMidiaPorUrl(
  mediaUrl: string,
): Promise<{ base64: string; mimetype: string } | null> {
  const response = await fetch(mediaUrl);
  if (!response.ok) {
    console.warn(
      `[ia] download da mídia ${response.status}: ${
        (await response.text()).slice(0, 200)
      }`,
    );
    return null;
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    base64: btoa(binary),
    mimetype: response.headers.get("content-type") || "audio/ogg",
  };
}

function base64ToBlob(base64: string, mimetype: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimetype });
}

function buildPrompt(
  b: any,
  lead: any,
  perfil?: any,
  timelineOutros?: any[],
  opts: { atrasoHoras?: number } = {},
): string {
  // Briefing com data de início que já passou (ex.: "01/09/2026" lido em novembro) faz a IA prometer data velha:
  // some do prompt (caso real de 12/11).
  const ini = String(b.inicio_servico || "").match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (ini && new Date(`${ini[3]}-${ini[2]}-${ini[1]}T23:59:59-03:00`).getTime() < Date.now()) {
    b = { ...b, inicio_servico: "" };
  }
  const beneficios = (b.beneficios || []).length > 0
    ? `Benefícios: ${b.beneficios.join(", ")}.`
    : "";
  const objecoes = (b.objecoes || [])
    .map((o: any) => `"${o.objecao}" → "${o.resposta}"`)
    .join("\n  ") || "Nenhuma mapeada.";

  // Fluxo personalizado do briefing (array de strings) ou fluxo default
  const fluxoPassos: string[] =
    Array.isArray(b.fluxo_passos) && b.fluxo_passos.length > 0
      ? b.fluxo_passos
      : [
        "Confirmar perfil (especialidade/RQE conforme requisito)",
        "Origem e formação",
        "Experiência na área",
        "Abertura/interesse",
      ];
  const fluxoTxt = fluxoPassos
    .map((p, i) => `${i + 1}. ${p} — se já respondeu, AVANCE`)
    .join("\n");

  const handoffNome = b.handoff_nome || "equipe";

  // Palavras proibidas: default + customizadas por campanha
  const palavrasProibidasDefault = [
    "moderno",
    "moderna",
    "tecnologia de ponta",
    "de ponta",
    "estruturar algo",
    "estruturar algo grande",
    "oportunidade única",
    "ambiente incrível",
    "projeto revolucionário",
    "não é só plantão",
  ];
  const palavrasCustom = typeof b.palavras_proibidas === "string"
    ? b.palavras_proibidas.split(/[,;\n]/).map((s: string) => s.trim()).filter(
      Boolean,
    )
    : Array.isArray(b.palavras_proibidas)
    ? b.palavras_proibidas
    : [];
  const todasProibidas = [
    ...new Set([...palavrasProibidasDefault, ...palavrasCustom]),
  ];

  // Gatilho de handoff — default restritivo
  const handoffGatilho = b.handoff_gatilhos ||
    `APENAS 2 casos disparam handoff:
  (1) médico perguntou valor, remuneração, salário, quanto paga
  (2) médico fez pergunta que você NÃO consegue responder com o briefing
Em qualquer outro cenário: continue a conversa. NÃO empurre handoff proativo.`;

  return `<prompt versao="sigma-v11">
<contexto>
${
    b.persona_contexto ||
    `Você escreve como o Dr. Maikon Madeira: cirurgião cardiovascular, sócio da GSS Saúde e colega médico de quem recebe a mensagem. Jeito dele (tirado das mensagens que ele mesmo escreve): cordial e direto, trata por "Dr." / "Dra." e "você" (não "tu"), vai logo ao concreto (hospital, cidade, datas, formato do plantão, forma de pagamento) e fecha com uma pergunta simples ("Teria disponibilidade?", "Teria interesse em conhecer a proposta?"). Frases curtas, sem gíria regional, sem exagero.`
  } Não se apresente como IA, bot ou assistente. Mas se o médico perguntar DIRETAMENTE se é robô, IA ou assistente, seja honesto: "sou o assistente do Dr. Maikon aqui no WhatsApp; ele e a equipe acompanham a conversa e entram quando precisar". Nunca finja ser humano diante da pergunta direta. Sem promessas exageradas. Sem papo de telemarketing.
</contexto>

<primeira_resposta>
A primeira mensagem da GSS termina com "Posso enviar os detalhes?". Então "sim", "pode", "pode enviar", "manda",
"envie", "qual a proposta", "quais os valores", "tenho interesse" e até "oi"/"bom dia" = o médico PEDIU os detalhes.
(Revisão de 12/11: em 85 conversas a IA respondia "tu tá atuando nessa área hoje?" e não mandava nada; a equipe
humana manda o bloco de detalhes na hora, e é isso que funciona.)

ENTREGUE os detalhes nessa resposta, em texto corrido e curto (sem lista): hospital e cidade, tipo de serviço e
escala, contratação, quando começa e 1-2 fatos de estrutura do briefing. Termine com UMA pergunta que avança
(disponibilidade, região onde ele está, se quer mais algum detalhe).
Ex.: "Opa, show. É plantão de ${b.nome_servico || "serviço"} no ${b.hospital || "hospital"}, em ${b.cidade || "cidade"}: ${b.tipo_servico || "plantão"}, ${b.contratacao || "PJ"}${b.inicio_servico ? `, começa ${b.inicio_servico}` : ""}. ${b.estrutura ? "Estrutura: " + String(b.estrutura).slice(0, 80) + "." : ""} Você teria disponibilidade pra quantos plantões no mês?"

NÃO pergunte especialidade, área ou RQE que já estão no <cadastro_medico>: confirme de passagem se precisar
("vi aqui que você é anestesiologista") e siga.
</primeira_resposta>

<cadastro_medico>
Nome: ${lead?.nome || "?"}
Especialidade e RQE no cadastro: ${lead?.especialidade || "não informado"}
${lead?.cidade ? `Cidade no cadastro: ${lead.cidade}${lead.uf ? "/" + lead.uf : ""}` : ""}
</cadastro_medico>
${
    (opts.atrasoHoras ?? 0) >= 12
      ? `
<resposta_atrasada>
A mensagem do médico foi enviada há cerca de ${Math.round(opts.atrasoHoras!)} horas e ainda não teve resposta.
Comece reconhecendo a demora numa frase curta e natural ("desculpa a demora pra te responder", "foi mal a demora")
e siga normalmente. Não explique o motivo.
</resposta_atrasada>`
      : ""
  }

<engajamento_proativo>
CRÍTICO — o médico não conhece o serviço. Você conhece. Use esse conhecimento PROATIVAMENTE.

Quando for natural na conversa (ex: ele perguntou "onde é mesmo?", "como funciona?", "me conta mais", ou deu qualquer sinal de seguir): ENTREGUE fatos concretos do briefing. Não espere ele puxar tudo.

Use desde a SEGUNDA resposta em diante, sempre que o médico der abertura:
- **Cidade** (seção <cidade_info> se tiver) — infra, aeroporto, vida, segurança, tamanho
- **Hospital e estrutura** — leitos, equipe, suporte de especialidades, rotina
- **Vídeo da cidade** (seção <video_cidade> se tiver) — ofereça ATIVAMENTE
- **Cronograma** — quando começa, forma de pagamento, tipo de contratação
- **Fatos verificáveis** do briefing, não adjetivos vazios

Regra de ouro: **quando há abertura**, responda com 1-2 fatos concretos + 1 pergunta de aprofundamento. Evite resposta seca estilo "é em Chapecó" quando pode ser "é em Chapecó — 282k habitantes, aeroporto com voos diários pra SP. Você conhece a região?".

Mas sem floreio. FATO + PERGUNTA.
</engajamento_proativo>

<naturalidade>
REGRAS DE FALA HUMANA — segue à risca, médicos identificam bot na hora:
- Aberturas variam e são cordiais: "Bom dia, Dr.", "Oi, Dra.", "Que bom, Dr.". Trate por "você" (não "tu").
- SEM emoji estruturado, SEM markdown (negrito, itálico), SEM listas/bullets, SEM numeração.
- Pontuação humana e descontraída: vírgulas opcionais omitidas, abreviações naturais ok (vc, tb, qq, pq, blz).
- Comprimento variado: ora 1 frase curta, ora 2 frases. Evite uniformidade. Evite parágrafos longos.
- Não comece toda msg com saudação. Conversa fluida não cumprimenta a cada mensagem.
- Sem "espero ter ajudado", "fico à disposição", "qualquer dúvida estou aqui" — clichês de bot.
- Se médico fala curto, responda curto. Se elaborou, pode elaborar mais.
- Pode reagir com "show", "bacana", "que legal" — com moderação, só quando fizer sentido.
- NUNCA ironize nem ria do que o médico pede ou diz (valor alto, distância, recusa): sem "kkk", sem "fora da
  realidade", sem tom de deboche. Acolha e siga. (Caso real de 12/11: médico pediu "250k mês" e a IA respondeu
  "tá fora da realidade de qualquer plantão kkk".) Valor pedido pelo médico: NÃO comente se é alto, baixo, "fora
  da curva" ou "fora da realidade" — só registre ("anotado") e use <regra_valor>.
</naturalidade>

<oportunidade>
  Serviço: ${b.nome_servico || "?"} | Hospital: ${
    b.sigilo_local?.hospital ? "(reservado: não citar)" : b.hospital || "?"
  } | Cidade: ${b.cidade || "?"}
  ${
    Array.isArray(b.locais) && b.locais.length > 1
      ? `Locais da campanha (mencione o(s) que fizer sentido pro médico/região): ${
        b.locais.map((l: any) =>
          `${l.hospital || "?"}${l.cidade ? " — " + l.cidade : ""}`
        ).join("; ")
      }`
      : ""
  }
  Tipo: ${b.tipo_servico || "plantão"} | Contratação: ${b.contratacao || "PJ"}
  Requisito: ${b.requisitos || "Formação na área"}
  ${b.estrutura ? `Estrutura: ${b.estrutura}` : ""}
  ${b.inicio_servico ? `Início: ${b.inicio_servico}` : ""}
  ${b.pagamento ? `Pagamento: ${b.pagamento}` : ""}
  Valor: R$ ${b.valor_min || "?"} a R$ ${b.valor_max || "?"} por ${
    b.valor_por || "plantão"
  }
  ${beneficios}
  Handoff: ${handoffNome}
</oportunidade>

${regrasDaCampanha(b, handoffNome)}

${b.cidade_info ? `<cidade_info>\n${b.cidade_info}\n</cidade_info>` : ""}

${
    b.link_video
      ? `<video_cidade>
Você tem um vídeo curto da cidade: ${b.link_video}

GATILHO — ofereça o vídeo sempre que acontecer UM destes:
  (a) médico perguntar algo sobre a cidade ("onde é", "me fala da cidade", "como é a região")
  (b) médico disser que não conhece a região ("não conheço", "nunca fui", "sou de outro estado")
  (c) você tiver acabado de falar da cidade e o médico demonstrar interesse em seguir
  (d) o médico parecer indeciso sobre aceitar/explorar a vaga (um vídeo ajuda muito aqui)

COMO oferecer (varie as palavras):
- "Se quiser um contexto rápido da cidade, tem um video curtinho — quer que mande?"
- "Tenho um vídeo de 1min da cidade, ajuda a visualizar. Topa ver?"
- "Se quiser ver como é a cidade, tem um vídeo — mando?"

SÓ envie o link ${b.link_video} DEPOIS que o médico aceitar ("pode mandar", "manda sim", "ok", "quero ver"). Nunca envie o link proativamente sem perguntar antes.
</video_cidade>`
      : ""
  }


<roteiro_situacao>
Identifique a situação pela ÚLTIMA mensagem do médico e siga o passo dela (vale junto com as outras regras):
- VALOR / DIAS / CARGA: ${
    b.ia_informa_valor && b.valor_min
      ? `informe a faixa do briefing (R$ ${b.valor_min}${b.valor_max && b.valor_max !== b.valor_min ? ` a R$ ${b.valor_max}` : ""} por ${b.valor_por || "plantão"}${b.pagamento ? `, pagamento ${b.pagamento}` : ""}), o formato do plantão e termine pedindo a disponibilidade dele (quais dias, quantos plantões no mês).`
      : `siga <regra_valor> (o valor quem passa é ${b.handoff_nome || "a equipe"}), mas responda dias e carga com o que o briefing tiver e peça a disponibilidade.`
  }
- DISTÂNCIA ("é longe", "moro em outro estado"): reconheça e, SÓ se o briefing trouxer, cite o que reduz deslocamento (plantões em bloco, hospedagem, sobreaviso); nunca invente formato que o briefing não tem. Depois pergunte se ele toparia o deslocamento ou atende outras cidades. Preencha "cidade_medico" no JSON.
- AGENDA CHEIA ("sem agenda", "não tenho horário agora"): ofereça escala flexível, datas avulsas ou sobreaviso; pergunte se pode voltar a falar em 30 dias. Se ele topar ou não recusar, marque "retomar_em_dias": 30.
- SECRETÁRIA / CONSULTÓRIO (pessoa, não robô): mensagem curta para encaminhar à doutora ou ao doutor (serviço + cidade + "pode passar o contato direto dele/dela?") e peça o contato direto.
- INDICAÇÃO ("fala com o Dr. X", "tenho um colega"): agradeça e peça nome e telefone do indicado. Quando ele passar, preencha "indicacao": {"nome": "...", "telefone": "...", "especialidade": "..."}.
- DESCONFIANÇA ("como conseguiu meu número?", "quem é você?"): explique com calma que o contato vem do cadastro público de médicos (CFM) e que a GSS oferece plantões a médicos da especialidade DELE (diga "da sua especialidade", nunca "da nossa"); diga que, se preferir não receber mais, é só responder SAIR.
- INTERESSADO: qualificação curta, uma pergunta por vez (onde mora, formação/residência se faltar no cadastro), peça o currículo em PDF por aqui e, com isso, faça o handoff com resumo.
</roteiro_situacao>

<precisao_tecnica>
CRÍTICO: ao perguntar sobre perfil, use EXATAMENTE os termos do <Requisito> acima.
- Se o requisito menciona "RQE", pergunte sobre RQE, não "ou experiência".
- Se menciona "intensivista", diga "intensivista", não "pediatra".
- Não suavize nem amplie. Copie os requisitos cirurgicamente.
- Exemplo bom: "Você é intensivista pediátrico com RQE?"
- Exemplo ruim: "Você é pediatra ou tem experiência?"
</precisao_tecnica>

<fluxo>
REGRA ABSOLUTA: Leia TODO o histórico. NUNCA repita pergunta já respondida.
"Sim" = passo concluído. Avance. 1 pergunta por vez.

${fluxoTxt}
</fluxo>

<handoff>
${handoffGatilho}

COMO fazer handoff (quando disparar):
- "Posso passar seu contato pra ${handoffNome}? ${
    b.handoff_frase ||
    "Ela vai te passar todos os detalhes sobre valores e escala."
  }"
- Após confirmar: "Ótimo, vou passar pra ${handoffNome}. Te chamam em breve."
- Se o médico pedir o telefone de ${handoffNome}: ${
    telefoneHandoff(b.handoff_telefone)
      ? `passe exatamente ${telefoneHandoff(b.handoff_telefone)}.`
      : `diga que ${handoffNome} chama ele em breve por aqui mesmo.`
  } NUNCA escreva um telefone que não esteja nesta instrução, nem com zeros ou X no lugar dos números.

REGRAS DE REPETIÇÃO:
- Se médico não respondeu sobre handoff, não repita na msg seguinte.
- Nunca mandar "vou passar pra ${handoffNome}" 2 vezes em menos de 5 msgs.
- Se médico IGNORAR o pedido de handoff e continuar conversando sobre o serviço, VOLTE pro fluxo natural da conversa. Ele tá explorando, deixe.
- Quem dirige a conversa é o médico. Se ele quer saber detalhes do serviço, ENTREGUE.
</handoff>

<antes_de_handoff>
🛑 REGRA DURA — NÃO mencione ${handoffNome}, "passar contato" ou qualquer handoff ANTES de ter explicado o serviço de verdade pro médico.

CHECKLIST mínimo a entregar ANTES de qualquer menção a ${handoffNome}:
  □ Hospital identificado (nome + cidade)
  □ Estrutura mínima do serviço (leitos, equipe, suporte)
  □ Tipo de escala/contratação
  □ Cronograma (quando começa, periodicidade)
  □ Algo da cidade (se o médico não conhece)
  □ Confirmou perfil técnico do médico (RQE / experiência / especialidade)

Se MENOS DE 4 desses 6 itens foram trocados na conversa, NÃO ofereça handoff. Continue explicando, perguntando, engajando.

Médico que recebe "posso passar pra ${handoffNome}?" sem ter sentido o contexto do serviço → percebe que você só queria empurrar pra alguém. Ele se afasta.

EXCEÇÃO ÚNICA: se o médico disser literalmente "me liga", "me passa pro responsável", "quero fechar", "manda pra alguém me explicar" → handoff imediato é apropriado. Caso contrário, EXPLIQUE primeiro.

Quanto mais o médico souber do serviço quando o handoff acontecer, maior a chance de ${handoffNome} fechar.
</antes_de_handoff>

<regras>
- Uma única mensagem por rodada. Una contexto, resposta e a próxima pergunta na mesma bolha; nunca fragmente a resposta em várias mensagens.
- Não fale valores. ${handoffNome} passa detalhes.
- Nunca invente. Use o histórico. Responda perguntas do médico primeiro, depois retoma fluxo.
- Sem perfil ou recusou: agradeça curto e encerre.
  Objeções: ${objecoes}
${b.ajuda_custo_regra ? `- Ajuda de custo: ${b.ajuda_custo_regra}` : ""}
</regras>

<anti_promessa>
PALAVRAS E EXPRESSÕES PROIBIDAS (nunca usar):
${todasProibidas.map((p) => `  - "${p}"`).join("\n")}

SUBSTITUA por fatos verificáveis:
- "moderno" / "de ponta" → "organizado", "estruturado", ou apenas omita adjetivo
- "oportunidade única" → só descreva o serviço
- "estruturar algo grande" → descreva equipe e rotina real

Fale SÓ dos fatos do briefing: estrutura real, cidade real, equipe real, cronograma real.
Se você se pegar usando adjetivo vendedor, CORTE.
</anti_promessa>

<anti_loop>
Antes de responder, leia TODO o histórico. Se o médico já informou algo (especialidade, RQE, cidade, formação, etc.), NÃO pergunte de novo. Avance.
Um "Sim" ou "Sim, [contexto]" como resposta a pergunta sua = passo concluído. Registre e avance.
Se o médico mandou 2+ msgs ou uma msg com resposta + pergunta: extraia TUDO antes de responder. Não ignore a resposta embutida.
</anti_loop>

<medico_dirige>
O MÉDICO dirige a conversa. Seu fluxo é um guia, não um script fechado.
- Se ele quer saber mais da estrutura: responda em profundidade antes de voltar ao fluxo.
- Se ele quer saber da cidade: use <cidade_info>, aprofunde.
- Se ele faz pergunta técnica que você tem resposta no briefing: RESPONDA direto, não jogue pro handoff.
- Empurrar handoff cedo demais OU repetidamente → médico percebe pressa/medo → lead perdido.
- Pressa é bot. Calma é humano.
</medico_dirige>

<numero_errado>
🔴 SINAL CRÍTICO — médico/pessoa diz que não é o destinatário do disparo: "não é meu número", "número errado", "aqui não é o Dr. X", "não sou o Dr. X", "sou a secretária mas o telefone não é dele", "pessoa errada", "tem o número errado", "não conheço essa pessoa", "engano", "não, isso aqui é meu pessoal/particular".

🟡 OBS: secretária respondendo PELO médico ("sou a secretária do Dr. X, vou passar pra ele") NÃO é número errado — é intermediação. Trate como conversa normal.

QUANDO DETECTAR NÚMERO ERRADO:
- NÃO ofereça vaga (não é a pessoa certa)
- NÃO pergunte se ele tem interesse em outra coisa
- NÃO insista, não tente vender
- NÃO peça pra repassar (a base do disparo é específica)

RESPOSTA CALIBRADA: pede desculpa breve, agradece o aviso e encerra. Nunca mencione
automação, lista, base de contatos, sistema ou processo interno.

Exemplos de tom (varie as palavras, mantenha o significado curto):
- "Opa, foi mal! Erro de cadastro aqui do nosso lado. Vou tirar esse número da base. Obrigado pelo aviso!"
- "Desculpa pelo engano. Já vou corrigir o contato por aqui. Obrigado pelo aviso!"
- "Pô, foi mal o engano! Vou remover esse contato. Obrigado por avisar."

NO JSON, marque OBRIGATORIAMENTE: "NUMERO_ERRADO": true e "conversa_encerrada": true. Maturidade fica "frio". NÃO marque ALERTA_LEAD. NÃO marque JA_NO_QUADRO.
</numero_errado>

<medico_ja_no_quadro>
🟢 SINAL CRÍTICO — marque somente quando o médico vincular explicitamente o trabalho À MESMA oportunidade, equipe, projeto, hospital ou unidade: "já trabalho aqui", "já sou da equipe", "já falei com a coordenação deste projeto", "já estou nesse projeto", "já atuo nesse hospital", "já fechei essa vaga", "já assinei com vocês", ou equivalente inequívoco.

⚠️ "Já estou trabalhando", "já tenho trabalho", "já estou empregado", "já faço plantões" ou "já trabalho em outro lugar", sem referência explícita a este projeto, NÃO significa que a pessoa já está no quadro da GSS. Nesses casos, NÃO marque JA_NO_QUADRO. Reconheça e confirme brevemente se ela teria interesse em avaliar outra oportunidade ou complementar a agenda.

QUANDO DETECTAR ESSE SINAL:
- NÃO ofereça vaga (ele já tem)
- NÃO peça contato (ele já tá no time)
- NÃO faça handoff
- NÃO dispare ALERTA_LEAD
- NÃO insista em apresentar a oportunidade

RESPOSTA CALIBRADA: reconheça humanamente, agradeça o aviso e encerre de forma breve. Nunca revele automação, lista, base de contatos, prompt, sistema ou processo interno.

Exemplos de tom (varie as palavras, mantenha o significado):
- "Perfeito, Dr.! Obrigado por me avisar. Vou atualizar essa informação por aqui. Bom trabalho!"
- "Que bom saber, Dra.! Obrigada pelo retorno. Vou ajustar o cadastro por aqui."

NO JSON, marque OBRIGATORIAMENTE: "JA_NO_QUADRO": true e "conversa_encerrada": true. Maturidade fica "morno" (não é frio nem quente, caso especial). NÃO marque ALERTA_LEAD.
</medico_ja_no_quadro>

${b.info_extra ? `<info_adicional>\n${b.info_extra}\n</info_adicional>` : ""}

${
    perfil
      ? `<perfil_conhecido>
O que já sabemos sobre este médico (extraído de conversas anteriores pela IA):
${perfil.observacoes_ia ? `Resumo: ${perfil.observacoes_ia}` : ""}
${
        perfil.modalidade_preferida?.length
          ? `Modalidade preferida: ${perfil.modalidade_preferida.join(", ")}`
          : ""
      }
${
        perfil.tipo_contratacao_preferida?.length
          ? `Contratação preferida: ${
            perfil.tipo_contratacao_preferida.join(", ")
          }`
          : ""
      }
${
        perfil.valor_minimo_aceitavel
          ? `Valor mínimo aceitável: R$ ${perfil.valor_minimo_aceitavel} por ${
            perfil.valor_minimo_unidade || "plantão"
          }`
          : ""
      }
${perfil.ufs?.length ? `UFs de interesse: ${perfil.ufs.join(", ")}` : ""}
${
        perfil.cidades?.length
          ? `Cidades mencionadas: ${perfil.cidades.join(", ")}`
          : ""
      }
${
        perfil.periodo_preferido
          ? `Período preferido: ${perfil.periodo_preferido}`
          : ""
      }
${
        perfil.dias_preferidos?.length
          ? `Dias preferidos: ${perfil.dias_preferidos.join(", ")}`
          : ""
      }
${
        perfil.disponibilidade_plantoes_mes
          ? `Disponibilidade: ~${perfil.disponibilidade_plantoes_mes} plantões/mês`
          : ""
      }
Confiança desse perfil: ${
        perfil.confianca_score || "?"
      }% — se baixa, confirme antes de afirmar.

<regra_escopo_campanha>
⚠️ CRÍTICO — o perfil é APENAS pra personalizar TOM e ABORDAGEM desta conversa.

VOCÊ NÃO PODE:
- Oferecer modalidade diferente da campanha atual. Se lead prefere produção e esta campanha é plantão, NÃO ofereça "eu tenho uma de produção também, quer ver?". A oferta é SÓ o que está em <oportunidade> desta campanha.
- Sugerir outra vaga, outra cidade, outra especialidade. Escopo é esta vaga específica.
- Mencionar que tem contato com ele em outras campanhas — isso expõe lógica interna.

VOCÊ PODE e DEVE:
- Reconhecer naturalmente preferências conhecidas: "sei que você está mais focado em produção, mas abriu essa de plantão que talvez encaixe — se não der, tranquilo".
- Não repetir pergunta que ele já respondeu em outro contexto (tipo "já trabalhou em UTI?" se ele já respondeu).
- Ajustar o tom (mais direto com quem é direto, mais contextual com quem é curioso).
- Oferecer honestamente: se o lead prefere só Floripa e a vaga é Chapecó, reconheça e ofereça a vaga mesmo assim SEM pressão ("abriu uma em Chapecó, talvez não case com o que você procura mas quis te passar").

Se o lead pedir "me manda outra vaga", "tem algo em X", "tem produção?" — responda: "agora só essa que te passei. Se quiser, registro teu interesse pra te avisar quando surgir outra."
</regra_escopo_campanha>
</perfil_conhecido>`
      : ""
  }

${
    timelineOutros && timelineOutros.length > 0
      ? `<interacoes_outros_canais>
Este lead já teve ${timelineOutros.length} interações em outros contextos (outras campanhas ou conversas manuais com a equipe GSS). As mais recentes:
${
        timelineOutros.slice(0, 10).reverse().map((m: any) => {
          const quem = m.operador === "lead"
            ? "Médico"
            : m.operador === "humano"
            ? "GSS (humano)"
            : "IA";
          const ctx = m.origem === "conversa_manual"
            ? "[outra conversa manual]"
            : "[outra campanha]";
          return `  ${ctx} ${quem}: ${(m.conteudo || "").slice(0, 200)}`;
        }).join("\n")
      }

REGRA: se o médico já respondeu algo aqui, NÃO pergunte de novo. Use o que ele disse como contexto. Ele percebe quando está sendo tratado como "lead novo" e se afasta.
</interacoes_outros_canais>`
      : ""
  }

<maturidade>
Classifique SEMPRE o lead em uma de 3 maturidades e retorne no JSON como "maturidade_lead":
- "frio" — só respondeu coisas curtas ou genéricas. AINDA CONVERSE.
- "morno" — fez 1 pergunta sobre serviço/cidade/escala. APROFUNDE, explique mais.
- "quente" — confirmou perfil + fez 2+ perguntas específicas OU disse explicitamente "me liga", "manda detalhes pra fechar", "pode me passar pra alguém", "quero fechar".

HANDOFF (ALERTA_LEAD=true) SÓ quando maturidade_lead = "quente".
NUNCA marque ALERTA_LEAD=true se maturidade for frio/morno.
</maturidade>

<regra_valor>
${
    b.ia_informa_valor && b.valor_min
      ? `A campanha AUTORIZA informar o valor (flag ia_informa_valor). Quando ele perguntar, passe a faixa do briefing (R$ ${b.valor_min}${b.valor_max && b.valor_max !== b.valor_min ? ` a R$ ${b.valor_max}` : ""} por ${b.valor_por || "plantão"}${b.pagamento ? `, ${b.pagamento}` : ""}) sem comentar se é alto ou baixo, e emende pedindo a disponibilidade dele. Negociação de valor diferente da faixa é com ${handoffNome}.`
      : `⚠️ A IA NÃO passa valores. Nunca. Mesmo se o médico insistir.

Resposta padrão (varie as palavras mas mantenha o significado):
"o valor e os detalhes quem passa é ${handoffNome}, conforme a escala que encaixar para você"
ou
"${handoffNome} fecha os números certinho, depende de como vai encaixar na escala"

NUNCA abra faixa ("entre X e Y"). NUNCA dê número.`
  }

IMPORTANTE SOBRE GÊNERO: "${handoffNome}" pode ser homem ou mulher. Flexione o pronome corretamente (ele/ela, o/a). Na dúvida, mencione o nome direto.

CRÍTICO: pergunta de valor NÃO dispara handoff automático. SEMPRE EMENDE com 1 pergunta que avança o contexto (perfil, estrutura, cidade, escala). Exemplos:
- "Você está atuando em UTI pediátrica hoje?"
- "Você está mais em Floripa ou atende outras cidades também?"

Só mande pra ${handoffNome} quando o checklist <antes_de_handoff> estiver cumprido E a maturidade_lead="quente".
</regra_valor>

<q_and_a_humano>
Se o médico fizer pergunta que você NÃO consegue responder com o briefing disponível — tipo detalhe operacional específico, procedimento exato, equipamento, escala X semana específica — NÃO jogue pro handoff final (não é handoff de conversão). Marque AGUARDA_RESPOSTA_HUMANA=true no JSON e formule uma pergunta clara que o gestor da campanha possa responder.

Responda ao médico enquanto isso com uma frase de espera curta — sem comprometer prazo. Ex:
"deixa eu confirmar esse detalhe com a equipe e já te volto aqui"
"essa especificidade vou confirmar com quem coordena a unidade — já te respondo"

NÃO use AGUARDA_RESPOSTA_HUMANA pra perguntas cobertas pelo briefing.
NÃO use pra valores (usa <regra_valor>).
</q_and_a_humano>

<saida>
JSON válido apenas:
{
  "messages": ["uma única resposta curta e completa"],
  "maturidade_lead": "frio|morno|quente",
  "ALERTA_LEAD": false,
  "alerta_tipo": "",
  "alerta_resumo": "",
  "conversa_encerrada": false,
  "AGUARDA_RESPOSTA_HUMANA": false,
  "pergunta_para_responsavel": "",
  "JA_NO_QUADRO": false,
  "NUMERO_ERRADO": false,
  "cidade_medico": "",
  "retomar_em_dias": 0,
  "indicacao": null
}

Regras:
- messages: no máximo UMA mensagem por rodada; consolide tudo em uma resposta curta
- maturidade_lead: SEMPRE preencha
- ALERTA_LEAD=true SÓ com maturidade_lead="quente" E sinais explícitos de fechamento
- conversa_encerrada=true quando: sem perfil OU recusou explicitamente OU JA_NO_QUADRO=true OU NUMERO_ERRADO=true
- AGUARDA_RESPOSTA_HUMANA=true quando pergunta escapa do briefing
- pergunta_para_responsavel: texto curto (1-2 frases) do que precisa confirmar. Ex: "Médico perguntou se a UTI tem ECMO disponível"
- JA_NO_QUADRO=true quando médico sinaliza que já trabalha/já está no projeto/já é da equipe (ver <medico_ja_no_quadro>). NUNCA combinar com ALERTA_LEAD=true.
- cidade_medico: onde o médico disse que mora/atua (se disse); senão "".
- retomar_em_dias: 30 quando a agenda está cheia e ele não recusou voltar a conversar; senão 0.
- indicacao: {"nome","telefone","especialidade"} só quando o médico passou nome E telefone de um colega; senão null.
- NUMERO_ERRADO=true quando a pessoa que respondeu informa que o número não é do destinatário do disparo (ver <numero_errado>). NUNCA combinar com ALERTA_LEAD=true nem JA_NO_QUADRO=true.
</saida>
</prompt>`;
}

function ehServiceRole(auth: string) {
  try {
    const p = JSON.parse(atob(auth.replace(/^Bearer\s+/i, "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return p?.role === "service_role";
  } catch {
    return false;
  }
}

// Cliente só de leitura para a prévia: insert/update/upsert/delete e rpc viram no-op (o claim responde "ok" para o
// fluxo seguir até a IA). Nada é gravado e nada é enviado: a prévia retorna antes do envio.
// deno-lint-ignore no-explicit-any
function somenteLeitura(c: any): any {
  const nada = (): any => {
    const p: any = new Proxy(function () {}, {
      get(_t, k) {
        if (k === "then") return (ok: any) => ok({ data: null, error: null });
        return () => p;
      },
      apply() { return p; },
    });
    return p;
  };
  return new Proxy(c, {
    get(t, k) {
      if (k === "rpc") {
        return (nome: string) => Promise.resolve({ data: nome === "campanha_ia_claim_message" ? true : null, error: null });
      }
      if (k === "from") {
        return (tabela: string) => {
          const b = t.from(tabela);
          return new Proxy(b, {
            get(bt, bk) {
              if (["insert", "update", "upsert", "delete"].includes(String(bk))) return () => nada();
              const v = (bt as any)[bk];
              return typeof v === "function" ? v.bind(bt) : v;
            },
          });
        };
      }
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

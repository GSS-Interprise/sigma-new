import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  chakraApi,
  chakraButtonReply,
  chakraOutrasOportunidadesMessage,
  chakraTextMessage,
  classifyChakraButton,
  isExplicitChakraOptOut,
} from "../_shared/chakra.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-chakra-signature-256",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type AnyRecord = Record<string, any>;
type AdminClient = any;
type WebhookEvent = {
  type: string;
  payload: AnyRecord;
  phoneNumberId: string;
  wabaId: string;
  pluginId: string;
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function text(value: unknown, max = 500) {
  return String(value ?? "").trim().slice(0, max);
}

function firstText(...values: unknown[]) {
  return values.map((value) => text(value, 240)).find(Boolean) || "";
}

function textoCompleto(...values: unknown[]) {
  return values.map((value) => typeof value === "string" ? value.trim().slice(0, 8000) : "")
    .find(Boolean) || "";
}

function digits(value: unknown) {
  return String(value ?? "").replace(/\D/g, "");
}

function phoneJid(value: unknown) {
  const number = digits(value);
  return number ? `${number}@s.whatsapp.net` : "";
}

function asObject(value: unknown): AnyRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as AnyRecord
    : {};
}

const DELIVERY_STATUS_RANK: Record<string, number> = {
  queued: 0,
  accepted: 1,
  sent: 1,
  failed: 1,
  undelivered: 1,
  delivered: 2,
  read: 3,
};

function shouldApplyDeliveryStatus(current: string, next: string) {
  if (!current || current === next) return true;

  // Webhooks podem chegar fora de ordem. Nunca deixe um evento antigo de
  // fila/falha regredir uma mensagem que o provedor já confirmou entregue.
  if (current === "read") return false;
  if (current === "delivered" &&
    ["queued", "accepted", "sent", "failed", "undelivered"].includes(next)) {
    return false;
  }

  // Uma confirmação posterior de entrega pode corrigir um `failed` transitório
  // registrado antes do retorno final do provedor.
  if (["failed", "undelivered"].includes(current) &&
    ["delivered", "read"].includes(next)) return true;

  return (DELIVERY_STATUS_RANK[next] ?? 0) >=
    (DELIVERY_STATUS_RANK[current] ?? 0);
}

function toHex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(value: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return toHex(new Uint8Array(bytes));
}

// Assinatura da Chakra (22/11/2026): HMAC-SHA256 do corpo cru com o segredo do time (painel da Chakra, Admin › Team ›
// Secrets), no cabeçalho x-chakra-signature-256. O segredo do painel e o CHAKRA_WEBHOOK_SECRET precisam ser iguais.
// Sem CHAKRA_WEBHOOK_ENFORCE=1 o webhook só OBSERVA (conta ok/diferente/sem cabeçalho em chakra_assinatura_obs) e
// aceita tudo: trocar o segredo de um lado só derrubaria todo recebimento de mensagem. Ligar o enforce só depois que
// a contagem mostrar "ok" em mensagens reais e nenhum "diferente".
type ResultadoAssinatura = "sem_segredo" | "ok" | "sem_cabecalho" | "diferente";
async function checkSignature(rawBody: string, request: Request): Promise<ResultadoAssinatura> {
  const secret = Deno.env.get("CHAKRA_WEBHOOK_SECRET")?.trim();
  if (!secret) return "sem_segredo";
  const received = (request.headers.get("x-chakra-signature-256") || "").trim()
    .toLowerCase().replace(/^sha256=/, "");
  if (!received) return "sem_cabecalho";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody),
  );
  return toHex(new Uint8Array(signature)) === received ? "ok" : "diferente";
}

function phoneNumberIdFrom(value: AnyRecord) {
  const metadata = asObject(value.metadata);
  const valueObject = asObject(value.value);
  const nestedPayload = asObject(value.payload);
  const nestedMetadata = asObject(nestedPayload.metadata);
  return firstText(
    value.phone_number_id,
    value.phoneNumberId,
    value.whatsappPhoneNumberId,
    value.whatsapp_phone_number_id,
    metadata.phone_number_id,
    metadata.phoneNumberId,
    valueObject.metadata?.phone_number_id,
    valueObject.phone_number_id,
    valueObject.phoneNumberId,
    nestedMetadata.phone_number_id,
    nestedPayload.phone_number_id,
    nestedPayload.phoneNumberId,
  );
}

function wabaIdFrom(value: AnyRecord) {
  const metadata = asObject(value.metadata);
  const valueObject = asObject(value.value);
  const nestedPayload = asObject(value.payload);
  const nestedMetadata = asObject(nestedPayload.metadata);
  return firstText(
    value.waba_id,
    value.wabaId,
    value.whatsapp_business_account_id,
    value.whatsappBusinessAccountId,
    metadata.waba_id,
    metadata.wabaId,
    valueObject.waba_id,
    valueObject.wabaId,
    nestedMetadata.waba_id,
    nestedMetadata.wabaId,
    nestedPayload.waba_id,
    nestedPayload.wabaId,
  );
}

function pluginIdFrom(value: AnyRecord) {
  const payload = asObject(value.payload);
  return firstText(
    value.pluginId,
    value.plugin_id,
    payload.pluginId,
    payload.plugin_id,
  );
}

// Reação da equipe também chega como echo, mas não é mensagem nova: gravá-la criava balão
// vazio na conversa e contava como contato com o lead. Edição e apagar seguem adiante e são
// aplicados na mensagem original (aplicarEdicaoOuApagada).
function isEchoMessage(item: unknown) {
  return String(asObject(item).type || "").toLowerCase() !== "reaction";
}

/**
 * Edição e "apagar para todos" não são mensagem nova: alteram a original. Até 04/11 viravam
 * "[Mensagem sem conteúdo]", contavam como resposta do médico e moviam o lead para em conversa.
 * Devolve true quando o item era edição ou apagada (tratado aqui, sem passar pelo receive).
 */
async function aplicarEdicaoOuApagada(admin: AdminClient, item: AnyRecord) {
  const tipo = text(item.type, 40).toLowerCase();
  if (tipo !== "edit" && tipo !== "revoke") return false;
  const dados = asObject(tipo === "edit" ? item.edit : item.revoke);
  const original = text(dados.original_message_id, 200);
  if (!original) return true;
  let patch: AnyRecord;
  if (tipo === "edit") {
    const nova = asObject(dados.message);
    const novoTipo = text(nova.type, 40).toLowerCase();
    const novoTexto = textoCompleto(nova.text?.body, asObject(nova[novoTipo]).caption);
    if (!novoTexto) return true;
    patch = novoTipo && novoTipo !== "text" ? { media_caption: novoTexto, message_text: novoTexto } : { message_text: novoTexto };
  } else {
    patch = { message_text: "[Mensagem apagada]" };
  }
  const { error } = await admin.from("sigzap_messages").update(patch)
    .eq("wa_message_id", original);
  if (error) throw error;
  return true;
}

function extractMetaEvents(body: AnyRecord) {
  const events: WebhookEvent[] = [];
  for (const entry of Array.isArray(body.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = asObject(change?.value);
      const type = text(change?.field || "meta_event", 80);
      const phoneNumberId = phoneNumberIdFrom(value);
      const wabaId = wabaIdFrom({ ...body, ...value });
      const pluginId = pluginIdFrom(body);
      // Meta sometimes delivers delivery statuses inside a `messages` change
      // (especially through coexistence), rather than in a separate `statuses`
      // change. Normalize both shapes here so the status updater receives one
      // concrete status item and can match the original wamid.
      if (type === "messages" && Array.isArray(value.statuses)) {
        for (const item of value.statuses) {
          events.push({
            type: "statuses",
            payload: { ...value, item },
            phoneNumberId,
            wabaId,
            pluginId,
          });
        }
      }

      // Coexistence: o que a equipe envia pelo aplicativo chega como
      // `smb_message_echoes`, com as mensagens na lista `message_echoes`. Sem abrir a
      // lista o evento era marcado como processado e a mensagem nunca era gravada.
      if (["smb_message_echoes", "smb_message_echo"].includes(type)) {
        const echoes = Array.isArray(value.message_echoes)
          ? value.message_echoes
          : [];
        for (const item of echoes.filter(isEchoMessage)) {
          events.push({
            type: "smb_message_echo",
            payload: { ...value, item },
            phoneNumberId,
            wabaId,
            pluginId,
          });
        }
        if (echoes.length) continue;
      }

      const listKey = type === "messages"
        ? "messages"
        : type === "statuses"
        ? "statuses"
        : type === "message_template_status_update"
        ? "message_template_status_update"
        : "";
      const items = listKey && Array.isArray(value[listKey])
        ? value[listKey]
        : (type === "messages" && Array.isArray(value.statuses) ? [] : [value]);
      for (const item of items) {
        events.push({
          type,
          payload: { ...value, item },
          phoneNumberId,
          wabaId,
          pluginId,
        });
      }
    }
  }
  return events;
}

function extractEvents(body: AnyRecord) {
  if (
    body.object === "whatsapp_business_account" || Array.isArray(body.entry)
  ) {
    return extractMetaEvents(body);
  }
  const eventType = firstText(body.event, body.type, body.eventType) ||
    "unknown";
  const payload = asObject(body.payload || body.data || body);
  const phoneNumberId = phoneNumberIdFrom({ ...body, payload });
  const wabaId = wabaIdFrom({ ...body, payload });
  const pluginId = pluginIdFrom({ ...body, payload });

  // Chakra coexistence emits `smb_message_echoes` with an array named
  // `message_echoes`. The previous implementation logged the envelope as
  // processed but never forwarded the individual outgoing messages, which
  // made the WhatsApp/Chakra chat look out of sync with the real device.
  if (["smb_message_echoes", "smb_message_echo"].includes(eventType)) {
    const echoes = Array.isArray(payload.message_echoes)
      ? payload.message_echoes
      : Array.isArray(payload.messageEchoes)
      ? payload.messageEchoes
      : [payload.item || payload];
    return echoes.filter(isEchoMessage).map((item) => ({
      type: "smb_message_echo",
      payload: { ...payload, item },
      phoneNumberId,
      wabaId,
      pluginId,
    }));
  }

  // Some Chakra payloads use a `messages` envelope but carry only statuses.
  // Expand them into the same normalized status events used by Meta webhooks.
  if (
    eventType === "messages" && Array.isArray(payload.statuses) &&
    !Array.isArray(payload.messages)
  ) {
    return payload.statuses.map((item) => ({
      type: "statuses",
      payload: { ...payload, item },
      phoneNumberId,
      wabaId,
      pluginId,
    }));
  }

  return [{ type: eventType, payload, phoneNumberId, wabaId, pluginId }];
}

function messageObject(item: AnyRecord, fromMe: boolean) {
  const type = firstText(item.type, item.message_type, item.messageType)
    .toLowerCase();
  // Texto da mensagem sem o corte de 240 do firstText (até 04/11 cortava mensagem longa no
  // banco). Só aceita string: o eco da API traz `text: { text: { body } }`, e String(objeto)
  // gravava "[object Object]".
  const textBody = textoCompleto(
    item.text?.body,
    item.text?.text?.body,
    item.body,
    item.message_text,
    item.text,
  );
  // Clique em botão (template ou mensagem interativa): o texto do botão é a resposta.
  const buttonReply = chakraButtonReply(item);
  if (buttonReply) return { conversation: buttonReply.text };
  if (type === "image" || item.image) {
    return {
      imageMessage: {
        caption: textBody || item.image?.caption || "",
        mimetype: item.image?.mime_type || item.image?.mimeType,
        id: item.image?.id,
      },
    };
  }
  if (type === "video" || item.video) {
    return {
      videoMessage: {
        caption: textBody || item.video?.caption || "",
        mimetype: item.video?.mime_type || item.video?.mimeType,
        id: item.video?.id,
      },
    };
  }
  if (type === "audio" || item.audio) {
    return {
      audioMessage: {
        mimetype: item.audio?.mime_type || item.audio?.mimeType,
        id: item.audio?.id,
        ptt: true,
      },
    };
  }
  if (type === "document" || item.document) {
    return {
      documentMessage: {
        fileName: item.document?.filename || item.document?.fileName,
        mimetype: item.document?.mime_type || item.document?.mimeType,
        id: item.document?.id,
      },
    };
  }
  if (type === "sticker" || item.sticker) {
    return {
      stickerMessage: {
        mimetype: item.sticker?.mime_type || item.sticker?.mimeType,
        id: item.sticker?.id,
      },
    };
  }
  // Coexistence pode entregar respostas de botoes como `unsupported` (por
  // exemplo, quando o payload interativo ainda nao e exposto pelo Chakra).
  // Antes isso caia no fallback "Mensagem sem conteudo", perdendo o contexto
  // visual e fazendo a IA tratar a interacao como uma mensagem vazia.
  if (type === "unsupported" || item.unsupported) {
    const unsupported = asObject(item.unsupported);
    return {
      interactiveMessage: {
        type: firstText(unsupported.raw_type, unsupported.type, "interativa"),
      },
    };
  }
  // Reação do contato: o receive grava o emoji na mensagem reagida e não cria mensagem nova.
  if (type === "reaction" || item.reaction) {
    const reaction = asObject(item.reaction);
    return {
      reactionMessage: {
        key: { id: text(reaction.message_id, 200) },
        text: text(reaction.emoji, 20),
      },
    };
  }
  // Contato compartilhado: o vCard da Chakra vem em base64. Antes virava "[Mensagem sem conteúdo]".
  if (type === "contacts" || Array.isArray(item.contacts)) {
    const contatos = Array.isArray(item.contacts) ? item.contacts.map(asObject) : [];
    const primeiro = contatos[0] || {};
    let vcard = "";
    try {
      vcard = new TextDecoder().decode(
        Uint8Array.from(atob(String(primeiro.vcard || "")), (c) => c.charCodeAt(0)),
      );
    } catch { /* vCard ausente ou já em texto */ }
    const telefone = asObject(primeiro.phones?.[0]);
    if (!vcard.includes("TEL") && telefone.phone) {
      vcard = `TEL${telefone.wa_id ? `;waid=${digits(telefone.wa_id)}` : ""}:${telefone.phone}`;
    }
    return {
      contactMessage: {
        displayName: contatos.map((c) => text(asObject(c.name).formatted_name, 80)).filter(Boolean).join(", ") ||
          text(telefone.phone, 40),
        vcard,
      },
    };
  }
  if (type === "location" || item.location) {
    return {
      locationMessage: {
        degreesLatitude: item.location?.latitude,
        degreesLongitude: item.location?.longitude,
        name: item.location?.name,
        address: item.location?.address,
      },
    };
  }
  return {
    conversation: textBody ||
      (fromMe ? "[Mensagem enviada pelo Chakra]" : "[Mensagem sem conteúdo]"),
  };
}

function normalizedMessage(
  eventType: string,
  eventPayload: AnyRecord,
  phoneNumberId: string,
  instanceName: string,
) {
  const root = asObject(eventPayload);
  const item = asObject(root.item || root.message || root.message_data || root);
  const fromMe =
    ["message_echo", "smb_message_echo", "smb_message_echoes"].includes(
      eventType,
    ) ||
    item.fromMe === true ||
    root.fromMe === true;
  const contact = asObject(root.contacts?.[0] || root.contact);
  const from = firstText(
    item.from,
    root.from,
    contact.wa_id,
    contact.phone,
    root.sender,
    root.sender_phone,
  );
  const to = firstText(item.to, root.to, root.recipient, root.recipient_phone);
  const remoteJid = phoneJid(fromMe ? to : from);
  const messageId = firstText(
    item.id,
    item.message_id,
    root.id,
    root.messageId,
    root.provider_message_id,
  );
  // O eco das mensagens enviadas pela API vem em milissegundos ("1793205999510"); o resto em
  // segundos. Sem normalizar, a data caía no ano 58000 e o banco recusava (22009).
  const timestampBruto = Number(
    item.timestamp || root.timestamp || Math.floor(Date.now() / 1000),
  );
  const timestamp = timestampBruto > 1e11 ? Math.floor(timestampBruto / 1000) : timestampBruto;
  if (!remoteJid || !messageId) return null;
  const buttonReply = fromMe ? null : chakraButtonReply(item);
  const normalizedType = buttonReply ? "text" : firstText(
    item.type,
    item.message_type,
    item.messageType,
    item.image ? "image" : "",
    item.video ? "video" : "",
    item.audio ? "audio" : "",
    item.document ? "document" : "",
    item.sticker ? "sticker" : "",
    item.unsupported ? "interactive" : "",
    "text",
  ).replace(/^contacts$/, "contact");
  const pushName = firstText(
    contact.profile?.name,
    contact.name,
    root.pushName,
    root.contact_name,
  ) || undefined;
  return {
    provider: "chakra",
    provider_message_id: messageId,
    event: "messages.upsert",
    instance: instanceName,
    instance_name: instanceName,
    instance_uuid: `chakra:${phoneNumberId}`,
    // Quem escreveu a mensagem nossa: "celular" = alguém da equipe no app (coexistence, smb_message_echo);
    // "api" = IA, campanha ou tela do Sigma (message_echo). O tempo de resposta por pessoa
    // (atendimento_indicadores) depende disto: sem o campo, a resposta da IA contaria como resposta humana.
    origem: !fromMe ? "contato" : eventType.startsWith("smb_") ? "celular" : "api",
    data: {
      key: { remoteJid, fromMe, id: messageId },
      pushName,
      messageTimestamp: timestamp,
      messageType: normalizedType === "unsupported" ? "interactive" : normalizedType,
      message: messageObject(item, fromMe),
      ...(buttonReply ? { buttonReply } : {}),
    },
  };
}

async function updateConnection(
  admin: AdminClient,
  phoneNumberId: string,
  patch: AnyRecord,
) {
  await admin.from("whatsapp_chakra_connections")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("phone_number_id", phoneNumberId);
}

async function ensureInstance(admin: AdminClient, connection: AnyRecord) {
  const externalRef = `chakra:${connection.phone_number_id}`;
  const { data: existing, error: findError } = await admin.from(
    "sigzap_instances",
  )
    .select("id, name")
    .eq("provider", "chakra")
    .eq("external_ref", externalRef)
    .maybeSingle();
  if (findError) throw findError;
  // O nome da instância é globalmente único no SigZap. Prefixar com Chakra
  // evita colidir com um chip Evolution que use o mesmo nome comercial.
  const name = `Chakra ${connection.phone_e164 || connection.phone_number_id}`;
  if (existing) {
    await admin.from("sigzap_instances").update({
      name,
      phone_number: connection.phone_e164,
      profile_name: connection.display_name,
      status: "connected",
      updated_at: new Date().toISOString(),
    }).eq("id", existing.id);
    return { id: existing.id, name };
  }
  const { data: created, error } = await admin.from("sigzap_instances").insert({
    name,
    phone_number: connection.phone_e164,
    profile_name: connection.display_name,
    status: "connected",
    provider: "chakra",
    external_ref: externalRef,
  }).select("id").single();
  if (error) throw error;
  return { id: created.id, name };
}

async function forwardMessage(
  supabaseUrl: string,
  serviceRole: string,
  payload: AnyRecord,
) {
  const response = await fetch(
    `${supabaseUrl}/functions/v1/receive-whatsapp-messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceRole}`,
        apikey: serviceRole,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    },
  );
  const responseBody = await response.text();
  let parsed: AnyRecord = {};
  try {
    parsed = responseBody ? JSON.parse(responseBody) : {};
  } catch { /* resposta sem JSON */ }
  if (!response.ok) {
    throw new Error(
      `receiver_${response.status}:${responseBody.slice(0, 300)}`,
    );
  }
  return parsed;
}

/**
 * Nota fiscal chegando pelo WhatsApp do financeiro. Fire-and-forget e isolado: a edge
 * do financeiro ignora sozinha tudo que não for documento no número dela, e qualquer
 * erro aqui não pode atrapalhar prospecção.
 */
async function forwardNfFinanceiro(
  supabaseUrl: string,
  serviceRole: string,
  payload: AnyRecord,
  phoneNumberId: string | null,
) {
  await fetch(`${supabaseUrl}/functions/v1/financeiro-nf-whatsapp-inbound`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${serviceRole}`,
      apikey: serviceRole,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ payload, phone_number_id: phoneNumberId }),
  });
}

async function forwardCampaignAi(
  supabaseUrl: string,
  serviceRole: string,
  normalized: AnyRecord,
  instanceName: string,
  conversationId?: string,
) {
  const data = asObject(normalized.data);
  const key = asObject(data.key);
  if (key.fromMe) return;
  const phone = digits(String(key.remoteJid || "").split("@")[0]);
  const message = asObject(data.message);
  const messageText = firstText(
    message.conversation,
    message.extendedTextMessage?.text,
  );
  const messageType = firstText(
    data.messageType,
    message.interactiveMessage ? "interactive" : "",
    message.audioMessage ? "audio" : "",
    message.imageMessage ? "image" : "",
    message.videoMessage ? "video" : "",
    message.documentMessage ? "document" : "",
    "text",
  );
  // Áudio vai para a IA como "[audio]": a campanha-ia-responder baixa e transcreve pela mídia gravada em sigzap_messages.
  // Sem isso o áudio do médico nunca chegava à IA (02/12/2026, Carlos Vinicius ficou 1 h sem resposta).
  const aiText = messageText || (message.interactiveMessage
    ? `[Mensagem interativa recebida${message.interactiveMessage.type ? ` · ${message.interactiveMessage.type}` : ""}]`
    : message.audioMessage ? "[audio]"
    // Imagem sem legenda também (09/12): antes saía vazia e o médico que mandou só a foto ficava sem resposta.
    : message.imageMessage ? "[imagem]" : "");
  const msgId = firstText(key.id);
  if (!phone || !aiText || !msgId) return;

  const response = await fetch(
    `${supabaseUrl}/functions/v1/campanha-ia-responder`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceRole}`,
        apikey: serviceRole,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        phone,
        message_text: aiText,
        instance_name: instanceName,
        message_type: messageType,
        msg_id: msgId,
        conversation_id: conversationId || null,
      }),
    },
  );
  const resultText = await response.text();
  if (!response.ok) {
    console.warn(
      `[chakra] IA não respondeu (${response.status}): ${
        resultText.slice(0, 300)
      }`,
    );
  } else {
    console.log(
      `[chakra] IA acionada para ${phone}: ${resultText.slice(0, 300)}`,
    );
  }
}

/**
 * Mensagem enviada pelo aplicativo do WhatsApp (coexistence) para um lead de campanha:
 * é uma pessoa da equipe conduzindo a conversa. Registra o primeiro contato e tira a IA
 * dessa conversa. Disparo feito pelo Sigma não passa aqui: a API não gera echo.
 */
async function markManualContact(
  admin: AdminClient,
  leadId: string,
  conversationId: string | undefined,
  sentAt: string,
) {
  const { data: rows } = await admin.from("campanha_leads")
    .select(
      "id, status, humano_assumiu, data_primeiro_contato, campanha:campanha_id(status, tipo_envio)",
    )
    .eq("lead_id", leadId)
    .in("status", ["frio", "contatado", "sem_resposta", "em_conversa", "aquecido", "quente"])
    .order("created_at", { ascending: false })
    .limit(20);
  const open = (rows || []).filter((row: AnyRecord) =>
    ["ativa", "pausada"].includes(String(asObject(row.campanha).status || ""))
  );
  // Lead ainda não contatado: vale a campanha manual mais recente. Só uma, para um
  // envio não contar como primeiro contato em várias campanhas ao mesmo tempo.
  const first = open.find((row: AnyRecord) =>
    row.status === "frio" &&
    String(asObject(row.campanha).tipo_envio || "ia") === "manual"
  );
  if (first) {
    await admin.from("campanha_leads").update({
      status: "contatado",
      data_status: sentAt,
      data_primeiro_contato: first.data_primeiro_contato || sentAt,
      data_ultimo_contato: sentAt,
      humano_assumiu: true,
      canal_atual: "whatsapp",
      ...(conversationId ? { conversa_id: conversationId } : {}),
    }).eq("id", first.id).eq("status", "frio");
  }
  const ongoing = open.filter((row: AnyRecord) => row.status !== "frio").map((
    row: AnyRecord,
  ) => row.id);
  if (ongoing.length) {
    await admin.from("campanha_leads").update({
      data_ultimo_contato: sentAt,
      humano_assumiu: true,
    }).in("id", ongoing);
  }
  return { contatado: first?.id || null, em_andamento: ongoing.length };
}

async function updateDeliveryStatus(
  admin: AdminClient,
  eventPayload: AnyRecord,
) {
  const item = asObject(
    eventPayload.item || eventPayload.status || eventPayload,
  );
  // O Chakra usa dois identificadores para o mesmo envio: `messageId` é o
  // id interno do evento e `externalId` é o wamid devolvido no envio. O
  // wamid fica dentro de raw_payload.whatsappMessageId no Sigma, então não
  // podemos depender apenas das colunas provider_message_id/wa_message_id.
  const externalId = firstText(
    item.externalId,
    eventPayload.externalId,
  );
  const messageId = firstText(
    item.id,
    item.message_id,
    item.messageId,
    eventPayload.id,
  );
  const status = firstText(
    item.status,
    item.deliveryStatus,
    eventPayload.status,
    eventPayload.deliveryStatus,
    eventPayload.message_status,
  ).toLowerCase();
  if (!messageId || !status) return;
  let message: AnyRecord | null = null;
  const candidates = [...new Set([messageId, externalId].filter(Boolean))];

  // pedido de NF do financeiro: enviada → entregue → lida, para a tela de cobrança.
  // Isolado: falha aqui não pode travar o status das mensagens de campanha.
  for (const candidate of candidates) {
    try {
      await admin.rpc("fin_nf_status_entrega", { p_wamid: candidate, p_status: status });
    } catch (error) {
      console.warn("[chakra] status de entrega do pedido de NF", error);
    }
  }

  // Evita montar filtros `.or(...)` com IDs externos que podem conter
  // caracteres especiais (como os pontos do wamid).
  for (const candidate of candidates) {
    const byProviderId = await admin.from("sigzap_messages")
      .select("id")
      .eq("provider", "chakra")
      .eq("provider_message_id", candidate)
      .limit(1)
      .maybeSingle();
    if (byProviderId.data?.id) {
      message = byProviderId.data;
      break;
    }

    const byWhatsAppId = await admin.from("sigzap_messages")
      .select("id")
      .eq("provider", "chakra")
      .eq("wa_message_id", candidate)
      .limit(1)
      .maybeSingle();
    if (byWhatsAppId.data?.id) {
      message = byWhatsAppId.data;
      break;
    }
  }

  if (!message && externalId) {
    const byRawPayload = await admin.from("sigzap_messages")
      .select("id")
      .eq("provider", "chakra")
      .contains("raw_payload", { whatsappMessageId: externalId })
      .limit(1)
      .maybeSingle();
    message = byRawPayload.data ?? null;
  }
  if (message?.id) {
    const { data: currentMessage, error: currentMessageError } = await admin
      .from("sigzap_messages")
      .select("id, message_status, raw_payload, conversation_id, campanha_lead_id")
      .eq("id", message.id)
      .maybeSingle();
    if (currentMessageError) throw currentMessageError;
    const currentStatus = firstText(currentMessage?.message_status).toLowerCase();
    if (!shouldApplyDeliveryStatus(currentStatus, status)) return;

    // O Chakra normaliza alguns erros no nível de `errors`/`error`, mas os
    // eventos reais de Coexistence também chegam no formato
    // `errorContext.providerPayload`. Unificamos as fontes para não perder o
    // código original da Meta (ex.: 131042, 131049) na reconciliação.
    const errorContext = asObject(item.errorContext);
    const providerPayload = asObject(errorContext.providerPayload);
    const errorItem = Array.isArray(item.errors)
      ? asObject(item.errors[0])
      : Object.keys(asObject(item.error)).length
      ? asObject(item.error)
      : providerPayload;
    const patch: AnyRecord = {
      message_status: status,
      // Mantém a resposta inicial do envio e registra a confirmação recebida
      // pelo webhook para auditoria/reconciliação sem perder dados.
      raw_payload: {
        ...asObject(currentMessage?.raw_payload),
        chakra_delivery: {
          status,
          message_id: messageId,
          external_id: externalId || null,
          received_at: new Date().toISOString(),
        },
      },
    };
    if (["failed", "undelivered"].includes(status)) {
      const providerCode = firstText(
        errorItem.code,
        errorItem.error_code,
        item.error_code,
        providerPayload.code,
      );
      const providerMessage = firstText(
        errorItem.title,
        errorItem.message,
        errorItem.error,
        item.error_message,
        providerPayload.title,
        providerPayload.message,
        errorContext.message,
      );
      if (providerCode) patch.provider_error_code = providerCode;
      if (providerMessage) patch.provider_error_message = providerMessage;
    }
    await admin.from("sigzap_messages").update(patch).eq("id", message.id);

    // Reconcilia a oportunidade e o contador da campanha com o resultado
    // assíncrono real do provedor. O POST pode retornar 200 e só depois a Meta
    // informar 131042/131026; sem esta etapa o Sigma contava uma falha como
    // envio e deixava o lead preso em "contatado".
    if (["sent", "delivered", "read", "accepted", "failed", "undelivered", "error"].includes(status)) {
      let campanhaLeadId = currentMessage?.campanha_lead_id || null;
      if (!campanhaLeadId && currentMessage?.conversation_id) {
        const { data: campaignLead } = await admin
          .from("campanha_leads")
          .select("id")
          .eq("conversa_id", currentMessage.conversation_id)
          .limit(1)
          .maybeSingle();
        campanhaLeadId = campaignLead?.id || null;
      }
      if (campanhaLeadId) {
        const providerCode = [
          errorItem.code,
          errorItem.error_code,
          item.error_code,
          providerPayload.code,
        ].find((value) => value != null && String(value).trim());
        const providerMessage = [
          errorItem.title,
          errorItem.message,
          errorItem.error,
          item.error_message,
          providerPayload.title,
          providerPayload.message,
          errorContext.message,
        ].find((value) => value != null && String(value).trim());
        const { error: reconcileError } = await admin.rpc(
          "reconcile_whatsapp_delivery",
          {
            p_campanha_lead_id: campanhaLeadId,
            p_status: status,
            p_error_code: providerCode ? String(providerCode) : null,
            p_error_message: providerMessage ? String(providerMessage) : null,
          },
        );
        if (reconcileError) {
          console.warn("[chakra] falha ao reconciliar entrega da campanha", {
            campanhaLeadId,
            status,
            error: reconcileError.message,
          });
        }

        // A API pode aceitar o envio e só depois devolver 131042 no webhook.
        // Como esse bloqueio pertence à WABA/remetente, interrompemos todas as
        // campanhas que compartilham o sender antes que a fila avance.
        const normalizedProviderCode = String(providerCode || "").trim();
        const wabaPaymentBlocked = normalizedProviderCode === "131042" ||
          /business eligibility payment issue/i.test(String(providerMessage || ""));
        if (wabaPaymentBlocked && ["failed", "undelivered", "error"].includes(status)) {
          const { data: linkedLead } = await admin
            .from("campanha_leads")
            .select("campanha_id")
            .eq("id", campanhaLeadId)
            .maybeSingle();
          if (linkedLead?.campanha_id) {
            const { data: campaign } = await admin
              .from("campanhas")
              .select("id, official_sender_id")
              .eq("id", linkedLead.campanha_id)
              .maybeSingle();
            const senderId = String(campaign?.official_sender_id || "").trim();
            const pauseQuery = admin
              .from("campanhas")
              .update({ status: "pausada", next_batch_at: null })
              .eq("status", "ativa");
            if (senderId) {
              await pauseQuery.eq("official_sender_id", senderId);
            } else {
              await pauseQuery.eq("id", linkedLead.campanha_id);
            }
            console.warn("[chakra] campanhas pausadas por bloqueio de pagamento da WABA", {
              campanhaLeadId,
              providerCode: normalizedProviderCode,
              officialSenderId: senderId || null,
            });
          }
        }
      }
    }
  }
}

async function updateTemplateStatus(
  admin: AdminClient,
  eventPayload: AnyRecord,
) {
  const item = asObject(
    eventPayload.item || eventPayload.message_template_status_update ||
      eventPayload,
  );
  const templateId = firstText(
    item.message_template_id,
    item.id,
    item.template_id,
  );
  const status = firstText(
    item.event,
    item.status,
    item.message_template_status,
  ).toLowerCase();
  if (!templateId || !status) return;
  // content_sid é "chakra:<plugin>:<id da Meta>" — comparar com o id cru nunca casava,
  // então o status vindo do webhook se perdia. O sufixo é o que identifica o template.
  await admin.from("whatsapp_official_templates")
    .update({
      approval_status: status,
      rejection_reason: item.reason || null,
      updated_at: new Date().toISOString(),
    })
    .eq("provider", "chakra")
    .like("content_sid", `%:${templateId}`);
}

const TIPOS_MENSAGEM = ["message", "message_echo", "smb_message_echo", "messages"];

// Reprocessamento (29/10/2026): mensagens que falharam na corrida do receiver ou chegaram antes de
// a conexão do número ser salva (histórico importado ao conectar). Só grava no histórico: sem IA,
// sem descadastro, sem contato da equipe, porque são conversas antigas. A rota só existe enquanto
// o secret SIGMA_REPLAY_TOKEN estiver definido; apagar o secret desliga.
async function reprocessarEventos(ids: string[]) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const admin = createClient(supabaseUrl, serviceRole);
  const resultados: Record<string, number> = {};
  const conta = (k: string) => (resultados[k] = (resultados[k] || 0) + 1);

  for (const id of ids.slice(0, 200)) {
    const { data: ev } = await admin.from("whatsapp_chakra_webhook_events")
      .select("id, event_type, phone_number_id, payload").eq("id", id).maybeSingle();
    if (!ev || !TIPOS_MENSAGEM.includes(ev.event_type)) { conta("fora_do_escopo"); continue; }
    const payloadEvento = asObject(ev.payload);
    if (payloadEvento.descartado) { conta("descartado"); continue; }

    const wabaId = String(payloadEvento.wabaId || "");
    const consulta = admin.from("whatsapp_chakra_connections")
      .select("id, plugin_id, waba_id, phone_number_id, phone_e164, display_name, somente_leads");
    const { data: connection } = ev.phone_number_id
      ? await consulta.eq("phone_number_id", ev.phone_number_id).maybeSingle()
      : wabaId ? await consulta.eq("waba_id", wabaId).maybeSingle() : { data: null };
    if (!connection) { conta("sem_conexao"); continue; }
    const phoneNumberId = String(ev.phone_number_id || connection.phone_number_id);

    try {
      const instance = await ensureInstance(admin, connection);
      const payload = normalizedMessage(ev.event_type, payloadEvento, phoneNumberId, instance.name);
      if (payload && connection.somente_leads) {
        const contato = digits(String(asObject(asObject(payload.data).key).remoteJid || "").split("@")[0]);
        const { data: leadId } = await admin.rpc("find_lead_by_phone", { p_phone: `+${contato}` });
        if (!leadId) {
          await admin.from("whatsapp_chakra_webhook_events").update({
            processing_status: "ignored", phone_number_id: phoneNumberId, error_message: null,
            payload: { descartado: "contato_fora_da_base" },
          }).eq("id", id);
          conta("fora_da_base");
          continue;
        }
      }
      if (payload) await forwardMessage(supabaseUrl, serviceRole, payload);
      await admin.from("whatsapp_chakra_webhook_events").update({
        processing_status: "processed", phone_number_id: phoneNumberId, error_message: null,
      }).eq("id", id);
      conta(payload ? "gravada" : "sem_mensagem");
    } catch (error) {
      const message = error instanceof Error ? error.message : "processing_failed";
      await admin.from("whatsapp_chakra_webhook_events").update({
        processing_status: "failed", error_message: `reprocesso:${message}`.slice(0, 500),
      }).eq("id", id);
      conta("falhou");
    }
  }
  return resultados;
}

// Processa um evento já gravado na fila (25/11/2026: antes rodava dentro da requisição do webhook e um pico de
// histórico derrubou tudo; ver docs/arquitetura/chakra-webhook-fila.md). historico = backlog ou mensagem antiga: só
// grava, sem IA, sem botão, sem descadastro, sem contato da equipe. Lança erro para a fila tentar de novo.
type EventoFila = { id: string; type: string; payload: AnyRecord; phoneNumberId: string; wabaId: string; pluginId: string; receivedAt: string };
async function processarEvento(admin: AdminClient, supabaseUrl: string, serviceRole: string, ev: EventoFila, historico: boolean): Promise<string> {
  const event = ev;
  let st = "processed";
  if (!event.phoneNumberId && !event.wabaId) {
    await admin.from("whatsapp_chakra_webhook_events").update({
      processing_status: "ignored", error_message: "ignored_missing_phone_and_waba",
    }).eq("id", ev.id);
    st = "ignored_missing_phone_and_waba";
    return st;
  }

  const connectionQuery = admin.from("whatsapp_chakra_connections")
    .select(
      "id, plugin_id, waba_id, phone_number_id, phone_e164, display_name, somente_leads, uso",
    );
  const { data: connection } = event.phoneNumberId
    ? await connectionQuery.eq("phone_number_id", event.phoneNumberId)
      .maybeSingle()
    : event.wabaId
    ? await connectionQuery.eq("waba_id", event.wabaId).maybeSingle()
    : { data: null };
  if (!connection) {
    await admin.from("whatsapp_chakra_webhook_events").update({
      processing_status: "ignored", error_message: "ignored_unmanaged_phone",
    }).eq("id", ev.id);
    st = "ignored_unmanaged_phone";
    return st;
  }
  if (event.pluginId && connection.plugin_id !== event.pluginId) {
    await admin.from("whatsapp_chakra_webhook_events").update({
      processing_status: "ignored", error_message: "ignored_plugin_mismatch",
    }).eq("id", ev.id);
    st = "ignored_plugin_mismatch";
    return st;
  }

  // Chakra coexistence events identify the WABA, while the Sigma instance is
  // keyed by phone number. Resolve the phone once before processing so the
  // event is not discarded and status updates can match the original wamid.
  const resolvedPhoneNumberId = event.phoneNumberId ||
    connection.phone_number_id;
  if (!event.phoneNumberId && resolvedPhoneNumberId) {
    event.phoneNumberId = resolvedPhoneNumberId;
    await admin.from("whatsapp_chakra_webhook_events")
      .update({ phone_number_id: resolvedPhoneNumberId })
      .eq("id", ev.id);
  }

  try {
    await updateConnection(admin, event.phoneNumberId, {
      last_webhook_event_at: ev.receivedAt,
      last_webhook_event_type: event.type,
      last_webhook_error: null,
    });

    if (
      ["message", "message_echo", "smb_message_echo", "messages"].includes(
        event.type,
      )
    ) {
      const itemBruto = asObject(
        asObject(event.payload).item || asObject(event.payload).message || event.payload,
      );
      if (await aplicarEdicaoOuApagada(admin, itemBruto)) {
        await admin.from("whatsapp_chakra_webhook_events").update({
          processing_status: "processed",
        }).eq("id", ev.id);
        st = "applied_to_original";
        return st;
      }
      const instance = await ensureInstance(admin, connection);
      const payload = normalizedMessage(
        event.type,
        event.payload,
        event.phoneNumberId,
        instance.name,
      );
      const contactDigits = payload
        ? digits(String(asObject(asObject(payload.data).key).remoteJid || "").split("@")[0])
        : "";
      const fromApp = event.type === "smb_message_echo";
      // Número de uso pessoal da equipe: só entra no Sigma a conversa com quem está
      // na base de leads. O resto do WhatsApp da pessoa não é gravado.
      let leadId: string | null = null;
      if (payload && contactDigits) {
        const { data } = await admin.rpc("find_lead_by_phone", {
          p_phone: `+${contactDigits}`,
        });
        leadId = (data as string | null) || null;
      }
      if (payload && connection.somente_leads && !leadId) {
        await admin.from("whatsapp_chakra_webhook_events").update({
          processing_status: "ignored",
          payload: { descartado: "contato_fora_da_base" },
        }).eq("id", ev.id);
        st = "ignored_not_a_lead";
        return st;
      }
      // Só vai ao receiver (HTTP, com limite de chamada entre funções) o que precisa de automação: clique em botão,
      // pedido de descadastro, lead em campanha ativa (IA ou aviso da equipe) e número do financeiro (NF). O resto do
      // WhatsApp da equipe (coexistência, ~300 eventos/min desde 25/11) é gravado direto no banco.
      let precisaReceiver = false;
      if (payload && !historico && !fromApp) {
        const dados = asObject(payload.data);
        const texto = firstText(asObject(dados.message).conversation, asObject(asObject(dados.message).extendedTextMessage).text);
        precisaReceiver = Boolean(dados.buttonReply) || isExplicitChakraOptOut(texto) || connection.uso === "financeiro";
        if (!precisaReceiver && leadId) {
          const { data: emCampanha } = await admin.from("campanha_leads").select("id").eq("lead_id", leadId)
            .in("status", ["contatado", "sem_resposta", "em_conversa", "aquecido"]).limit(1).maybeSingle();
          precisaReceiver = Boolean(emCampanha);
        }
      }
      if (payload && fromApp && leadId && !historico) {
        // Eco do celular para um lead: registra o contato da equipe (RPC no banco, sem chamada entre funções).
        const sentAt = new Date(Number(asObject(payload.data).messageTimestamp || Date.now() / 1000) * 1000).toISOString();
        const { error: contatoError } = await admin.rpc("registrar_contato_equipe", {
          p_lead_id: leadId, p_phone_number_id: String(event.phoneNumberId || connection.phone_number_id || ""),
          p_conversa_id: null, p_quando: sentAt,
        });
        if (contatoError) console.warn("[chakra] falha ao registrar contato da equipe:", contatoError.message);
      }
      if (payload && (historico || !precisaReceiver)) {
        // Grava direto no banco (importar_mensagem_chakra, idempotente: on conflict no wa_message_id). Ao vivo soma
        // não lida e abre a janela de 24 h; histórico só grava.
        const { data: imp, error: impErro } = await admin.rpc("importar_mensagem_chakra", {
          p_event_id: ev.id, p_phone_number_id: event.phoneNumberId, p_ao_vivo: !historico,
        });
        if (impErro) throw impErro;
        if (imp && (imp as AnyRecord).ok === false) throw new Error(`historico:${(imp as AnyRecord).erro}`);
        await admin.from("whatsapp_chakra_webhook_events").update({ processing_status: "processed", error_message: null }).eq("id", ev.id);
        return historico ? "historico" : "banco";
      }
      if (payload) {
        const forwarded = await forwardMessage(
          supabaseUrl,
          serviceRole,
          payload,
        );
        const conversationId = forwarded?.data?.conversationId;
        if (fromApp && leadId && !historico) {
          const sentAt = new Date(
            Number(asObject(payload.data).messageTimestamp || Date.now() / 1000) * 1000,
          ).toISOString();
          // regra no banco (registrar_contato_equipe): campanha que lista este número
          // ganha o primeiro contato, com o dono do número como quem contatou
          const { error: contatoError } = await admin.rpc("registrar_contato_equipe", {
            p_lead_id: leadId,
            p_phone_number_id: String(event.phoneNumberId || connection.phone_number_id || ""),
            p_conversa_id: conversationId || null,
            p_quando: sentAt,
          });
          if (contatoError) {
            console.warn("[chakra] falha ao registrar contato da equipe:", contatoError.message);
            await markManualContact(admin, leadId, conversationId, sentAt)
              .catch((error) =>
                console.warn("[chakra] falha ao registrar contato manual:", error)
              );
          }
        }
        const messageData = asObject(payload.data);
        const messageKey = asObject(messageData.key);
        const inboundMessage = asObject(messageData.message);
        const inboundText = firstText(
          inboundMessage.conversation,
          inboundMessage.extendedTextMessage?.text,
        );
        // Clique em botão: "Sem interesse" encerra só esta vaga e pergunta sobre
        // outras oportunidades; a resposta a essa pergunta decide o bloqueio geral.
        const buttonIntent = messageKey.fromMe
          ? null
          : classifyChakraButton(messageData.buttonReply ?? null);
        const contactPhone = digits(String(messageKey.remoteJid || "").split("@")[0]);
        const replyToContact = async (message: AnyRecord) => {
          try {
            await chakraApi(
              `/v1/ext/plugin/whatsapp/${connection.plugin_id}/api/v24.0/${event.phoneNumberId}/messages`,
              { method: "POST", body: JSON.stringify(message) },
            );
          } catch (error) {
            console.warn("[chakra] falha ao responder clique de botao:", error);
          }
        };
        // Clique nos botões do pedido de aprovação de pagamento (financeiro): o payload
        // identifica o pedido. Não é conversa de prospecção: nem IA, nem descadastro.
        // Histórico (backlog ou mensagem antiga): já foi gravada acima; nada de botão, IA, descadastro ou SLA.
        if (historico) {
          await admin.from("whatsapp_chakra_webhook_events").update({ processing_status: "processed", error_message: null }).eq("id", ev.id);
          return "historico";
        }
        const financeApproval = !messageKey.fromMe &&
          /^fin_(aprovar|nao_aprovar):/.test(String(messageData.buttonReply?.id || ""));
        if (financeApproval) {
          const approvalResponse = await fetch(`${supabaseUrl}/functions/v1/financeiro-aprovacao-whatsapp`, {
            method: "POST",
            headers: { Authorization: `Bearer ${serviceRole}`, apikey: serviceRole, "Content-Type": "application/json" },
            body: JSON.stringify({ acao: "responder", telefone: contactPhone, payload: messageData.buttonReply.id }),
          });
          if (!approvalResponse.ok) throw new Error(`aprovacao_financeiro_${approvalResponse.status}`);
        } else if (!messageKey.fromMe && String(messageData.buttonReply?.id || "").startsWith("sla_assumir:")) {
          // Médico tocou em "Assumir laudo" no alerta de SLA da radiologia: para os avisos daquele exame.
          const slaResponse = await fetch(`${supabaseUrl}/functions/v1/sla-alertas`, {
            method: "POST",
            headers: { Authorization: `Bearer ${serviceRole}`, apikey: serviceRole, "Content-Type": "application/json" },
            body: JSON.stringify({ acao: "assumir", telefone: contactPhone, payload: messageData.buttonReply.id }),
          });
          if (!slaResponse.ok) throw new Error(`sla_assumir_${slaResponse.status}`);
        } else if (buttonIntent === "outras_sim") {
          // Fica no cadastro para futuras vagas; nada a registrar nem a mandar para a IA.
          await replyToContact(chakraTextMessage(
            contactPhone,
            "Combinado! Quando aparecer uma oportunidade com o seu perfil, a gente te avisa por aqui.",
          ));
        } else if (!messageKey.fromMe && (buttonIntent === "outras_nao" || isExplicitChakraOptOut(inboundText))) {
          // O canal oficial não passa pelo bridge Evolution. Processar o
          // descadastro antes da IA evita resposta e novo contato indevido.
          const phone = contactPhone;
          const optOutResponse = await fetch(
            `${supabaseUrl}/functions/v1/campanha-opt-out-handler`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${serviceRole}`,
                apikey: serviceRole,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ phone, msg_text: inboundText, instance_name: "" }),
            },
          );
          if (!optOutResponse.ok) {
            throw new Error(`opt_out_handler_${optOutResponse.status}`);
          }
          if (buttonIntent === "outras_nao") {
            await replyToContact(chakraTextMessage(
              contactPhone,
              "Entendido. Não vamos mais te enviar mensagens. Se mudar de ideia, é só chamar por aqui.",
            ));
          }
        } else {
          // O receiver persiste a mensagem; Chakra precisa acionar a IA
          // diretamente porque não passa pelo bridge Evolution.
          void forwardCampaignAi(
            supabaseUrl,
            serviceRole,
            payload,
            instance.name,
            conversationId,
          )
            .catch((error) =>
              console.warn("[chakra] falha ao acionar IA:", error)
            );
          void forwardNfFinanceiro(
            supabaseUrl,
            serviceRole,
            event.payload,
            event.phoneNumberId,
          )
            .catch((error) =>
              console.warn("[chakra] falha no inbound de NF:", error)
            );
          // A IA acima registra o desinteresse NESTA campanha (e não responde);
          // aqui só perguntamos se a pessoa quer continuar recebendo outras vagas.
          if (buttonIntent === "sem_interesse") {
            await replyToContact(chakraOutrasOportunidadesMessage(contactPhone));
          }
        }
      }
    } else if (["status", "statuses"].includes(event.type)) {
      await updateDeliveryStatus(admin, event.payload);
    } else if (event.type === "message_template_status_update") {
      await updateTemplateStatus(admin, event.payload);
    } else if (event.type === "history") {
      // Histórico do celular (coexistência): vira mensagem na caixa de entrada pelo banco,
      // sem passar pelo receive (mensagem antiga não pode acionar IA nem mexer em campanha).
      const { data: hist, error: histErro } = await admin.rpc("importar_historico_chakra", { p_event_id: ev.id });
      if (histErro) throw histErro;
      // A RPC devolve {ok:false} sem erro quando ainda não há instância: falha para a fila tentar de novo.
      if (hist && (hist as AnyRecord).ok === false) {
        await ensureInstance(admin, connection);
        throw new Error(`historico:${(hist as AnyRecord).erro || "nao_importado"}`);
      }
    }
    await admin.from("whatsapp_chakra_webhook_events").update({
      processing_status: "processed", error_message: null,
    }).eq("id", ev.id);
    st = "processed";
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : "processing_failed";
    await updateConnection(admin, event.phoneNumberId, {
      last_webhook_error: message,
    });
    throw error;
  }
  return st;
}

// Prioridade na fila: 1 mensagem ao vivo, 3 status de entrega, 7 mensagem antiga (eco/histórico reenviado),
// 9 pacote de histórico do celular. Menor sai primeiro.
const MIN_ANTIGA = 30;
function segundosDaMensagem(payload: AnyRecord): number | null {
  const p = asObject(payload);
  // O timestamp da mensagem (message/item) vem em segundos; o do envelope da Chakra vem em milissegundos. 25/11: ler
  // o do envelope como segundos deixou histórico com cara de "ao vivo" e entupiu o caminho ao vivo.
  let t = Number(firstText(asObject(p.message).timestamp, asObject(p.item).timestamp, p.timestamp));
  if (t > 1e11) t = t / 1000;
  return Number.isFinite(t) && t > 1e9 ? t : null;
}
function prioridadeDe(event: WebhookEvent): number {
  if (event.type === "history") return 9;
  if (["status", "statuses"].includes(event.type)) return 3;
  const t = segundosDaMensagem(event.payload);
  if (t && Date.now() / 1000 - t > MIN_ANTIGA * 60) return 7;
  return 1;
}

// deno-lint-ignore no-explicit-any
function eventoDaLinha(row: any): EventoFila {
  const payload = asObject(row.payload);
  return {
    id: row.id, type: row.event_type, payload, phoneNumberId: row.phone_number_id || "",
    wabaId: row.waba_id || String(payload.wabaId || ""), pluginId: row.plugin_id || "", receivedAt: row.received_at,
  };
}

// Worker da fila: reserva lotes (chakra_fila_reservar, SKIP LOCKED + teto global) e processa com concorrência
// pequena, até ~50 s por chamada. Backlog (prioridade >= 7, ou parado há mais de 10 min, ou mensagem com mais de
// 30 min) vai em modo histórico.
const LOTE = 10, PARALELO = 2, ORCAMENTO_MS = 40_000;
async function processarFila(admin: AdminClient, supabaseUrl: string, serviceRole: string) {
  const inicio = Date.now();
  const conta: Record<string, number> = {};
  while (Date.now() - inicio < ORCAMENTO_MS) {
    const { data: lote, error } = await admin.rpc("chakra_fila_reservar", { p_limite: LOTE, p_max_em_andamento: 40 });
    if (error) throw error;
    if (!lote?.length) break;
    const fila = [...lote];
    const umPorVez = async () => {
      for (let row = fila.shift(); row; row = fila.shift()) {
        const payload = asObject(row.payload);
        const t = segundosDaMensagem(payload);
        const historico = row.prioridade >= 7 || Date.now() - new Date(row.received_at).getTime() > 10 * 60_000 ||
          (t !== null && Date.now() / 1000 - t > MIN_ANTIGA * 60);
        const ev = eventoDaLinha(row);
        try {
          const st = await processarEvento(admin, supabaseUrl, serviceRole, ev, historico);
          conta[st] = (conta[st] || 0) + 1;
        } catch (e) {
          await admin.rpc("chakra_fila_falhou", { p_id: row.id, p_erro: e instanceof Error ? e.message : String(e) });
          conta.falhou = (conta.falhou || 0) + 1;
        }
      }
    };
    await Promise.all(Array.from({ length: PARALELO }, umPorVez));
  }
  return conta;
}

// Quem pode acordar o worker: o próprio webhook (chave de serviço do ambiente) ou o cron (JWT service_role do Vault).
async function servicoAutorizado(auth: string) {
  const chave = auth.replace(/^Bearer\s+/i, "").trim();
  if (!chave) return false;
  if (chave === (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim()) return true;
  try {
    const claims = JSON.parse(atob(chave.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (claims?.role !== "service_role") return false;
  } catch { return false; }
  const { error } = await createClient(Deno.env.get("SUPABASE_URL")!, chave, { auth: { persistSession: false } })
    .rpc("chakra_fila_resumo");
  return !error;
}

serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  const rawBody = await request.text();
  const replayToken = Deno.env.get("SIGMA_REPLAY_TOKEN")?.trim();
  if (replayToken && request.headers.get("x-sigma-replay") === replayToken) {
    const { ids } = JSON.parse(rawBody || "{}");
    return json({ ok: true, resultados: await reprocessarEventos(Array.isArray(ids) ? ids : []) });
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (request.headers.get("x-sigma-fila") && await servicoAutorizado(request.headers.get("Authorization") || "")) {
    return json({ ok: true, fila: await processarFila(createClient(supabaseUrl, serviceRole), supabaseUrl, serviceRole) });
  }
  if (!supabaseUrl || !serviceRole) {
    return json({ ok: false, error: "supabase_not_configured" }, 503);
  }
  const admin = createClient(supabaseUrl, serviceRole);

  // Pacote recusado ou que não vira nenhum evento também fica registrado (só o formato, sem o conteúdo).
  // Motivo: em 19/11/2026 os ecos do celular (smb_message_echo) pararam de aparecer e não havia como saber se
  // a Chakra deixou de mandar ou se o pacote chegava num formato que o parser não reconhecia.
  const registrarDescartado = async (tipo: string, corpo: AnyRecord | null) => {
    const formato = corpo
      ? {
        chaves: Object.keys(corpo).slice(0, 30),
        evento: firstText(corpo.event, corpo.type, corpo.eventType, corpo.object) || null,
        campos: Array.isArray(corpo.entry)
          ? corpo.entry.flatMap((e: AnyRecord) => (Array.isArray(e?.changes) ? e.changes.map((c: AnyRecord) => c?.field) : [])).slice(0, 20)
          : null,
      }
      : { tamanho: rawBody.length };
    await admin.from("whatsapp_chakra_webhook_events").insert({
      event_type: tipo, event_hash: await digest(`${tipo}:${rawBody}`), processing_status: "ignored", payload: formato,
      received_at: new Date().toISOString(),
    }).then(() => null, () => null);
  };

  let body: AnyRecord;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const assinatura = await checkSignature(rawBody, request);
  const pareceChakra = Array.isArray(body?.entry) || Boolean(firstText(body?.event, body?.type, body?.eventType));
  if (assinatura !== "sem_segredo" && pareceChakra) {
    await admin.rpc("chakra_assinatura_contar", { p_status: assinatura }).then(() => null, () => null);
  }
  if (assinatura !== "ok" && assinatura !== "sem_segredo" && Deno.env.get("CHAKRA_WEBHOOK_ENFORCE") === "1") {
    // Só registra o que tem cara de Chakra/Meta: o endpoint é público e não pode virar lixeira de quem bater nele.
    if (pareceChakra) await registrarDescartado("_assinatura_recusada", body);
    return json({ ok: false, error: "invalid_chakra_signature" }, 401);
  }
  const events = extractEvents(body);
  if (!events.length) await registrarDescartado("_sem_evento", body);
  const results: AnyRecord[] = [];
  const filaAoVivo: { id: string; prioridade: number }[] = [];

  // Só grava na fila e responde: o processamento é do worker (abaixo), em lotes e com teto de concorrência.
  for (const event of events) {
    const eventHash = await digest(JSON.stringify({ type: event.type, payload: event.payload }));
    const prioridade = prioridadeDe(event);
    const { data: inserido, error: logError } = await admin.from("whatsapp_chakra_webhook_events").insert({
      plugin_id: event.pluginId || null,
      phone_number_id: event.phoneNumberId || null,
      waba_id: event.wabaId || null,
      event_type: event.type,
      event_hash: eventHash,
      payload: event.payload,
      processing_status: "received",
      prioridade,
      received_at: new Date().toISOString(),
    }).select("id").maybeSingle();
    if (logError?.code === "23505") { results.push({ type: event.type, status: "duplicate" }); continue; }
    if (logError) throw logError;
    results.push({ type: event.type, status: "queued" });
    if (inserido?.id) filaAoVivo.push({ id: inserido.id, prioridade });
  }
  // Ao vivo (prioridade 1 mensagem, 3 status): processa nesta mesma chamada, depois de responder (waitUntil), como
  // antes, para a IA responder rápido. Backlog e histórico ficam para o worker do cron (1 min), que vem do banco
  // (pg_net) e não gasta a cota de chamada entre funções. 25/11: "acordar o worker" a cada webhook gastava essa
  // cota e até mensagem ao vivo caía em "Rate limit exceeded for function".
  const aoVivo = filaAoVivo.filter((f) => f.prioridade <= 3);
  if (aoVivo.length) {
    const tarefa = (async () => {
      for (const f of aoVivo) {
        const { data: row } = await admin.from("whatsapp_chakra_webhook_events")
          .update({ processing_status: "processing", reservado_em: new Date().toISOString(), tentativas: 1 })
          .eq("id", f.id).eq("processing_status", "received").select("*").maybeSingle();
        if (!row) continue; // o worker já pegou
        try {
          await processarEvento(admin, supabaseUrl, serviceRole, eventoDaLinha(row), false);
        } catch (e) {
          await admin.rpc("chakra_fila_falhou", { p_id: row.id, p_erro: e instanceof Error ? e.message : String(e) });
        }
      }
    })().catch((e) => console.warn("[chakra] ao vivo:", e));
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(tarefa); else await tarefa;
  }
  return json({ ok: true, processed: results });
});

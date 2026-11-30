import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendWhatsAppText } from "../_shared/evo-sender.ts";
import {
  classifyOfficialThrottle,
  resolveOfficialIntervalMs,
} from "../_shared/official-cadence.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const MAX_EXECUTION_MS = 50_000;
const SEND_TIMEOUT_MS = 15_000;
const LOCK_DURATION_S = 90;
function brazilDateKey(now = new Date()) {
  const brt = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  return [
    brt.getUTCFullYear(),
    String(brt.getUTCMonth() + 1).padStart(2, "0"),
    String(brt.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

/**
 * Resolve the campaign limit without changing the base setting. The schedule
 * is intentionally date-keyed in BRT so a UTC midnight cannot advance a step
 * before the team expects it locally.
 */
function scheduledDailyLimit(campaign: any): number | null {
  const base = Number(campaign.limite_diario_campanha);
  const schedule = campaign.limite_diario_programado;
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) {
    return Number.isFinite(base) && base > 0 ? base : null;
  }

  const today = brazilDateKey();
  const scheduled = Object.entries(schedule)
    .filter(([date, value]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= today && Number(value) > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .at(-1)?.[1];

  const resolved = Number(scheduled);
  if (Number.isFinite(resolved) && resolved > 0) return resolved;
  return Number.isFinite(base) && base > 0 ? base : null;
}

function officialInterval(campaign: any) {
  return resolveOfficialIntervalMs(campaign);
}

serve(async (req) => {
  if (req.method === "OPTIONS")
    return new Response(null, { headers: corsHeaders });

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseKey);

  try {
    const { campanha_id } = await req.json();
    if (!campanha_id) throw new Error("campanha_id obrigatório");

    // ── Buscar campanha ──
    const { data: camp, error: campErr } = await supabase
      .from("campanhas")
      .select("*")
      .eq("id", campanha_id)
      .single();

    if (campErr || !camp) throw new Error("Campanha não encontrada");

    // Campanha MANUAL (decisão do Raul, 13/11): o 1º contato sai pela API oficial como na de IA e a equipe conversa
    // pelo Sigma (a IA não responde: campanha-ia-responder recusa tipo_envio manual). Manual pelo Evolution (regra de
    // 09/06, 1º contato à mão) continua sem disparo automático. Guard antes de qualquer efeito (lock/janela/next_batch).
    if (camp.tipo_envio === "manual" && String(camp.whatsapp_provider || "").toLowerCase() !== "chakra")
      return json({ ok: true, msg: "skipped:manual — 1o contato e manual, sem disparo automatico" });

    // Nunca fazer fallback silencioso para Evolution quando a operação escolheu
    // a API oficial (Chakra; o Twilio foi cortado em 27/10/2026).
    if (["pausada", "finalizada", "arquivada"].includes(camp.status))
      return json({ ok: true, msg: `Campanha ${camp.status}` });

    // ── Lock atômico ──
    if (camp.status !== "ativa" && camp.status !== "rascunho")
      return json({ ok: true, msg: "Status incompatível" });

    // ── Guard de janela horária (WS2) — só dispara 07-17h dias úteis (default) ──
    if (camp.horario_inteligente_ativo) {
      const brt = new Date(Date.now() - 3 * 3600 * 1000); // relógio de parede BRT via getters UTC
      const horaBrt = brt.getUTCHours();
      const jsDow = brt.getUTCDay(); // 0=dom..6=sáb
      const diaSemanaBrt = jsDow === 0 ? 7 : jsDow; // 1=seg..7=dom
      const ini = camp.horario_inicio_brt ?? 7;
      const fim = camp.horario_fim_brt ?? 17;
      const dias: number[] = camp.dias_semana ?? [1, 2, 3, 4, 5];
      const dentroJanela = horaBrt >= ini && horaBrt < fim && dias.includes(diaSemanaBrt);
      if (!dentroJanela) {
        // Reagenda pro próximo início de janela (job de minuto re-dispara lá).
        // .or(...) garante que NÃO sobrescrevemos um lock ativo de outro processo (anti envio-duplo).
        const proxIni = proximaJanelaInicio(ini, dias).toISOString();
        const agoraIso = new Date().toISOString();
        await supabase
          .from("campanhas")
          .update({ next_batch_at: proxIni })
          .eq("id", campanha_id)
          .or(`next_batch_at.is.null,next_batch_at.lte.${agoraIso}`);
        console.log(`[disparo] skip fora_janela: hora_brt=${horaBrt} dia=${diaSemanaBrt} janela=${ini}-${fim}h → próximo ${proxIni}`);
        return json({ ok: true, msg: "skipped:fora_janela", hora_brt: horaBrt, dia_semana: diaSemanaBrt, proximo: proxIni });
      }
    }

    if (camp.next_batch_at) {
      const nextTime = new Date(camp.next_batch_at).getTime();
      if (nextTime > Date.now()) {
        const waitMs = Math.min(nextTime - Date.now(), 23_000);
        await sleep(waitMs);
        selfInvoke(supabase, campanha_id);
        return json({ ok: true, msg: "Aguardando próximo lote" });
      }
    }

    const lockUntil = new Date(
      Date.now() + LOCK_DURATION_S * 1000
    ).toISOString();
    const { data: lockResult } = await supabase
      .from("campanhas")
      .update({ next_batch_at: lockUntil })
      .eq("id", campanha_id)
      .is("next_batch_at", null)
      .select("id");

    let locked = !!(lockResult && lockResult.length > 0);
    if (!locked) {
      const { data: lockResult2 } = await supabase
        .from("campanhas")
        .update({ next_batch_at: lockUntil })
        .eq("id", campanha_id)
        .lt("next_batch_at", new Date().toISOString())
        .select("id");
      locked = !!(lockResult2 && lockResult2.length > 0);
    }
    if (!locked)
      return json({ ok: true, msg: "Outro processo rodando" });

    if (String(camp.whatsapp_provider) === "chakra") {
      return await processOfficialBatch(supabase, camp, supabaseUrl, supabaseKey);
    }

    // ── Buscar cadência da campanha (se ativa) ──
    let cadenciaPassos: any[] = [];
    if (camp.cadencia_template_id && camp.cadencia_ativa !== false) {
      const { data: passos } = await supabase
        .from("cadencia_passos")
        .select("id, ordem, dia_offset, canal, is_inicial, is_breakup")
        .eq("template_id", camp.cadencia_template_id)
        .order("ordem", { ascending: true });
      cadenciaPassos = passos || [];
    }
    const passoInicial = cadenciaPassos.find((p) => p.is_inicial === true) || cadenciaPassos[0];
    const passoSeguinte = passoInicial
      ? cadenciaPassos.find((p) => p.ordem > passoInicial.ordem)
      : null;

    // ── Config ──
    // WS2: batch_size e delay_between_batches deixaram de reger o ritmo —
    // agora é 1 cold/chip por ciclo + espaçamento fixo em minutos (ver abaixo).
    const delayMinMs = camp.delay_min_ms || 8000;
    const delayMaxMs = camp.delay_max_ms || 25000;
    const chipIds: string[] = camp.chip_ids || [];
    const rotation = camp.rotation_strategy || "round_robin";
    // Teto diário: a campanha NÃO define mais um número fixo (removido do wizard).
    // Quando null, o SISTEMA governa pela soma do limite diário dos chips da campanha
    // (respeita o limite seguro de cada chip — anti-ban). Campanhas antigas com valor
    // explícito continuam respeitando o que foi configurado.
    let limiteDiario = scheduledDailyLimit(camp);
    if (!limiteDiario) {
      const limIds: string[] = camp.chip_ids?.length ? camp.chip_ids : (camp.chip_id ? [camp.chip_id] : []);
      if (limIds.length > 0) {
        const { data: chipLims } = await supabase.from("chips").select("limite_diario").in("id", limIds);
        limiteDiario = (chipLims || []).reduce((s: number, c: any) => s + (c.limite_diario || 0), 0) || 120;
      } else {
        limiteDiario = 120;
      }
    }

    // ── Verificar limite diário (fronteira = meia-noite BRT, não UTC) ──
    const brtAgora = new Date(Date.now() - 3 * 3600 * 1000);
    const hoje = new Date(Date.UTC(brtAgora.getUTCFullYear(), brtAgora.getUTCMonth(), brtAgora.getUTCDate(), 3, 0, 0)); // 00:00 BRT = 03:00 UTC
    const { count: enviadosHoje } = await supabase
      .from("campanha_leads")
      .select("id", { count: "exact", head: true })
      .eq("campanha_id", campanha_id)
      .neq("status", "frio")
      .gte("data_primeiro_contato", hoje.toISOString());

    if ((enviadosHoje || 0) >= limiteDiario) {
      await supabase
        .from("campanhas")
        .update({ next_batch_at: null })
        .eq("id", campanha_id);
      console.log(`[disparo] Limite diário atingido: ${enviadosHoje}/${limiteDiario}`);
      return json({ ok: true, msg: "Limite diário atingido", enviados: enviadosHoje });
    }

    // ── Buscar chips ativos ──
    let chipsDisponiveis: any[] = [];
    if (chipIds.length > 0) {
      const { data: chips } = await supabase
        .from("chips")
        .select("id, nome, numero, instance_name, status, connection_state")
        .in("id", chipIds)
        .eq("status", "ativo")
        .eq("connection_state", "open"); // só chip realmente conectado dispara (evita falha silenciosa de chip ativo+offline)
      chipsDisponiveis = chips || [];
    } else if (camp.chip_id) {
      const { data: chip } = await supabase
        .from("chips")
        .select("id, nome, numero, instance_name, status, connection_state")
        .eq("id", camp.chip_id)
        .eq("status", "ativo")
        .eq("connection_state", "open") // só chip realmente conectado dispara
        .maybeSingle();
      if (chip) chipsDisponiveis = [chip];
    }

    if (chipsDisponiveis.length === 0) {
      console.error("[disparo] Nenhum chip disponível");
      await supabase
        .from("campanhas")
        .update({ next_batch_at: null })
        .eq("id", campanha_id);
      return json({ ok: false, error: "Nenhum chip disponível" });
    }

    // ── Cap anti-ban: máx 35 cold/dia POR CHIP (global, somando todas as campanhas) — WS2 ──
    // Conta primeiros-contatos (data_primeiro_contato) de hoje por chip_usado_id.
    // Aquecimento é externo ([[aquecimento-externo-pre-conexao]]) → cap flat, sem curva interna.
    const COLD_CAP_DIA = 35;
    {
      const ids = chipsDisponiveis.map((c) => c.id);
      const { data: coldRows } = await supabase
        .from("campanha_leads")
        .select("chip_usado_id")
        .in("chip_usado_id", ids)
        .gte("data_primeiro_contato", hoje.toISOString());
      const porChip: Record<string, number> = {};
      for (const r of coldRows || []) {
        const id = (r as any).chip_usado_id;
        if (id) porChip[id] = (porChip[id] || 0) + 1;
      }
      const antes = chipsDisponiveis.length;
      chipsDisponiveis = chipsDisponiveis.filter((c) => (porChip[c.id] || 0) < COLD_CAP_DIA);
      if (chipsDisponiveis.length < antes) {
        console.log(`[disparo] ${antes - chipsDisponiveis.length} chip(s) no teto de ${COLD_CAP_DIA} cold/dia`);
      }
      if (chipsDisponiveis.length === 0) {
        await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", campanha_id);
        console.log(`[disparo] todos os chips atingiram ${COLD_CAP_DIA} cold/dia`);
        return json({ ok: true, msg: `Todos os chips no teto de ${COLD_CAP_DIA}/dia` });
      }
    }

    // ── Buscar Evolution API config ──
    const { data: evoConfig } = await supabase
      .from("config_lista_items")
      .select("campo_nome, valor")
      .in("campo_nome", ["evolution_api_url", "evolution_api_key"]);

    const evoUrl = evoConfig
      ?.find((c: any) => c.campo_nome === "evolution_api_url")
      ?.valor?.replace(/\/+$/, "");
    const evoKey = evoConfig?.find(
      (c: any) => c.campo_nome === "evolution_api_key"
    )?.valor;

    if (!evoUrl || !evoKey) throw new Error("Evolution API não configurada");

    // ── Buscar leads FRIO ──
    // WS2: 1 cold por chip por ciclo (espaçamento em minutos), não rajada.
    const restante = limiteDiario - (enviadosHoje || 0);
    const lote = Math.min(chipsDisponiveis.length, restante);

    const { data: leadsFrio, error: leadsErr } = await supabase
      .from("campanha_leads")
      .select("id, lead_id, lead:lead_id(nome, phone_e164, especialidade, uf, cidade)")
      .eq("campanha_id", campanha_id)
      .eq("status", "frio")
      .order("onda", { ascending: true }) // estratégia de público por UF (ver o caminho oficial abaixo)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(lote);

    if (leadsErr) throw new Error("Erro ao buscar leads: " + leadsErr.message);

    if (!leadsFrio || leadsFrio.length === 0) {
      await supabase
        .from("campanhas")
        .update({ next_batch_at: null })
        .eq("id", campanha_id);
      console.log("[disparo] Sem leads FRIO restantes");
      return json({ ok: true, msg: "Sem leads para disparar" });
    }

    // ── Processar lote ──
    const startTime = Date.now();
    let sent = 0,
      failed = 0,
      chipIndex = 0;
    // Métricas por chip nesta execução (pra detectar chip morto)
    const chipMetrics: Record<string, { sucessos: number; erros: number }> = {};
    // WS2: garante no máx 1 cold por chip POR CICLO (mesmo via fallback) — não estoura o cap intra-ciclo.
    const enviadosCiclo: Record<string, number> = {};
    const bumpChip = (id: string, ok: boolean) => {
      if (!chipMetrics[id]) chipMetrics[id] = { sucessos: 0, erros: 0 };
      if (ok) chipMetrics[id].sucessos++;
      else chipMetrics[id].erros++;
    };

    for (let i = 0; i < leadsFrio.length; i++) {
      const cl = leadsFrio[i];
      const lead = cl.lead as any;

      if (!lead?.phone_e164) {
        failed++;
        await supabase
          .from("campanha_leads")
          .update({ status: "descartado", erro_envio: "Sem telefone" })
          .eq("id", cl.id);
        continue;
      }

      // Timeout check
      if (Date.now() - startTime + SEND_TIMEOUT_MS + 2000 > MAX_EXECUTION_MS) {
        console.log("[disparo] Timeout atingido, continuando depois");
        break;
      }

      // Pause check a cada 5
      if (i > 0 && i % 5 === 0) {
        const { data: curr } = await supabase
          .from("campanhas")
          .select("status")
          .eq("id", campanha_id)
          .single();
        if (curr?.status === "pausada") break;
      }

      // WS2: se todos os chips já mandaram 1 cold neste ciclo, encerra (espaçamento por chip).
      if (chipsDisponiveis.every((c) => (enviadosCiclo[c.id] || 0) >= 1)) break;

      // ── Ordenar chips: primário primeiro, fallback depois ──
      const chipPrimario =
        rotation === "random"
          ? chipsDisponiveis[Math.floor(Math.random() * chipsDisponiveis.length)]
          : chipsDisponiveis[chipIndex % chipsDisponiveis.length];
      chipIndex++;
      const chipsParaTentar = [
        chipPrimario,
        ...chipsDisponiveis.filter((c) => c.id !== chipPrimario.id),
      ];

      // ── Resolver spintax ──
      const msgTemplate = camp.mensagem_inicial || "Olá, {{nome}}!";
      const { text: msgResolvida, indices } = resolveSpintax(msgTemplate);
      const msgFinal = applyTemplate(msgResolvida, {
        nome: stripDoctorPrefix(lead.nome) || "Dr(a)",
        especialidade: lead.especialidade || "",
        cidade: lead.cidade || "",
        uf: lead.uf || "",
      });

      // ── Normalizar telefone ──
      const phone = normalizeBrazilianPhone(lead.phone_e164);
      if (!phone) {
        failed++;
        await supabase
          .from("campanha_leads")
          .update({ status: "descartado", erro_envio: "Telefone inválido" })
          .eq("id", cl.id);
        continue;
      }

      // ── Enviar via helper anti-ban (pre_send_check + log + classify) ──
      // O helper aplica delay gaussian (30-90s base, dobra em health alto),
      // valida warm-up curve, rate-limit minute/hour, reply ratio.
      // Fallback de chip mantido: tenta primário, se denied/failed tenta próximo.
      let success = false;
      let chipUsado: any = null;
      let lastError = "";
      let phoneInvalid = false;  // sinaliza exists:false → descartar (não cair no else genérico)
      let tentativas = 0;

      for (const chipTry of chipsParaTentar) {
        if ((enviadosCiclo[chipTry.id] || 0) >= 1) continue; // WS2: já mandou 1 neste ciclo
        tentativas++;
        const result = await sendWhatsAppText({
          supabase,
          evo: { url: evoUrl, apiKey: evoKey },
          chipId: chipTry.id,
          instanceName: chipTry.instance_name,
          toJid: phone,
          text: msgFinal,
          eventoOrigem: "cold_disparo",
          awaitDelay: true,
          timeoutMs: SEND_TIMEOUT_MS,
        });

        if (result.sent) {
          success = true;
          chipUsado = chipTry;
          bumpChip(chipTry.id, true);
          enviadosCiclo[chipTry.id] = (enviadosCiclo[chipTry.id] || 0) + 1; // WS2: 1/chip/ciclo
          if (tentativas > 1) {
            console.warn(
              `[disparo] ↻ Fallback OK pra ${lead.nome} via ${chipTry.nome} (após ${tentativas - 1} chip(s) falhar(em))`
            );
          }
          break;
        }

        // Não enviou. Pode ser denied (warm-up/rate/health) ou erro HTTP.
        lastError = result.reason || "unknown";
        const evoBody = typeof result.evolutionResponse === "string"
          ? result.evolutionResponse
          : JSON.stringify(result.evolutionResponse || "");

        // exists:false → phone não existe no WhatsApp. Descartar imediato e não tentar
        // próximos chips (todos vão retornar o mesmo erro pro mesmo número).
        // Incidentes 07/05 e 11/05: 60+ tentativas no mesmo número morto sem auto-cleanup.
        if (evoBody.includes('"exists":false')) {
          phoneInvalid = true;
          break;
        }

        const isRateOrWarmup =
          result.reason?.startsWith("rate_") ||
          result.reason?.startsWith("warmup_") ||
          result.reason?.startsWith("paused") ||
          result.reason === "health_critical" ||
          result.reason === "reply_rate_critical";
        // Anti-ban/rate-limit NÃO é "erro do chip" pra fins de marcar suspeito.
        // Só conta como erro real do chip: erros HTTP do Evolution não relacionados
        // a phone invalid nem a pausa (network, timeout, server error).
        if (!isRateOrWarmup) {
          bumpChip(chipTry.id, false);
        }
        if (isRateOrWarmup) {
          console.log(
            `[disparo] ⏸ ${chipTry.nome} bloqueado (${result.reason}), tentando próximo chip`
          );
        } else {
          console.warn(
            `[disparo] ⚠️ ${chipTry.nome} falhou pra ${lead.nome}: ${lastError}`
          );
        }
        // tenta próximo chip
      }

      if (success && chipUsado) {
        // Agenda próximo touch se há cadência configurada
        const agoraIso = new Date().toISOString();
        const proximoTouchEm =
          passoSeguinte
            ? new Date(Date.now() + (passoSeguinte.dia_offset - (passoInicial?.dia_offset || 0)) * 86400_000).toISOString()
            : null;

        await supabase
          .from("campanha_leads")
          .update({
            status: "contatado",
            data_primeiro_contato: agoraIso,
            data_ultimo_contato: agoraIso,
            data_status: agoraIso,
            tentativas,
            canal_atual: "whatsapp",
            chip_usado_id: chipUsado.id,
            mensagem_enviada: msgFinal,
            variation_indices: indices,
            proximo_touch_em: proximoTouchEm,
            proximo_passo_id: passoSeguinte?.id || null,
            touches_executados: 1,
          })
          .eq("id", cl.id);

        // Registra o touch inicial em campanha_lead_touches
        if (passoInicial) {
          await supabase.from("campanha_lead_touches").insert({
            campanha_lead_id: cl.id,
            passo_id: passoInicial.id,
            ordem: passoInicial.ordem,
            canal: "whatsapp",
            chip_usado_id: chipUsado.id,
            executado_em: agoraIso,
            resultado: "enviado",
            conteudo_enviado: msgFinal,
          });
        }

        await supabase.from("lead_historico").insert({
          lead_id: cl.lead_id,
          tipo_evento: "campanha_disparo",
          descricao_resumida: `Disparo WhatsApp - campanha`,
          metadados: {
            campanha_id,
            chip_id: chipUsado.id,
            chip_nome: chipUsado.nome,
            tentativas,
            proximo_touch_em: proximoTouchEm,
          },
        });

        sent++;
        console.log(`[disparo] ✅ ${lead.nome} (${phone}) via ${chipUsado.nome}${proximoTouchEm ? ` (T${passoSeguinte?.ordem} em ${new Date(proximoTouchEm).toISOString().slice(0,10)})` : ""}`);
      } else if (phoneInvalid) {
        failed++;
        await supabase
          .from("campanha_leads")
          .update({
            status: "descartado",
            erro_envio: "phone_whatsapp_inexistente",
            tentativas,
          })
          .eq("id", cl.id);
        console.warn(`[disparo] 🚫 ${lead.nome} (${phone}) descartado: phone não existe no WhatsApp`);
      } else {
        failed++;
        await supabase
          .from("campanha_leads")
          .update({
            erro_envio: `Todos ${tentativas} chip(s) falharam. Último: ${lastError.slice(0, 400)}`,
            tentativas,
          })
          .eq("id", cl.id);
        console.error(
          `[disparo] ❌ ${lead.nome}: todos ${tentativas} chip(s) falharam. Último: ${lastError}`
        );
      }

      // ── Delay entre msgs ──
      if (i < leadsFrio.length - 1) {
        const delay = randomDelay(delayMinMs, delayMaxMs);
        await sleep(delay);
      }
    }

    // ── Atualizar contadores ──
    await supabase
      .from("campanhas")
      .update({
        disparos_enviados: (camp.disparos_enviados || 0) + sent,
        disparos_falhas: (camp.disparos_falhas || 0) + failed,
      })
      .eq("id", campanha_id);

    console.log(`[disparo] Lote: sent=${sent} failed=${failed}`);

    // Conceito de "suspeito" removido em 31/05/2026 a pedido do Raul.
    // Equipe gerencia status dos chips manualmente. Só logamos métricas.
    for (const [chipId, m] of Object.entries(chipMetrics)) {
      const total = m.sucessos + m.erros;
      const taxaErro = total > 0 ? m.erros / total : 0;
      console.log(
        `[disparo] chip ${chipId}: ok=${m.sucessos} err=${m.erros} (${Math.round(taxaErro * 100)}%)`,
      );
    }

    // ── Verificar restantes ──
    const { count: remaining } = await supabase
      .from("campanha_leads")
      .select("id", { count: "exact", head: true })
      .eq("campanha_id", campanha_id)
      .eq("status", "frio");

    if ((remaining || 0) > 0) {
      const { data: latestCamp } = await supabase
        .from("campanhas")
        .select("status")
        .eq("id", campanha_id)
        .single();

      if (latestCamp?.status === "ativa") {
        // WS2: espaçamento em MINUTOS entre ciclos (~15-20min) → cada chip faz ~1 cold/ciclo,
        // ~35/dia ao longo da janela 07-17h. Substitui a pausa de batch (5-10min) por ritmo anti-ban.
        const SPACING_MIN_MS = 15 * 60 * 1000;
        const SPACING_MAX_MS = 20 * 60 * 1000;
        const batchPause = randomDelay(SPACING_MIN_MS, SPACING_MAX_MS);
        const nextBatchAt = new Date(Date.now() + batchPause).toISOString();
        await supabase
          .from("campanhas")
          .update({ next_batch_at: nextBatchAt })
          .eq("id", campanha_id);
        console.log(`[disparo] Pausa até ${nextBatchAt} (${Math.round(batchPause / 1000)}s)`);
        await sleep(500);
        selfInvoke(supabase, campanha_id);
      } else {
        await supabase
          .from("campanhas")
          .update({ next_batch_at: null })
          .eq("id", campanha_id);
      }
    } else {
      await supabase
        .from("campanhas")
        .update({ next_batch_at: null })
        .eq("id", campanha_id);
      console.log("[disparo] Todos os leads processados nesta campanha");
    }

    return json({ ok: true, sent, failed, remaining: remaining || 0 });
  } catch (err: any) {
    console.error("[disparo] ERRO:", err.message);
    return new Response(
      JSON.stringify({ ok: false, error: err.message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});

// ── Helpers ──

function json(body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function processOfficialBatch(supabase: any, camp: any, supabaseUrl: string, serviceRole: string) {
  // Vários números por campanha (08/11): revezamento simples pelo cursor. O modelo é escolhido pelo
  // NOME e cada número usa a cópia aprovada na própria conta (template é por WABA, não por número).
  const pausados = new Set<string>((camp.official_senders_pausados || []).map(String));
  const todosNumeros: string[] = (camp.official_sender_ids?.length ? camp.official_sender_ids : [camp.official_sender_id])
    .filter(Boolean)
    .map(String);
  // Número que o monitor marcou como "Não usar" (conta travada, sem permissão, qualidade vermelha, desligado) sai da
  // rodada sozinho (26/11: o ANESTESIO - SMO mandou 355 primeiras mensagens pelo 93618-3761 travado, nenhuma chegou).
  // Sem nenhum número bom, a campanha pausa (abaixo). Volta sozinho quando o monitor tirar o "Não usar".
  const { data: senders } = await supabase.from("whatsapp_official_senders").select("id, chakra_phone_number_id").in("id", todosNumeros);
  const pnids = (senders ?? []).map((x: any) => x.chakra_phone_number_id).filter(Boolean);
  const { data: conexoes } = pnids.length
    ? await supabase.from("whatsapp_chakra_connections").select("phone_number_id, disponibilidade").in("phone_number_id", pnids)
    : { data: [] };
  const ruins = new Set((conexoes ?? []).filter((c: any) => c.disponibilidade === "indisponivel").map((c: any) => c.phone_number_id));
  const travados = new Set((senders ?? []).filter((x: any) => ruins.has(x.chakra_phone_number_id)).map((x: any) => String(x.id)));
  const numeros = todosNumeros.filter((id) => !pausados.has(id) && !travados.has(id));
  if (todosNumeros.length === 0 || (!camp.official_template_id && !camp.official_template_name)) {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: false, error: "official_campaign_not_configured" });
  }
  if (numeros.length === 0) {
    await supabase.from("campanhas").update({ status: "pausada", next_batch_at: null }).eq("id", camp.id);
    return json({ ok: false, error: "todos_os_numeros_da_campanha_bloqueados" });
  }
  const cursor = Number(camp.official_sender_cursor || 0);
  const senderId = numeros[cursor % numeros.length];
  let templateId = String(camp.official_template_id || "");
  if (camp.official_template_name) {
    const { data: copia } = await supabase.rpc("campanha_template_do_numero", {
      p_sender_id: senderId,
      p_template_name: camp.official_template_name,
    });
    if (copia) {
      templateId = String(copia);
    } else if (numeros.length === 1 && camp.official_template_id) {
      // Campanha antiga de um número só: o template salvo pode estar com plugin antigo no content_sid
      // (GO e ANESTESIO em 08/11) e mesmo assim enviar. Mantém o comportamento de antes.
      templateId = String(camp.official_template_id);
    } else {
      // Número sem a cópia aprovada do modelo: tira da rodada desta campanha e segue nos outros.
      await supabase.from("campanhas").update({
        official_senders_pausados: [...pausados, senderId],
        next_batch_at: new Date(Date.now() + 5_000).toISOString(),
      }).eq("id", camp.id);
      return json({ ok: false, error: "modelo_sem_copia_no_numero", sender_id: senderId });
    }
  }

  const bindings = camp.official_template_variables || {};
  if (
    Object.keys(bindings).length === 0 ||
    Object.values(bindings).some((value) => !String(value || "").trim())
  ) {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: false, error: "official_template_variables_not_configured" });
  }

  const [{ data: sender }, { data: template }] = await Promise.all([
    supabase
      .from("whatsapp_official_senders")
      .select("status, provider, chakra_phone_number_id")
      .eq("id", senderId)
      .maybeSingle(),
    supabase
      .from("whatsapp_official_templates")
      .select("approval_status")
      .eq("id", templateId)
      .maybeSingle(),
  ]);
  if (!sender || !["approved", "online", "active", "activated", "connected"].includes(String(sender.status).toLowerCase())) {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: false, error: "official_sender_not_active" });
  }
  if (camp.whatsapp_provider === "chakra") {
    const { data: connection, error: connectionError } = await supabase
      .from("whatsapp_chakra_connections")
      .select("provider_payload")
      .eq("phone_number_id", sender.chakra_phone_number_id || "")
      .maybeSingle();
    if (connectionError) throw connectionError;
    const payload = (connection?.provider_payload || {}) as Record<string, any>;
    const phone = (payload.phone || payload) as Record<string, any>;
    const entities = Array.isArray(phone.healthStatus?.entities)
      ? phone.healthStatus.entities as Array<Record<string, any>>
      : [];
    const blockedEntity = entities.find((entity) => String(entity.can_send_message || "").toUpperCase() === "BLOCKED");
    if (blockedEntity) {
      // O snapshot do Chakra pode permanecer BLOCKED mesmo quando a API de
      // coexistência aceita o template (validado por envio controlado). Não
      // abortamos a fila com base em snapshot: o endpoint real decide e grava
      // o erro efetivo. Isso evita transformar um alerta stale em paralisação.
      const providerError = Array.isArray(blockedEntity.errors) ? blockedEntity.errors[0] : null;
      console.warn("[disparo] Chakra health snapshot advisory", {
        campanha_id: camp.id,
        entity: blockedEntity.entity_type || null,
        provider_code: providerError?.error_code || null,
      });
    }
  }
  if (template?.approval_status !== "approved") {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: false, error: "official_template_not_approved" });
  }

  const brtAgora = new Date(Date.now() - 3 * 3600 * 1000);
  const hoje = new Date(Date.UTC(
    brtAgora.getUTCFullYear(),
    brtAgora.getUTCMonth(),
    brtAgora.getUTCDate(),
    3,
  ));
  const limiteDiario = scheduledDailyLimit(camp) || 250;
  // O teto da campanha é de novas conversas. Respostas da IA e mensagens
  // manuais dentro da janela de 24h não devem consumir esse limite. O campo
  // data_primeiro_contato só é preenchido no primeiro envio do lead.
  const enviadosHoje = await countFirstContactsForCampaign(
    supabase,
    camp.id,
    hoje,
  );
  if ((enviadosHoje || 0) >= limiteDiario) {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: true, msg: "Limite diario oficial atingido", enviados: enviadosHoje });
  }

  // Um contato por ciclo mantém o piloto observável e elimina rajadas acidentais.
  const { data: campaignLead, error: leadError } = await supabase
    .from("campanha_leads")
    .select("id, retry_count, next_retry_at, envio_status")
    .eq("campanha_id", camp.id)
    .eq("status", "frio")
    .in("envio_status", ["not_sent", "retry_wait"])
    // Falhas transitórias voltam à fila no horário definido pelo webhook;
    // falhas permanentes permanecem fora dela. O filtro permite também leads
    // novos (sem erro e sem next_retry_at).
    .or(`erro_envio.is.null,next_retry_at.lte.${new Date().toISOString()}`)
    // Onda antes da data (30/11): a estratégia de público da campanha ("fora do RS primeiro") põe a UF deixada para
    // depois na onda 2 (trigger trg_campanha_leads_onda). O id desempata: o lote entra com o mesmo created_at.
    .order("onda", { ascending: true })
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (leadError) throw leadError;
  if (!campaignLead) {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: true, msg: "Sem leads para disparar" });
  }

  // Claim atômico antes de chamar o provedor. Scheduler, self-invoke e
  // reexecuções podem chegar juntos; sem este lock por lead, duas execuções
  // conseguiam selecionar o mesmo lead ainda frio e mandar a mesma mensagem.
  const { data: claimed, error: claimError } = await supabase.rpc(
    "claim_whatsapp_campaign_send",
    { p_campanha_lead_id: campaignLead.id },
  );
  if (claimError) throw claimError;
  if (claimed !== true) {
    await supabase.from("campanhas").update({ next_batch_at: null }).eq("id", camp.id);
    return json({ ok: true, msg: "Lead já reservado por outro processo" });
  }

  // O client Functions pode não propagar o service role quando uma Edge
  // Function chama outra. Use fetch explícito para manter a fronteira interna
  // autenticada e evitar o falso erro "unauthorized" no disparo oficial.
  let data: any = null;
  let error: unknown = null;
  let responseStatus = 200;
  try {
    const response = await fetchWithTimeout(
      `${supabaseUrl}/functions/v1/whatsapp-oficial-send`,
      {
        method: "POST",
        headers: {
          apikey: serviceRole,
          Authorization: `Bearer ${serviceRole}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ campaign_lead_id: campaignLead.id, sender_id: senderId, template_id: templateId }),
      },
      SEND_TIMEOUT_MS,
    );
    responseStatus = response.status;
    data = await response.json().catch(() => null);
    if (!response.ok) error = new Error(`HTTP ${response.status}`);
  } catch (caught) {
    error = caught;
  }
  if (error || !data?.ok) {
    const throttle = classifyOfficialThrottle(responseStatus, data);
    if (throttle) {
      const { error: deferError } = await supabase.rpc(
        "defer_whatsapp_campaign_send",
        {
          p_campanha_lead_id: campaignLead.id,
          p_retry_after_ms: throttle.retryAfterMs,
        },
      );
      if (deferError) {
        console.error("[campaign] failed to defer throttled lead", deferError.message);
      }
      const nextBatchAt = new Date(Date.now() + throttle.retryAfterMs).toISOString();
      await supabase.from("campanhas")
        .update({ next_batch_at: nextBatchAt })
        .eq("id", camp.id);
      return json({
        ok: true,
        deferred: true,
        reason: throttle.reason,
        retry_after_ms: throttle.retryAfterMs,
        next_batch_at: nextBatchAt,
      });
    }

    const providerDetail = [data?.provider_code, data?.provider_message]
      .filter((value) => value != null && String(value).trim())
      .join(": ");
    const reason = [data?.error || await describeFunctionError(error), providerDetail]
      .filter(Boolean)
      .join(" — ") || "official_send_failed";
    const { error: reconcileError } = await supabase.rpc(
      "reconcile_whatsapp_delivery",
      {
        p_campanha_lead_id: campaignLead.id,
        p_status: "failed",
        p_error_code: extractProviderCode(reason),
        p_error_message: reason,
      },
    );
    if (reconcileError) {
      // Fallback somente se o RPC estiver indisponível: devolve o contador e
      // não deixa a falha ser apresentada como envio confirmado.
      const retryCount = Number(campaignLead.retry_count || 0) + 1;
      const retryAt = new Date(Date.now() + 60_000).toISOString();
      await Promise.all([
        supabase.from("campanha_leads").update({
          status: "frio",
          envio_status: retryCount < 3 ? "retry_wait" : "failed_permanent",
          retry_count: retryCount,
          next_retry_at: retryCount < 3 ? retryAt : null,
          ultimo_erro_mensagem: reason,
          erro_envio: reason,
          data_primeiro_contato: null,
          data_ultimo_contato: null,
          data_status: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq("id", campaignLead.id),
        supabase.from("campanhas").update({
          disparos_enviados: Math.max((camp.disparos_enviados || 0) - 1, 0),
          disparos_falhas: (camp.disparos_falhas || 0) + 1,
        }).eq("id", camp.id),
        ]);
    }
    // Erro do MODELO neste número (132001 = o modelo não existe na conta do número;
    // 132000/132012 = variáveis; 132015/132016 = modelo pausado/desativado) não é culpa
    // do médico. Antes, cada lead tentava 4 vezes e ia para "descartado": a campanha de
    // GO queimou 379 leads assim (05–11/11). Agora o lead volta intacto para a fila e o
    // número sai da rodada (ou a campanha pausa, se for o único número).
    const codigoProvedor = extractProviderCode(reason);
    if (["132001", "132000", "132012", "132015", "132016"].includes(String(codigoProvedor))) {
      await supabase.from("campanha_leads").update({
        status: "frio",
        envio_status: "not_sent",
        retry_count: Number(campaignLead.retry_count || 0),
        next_retry_at: null,
        data_status: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq("id", campaignLead.id);
      if (numeros.length > 1) {
        await supabase.from("campanhas").update({
          official_senders_pausados: [...pausados, senderId],
          next_batch_at: new Date(Date.now() + 5_000).toISOString(),
        }).eq("id", camp.id);
        return json({ ok: false, error: reason, action: "numero_retirado_modelo_invalido", sender_id: senderId });
      }
      await supabase.from("campanhas").update({ status: "pausada", next_batch_at: null }).eq("id", camp.id);
      return json({ ok: false, error: reason, action: "campanha_pausada_modelo_invalido" });
    }
    // 131042 é um bloqueio da WABA (elegibilidade/pagamento), não um erro
    // deste lead. Pausar a campanha evita que o scheduler consuma toda a lista
    // repetindo falhas enquanto a Meta ainda não liberou a conta.
    const wabaPaymentBlocked = extractProviderCode(reason) === "131042" ||
      /business eligibility payment issue/i.test(reason);
    if (wabaPaymentBlocked && numeros.length > 1) {
      // Campanha com vários números: só este sai da rodada; os outros continuam.
      await supabase.from("campanhas").update({
        official_senders_pausados: [...pausados, senderId],
        next_batch_at: new Date(Date.now() + 5_000).toISOString(),
      }).eq("id", camp.id);
      return json({ ok: false, error: reason, action: "numero_retirado_da_campanha", sender_id: senderId });
    }
    if (wabaPaymentBlocked) {
      // O mesmo remetente oficial pode estar associado a várias campanhas.
      // Pausar todas evita que o scheduler troque de campanha e continue
      // gerando falhas enquanto a WABA estiver bloqueada.
      const pauseQuery = supabase
        .from("campanhas")
        .update({ status: "pausada", next_batch_at: null })
        .eq("status", "ativa");
      if (senderId) {
        await pauseQuery.eq("official_sender_id", senderId);
      } else {
        await pauseQuery.eq("id", camp.id);
      }
      return json({ ok: false, error: reason, action: "campaigns_paused_waba_payment" });
    }
    await supabase.from("campanhas").update({ next_batch_at: new Date(Date.now() + 60_000).toISOString() }).eq("id", camp.id);
    return json({ ok: false, error: reason });
  }

  const interval = officialInterval(camp);
  const nextBatchAt = new Date(
    Date.now() + randomDelay(interval.min, interval.max),
  ).toISOString();
  await supabase.from("campanhas")
    .update({ next_batch_at: nextBatchAt, official_sender_cursor: cursor + 1 })
    .eq("id", camp.id);
  selfInvoke(supabase, camp.id);
  return json({
    ok: true,
    sent: 1,
    sender_id: senderId,
    channel: "official",
    next_batch_at: nextBatchAt,
    interval_min_seconds: Math.round(interval.min / 1000),
    interval_max_seconds: Math.round(interval.max / 1000),
  });
}

async function describeFunctionError(error: unknown): Promise<string> {
  if (!error) return "";
  const candidate = error as { message?: string; context?: unknown };
  const context = candidate.context;
  if (context instanceof Response) {
    try {
      const body = await context.clone().text();
      if (body.trim()) return `${candidate.message || "edge_function_error"}: ${body.slice(0, 500)}`;
    } catch {
      // Mantém a mensagem genérica quando a resposta não puder ser lida.
    }
  }
  return candidate.message || String(error);
}

async function countFirstContactsForCampaign(
  supabase: any,
  campanhaId: string,
  inicioDia: Date,
): Promise<number> {
  const { count, error } = await supabase
    .from("campanha_leads")
    .select("id", { count: "exact", head: true })
    .eq("campanha_id", campanhaId)
    .neq("status", "frio")
    .not("data_primeiro_contato", "is", null)
    .gte("data_primeiro_contato", inicioDia.toISOString());
  if (error) throw error;
  return count || 0;
}

function selfInvoke(supabase: any, campanha_id: string) {
  supabase.functions
    .invoke("campanha-disparo-processor", { body: { campanha_id } })
    .catch(console.error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function randomDelay(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function extractProviderCode(value: string): string | null {
  const match = String(value || "").match(/\b(\d{5,6})\b/);
  return match?.[1] || null;
}

// Próximo início de janela (hora `ini` BRT num dia da semana permitido), alinhado ao minuto 0.
// Varre as próximas 8 dias em passos de 1h. Usado pra reagendar quando fora da janela.
function proximaJanelaInicio(ini: number, dias: number[]): Date {
  for (let h = 1; h <= 8 * 24; h++) {
    const t = new Date(Date.now() + h * 3600 * 1000);
    const brt = new Date(t.getTime() - 3 * 3600 * 1000);
    const dow = brt.getUTCDay() === 0 ? 7 : brt.getUTCDay();
    if (brt.getUTCHours() === ini && dias.includes(dow)) {
      t.setUTCMinutes(0, 0, 0);
      return t;
    }
  }
  return new Date(Date.now() + 3600 * 1000); // fallback defensivo
}

async function fetchWithTimeout(
  url: string,
  opts: RequestInit,
  timeout: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeBrazilianPhone(raw: string): string | null {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("55") && digits.length > 11) digits = digits.slice(2);
  if (digits.length < 10 || digits.length > 11) return null;
  if (digits.length === 10) {
    const d = parseInt(digits[2], 10);
    if (d >= 6) digits = digits.slice(0, 2) + "9" + digits.slice(2);
  }
  return "55" + digits;
}

function resolveSpintax(text: string): { text: string; indices: number[] } {
  const indices: number[] = [];
  const placeholders: string[] = [];
  let result = text.replace(/\{\{([^}]+)\}\}/g, (_, name) => {
    const idx = placeholders.length;
    placeholders.push(`{{${name}}}`);
    return `\x00VAR${idx}\x00`;
  });

  result = result.replace(/\[OPCIONAL\]\s*([^\n]*)/gi, () => {
    const pick = Math.random() > 0.5 ? 0 : 1;
    indices.push(pick);
    return pick === 0 ? "" : "";
  });

  const MAX_ITER = 50;
  let i = 0;
  while (result.includes("{") && i < MAX_ITER) {
    result = result.replace(/\{([^{}]+)\}/g, (_, group) => {
      const options = group.split("|");
      const pick = Math.floor(Math.random() * options.length);
      indices.push(pick);
      return options[pick].trim();
    });
    i++;
  }

  result = result.replace(
    /\x00VAR(\d+)\x00/g,
    (_, idx) => placeholders[parseInt(idx)]
  );
  return {
    text: result.replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ").trim(),
    indices,
  };
}

function applyTemplate(
  template: string,
  vars: Record<string, string>
): string {
  return template.replace(
    /\{\{(\w+)\}\}/g,
    (match, key) => vars[key] ?? match
  );
}

// Remove prefixos "Dr.", "Dra.", "Dr(a)." do início pra evitar duplicação
// com templates tipo "Boa tarde, Dr(a). {{nome}}". Não toca se o nome
// não começa com prefixo.
function stripDoctorPrefix(raw: string | null | undefined): string {
  if (!raw) return "";
  return String(raw)
    .replace(/^\s*(dr\.?\s*\(a\)\.?|dra?\.?)\s+/i, "")
    .trim();
}

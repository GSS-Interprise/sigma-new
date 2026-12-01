// Sugestão de resposta automática para o Painel de conversas (01/12/2026, Ramone: "não tem mensagem sugerida da IA, tem
// que ter"). Cron de 5 min. Pega até 4 conversas de prospecção esperando a equipe (conversas_sugestao_candidatas) e pede a
// mesma sugestão do botão de Conversas (conversa-sugerir-resposta, modo automático: Claude da GSS, Gemini de reserva).
// Nada é enviado: o cartão mostra o texto e a pessoa abre a conversa para revisar e mandar.
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const POR_RODADA = 4; // cada uma leva até ~25 s (o Claude espera 25 s antes do Gemini)
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  // a chave do vault do cron é a service_role do projeto
  const svc = createClient(url, chave);
  if (jwt !== chave) {
    const { error } = await createClient(url, jwt, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
    if (error) return json({ ok: false, error: "só a rotina chama esta função" }, 401);
  }
  const body = await req.json().catch(() => ({}));
  const { data: cand, error } = await svc.rpc("conversas_sugestao_candidatas", { p_limite: POR_RODADA });
  if (error) return json({ ok: false, error: error.message }, 500);
  if (body.dry_run) return json({ ok: true, dry_run: true, candidatas: cand });
  const feitas: any[] = [];
  for (const c of (cand ?? []) as any[]) {
    const r = await fetch(`${url}/functions/v1/conversa-sugerir-resposta`, {
      method: "POST", headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_id: c.conversation_id, automatico: true }),
    }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
    feitas.push({ conversa: c.conversation_id, motor: r.motor ?? null, ok: !!r.texto, erro: r.error ?? (r.pulado ? "janela fechada" : null) });
  }
  // Modo rascunho da IA da campanha: o que ninguém aprovou dentro da espera da campanha sai como está, pela IA.
  const { data: vencidos } = await svc.rpc("campanha_rascunhos_vencidos", { p_limite: 10 });
  const rascunhos: any[] = [];
  for (const v of (vencidos ?? []) as any[]) {
    const r = await fetch(`${url}/functions/v1/whatsapp-oficial-send`, {
      method: "POST", headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_id: v.conversation_id, body: v.texto }),
    }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
    if (r?.ok) {
      await svc.from("conversa_sugestoes").update({ sent_at: new Date().toISOString(), texto_enviado: v.texto, enviado_sem_edicao: true })
        .eq("id", v.sugestao_id).is("sent_at", null);
    }
    rascunhos.push({ sugestao: v.sugestao_id, ok: !!r?.ok, erro: r?.ok ? null : r?.error ?? null });
  }
  return json({ ok: true, feitas, rascunhos });
});

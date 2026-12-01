// Análise de edital automática (01/12/2026, pedido do Raul e da Ramone: a equipe perdia edital por prazo e por não ver que
// era presencial). Cron de 15 min (migration 20261201130000). Pega até 2 cards ativos do quadro de produção que têm PDF,
// ainda não têm análise e cuja disputa não passou, e pede a mesma análise do botão "Analisar edital"
// (licitacao-analise-edital, com automatica = true). A análise preenche o card e põe a revisão do Claude na fila.
// POST {} com a chave de serviço. { dry_run: true } só lista os escolhidos.
// deno-lint-ignore-file no-explicit-any
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const POR_RODADA = 2;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  if ((req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "") !== chave) {
    // só o cron (chave de serviço); a chave do vault é a mesma service_role do projeto
    const svcTeste = createClient(url, (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""), { auth: { persistSession: false } });
    const { error } = await svcTeste.from("integracao_segredos").select("nome").limit(1);
    if (error) return json({ ok: false, error: "só a rotina chama esta função" }, 401);
  }
  const svc = createClient(url, chave);
  const body = await req.json().catch(() => ({}));
  const agora = new Date().toISOString();

  // candidatos: ativos, sem análise automática registrada, disputa futura ou sem data, criados nos últimos 15 dias
  const { data: cards, error } = await svc.from("licitacoes")
    .select("id, titulo, data_disputa, created_at")
    .eq("board", "effecti").is("arquivado_em", null).is("analise_em", null)
    .gte("created_at", new Date(Date.now() - 15 * 86_400_000).toISOString())
    .or(`data_disputa.is.null,data_disputa.gte.${agora}`)
    .not("status", "in", "(descarte_edital,nao_ganhamos,suspenso_revogado,fracassado,reprovados)")
    .order("data_disputa", { ascending: true, nullsFirst: false }).order("id").limit(40);
  if (error) return json({ ok: false, error: error.message }, 500);
  const ids = (cards ?? []).map((c: any) => c.id);
  if (!ids.length) return json({ ok: true, analisados: [] });

  // já tem análise (pronta, processando ou que falhou há menos de 6 h) = não repete
  const { data: ja } = await svc.from("licitacao_analises").select("licitacao_id, status, criado_em").in("licitacao_id", ids);
  const pula = new Set((ja ?? []).filter((a: any) => a.status !== "erro" || Date.now() - new Date(a.criado_em).getTime() < 6 * 3_600_000).map((a: any) => a.licitacao_id));
  // precisa de PDF anexado
  const { data: anexos } = await svc.from("licitacoes_anexos").select("licitacao_id, arquivo_nome").in("licitacao_id", ids);
  const temPdf = new Set((anexos ?? []).filter((a: any) => !/\.(png|jpe?g|gif|webp|zip|rar|7z|docx?|xlsx?|csv|txt|html?)$/i.test(a.arquivo_nome || "")).map((a: any) => a.licitacao_id));
  const escolhidos = (cards ?? []).filter((c: any) => !pula.has(c.id) && temPdf.has(c.id)).slice(0, POR_RODADA);
  if (body.dry_run) return json({ ok: true, dry_run: true, candidatos: ids.length, escolhidos });

  const res: any[] = [];
  for (const c of escolhidos) {
    const r = await fetch(`${url}/functions/v1/licitacao-analise-edital`, {
      method: "POST", headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({ licitacao_id: c.id, automatica: true }),
    }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
    res.push({ id: c.id, titulo: c.titulo, ...r });
  }
  return json({ ok: true, analisados: res });
});

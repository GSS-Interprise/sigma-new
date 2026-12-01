// Vínculos do médico no CNES (onde trabalha, CBO, carga horária) pela API pública do CNES.
// Chamado pelo botão "Buscar no CNES" da ficha. Grava em medico_cnes.
//   { lead_id }        → busca pelo nome do lead; homônimos são filtrados pela UF do CRM
//   { lead_id, cns }   → a pessoa escolheu entre homônimos: busca direto pelo CNS
// A VPS da GSS não alcança cnes.datasus.gov.br (timeout); daqui (Supabase) responde normal.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const CNES = "https://cnes.datasus.gov.br/services/";
const MAX_CANDIDATOS = 6;

type Candidato = { id: string; nome: string; cns: string };
type Detalhe = { nome: string; cns: string; cmptAtual?: string; vinculos?: any[] };

async function cnes(caminho: string) {
  const r = await fetch(CNES + caminho, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://cnes.datasus.gov.br/", Accept: "application/json" },
    signal: AbortSignal.timeout(25_000),
  });
  // 404 = o CNES não achou ninguém com aquele nome/CNS: é "não encontrado", não erro (a rotina voltava todo dia).
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`cnes_${r.status}`);
  const texto = await r.text();
  return texto ? JSON.parse(texto) : null;
}

// Só o que a ficha mostra; o CNES devolve ~25 campos por vínculo.
const vinculo = (v: any) => ({
  estabelecimento: v.noFant, cnes: v.cnes, municipio: v.noMun, uf: v.estado, cbo: v.dsCbo,
  sus: v.tpSusNaoSus === "S", vinculacao: v.vinculacao, ch_amb: v.chAmb ?? 0, ch_hosp: v.chHosp ?? 0, ch_outros: v.chOutros ?? 0,
  natureza: v.dsNatJur,
});

// Consulta um médico e grava. porUsuario = quem clicou na ficha; null na rotina.
async function consultar(svc: any, leadId: string, cnsEscolhido: string, porUsuario: string | null) {
  const { data: lead } = await svc.from("leads").select("nome, crm, uf").eq("id", leadId).maybeSingle();
  if (!lead?.nome) return { ok: false, status: 404, error: "lead_nao_encontrado" };
  const uf = String(String(lead.crm || "").split("/")[1] || lead.uf || "").toUpperCase();

  const gravar = async (linha: Record<string, unknown>) => {
    const { error } = await svc.from("medico_cnes").upsert({
      lead_id: leadId, cns: null, nome_cnes: null, competencia: null, vinculos: [], candidatos: [], erro: null,
      ...linha, consultado_em: new Date().toISOString(), consultado_por: porUsuario,
    });
    if (error) throw error;
  };

  try {
    const lista: Candidato[] = cnsEscolhido
      ? (await cnes(`profissionais?cns=${cnsEscolhido}`)) || []
      : (await cnes(`profissionais?nome=${encodeURIComponent(String(lead.nome).trim().toUpperCase())}`)) || [];

    if (lista.length === 0) {
      await gravar({ status: "nao_encontrado" });
      return { ok: true, status: "nao_encontrado" };
    }

    const detalhes: Detalhe[] = [];
    for (const c of lista.slice(0, MAX_CANDIDATOS)) detalhes.push({ ...(await cnes(`profissionais/${c.id}`)), cns: c.cns });

    // Homônimo: fica quem tem vínculo na UF do CRM. Sobrou um só (ou só existia um), é ele.
    const naUf = uf ? detalhes.filter((d) => (d.vinculos || []).some((v) => v.estado === uf)) : [];
    const escolhido = detalhes.length === 1 ? detalhes[0] : naUf.length === 1 ? naUf[0] : null;

    if (escolhido) {
      const vinculos = (escolhido.vinculos || []).map(vinculo);
      const competencia = String(escolhido.cmptAtual || "").replace(/^[-\s]*Competência\s*/i, "") || null;
      await gravar({ status: "ok", cns: escolhido.cns, nome_cnes: escolhido.nome, competencia, vinculos });
      // Foto do mês (rotina de 01/12/2026): com ela o Sigma guarda onde o médico já trabalhou, não só onde está hoje.
      if (competencia) {
        await svc.from("medico_cnes_historico").upsert({ lead_id: leadId, competencia, vinculos, gravado_em: new Date().toISOString() });
      }
      return { ok: true, status: "ok", vinculos: vinculos.length };
    }

    const candidatos = (naUf.length > 1 ? naUf : detalhes).map((d) => ({
      cns: d.cns, nome: d.nome,
      locais: [...new Set((d.vinculos || []).map((v) => `${v.noMun}-${v.estado}`))].slice(0, 3),
    }));
    await gravar({ status: "ambiguo", candidatos });
    return { ok: true, status: "ambiguo", candidatos: candidatos.length };
  } catch (e) {
    const erro = e instanceof Error ? e.message : String(e);
    await gravar({ status: "erro", erro }).catch(() => {});
    return { ok: false, status: 502, error: erro };
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  const chave = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const svc = createClient(url, chave);
  const auth = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const body = await req.json().catch(() => ({}));

  // Rotina (cron medico-cnes-rotina, de hora em hora, 01/12/2026): CNES de todo o corpo clínico, um mês de validade.
  // Quem já tem CNS é consultado direto por ele; o resto, pelo nome, como no botão da ficha.
  if (body.rotina) {
    if (auth !== chave) {
      const { error } = await createClient(url, auth, { auth: { persistSession: false } }).from("integracao_segredos").select("nome").limit(1);
      if (error) return json({ ok: false, error: "so_a_rotina" }, 401);
    }
    const { data: fila, error } = await svc.rpc("medicos_cnes_para_atualizar", { p_limite: 10 });
    if (error) return json({ ok: false, error: error.message }, 500);
    const feitos: unknown[] = [];
    for (const f of (fila || []) as { lead_id: string; cns: string | null }[]) {
      feitos.push({ lead: f.lead_id, ...(await consultar(svc, f.lead_id, String(f.cns || "").replace(/\D/g, ""), null)) });
    }
    return json({ ok: true, feitos });
  }

  const { data: { user } } = auth ? await createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!).auth.getUser(auth) : { data: { user: null } };
  if (!user) return json({ ok: false, error: "sem_permissao" }, 401);
  const leadId = String(body.lead_id || "");
  const cnsEscolhido = String(body.cns || "").replace(/\D/g, "");
  if (!leadId) return json({ ok: false, error: "lead_id" }, 400);
  const r = await consultar(svc, leadId, cnsEscolhido, user.id);
  return json(r, r.ok ? 200 : (r as { status: number }).status);
});

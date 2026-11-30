-- BI Raio-X: o alcance por semana conta a Zenvia por telefone, como o funil (30/11/2026). Agora o gráfico semanal
-- aparece na primeira tela, ao lado do funil, e os dois números precisam bater.
CREATE OR REPLACE FUNCTION public.bi_raiox_esforco(p_especialidade_ids uuid[], p_ufs text[] DEFAULT NULL::text[], p_desde date DEFAULT NULL::date, p_campanha_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v jsonb;
begin
  if auth.uid() is null and coalesce(auth.role(), '') <> 'service_role' then raise exception 'authentication_required'; end if;
  with escopo as (select lead_id from _raiox_leads(p_especialidade_ids, p_ufs)),
  contatos as (select * from _raiox_contatos_c(p_especialidade_ids, p_ufs, p_desde, p_campanha_ids)),
  sem as (
    -- Semana em Brasília: date_trunc em timestamptz usaria UTC e jogaria domingo à noite na semana seguinte.
    select date_trunc('week', ts at time zone 'America/Sao_Paulo')::date as semana, canal, n
      from (
        select min(c.primeiro_em) as ts, 'whatsapp_medicos'::text as canal, 1 as n
          from contatos c
         where c.entregue
           and not (md5('zenvia')::uuid = any(coalesce(p_campanha_ids, '{}')) and c.campanha_id = md5('zenvia')::uuid)
         group by c.lead_id
        union all
        -- Zenvia escolhida no filtro (30/11): conta por telefone, como o bi_raiox_funil (27/11); senão o gráfico
        -- semanal mostrava 1.017 e o funil 1.395 na mesma tela (GO).
        select min(d.primeiro_em), 'whatsapp_medicos', 1
          from zenvia_disparos d
         where md5('zenvia')::uuid = any(coalesce(p_campanha_ids, '{}')) and d.saiu
           and d.especialidade_id = any(p_especialidade_ids) and d.primeiro_em >= coalesce(p_desde, '2000-01-01'::date)
         group by d.telefone
        having bool_or(d.entregue)
        union all
        select m.sent_at, 'whatsapp_mensagens', 1
          from sigzap_messages m
          join (select distinct conversation_id from contatos where conversation_id is not null) cv
            on cv.conversation_id = m.conversation_id
         where m.from_me and m.sent_at >= coalesce(p_desde, '2000-01-01'::date)
        union all
        select min(ee.entregue_em), 'email', 1
          from email_envios ee join escopo e on e.lead_id = ee.lead_id
         where ee.entregue_em is not null and ee.entregue_em >= coalesce(p_desde, '2000-01-01'::date) and cardinality(coalesce(p_campanha_ids, '{}')) = 0
         group by ee.lead_id
        union all
        select t.executado_em, t.canal, 1
          from campanha_lead_touches t
          join campanha_leads cl on cl.id = t.campanha_lead_id
          join escopo e on e.lead_id = cl.lead_id
         where t.canal in ('linkedin', 'instagram')
           and t.executado_em is not null and t.executado_em >= coalesce(p_desde, '2000-01-01'::date)
           and coalesce(t.resultado, '') <> 'pulado' and coalesce(t.resultado, '') !~* '^(erro|falh)'
      ) x
     where ts is not null
  ),
  por_semana as (
    select semana,
           count(*) filter (where canal = 'whatsapp_medicos')   as whatsapp_medicos,
           count(*) filter (where canal = 'whatsapp_mensagens') as whatsapp_mensagens,
           count(*) filter (where canal = 'email')              as email,
           count(*) filter (where canal = 'linkedin')           as linkedin,
           count(*) filter (where canal = 'instagram')          as instagram
      from sem group by semana
  )
  select jsonb_build_object(
    'semanas', coalesce((select jsonb_agg(to_jsonb(p) order by p.semana) from por_semana p), '[]'::jsonb),
    'totais', jsonb_build_object(
      'whatsapp_medicos',   (select coalesce(sum(whatsapp_medicos), 0) from por_semana),
      'whatsapp_mensagens', (select coalesce(sum(whatsapp_mensagens), 0) from por_semana),
      'email',              (select coalesce(sum(email), 0) from por_semana),
      'linkedin',           (select coalesce(sum(linkedin), 0) from por_semana),
      'instagram',          (select coalesce(sum(instagram), 0) from por_semana)),
    'desde', (select min(semana) from por_semana)
  ) into v;
  return v;
end;
$function$;
revoke all on function public.bi_raiox_esforco(uuid[], text[], date, uuid[]) from public, anon;
grant execute on function public.bi_raiox_esforco(uuid[], text[], date, uuid[]) to authenticated, service_role;

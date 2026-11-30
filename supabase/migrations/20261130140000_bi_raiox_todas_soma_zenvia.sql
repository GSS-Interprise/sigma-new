-- BI Raio-X, "Todas as campanhas" = Sigma + Zenvia (30/11/2026, Raul: "se eu quiser somar os disparos da Zenvia com
-- os do Sigma, como faço?"). O alcance e as respostas já somavam as duas; os interessados da Zenvia ficavam de fora
-- (Anestesiologia: 317 em Todas, 37 só na Zenvia). Única mudança: o CTE interesse ganha os interessados da Zenvia
-- quando ela entra junto com o Sigma.
CREATE OR REPLACE FUNCTION public.bi_raiox_funil(p_especialidade_ids uuid[], p_ufs text[] DEFAULT NULL::text[], p_desde date DEFAULT NULL::date, p_campanha_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v jsonb;
begin
  if auth.uid() is null and coalesce(auth.role(), '') <> 'service_role' then raise exception 'authentication_required'; end if;

  with escopo as materialized (select lead_id from _raiox_leads(p_especialidade_ids, p_ufs)),
  mercado as (
    select sg_uf, medicos from bi_mercado_cfm where especialidade_id = any(p_especialidade_ids)
  ),
  contatos as materialized (select * from _raiox_contatos_c(p_especialidade_ids, p_ufs, p_desde, p_campanha_ids)),
  -- Zenvia escolhida no filtro (27/11, Maikon viu 1.017 no BI e 1.603 na campanha): conta como a campanha, por
  -- telefone, todos os que a campanha da especialidade alcançou, inclusive número fora do Sigma ou lead sem a
  -- especialidade cadastrada. A campanha é nacional: aqui o filtro de UF não se aplica. Sem a Zenvia no filtro, a
  -- conta segue por lead, como antes.
  zen as (
    select d.telefone, bool_or(d.entregue) as entregue, bool_or(d.respondeu) as respondeu, min(d.primeiro_em) as primeiro_em
      from zenvia_disparos d
     where md5('zenvia')::uuid = any(coalesce(p_campanha_ids, '{}')) and d.saiu
       and d.especialidade_id = any(p_especialidade_ids) and d.primeiro_em >= coalesce(p_desde, '2000-01-01'::date)
     group by 1
  ),
  por_medico as (
    select lead_id, bool_or(entregue) as entregue, bool_or(respondeu) as respondeu, min(primeiro_em) as primeiro_em
      from contatos
     where not (md5('zenvia')::uuid = any(coalesce(p_campanha_ids, '{}')) and campanha_id = md5('zenvia')::uuid)
     group by 1
  ),
  email as (
    select distinct ee.lead_id
      from email_envios ee
      join escopo e on e.lead_id = ee.lead_id
     where ee.entregue_em is not null and ee.entregue_em >= coalesce(p_desde, '2000-01-01'::date) and cardinality(coalesce(p_campanha_ids, '{}')) = 0
  ),
  interesse as (
    select lead_id, bool_or(convertido) as convertido, bool_or(interessado) as interessado from (
      select cl.lead_id,
             cl.status::text = 'convertido' as convertido,
             (cl.status::text in ('quente', 'convertido') or cc.resultado = 'interessado') as interessado
        from campanha_leads cl
        join (select distinct lead_id from contatos) c on c.lead_id = cl.lead_id
        left join conversa_classificacao cc on cc.campanha_lead_id = cl.id
       where cardinality(coalesce(p_campanha_ids, '{}')) = 0 or cl.campanha_id = any(p_campanha_ids)
      union all
      -- Zenvia somada ao Sigma (30/11, "Todas as campanhas"): o interessado da Zenvia não tem campanha_lead; vem da
      -- classificação por telefone do lead. Com a Zenvia como filtro, quem conta é o CTE zen.
      select c.lead_id, false, true
        from contatos c
        join conversa_classificacao cc on cc.lead_id = c.lead_id and cc.zenvia_telefone is not null and cc.resultado = 'interessado'
       where c.campanha_id = md5('zenvia')::uuid and not (md5('zenvia')::uuid = any(coalesce(p_campanha_ids, '{}')))
    ) x
     group by 1
  )
  select jsonb_build_object(
    'mercado_brasil', (select coalesce(sum(medicos), 0) from mercado),
    'mercado_regiao', case when cardinality(coalesce(p_ufs, '{}')) = 0 then null
                           else (select coalesce(sum(medicos), 0) from mercado where sg_uf = any(p_ufs)) end,
    'base_crm', (select count(*) from escopo),
    'alcancados', (select count(*) from (select lead_id from por_medico where entregue union select lead_id from email) u)
                  + (select count(*) from zen where entregue),
    'alcancados_whatsapp', (select count(*) from por_medico where entregue) + (select count(*) from zen where entregue),
    'alcancados_email', (select count(*) from email),
    'responderam', (select count(*) from por_medico where respondeu) + (select count(*) from zen where respondeu),
    'interessados', (select count(*) from interesse where interessado)
                    + (select count(*) from zen z join conversa_classificacao cc on cc.zenvia_telefone = z.telefone where cc.resultado = 'interessado'),
    'contratados', (select count(*) from interesse where convertido),
    'campanhas', (select count(distinct campanha_id) from contatos),
    'desde', (select min(x) from (select min(primeiro_em) x from por_medico union all select min(primeiro_em) from zen) m),
    'classificadas', (select count(*) from conversa_classificacao cc join contatos c on (c.campanha_lead_id = cc.campanha_lead_id or (c.campanha_lead_id is null and cc.zenvia_telefone is not null and cc.lead_id = c.lead_id))
                       where not (md5('zenvia')::uuid = any(coalesce(p_campanha_ids, '{}')) and c.campanha_id = md5('zenvia')::uuid))
                     + (select count(*) from zen z join conversa_classificacao cc on cc.zenvia_telefone = z.telefone),
    'cfm_atualizado_em', (select max(importado_em) from cfm_medicos_staging)
  ) into v;
  return v;
end;
$function$;
revoke all on function public.bi_raiox_funil(uuid[], text[], date, uuid[]) from public, anon;
grant execute on function public.bi_raiox_funil(uuid[], text[], date, uuid[]) to authenticated, service_role;

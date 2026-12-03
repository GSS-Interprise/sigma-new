-- Protocolo do agente do Sigma: resultado das campanhas de prospecção num período (pedido do Heron, P2 da Ramone).
-- "Quantos responderam e converteram nesta semana", por campanha. Mesmas regras do Resumo da campanha
-- (campanha_painel_dono), só que contadas pela data em que cada coisa aconteceu, em hora de Brasília:
--   - enviados / falharam: médico conta no dia do PRIMEIRO envio da campanha para ele (min(sent_at)); falhou = todas
--     as tentativas falharam (bool_and, sobre TODAS as mensagens, mesmo as depois do período: quem falhou e recebeu
--     no reenvio conta como enviado, como no painel). Igual a agente_campanhas_disparos_dia, só que num intervalo;
--   - responderam: a primeira mensagem do médico, na conversa do primeiro envio e depois dele, caiu no período;
--   - convertidos: status "convertido" hoje, com a data da conversão no período. A data vem do histórico de etapas
--     (campanha_lead_stage_history, etapa_nova = 'convertido'), que só existe desde 06/08/2026 e não pega toda
--     conversão; sem histórico, cai em campanha_leads.data_status, que pode ser a data de uma mudança anterior.
--     Por isso o domínio avisa que "convertidos no período" é aproximado.
-- Só a edge (service_role) chama.

create or replace function public.agente_campanhas_periodo(p_de date, p_ate date, p_campanha uuid default null)
returns table (campanha_id uuid, campanha text, status text, tipo_envio text,
               enviados bigint, falharam bigint, responderam bigint, convertidos bigint)
language sql
stable
security definer
set search_path = public
as $$
  with jan as (
    select (p_de::timestamp at time zone 'America/Sao_Paulo') as ini,
           ((p_ate + 1)::timestamp at time zone 'America/Sao_Paulo') as fim
  ),
  por_lead as (
    select m.campanha_lead_id, min(m.sent_at) as primeiro_em,
           (array_agg(m.conversation_id order by m.sent_at))[1] as conversation_id,
           bool_and(m.message_status = 'failed') as so_falhou
      from sigzap_messages m
      join campanha_leads cl on cl.id = m.campanha_lead_id
      join campanhas ca on ca.id = cl.campanha_id and ca.tipo_campanha = 'prospeccao'
                       and (p_campanha is null or ca.id = p_campanha)
     where m.from_me
     group by m.campanha_lead_id
  ),
  resp as (
    select p.*,
           (select min(r.sent_at) from sigzap_messages r
             where r.conversation_id = p.conversation_id and not r.from_me and r.sent_at > p.primeiro_em) as respondeu_em
      from por_lead p
  ),
  conv as (
    select cl.id, cl.campanha_id,
           coalesce((select min(h.created_at) from campanha_lead_stage_history h
                      where h.campanha_lead_id = cl.id and h.etapa_nova = 'convertido'), cl.data_status) as convertido_em
      from campanha_leads cl
     where cl.status = 'convertido' and (p_campanha is null or cl.campanha_id = p_campanha)
  ),
  contas as (
    select cl.campanha_id,
           count(*) filter (where not r.so_falhou and r.primeiro_em >= jan.ini and r.primeiro_em < jan.fim) as enviados,
           count(*) filter (where r.so_falhou and r.primeiro_em >= jan.ini and r.primeiro_em < jan.fim) as falharam,
           count(*) filter (where r.respondeu_em >= jan.ini and r.respondeu_em < jan.fim) as responderam,
           0::bigint as convertidos
      from resp r
      join campanha_leads cl on cl.id = r.campanha_lead_id
      cross join jan
     group by cl.campanha_id
    union all
    select c.campanha_id, 0, 0, 0, count(*)
      from conv c cross join jan
     where c.convertido_em >= jan.ini and c.convertido_em < jan.fim
     group by c.campanha_id
  )
  select ca.id, ca.nome, ca.status::text, ca.tipo_envio,
         sum(x.enviados)::bigint, sum(x.falharam)::bigint, sum(x.responderam)::bigint, sum(x.convertidos)::bigint
    from contas x
    join campanhas ca on ca.id = x.campanha_id and ca.tipo_campanha = 'prospeccao'
   group by ca.id, ca.nome, ca.status, ca.tipo_envio
  having sum(x.enviados) + sum(x.falharam) + sum(x.responderam) + sum(x.convertidos) > 0
   order by 5 desc, 7 desc, 2, 1;
$$;
revoke all on function public.agente_campanhas_periodo(date, date, uuid) from public, anon, authenticated;
grant execute on function public.agente_campanhas_periodo(date, date, uuid) to service_role;

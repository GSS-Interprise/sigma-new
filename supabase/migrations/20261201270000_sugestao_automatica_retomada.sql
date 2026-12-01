-- Reunião de 01/12/2026 (Heron): "tem como já sugerir a resposta automaticamente sem eu precisar clicar?".
-- A sugestão automática (cron conversas-sugestoes-auto) só cobria quem escreveu nas últimas 24 h. Agora:
-- 1) quem passou de 24 h também entra (14 dias), MAS só quando o número tem o modelo de retomada (gss_retomada_*)
--    aprovado na Meta: aí a resposta livre da IA vai dentro do modelo. Liga sozinho quando a Meta aprovar.
-- 2) a fila pula quem já foi respondido por outro número da GSS e quem já é do corpo clínico (painel por telefone).
-- 3) o cron conversa_modelos passa a responder também ao cron (service_role), e o painel mostra a sugestão em modelo.

create or replace function public.conversa_modelos(p_conversation_id uuid)
returns table (template_id uuid, friendly_name text, body text, variables jsonb, category text)
language sql
stable
security definer
set search_path = public
as $$
  select t.id, t.friendly_name, t.body, t.variables, coalesce(t.category, t.twilio_payload ->> 'category')
  from sigzap_conversations sc
  join sigzap_instances i on i.id = sc.instance_id and i.provider = 'chakra'
  join whatsapp_official_senders s on s.provider = 'chakra' and s.sender_sid = i.external_ref
  join whatsapp_official_templates t
    on t.provider = 'chakra'
   and t.approval_status = 'approved'
   and t.content_sid like 'chakra:' || s.chakra_plugin_id || ':%'
   and t.body !~ '�|Ã'
   and t.friendly_name !~ '^gss_teste'
  where sc.id = p_conversation_id
    and (auth.uid() is not null or coalesce(auth.role(), '') = 'service_role')
  order by coalesce(t.category, t.twilio_payload ->> 'category') = 'MARKETING' desc, t.friendly_name;
$$;
revoke all on function public.conversa_modelos(uuid) from public, anon;
grant execute on function public.conversa_modelos(uuid) to authenticated, service_role;

create or replace function public.conversas_sugestao_candidatas(p_limite integer default 5)
returns table (conversation_id uuid, desde timestamptz)
language sql stable security definer set search_path = public as $$
  with base as (
    select c.id, c.lead_id,
           regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g') fone,
           (select max(m.sent_at) from sigzap_messages m where m.conversation_id = c.id and m.from_me) ultima_nossa
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
      join whatsapp_chakra_connections cx
        on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g') and cx.uso = 'prospeccao'
      left join sigzap_contacts ct on ct.id = c.contact_id
     where not coalesce(c.not_the_doctor, false)
       and (
         (c.last_message_at > now() - interval '3 days' and coalesce(c.service_window_expires_at, now()) > now() + interval '10 minutes')
         or (c.last_message_at > now() - interval '14 days'
             and exists (select 1 from whatsapp_official_senders s
                           join whatsapp_official_templates t on t.provider = 'chakra' and t.approval_status = 'approved'
                            and t.friendly_name like 'gss_retomada_%' and t.content_sid like 'chakra:' || s.chakra_plugin_id || ':%'
                          where s.provider = 'chakra' and s.sender_sid = i.external_ref)))
  ), pend as (
    select b.id, x.desde, x.ultimo, b.fone
      from base b
      cross join lateral (
        select min(m.sent_at) desde, (array_agg(coalesce(nullif(m.message_text, ''), '[' || m.message_type || ']') order by m.sent_at desc))[1] ultimo
          from sigzap_messages m
         where m.conversation_id = b.id and not m.from_me and m.sent_at > coalesce(b.ultima_nossa, '-infinity')) x
     where x.desde is not null and not public.atendimento_nao_espera(x.ultimo)
       and not exists (
         select 1 from campanha_leads cl join campanhas ca on ca.id = cl.campanha_id
          where cl.lead_id = b.lead_id and ca.status = 'ativa' and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos')
            and cl.status in ('contatado', 'em_conversa', 'aquecido') and not coalesce(cl.humano_assumiu, false))
       and not exists (
         select 1 from conversa_sugestoes s where s.conversation_id = b.id and s.created_at > x.desde)
       -- já respondido por outro número da GSS, ou já do corpo clínico: não gasta IA
       and not exists (select 1 from contato_ultima_nossa u where u.fone = public.fone_chave(b.fone) and u.ultima_em > x.desde)
       and not exists (select 1 from fone_corpo_clinico f where f.fone = public.fone_chave(b.fone))
  )
  select id, desde from pend order by desde desc, id limit greatest(1, least(coalesce(p_limite, 5), 20));
$$;
revoke all on function public.conversas_sugestao_candidatas(integer) from public, anon, authenticated;
grant execute on function public.conversas_sugestao_candidatas(integer) to service_role;

CREATE OR REPLACE FUNCTION public.conversas_painel_base(p_dias integer DEFAULT 7)
 RETURNS TABLE(conversation_id uuid, contato_nome text, contato_telefone text, lead_id uuid, numero text, numero_nome text, uso text, dono_numero text, assumido_por text, ultima_em timestamp with time zone, ultima_texto text, ultima_nossa boolean, esperando_desde timestamp with time zone, pendentes integer, ia_atuando boolean, campanha text, etapa_lead text, resultado text, resumo text, objecao text, categoria text, meta_min integer, fonte text, sugestao_id uuid, sugestao_texto text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_dias int := greatest(1, least(coalesce(p_dias, 7), 30));
begin
  return query
  with conv as (
    select c.id, c.contact_id, c.lead_id, c.assigned_user_id, i.phone_number,
           regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g') as fone
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
      join whatsapp_chakra_connections cx
        on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g') and cx.uso = 'prospeccao'
      left join sigzap_contacts ct on ct.id = c.contact_id
     where c.last_message_at > now() - make_interval(days => v_dias)
       and exists (select 1 from sigzap_messages m where m.conversation_id = c.id and not m.from_me
                    and m.sent_at > now() - make_interval(days => v_dias))
  ),
  ult as (
    select cv.*, u.sent_at as u_em, u.from_me as u_nossa,
           left(coalesce(nullif(u.message_text, ''), '[' || u.message_type || ']'), 180) as u_texto,
           (select max(m.sent_at) from sigzap_messages m where m.conversation_id = cv.id and m.from_me) as ultima_nossa_em,
           e.encerrada_em
      from conv cv
      cross join lateral (select m.sent_at, m.from_me, m.message_text, m.message_type from sigzap_messages m
                           where m.conversation_id = cv.id order by m.sent_at desc, m.id desc limit 1) u
      left join atendimento_encerradas e on e.conversation_id = cv.id
  ),
  pend as (
    select ul.*, x.desde, coalesce(x.n, 0) as n, x.ultimo_texto
      from ult ul
      left join lateral (
        select min(m.sent_at) desde, count(*)::int n,
               (array_agg(coalesce(nullif(m.message_text, ''), '[' || m.message_type || ']') order by m.sent_at desc))[1] ultimo_texto
          from sigzap_messages m
         where m.conversation_id = ul.id and not m.from_me
           and m.sent_at > greatest(coalesce(ul.ultima_nossa_em, '-infinity'), coalesce(ul.encerrada_em, '-infinity'))
      ) x on true
  ),
  cl as (
    -- O lead na campanha mais recente dele (etapa e se a IA está conversando).
    select distinct on (p.id) p.id as conv_id, ca.nome as campanha, c2.status::text as etapa,
           (ca.status = 'ativa' and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos')
             and c2.status in ('contatado', 'em_conversa', 'aquecido', 'quente') and not coalesce(c2.humano_assumiu, false)) as ia,
           c2.assumido_por
      from pend p
      join campanha_leads c2 on c2.lead_id = p.lead_id
      join campanhas ca on ca.id = c2.campanha_id
     where p.lead_id is not null
     order by p.id, c2.updated_at desc, c2.id
  ),
  cls as (
    select distinct on (p.id) p.id as conv_id, k.resultado, k.trecho, k.objecao
      from pend p join conversa_classificacao k on k.lead_id = p.lead_id
     where p.lead_id is not null
     order by p.id, k.classificado_em desc, k.id
  )
  select p.id,
         coalesce(nullif(trim(ac.nome), ''), initcap(lower(nullif(trim(l.nome), ''))), nullif(trim(ct.contact_name), ''), '+' || p.fone),
         p.fone, p.lead_id,
         p.phone_number, cc.display_name, cc.uso, pr.nome_completo,
         coalesce(pa.nome_completo, pc.nome_completo,
                  case when fcc.fone is not null then 'Já no corpo clínico' end,
                  case when cun.ultima_em > coalesce(p.desde, p.u_em) then 'Respondido por ' || cun.numero_nome end),
         p.u_em, p.u_texto, p.u_nossa,
         case when p.n > 0 and p.desde > now() - make_interval(days => v_dias) and not public.atendimento_nao_espera(p.ultimo_texto)
                   and fcc.fone is null and not coalesce(cun.ultima_em > p.desde, false) then p.desde end,
         p.n,
         coalesce(cl.ia, false), cl.campanha, cl.etapa,
         cls.resultado, left(cls.trecho, 200), cls.objecao,
         atendimento_categoria(ac.tipo, ac.prioridade),
         coalesce(rg.meta_min, rp.meta_min, 10), 'sigma'::text, sg.id, sg.texto_sugerido
    from pend p
    left join sigzap_contacts ct on ct.id = p.contact_id
    left join leads l on l.id = p.lead_id
    left join whatsapp_chakra_connections cc
      on regexp_replace(cc.phone_e164, '\D', '', 'g') = regexp_replace(p.phone_number, '\D', '', 'g')
    left join profiles pr on pr.id = cc.responsavel_id
    left join profiles pa on pa.id = p.assigned_user_id
    left join cl on cl.conv_id = p.id
    left join profiles pc on pc.id = cl.assumido_por
    left join cls on cls.conv_id = p.id
    left join atendimento_contatos ac on ac.telefone = p.fone
    left join contato_ultima_nossa cun on cun.fone = public.fone_chave(p.fone)
    left join fone_corpo_clinico fcc on fcc.fone = public.fone_chave(p.fone)
    left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
    left join atendimento_regras rp on rp.categoria = 'padrao'
    -- Sugestão da IA (Ramone, 01/12: "tem que ter"): a última gerada depois da última fala do contato e ainda não enviada.
    left join lateral (
      select s.id, s.texto_sugerido from conversa_sugestoes s
       where s.conversation_id = p.id and s.tipo in ('texto', 'modelo') and s.sent_at is null
         and s.created_at > coalesce(p.desde, p.u_em - interval '1 minute')
       order by s.created_at desc limit 1) sg on true
  union all
  -- Zenvia: médico que escreveu nos últimos p_dias (webhook), com a classificação da IA.
  select null::uuid, coalesce(initcap(lower(nullif(trim(l.nome), ''))), '+' || zv.tel), zv.tel, zv.lead_id,
         'zenvia', 'Zenvia', 'zenvia', null::text,
         coalesce(case when fcc.fone is not null then 'Já no corpo clínico' end,
                  case when cun.ultima_em > coalesce(zv.desde, zv.u_em) and cun.fonte <> 'zenvia' then 'Respondido por ' || cun.numero_nome end),
         zv.u_em, left(zv.u_texto, 180), zv.u_nossa,
         case when zv.n > 0 and zv.desde > now() - make_interval(days => v_dias)
                   and not public.atendimento_nao_espera(zv.ultimo_in)
                   and fcc.fone is null and not coalesce(cun.ultima_em > zv.desde, false) then zv.desde end,
         zv.n, false, null::text, null::text,
         k.resultado, left(coalesce(k.objecao_detalhe, k.trecho), 200), k.objecao, 'padrao', 10, 'zenvia', null::uuid, null::text
    from (
      select e.telefone_norm tel, max(e.lead_id::text)::uuid lead_id,
             (array_agg(e.evento_em order by e.evento_em desc))[1] u_em,
             (array_agg(coalesce(nullif(e.texto, ''), '[mensagem]') order by e.evento_em desc))[1] u_texto,
             (array_agg(e.direcao = 'OUT' order by e.evento_em desc))[1] u_nossa,
             max(e.evento_em) filter (where e.direcao = 'OUT') ultima_out,
             min(e.evento_em) filter (where e.direcao = 'IN') primeira_in
        from zenvia_eventos e
       where e.tipo = 'MESSAGE' and e.telefone_norm is not null and e.evento_em > now() - make_interval(days => 30)
       group by e.telefone_norm
      having bool_or(e.direcao = 'IN' and e.evento_em > now() - make_interval(days => v_dias))
    ) zb
    cross join lateral (
      select zb.*, x.desde, coalesce(x.n, 0) n, x.ultimo_in
        from (select min(i.evento_em) desde, count(*)::int n,
                     (array_agg(i.texto order by i.evento_em desc))[1] ultimo_in
                from zenvia_eventos i
               where i.tipo = 'MESSAGE' and i.direcao = 'IN' and i.telefone_norm = zb.tel
                 and i.evento_em > coalesce(zb.ultima_out, '-infinity')) x
    ) zv
    left join conversa_classificacao k on k.zenvia_telefone = zv.tel
    left join leads l on l.id = zv.lead_id
    left join contato_ultima_nossa cun on cun.fone = public.fone_chave(zv.tel)
    left join fone_corpo_clinico fcc on fcc.fone = public.fone_chave(zv.tel)
   order by 10 desc, 1;
end $function$
;
revoke all on function public.conversas_painel_base(integer) from public, anon, authenticated;
grant execute on function public.conversas_painel_base(integer) to service_role;

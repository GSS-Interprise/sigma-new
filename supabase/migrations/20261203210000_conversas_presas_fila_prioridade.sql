-- Conversas presas e fila do Claude (03/12/2026, Raul: Marcelo Oliveira Vicentini respondeu "Pode enviar" em 23/11 e
-- ninguém respondeu; cartões do Lead quente com "Sugerir resposta" em vez da sugestão pronta).
-- 1) A IA da campanha falhou (Gemini 503 em 23/11, OpenAI sem crédito em setembro) e a mensagem ficou "failed" com
--    tentativas < 4. conversas_sugestao_candidatas lia isso como "a recuperação ainda vai tentar" e pulava a conversa
--    para sempre, mas a recuperação só tenta dentro das 24 h da Meta. 295 conversas ficaram sem resposta e sem
--    sugestão. Agora a exclusão vale só dentro das 24 h; passou disso, a rotina sugere (e a recuperação retoma pelo
--    modelo de retomada, campanha-ia-recovery).
-- 2) Fila do worker da VPS: o pedido de quem está olhando a tela (payload.prioridade) passa na frente da rotina.
set statement_timeout = '120s';

CREATE OR REPLACE FUNCTION public.conversas_sugestao_candidatas(p_limite integer DEFAULT 5)
 RETURNS TABLE(conversation_id uuid, desde timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with base as (
    select c.id, c.lead_id,
           regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g') fone,
           (select max(m.sent_at) from sigzap_messages m where m.conversation_id = c.id and m.from_me) ultima_nossa,
           exists (select 1 from whatsapp_official_senders s
                     join whatsapp_official_templates t on t.provider = 'chakra' and t.approval_status = 'approved'
                      and t.friendly_name like 'gss_retomada_%' and t.content_sid like 'chakra:' || s.chakra_plugin_id || ':%'
                    where s.provider = 'chakra' and s.sender_sid = i.external_ref) tem_retomada
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
      join whatsapp_chakra_connections cx
        on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g') and cx.uso = 'prospeccao'
      left join sigzap_contacts ct on ct.id = c.contact_id
     where not coalesce(c.not_the_doctor, false)
       and c.last_message_at > now() - interval '14 days'
  ), pend as (
    select b.id, x.desde, x.ultimo, b.fone
      from base b
      cross join lateral (
        select min(m.sent_at) desde, (array_agg(coalesce(nullif(m.message_text, ''), '[' || m.message_type || ']') order by m.sent_at desc))[1] ultimo
          from sigzap_messages m
         where m.conversation_id = b.id and not m.from_me and m.sent_at > coalesce(b.ultima_nossa, '-infinity')) x
     where x.desde is not null and not public.atendimento_nao_espera(x.ultimo)
       -- conversa da IA da campanha fica com a IA só enquanto ela está agindo: mensagem com menos de 15 min, ou
       -- processando, ou falha passageira que a recuperação vai tentar. Passou disso, a equipe precisa da sugestão.
       and not exists (
         select 1 from campanha_leads cl join campanhas ca on ca.id = cl.campanha_id
          where cl.lead_id = b.lead_id and ca.status = 'ativa' and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos')
            and cl.status in ('contatado', 'em_conversa', 'aquecido') and not coalesce(cl.humano_assumiu, false)
            and (x.desde > now() - interval '15 minutes'
                 or exists (
                   select 1 from sigzap_messages m join campanha_ia_processed_messages pm on pm.msg_id = m.wa_message_id
                    where m.conversation_id = b.id and not m.from_me and m.sent_at >= x.desde
                      and (pm.status = 'processing'
                           -- só falha ainda dentro das 24 h: fora delas a recuperação não tenta mais (03/12, Marcelo Vicentini)
                           or (pm.status = 'failed' and pm.tentativas < 4 and m.sent_at > now() - interval '23 hours'
                               and coalesce(pm.result->>'error', '') ~* '(\m(429|500|502|503|504)\M|UNAVAILABLE|RESOURCE_EXHAUSTED|rate_limit|chakra_send_failed|official_ai_send_failed|recovery_window_expired|timed? ?out|fetch failed|connection)')))))
       and not exists (
         select 1 from conversa_sugestoes s where s.conversation_id = b.id and s.created_at > x.desde
            and coalesce(s.texto_sugerido, '') !~ '\{\{[0-9]+\}\}'
            and (coalesce(s.texto_sugerido, '') <> '' or s.proximo_passo = 'nao_responder' or not b.tem_retomada))
       -- já respondido por outro número da GSS, ou já do corpo clínico: não gasta IA
       and not exists (select 1 from contato_ultima_nossa u where u.fone = public.fone_chave(b.fone) and u.ultima_em > x.desde)
       and not exists (select 1 from fone_corpo_clinico f where f.fone = public.fone_chave(b.fone))
  )
  select id, desde from pend order by desde desc, id limit greatest(1, least(coalesce(p_limite, 5), 20));
$function$;

create or replace function public.rotina_pegar(p_worker text, p_tipos text[], p_limite integer default 1)
returns setof rotina_pedidos language plpgsql security definer set search_path = public as $$
begin
  update rotina_pedidos
     set status = case when tentativas >= 3 then 'erro' else 'pendente' end,
         erro = case when tentativas >= 3 then 'worker parou no meio 3 vezes' else erro end,
         concluido_em = case when tentativas >= 3 then now() else null end
   where status = 'executando' and iniciado_em < now() - interval '20 minutes';

  return query
  update rotina_pedidos r
     set status = 'executando', iniciado_em = now(), tentativas = r.tentativas + 1, worker = p_worker
   where r.id in (
     select id from rotina_pedidos
      where status = 'pendente' and tipo = any(p_tipos)
      -- prioridade (03/12): sugestão pedida na tela (10) antes da rotina automática (0)
      order by case when payload->>'prioridade' ~ '^[0-9]{1,3}$' then (payload->>'prioridade')::int else 0 end desc, criado_em
      limit greatest(1, least(p_limite, 10))
      for update skip locked)
  returning r.*;
end;
$$;

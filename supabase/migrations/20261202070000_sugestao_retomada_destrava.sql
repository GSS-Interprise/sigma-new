-- Sugestão fora das 24 h destravada (02/12/2026, Raul: "o modelo de utilidade já foi aprovado e a sugestão não aparece").
-- Enquanto gss_retomada_* estava pendente, a rotina gravou só a leitura da IA (texto vazio, sem mensagem). Essa linha
-- contava como "já sugerido" e a conversa nunca mais recebia a mensagem pronta, mesmo com o modelo aprovado.
-- Agora a leitura sem texto só segura a conversa quando o número NÃO tem retomada aprovada (ou quando a IA concluiu
-- "nao_responder"). Com retomada aprovada, a rotina pede de novo e a edge escreve a mensagem dentro do modelo.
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
                           or (pm.status = 'failed' and pm.tentativas < 4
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

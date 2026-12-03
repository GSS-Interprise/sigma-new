-- Disparos da Zenvia que faltavam em Conversas (03/12/2026). Os envios feitos antes do espelho de conversas existir
-- (20261125235000_zenvia_conversas.sql, 25/11 à noite) não entraram nas conversas que já existiam: o Januário tinha
-- o convite de Anestesiologia de 25/11 no cabeçalho, mas não na linha do tempo. 418 envios em 393 conversas.
-- zenvia_gravar_disparo é idempotente (on conflict do nothing) e já põe o texto do modelo quando ele chegou.
set statement_timeout = '300s';

do $$
declare r record;
begin
  for r in
    select distinct c.id as conv, e.message_id, e.telefone_norm
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'zenvia'
      join sigzap_contacts ct on ct.id = c.contact_id
      join zenvia_eventos e on e.telefone_norm = regexp_replace(ct.contact_phone, '\D', '', 'g')
       and e.message_id is not null and (e.tipo = 'MESSAGE_STATUS' or (e.tipo = 'MESSAGE' and e.direcao = 'OUT'))
     where not exists (select 1 from sigzap_messages m where m.provider = 'zenvia' and m.provider_message_id = e.message_id)
  loop
    perform zenvia_gravar_disparo(r.conv, r.message_id, r.telefone_norm);
  end loop;
end $$;

-- A última mensagem da conversa passa a ser o disparo quando ele é o mais recente.
update sigzap_conversations c
   set last_message_at = u.sent_at, last_message_text = left(u.message_text, 500)
  from (select distinct on (m.conversation_id) m.conversation_id, m.sent_at, m.message_text
          from sigzap_messages m join sigzap_conversations c2 on c2.id = m.conversation_id
          join sigzap_instances i on i.id = c2.instance_id and i.provider = 'zenvia'
         order by m.conversation_id, m.sent_at desc, m.id) u
 where u.conversation_id = c.id and (c.last_message_at is null or u.sent_at > c.last_message_at);

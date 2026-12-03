-- Ramone (03/12/2026): "dá pra fazer busca por palavra na conversa?" — ela quis achar a conversa do print que o Heron
-- mandou ("reumato") e só achou rolando a lista. A busca da tela Conversas passa a procurar também no texto das
-- mensagens (e na transcrição do áudio), além do nome e do telefone.
-- Índice trigram na mesma expressão que a função usa: sem ele o ilike '%termo%' varre ~300 mil mensagens.

create index if not exists sigzap_messages_texto_trgm_idx
  on public.sigzap_messages using gin ((coalesce(message_text, '') || ' ' || coalesce(transcricao, '')) gin_trgm_ops);

-- Uma linha por conversa: a mensagem mais recente que tem o termo. security invoker: vale a RLS de quem busca.
create or replace function public.conversas_busca_texto(p_instance_ids uuid[], p_termo text)
returns table (conversation_id uuid, texto text, sent_at timestamptz, from_me boolean)
language sql
stable
security invoker
set search_path = public
as $$
  with achadas as (
    select distinct on (m.conversation_id) m.conversation_id,
           left(coalesce(nullif(m.message_text, ''), m.transcricao), 600) as texto, m.sent_at, m.from_me
      from sigzap_messages m
      join sigzap_conversations c on c.id = m.conversation_id
     where c.instance_id = any (p_instance_ids)
       and length(btrim(p_termo)) >= 3
       and (coalesce(m.message_text, '') || ' ' || coalesce(m.transcricao, ''))
           ilike '%' || replace(replace(replace(btrim(p_termo), '\', '\'), '%', '\%'), '_', '\_') || '%'
     order by m.conversation_id, m.sent_at desc, m.id
  )
  select * from achadas order by sent_at desc, conversation_id limit 60;
$$;

grant execute on function public.conversas_busca_texto(uuid[], text) to authenticated, service_role;

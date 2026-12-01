-- Heron (01/12): "áudios sem transcrição". 184 áudios dos últimos 7 dias não tinham o arquivo: o download da mídia
-- no webhook (receive-whatsapp-messages → guardarMidiaChakra) falhou e a tela mostrava "Áudio não baixado".
-- A fila agora traz também esses, com o id da mídia e a dica da conta, e a edge audio-transcrever baixa de novo
-- (a Meta guarda o arquivo por 30 dias) antes de transcrever. Janela: 30 dias.
drop function if exists public.audios_para_transcrever(integer);
create function public.audios_para_transcrever(p_limite integer default 10)
returns table (id uuid, media_url text, media_mime_type text, conversation_id uuid, instance_id uuid, wa_message_id text, media_id text, dica text)
language sql stable security definer set search_path = public as $$
  select m.id, m.media_url, m.media_mime_type, m.conversation_id, c.instance_id, coalesce(m.wa_message_id, m.id::text),
         coalesce(m.raw_payload #>> '{data,message,audioMessage,id}', m.raw_payload #>> '{item,audio,id}'),
         coalesce(m.raw_payload ->> 'instance_uuid', '')
    from sigzap_messages m
    join sigzap_conversations c on c.id = m.conversation_id
   where m.message_type = 'audio' and not m.from_me and m.transcricao is null
     and m.sent_at > now() - interval '30 days'
     and (m.media_url is not null
          or coalesce(m.raw_payload #>> '{data,message,audioMessage,id}', m.raw_payload #>> '{item,audio,id}') is not null)
     and (m.transcricao_em is null or m.transcricao_em < now() - interval '6 hours')
   order by m.sent_at desc, m.id
   limit greatest(1, least(coalesce(p_limite, 10), 30));
$$;
revoke all on function public.audios_para_transcrever(integer) from public, anon, authenticated;
grant execute on function public.audios_para_transcrever(integer) to service_role;

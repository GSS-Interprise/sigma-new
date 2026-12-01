-- Pedido do Heron (01/12/2026): "aba de médicos sem resposta" — o caso da Ana Paula, que respondeu "Sim, mande os
-- detalhes" em 13/11 e ficou 18 dias sem retorno, enterrada no meio do "Precisa de resposta" (ordem por recência).
-- "Sem resposta" = o médico escreveu e a GSS nunca mandou nada depois da PRIMEIRA mensagem dele. Quem já recebeu
-- algum retorno e voltou a escrever continua só em "Precisa de resposta".
-- E: "preciso que a IA transcreva e interprete áudios também" → sigzap_messages.transcricao, preenchida pela edge
-- audio-transcrever (cron a cada 2 min) e lida pela sugestão da IA e pela tela de Conversas.

alter table public.sigzap_messages
  add column if not exists transcricao text,
  add column if not exists transcricao_em timestamptz;

comment on column public.sigzap_messages.transcricao is
  'Transcrição do áudio do contato (Gemini), feita pela edge audio-transcrever. A sugestão da IA lê este texto.';

create index if not exists sigzap_messages_audio_sem_transcricao_idx
  on public.sigzap_messages (sent_at desc)
  where message_type = 'audio' and not from_me and transcricao is null;

create or replace function public.conversas_sem_resposta(p_instance_ids uuid[], p_contact_ids uuid[] default null)
returns setof public.sigzap_conversations
language sql
stable
security invoker
set search_path = public
as $$
  select c.*
    from sigzap_conversations c
    cross join lateral (
      select min(m.sent_at) as primeira
        from sigzap_messages m
       where m.conversation_id = c.id and not m.from_me) r
    cross join lateral (
      select coalesce(m.message_text, m.transcricao, '') as texto
        from sigzap_messages m
       where m.conversation_id = c.id and not m.from_me
       order by m.sent_at desc
       limit 1) u
   where c.instance_id = any(p_instance_ids)
     and (p_contact_ids is null or c.contact_id = any(p_contact_ids))
     and c.last_message_at > now() - interval '30 days'
     and r.primeira is not null
     -- nunca respondido: nenhuma mensagem nossa depois da primeira do médico
     and not exists (
       select 1 from sigzap_messages m
        where m.conversation_id = c.id and m.from_me and m.sent_at > r.primeira)
     and not coalesce(c.not_the_doctor, false)
     -- mesmas exclusões do "Precisa de resposta" (20261112110000) e do tempo de resposta (atendimento_nao_espera)
     and not public.atendimento_nao_espera(u.texto)
     and u.texto !~* '^\s*(sair|parar|pare|stop|remover|descadastrar|cancelar)\s*[.!]*\s*$'
     and u.texto !~* '(mensagem|resposta) autom[aá]tica|hor[aá]rio (de|do) atendimento|agrade(ce|cemos) (o |o seu |seu |pelo )?contato|obrigad[ao] pelo (seu )?contato|seja bem.vind|deixe (a )?sua mensagem|conv[eê]nios (credenciados|atendidos)|retornaremos (o mais breve|em breve)'
     and u.texto !~* 'n([aã]o)? tenho (interesse|disponibilidade|hor[aá]rio)|sem interesse|n[aã]o (me )?interessa|agenda (est[aá] )?cheia'
     and not exists (
       select 1 from conversa_classificacao cc
        where cc.lead_id = c.lead_id
          and cc.resultado in ('sem_interesse', 'contato_errado', 'fora_do_perfil'))
   order by c.last_message_at desc, c.id;
$$;
revoke all on function public.conversas_sem_resposta(uuid[], uuid[]) from public, anon;
grant execute on function public.conversas_sem_resposta(uuid[], uuid[]) to authenticated, service_role;

-- Fila da transcrição: áudios dos contatos dos últimos 7 dias, com arquivo baixado e sem transcrição.
create or replace function public.audios_para_transcrever(p_limite integer default 10)
returns table (id uuid, media_url text, media_mime_type text)
language sql stable security definer set search_path = public as $$
  select m.id, m.media_url, m.media_mime_type
    from sigzap_messages m
   where m.message_type = 'audio' and not m.from_me and m.transcricao is null
     and m.media_url is not null and m.sent_at > now() - interval '7 days'
     and (m.transcricao_em is null or m.transcricao_em < now() - interval '1 hour')
   order by m.sent_at desc, m.id
   limit greatest(1, least(coalesce(p_limite, 10), 30));
$$;
revoke all on function public.audios_para_transcrever(integer) from public, anon, authenticated;
grant execute on function public.audios_para_transcrever(integer) to service_role;

select cron.unschedule('audio-transcrever') where exists (select 1 from cron.job where jobname = 'audio-transcrever');
select cron.schedule('audio-transcrever', '*/2 * * * *', $$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/audio-transcrever',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{}'::jsonb, timeout_milliseconds := 60000)
$$);

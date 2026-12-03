-- Texto real dos disparos da Zenvia em Conversas (03/12/2026). Raul: a conversa mostrava só
-- "[Mensagem enviada pela Zenvia]" e "IA ou campanha". O MESSAGE OUT de disparo de campanha não traz texto: traz
-- templateId + fields (nome, vaga, cidade). O texto do modelo vem da API da Zenvia (/v2/templates/<id>, edge
-- zenvia-api, ação sincronizar_modelos) e fica em zenvia_modelos; aqui ele é preenchido com os fields do envio.
-- Envio sem MESSAGE OUT (antes de 25/11, ou só com status) não tem como saber o texto: vira "Convite da campanha
-- Zenvia · <especialidade>", marcado com raw_payload.sem_texto para ser trocado se o texto chegar depois.

set statement_timeout = '300s';

create table if not exists public.zenvia_modelos (
  template_id text primary key,
  nome text,
  corpo text not null,
  atualizado_em timestamptz not null default now()
);
alter table public.zenvia_modelos enable row level security;
drop policy if exists zenvia_modelos_leitura on public.zenvia_modelos;
create policy zenvia_modelos_leitura on public.zenvia_modelos for select to authenticated using (true);
grant select on public.zenvia_modelos to authenticated;
grant all on public.zenvia_modelos to service_role;

-- Os dois modelos usados até hoje (lidos da API em 03/12); a rotina diária mantém a tabela em dia.
insert into public.zenvia_modelos (template_id, nome, corpo) values
  ('93c620e9-681e-481f-a836-e3d3b935b148', 'Modelo de mensagem',
   'Olá, {{nome}}! Sou o Dr. Maikon Madeira, seu colega médico e proprietario da empresa GSS. Estamos estruturando o serviço de {{vaga}}, para a cidade {{cidade}}. Teria interesse em fazer parte da nossa equipe?'),
  ('be55cf98-2795-41ab-b4c1-c27b32da0f2f', 'Continuação da conversa', 'Olá, vamos da continuidade a proposta.')
on conflict (template_id) do update set nome = excluded.nome, corpo = excluded.corpo, atualizado_em = now();

-- Texto do envio: o texto livre (equipe respondendo pela caixa da Zenvia) ou o modelo com os fields do envio.
create or replace function public.zenvia_texto_enviado(p_message_id text)
returns text language plpgsql stable security definer set search_path = public as $$
declare e record; v text; k text;
begin
  select texto, payload #> '{message,contents,0}' c into e from zenvia_eventos
   where tipo = 'MESSAGE' and direcao = 'OUT' and message_id = p_message_id
   order by (texto is null), evento_em limit 1;
  if not found then return null; end if;
  if e.texto is not null then return e.texto; end if;
  if e.c ->> 'type' is distinct from 'template' then return null; end if;
  select corpo into v from zenvia_modelos where template_id = e.c ->> 'templateId';
  if v is null then return null; end if;
  for k in select jsonb_object_keys(coalesce(e.c -> 'fields', '{}'::jsonb)) loop
    v := replace(v, '{{' || k || '}}', coalesce(e.c -> 'fields' ->> k, ''));
  end loop;
  return btrim(v);
end $$;

-- Sem texto. Não consulta zenvia_disparos aqui: a view agrega todos os eventos e estoura o tempo por linha.
-- A campanha aparece no cabeçalho da conversa (Conversas.tsx); o histórico antigo ganha o nome dela abaixo.
create or replace function public.zenvia_rotulo_sem_texto(p_message_id text)
returns text language sql immutable as $$
  select 'Mensagem enviada pela Zenvia. O texto exato não chegou ao Sigma.'::text;
$$;

create or replace function public.zenvia_gravar_disparo(p_conv uuid, p_message_id text, p_telefone text)
returns void language plpgsql security definer set search_path = public as $$
declare v_primeiro timestamptz; v_status text; v_texto text;
begin
  select min(evento_em) into v_primeiro from zenvia_eventos
   where message_id = p_message_id and (tipo = 'MESSAGE_STATUS' or (tipo = 'MESSAGE' and direcao = 'OUT'));
  -- o status mais adiantado que já chegou para este envio
  select s into v_status from (
    select zenvia_status_sigzap(status) s from zenvia_eventos where tipo = 'MESSAGE_STATUS' and message_id = p_message_id
  ) x order by zenvia_status_ordem(s) desc limit 1;
  v_texto := zenvia_texto_enviado(p_message_id);
  insert into sigzap_messages (conversation_id, wa_message_id, provider, provider_message_id, from_me, message_text,
    message_type, message_status, raw_payload, sent_at)
  values (p_conv, p_message_id, 'zenvia', p_message_id, true,
    coalesce(v_texto, zenvia_rotulo_sem_texto(p_message_id)), 'text',
    coalesce(v_status, 'sent'),
    jsonb_build_object('provider', 'zenvia', 'telefone', p_telefone) || case when v_texto is null then '{"sem_texto": true}'::jsonb else '{}'::jsonb end,
    coalesce(v_primeiro, now()))
  on conflict do nothing;
end $$;

create or replace function public.zenvia_espelhar_evento(p_id bigint, p_ao_vivo boolean default true)
returns text language plpgsql security definer set search_path = public as $$
declare e record; v_conv uuid; v_nome text; v_n int; v_status text; v_msg uuid; d record; v_texto text;
begin
  select * into e from zenvia_eventos where id = p_id;
  if not found or e.telefone_norm is null then return 'ignorado'; end if;
  perform set_config('app.importando_historico', '1', true);

  if e.tipo = 'MESSAGE' and e.direcao = 'IN' then
    v_nome := nullif(trim(coalesce(e.payload #>> '{message,visitor,name}',
      concat_ws(' ', e.payload #>> '{message,visitor,firstName}', e.payload #>> '{message,visitor,lastName}'))), '');
    v_conv := zenvia_conversa(e.destinatario, e.telefone_norm, v_nome, true);
    if v_conv is null then return 'sem_conversa'; end if;
    -- o gatilho de lead da conversa procura pelo telefone; a Zenvia já achou o lead (fn_zenvia_evento_lead)
    if e.lead_id is not null then
      update sigzap_conversations set lead_id = e.lead_id where id = v_conv and lead_id is null;
    end if;
    -- sem texto: arquivo (file), contato compartilhado (contacts) ou tipo que a Zenvia não lê (unsupported)
    v_texto := coalesce(e.texto, case e.payload #>> '{message,contents,0,type}'
      when 'file' then '[Arquivo enviado pelo médico: veja na Zenvia]'
      when 'contacts' then '[Contato compartilhado]'
      else '[Mensagem sem texto]' end);
    -- envios anteriores para este telefone (a conversa pode estar nascendo agora)
    for d in select distinct message_id from zenvia_eventos
              where telefone_norm = e.telefone_norm and remetente = e.destinatario and message_id is not null
                and evento_em <= e.evento_em
                and (tipo = 'MESSAGE_STATUS' or (tipo = 'MESSAGE' and direcao = 'OUT')) loop
      perform zenvia_gravar_disparo(v_conv, d.message_id, e.telefone_norm);
    end loop;
    insert into sigzap_messages (conversation_id, wa_message_id, provider, provider_message_id, from_me, sender_jid,
      message_text, message_type, message_status, raw_payload, sent_at)
    values (v_conv, coalesce(e.message_id, e.evento_id, e.id::text), 'zenvia', coalesce(e.message_id, e.evento_id, e.id::text),
      false, e.telefone_norm || '@s.whatsapp.net', v_texto, 'text', 'received',
      jsonb_build_object('provider', 'zenvia', 'evento', e.payload), e.evento_em)
    on conflict do nothing;
    get diagnostics v_n = row_count;
    if v_n = 0 then return 'ja_existia'; end if;
    update sigzap_conversations
       set last_message_at = greatest(coalesce(last_message_at, e.evento_em), e.evento_em),
           last_message_text = case when last_message_at is null or last_message_at <= e.evento_em
                                    then left(v_texto, 500) else last_message_text end,
           service_window_expires_at = greatest(coalesce(service_window_expires_at, e.evento_em), e.evento_em + interval '24 hours'),
           unread_count = unread_count + case when p_ao_vivo then 1 else 0 end
     where id = v_conv;
    return 'resposta';
  end if;

  if e.tipo = 'MESSAGE' and e.direcao = 'OUT' and e.message_id is not null then
    -- envio já gravado (pelo status ou pelo Sigma): só põe o texto no lugar do rótulo
    update sigzap_messages set message_text = coalesce(zenvia_texto_enviado(e.message_id), message_text),
           raw_payload = raw_payload - 'sem_texto'
     where provider = 'zenvia' and provider_message_id = e.message_id
       and (raw_payload->>'sem_texto' = 'true' or message_text = '[Mensagem enviada pela Zenvia]')
       and zenvia_texto_enviado(e.message_id) is not null
    returning id, conversation_id into v_msg, v_conv;
    if v_msg is null then
      if exists (select 1 from sigzap_messages where provider = 'zenvia' and provider_message_id = e.message_id) then
        return 'texto_igual';
      end if;
      v_conv := zenvia_conversa(e.remetente, e.telefone_norm, null, false);
      if v_conv is null then return 'sem_conversa'; end if;
      perform zenvia_gravar_disparo(v_conv, e.message_id, e.telefone_norm);
    end if;
    update sigzap_conversations set last_message_at = e.evento_em,
           last_message_text = left(coalesce(zenvia_texto_enviado(e.message_id), zenvia_rotulo_sem_texto(e.message_id)), 500)
     where id = v_conv and (last_message_at is null or last_message_at <= e.evento_em);
    return 'enviada';
  end if;

  if e.tipo = 'MESSAGE_STATUS' and e.message_id is not null then
    v_status := zenvia_status_sigzap(e.status);
    -- mensagem que a equipe mandou pelo Sigma (ou envio já gravado): só avança o status
    update sigzap_messages set message_status = v_status
     where provider = 'zenvia' and provider_message_id = e.message_id
       and zenvia_status_ordem(v_status) > zenvia_status_ordem(message_status)
    returning id into v_msg;
    if v_msg is not null then return 'status'; end if;
    if exists (select 1 from sigzap_messages where provider = 'zenvia' and provider_message_id = e.message_id) then
      return 'status_igual';
    end if;
    -- envio novo para quem já tem conversa: entra na conversa
    v_conv := zenvia_conversa(e.remetente, e.telefone_norm, null, false);
    if v_conv is null then return 'sem_conversa'; end if;
    perform zenvia_gravar_disparo(v_conv, e.message_id, e.telefone_norm);
    update sigzap_conversations
       set last_message_at = e.evento_em,
           last_message_text = left(coalesce(zenvia_texto_enviado(e.message_id), zenvia_rotulo_sem_texto(e.message_id)), 500)
     where id = v_conv and (last_message_at is null or last_message_at < e.evento_em);
    return 'disparo';
  end if;
  return 'ignorado';
end $$;

revoke all on function public.zenvia_texto_enviado(text) from public, anon, authenticated;
revoke all on function public.zenvia_rotulo_sem_texto(text) from public, anon, authenticated;
grant execute on function public.zenvia_texto_enviado(text) to service_role;
grant execute on function public.zenvia_rotulo_sem_texto(text) to service_role;

-- Corrige o que já está em Conversas: primeiro o texto do modelo, depois o nome da campanha (uma passada só na view).
update public.sigzap_messages m
   set message_text = t.texto, raw_payload = coalesce(m.raw_payload, '{}'::jsonb) - 'sem_texto'
  from (select provider_message_id pid, zenvia_texto_enviado(provider_message_id) texto from sigzap_messages
         where provider = 'zenvia' and from_me and message_text = '[Mensagem enviada pela Zenvia]') t
 where m.provider = 'zenvia' and m.provider_message_id = t.pid and t.texto is not null
   and m.message_text = '[Mensagem enviada pela Zenvia]';

with pend as (
  select provider_message_id pid from sigzap_messages
   where provider = 'zenvia' and from_me and message_text = '[Mensagem enviada pela Zenvia]'
), camp as materialized (
  select d.message_id, e.nome from zenvia_disparos d join pend on pend.pid = d.message_id
    left join especialidades e on e.id = d.especialidade_id
)
update public.sigzap_messages m
   set message_text = case when c.nome is not null
                           then 'Convite da campanha Zenvia · ' || zenvia_nome_especialidade(c.nome) || '. O texto exato não chegou ao Sigma.'
                           else zenvia_rotulo_sem_texto(m.provider_message_id) end,
       raw_payload = coalesce(m.raw_payload, '{}'::jsonb) || '{"sem_texto": true}'::jsonb
  from pend left join camp c on c.message_id = pend.pid
 where m.provider = 'zenvia' and m.provider_message_id = pend.pid and m.message_text = '[Mensagem enviada pela Zenvia]';

update public.sigzap_conversations c
   set last_message_text = left((select m.message_text from sigzap_messages m where m.conversation_id = c.id
                                 order by m.sent_at desc limit 1), 500)
 where c.last_message_text = '[Mensagem enviada pela Zenvia]';

-- Modelos da Zenvia em dia: uma vez por dia (modelo novo aprovado na Zenvia passa a aparecer com texto).
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'zenvia-sincronizar-modelos';
end $$;
select cron.schedule(
  'zenvia-sincronizar-modelos',
  '17 9 * * *',
  $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/zenvia-api',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"acao":"sincronizar_modelos"}'::jsonb, timeout_milliseconds := 60000)
  $cron$
);

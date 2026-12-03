-- Repertório da equipe de prospecção para a IA (03/12/2026, Raul: "treinar a IA com o que a equipe da prospecção
-- sempre fala seria pegar esses números da prospecção, olhar o histórico da conversa toda e montar essa base de
-- conhecimento para ela ir aprendendo"; pedido do Heron na reunião de 01/12).
-- A edge ia-repertorio-equipe monta, uma etapa por rodada (a VPS aceita até 24 mil caracteres por pedido):
--   1) sorteia pares reais "médico escreveu -> a equipe respondeu" (só resposta de gente: celular do número ou Sigma
--      com autor) dos números de prospecção, últimos 60 dias, e guarda em lotes;
--   2) o Claude lê um lote por rodada e tira as situações e o jeito da equipe responder;
--   3) junta tudo num repertório só (texto, sem nome nem telefone), que conversa-sugerir-resposta põe no pedido.
-- Os pares têm conversa de médico: saem da tabela (pares = null) assim que o repertório fica pronto.
set statement_timeout = '120s';

create table if not exists public.ia_repertorio_equipe (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'montando' check (status in ('montando', 'pronto', 'erro')),
  lotes jsonb,                 -- [[{medico, equipe}, ...], ...] enquanto monta; null depois
  parciais jsonb not null default '[]'::jsonb,  -- o que o Claude tirou de cada lote
  conteudo text,               -- o repertório final
  pares int,
  erro text,
  criado_em timestamptz not null default now(),
  concluido_em timestamptz
);
alter table public.ia_repertorio_equipe enable row level security;
drop policy if exists ia_repertorio_equipe_admin on public.ia_repertorio_equipe;
-- leitura só do texto final e só para admin (a tela pode mostrar o repertório); os lotes ficam com o service_role
create policy ia_repertorio_equipe_admin on public.ia_repertorio_equipe for select to authenticated
  using (public.is_admin(auth.uid()) and status = 'pronto');
grant select on public.ia_repertorio_equipe to authenticated;
grant all on public.ia_repertorio_equipe to service_role;

-- Pares reais: a mensagem do médico e a resposta de gente da equipe logo depois, no mesmo número de prospecção.
create or replace function public.ia_repertorio_pares(p_dias int default 60, p_limite int default 165)
returns table(medico text, equipe text)
language sql stable security definer set search_path = public as $$
  with nossos as (
    select m.conversation_id, m.sent_at, m.message_text
      from sigzap_messages m
      join sigzap_conversations c on c.id = m.conversation_id
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
      join whatsapp_chakra_connections cx
        on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g') and cx.uso = 'prospeccao'
     where m.from_me
       and m.sent_at > now() - make_interval(days => greatest(7, least(p_dias, 180)))
       and (m.sent_by_user_id is not null or m.raw_payload ->> 'origem' = 'celular')
       and coalesce(m.raw_payload ->> 'origem', '') <> 'claude_mcp'
       and length(coalesce(m.message_text, '')) between 20 and 700
  ), pares as (
    select n.conversation_id, n.message_text equipe,
           (select d.message_text from sigzap_messages d
             where d.conversation_id = n.conversation_id and d.sent_at < n.sent_at
             order by d.sent_at desc limit 1) anterior,
           (select d.from_me from sigzap_messages d
             where d.conversation_id = n.conversation_id and d.sent_at < n.sent_at
             order by d.sent_at desc limit 1) anterior_nossa
      from nossos n
  )
  -- uma resposta por conversa (senão uma conversa longa domina o lote), sorteada
  select left(anterior, 300), left(equipe, 500)
    from (select distinct on (conversation_id) * from pares
           where anterior_nossa = false and length(coalesce(anterior, '')) between 2 and 300
           order by conversation_id, random()) x
   order by random()
   limit greatest(10, least(p_limite, 300));
$$;
revoke all on function public.ia_repertorio_pares(int, int) from public, anon, authenticated;
grant execute on function public.ia_repertorio_pares(int, int) to service_role;

-- Uma etapa a cada 10 min; a edge não faz nada quando o repertório da semana já está pronto.
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'ia-repertorio-equipe';
end $$;
select cron.schedule(
  'ia-repertorio-equipe',
  '*/10 * * * *',
  $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/ia-repertorio-equipe',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{}'::jsonb, timeout_milliseconds := 150000)
  $cron$
);

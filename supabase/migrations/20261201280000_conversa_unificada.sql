-- Heron (reunião de 01/12/2026): "a Raimara tem que aparecer uma vez só para mim, com todo o histórico dela". O mesmo
-- médico falava com a GSS por vários números (o da campanha, o da Duda, o do Vini, a Zenvia) e cada número era uma
-- conversa separada no Sigma. Agora:
-- 1) conversa_unificada: todas as mensagens do mesmo telefone, de todos os números do Sigma (a Zenvia já entra pela
--    instância "Zenvia ...", que espelha as conversas dela), com o número de cada mensagem. SECURITY INVOKER: valem
--    as mesmas regras de leitura de sigzap_messages (chip privado continua escondido).
-- 2) Painel com um cartão por médico (telefone): fica o cartão que espera resposta ou, se nenhum espera, o mais
--    recente; o nome do número ganha "+N números" quando o médico fala com a GSS por mais de um.

create index if not exists sigzap_contacts_fone_chave_idx
  on public.sigzap_contacts (public.fone_chave(coalesce(contact_phone, split_part(contact_jid, '@', 1))));

create or replace function public.conversa_unificada(p_conversation_id uuid, p_antes timestamptz default null, p_limite integer default 40)
returns table (
  id uuid, conversation_id uuid, numero text, numero_nome text, provider text,
  from_me boolean, message_text text, message_type text, message_status text,
  media_url text, media_mime_type text, media_filename text, media_caption text, transcricao text,
  quoted_message_text text, provider_error_message text, sent_at timestamptz, sent_by_user_id uuid, origem text
)
language sql stable security invoker set search_path = public as $$
  with alvo as (
    select public.fone_chave(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1))) k
      from sigzap_conversations c left join sigzap_contacts ct on ct.id = c.contact_id
     where c.id = p_conversation_id
  ),
  convs as (
    select c.id, i.phone_number, i.provider, i.name
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id
     where c.id = p_conversation_id
    union
    select c.id, i.phone_number, i.provider, i.name
      from alvo
      join sigzap_contacts ct on public.fone_chave(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1))) = alvo.k
      join sigzap_conversations c on c.contact_id = ct.id
      join sigzap_instances i on i.id = c.instance_id
     where alvo.k is not null and length(alvo.k) >= 10
  )
  select m.id, m.conversation_id, cv.phone_number,
         case when cv.provider = 'zenvia' or cv.name ilike 'zenvia%' then 'Zenvia' else public.nome_do_numero(cv.phone_number) end,
         cv.provider,
         m.from_me, m.message_text, m.message_type, m.message_status,
         m.media_url, m.media_mime_type, m.media_filename, m.media_caption, m.transcricao,
         m.quoted_message_text, m.provider_error_message, m.sent_at, m.sent_by_user_id, m.raw_payload ->> 'origem'
    from convs cv
    join sigzap_messages m on m.conversation_id = cv.id
   where p_antes is null or m.sent_at < p_antes
   order by m.sent_at desc, m.id desc
   limit greatest(1, least(coalesce(p_limite, 40), 200));
$$;
revoke all on function public.conversa_unificada(uuid, timestamptz, integer) from public, anon;
grant execute on function public.conversa_unificada(uuid, timestamptz, integer) to authenticated, service_role;

-- Painel: um cartão por telefone. A função de sempre vira a "bruta" e a base passa a escolher um cartão por médico.
alter function public.conversas_painel_base(integer) rename to conversas_painel_base_bruto;
revoke all on function public.conversas_painel_base_bruto(integer) from public, anon, authenticated;
grant execute on function public.conversas_painel_base_bruto(integer) to service_role;

create or replace function public.conversas_painel_base(p_dias integer default 7)
returns table (conversation_id uuid, contato_nome text, contato_telefone text, lead_id uuid, numero text, numero_nome text,
  uso text, dono_numero text, assumido_por text, ultima_em timestamptz, ultima_texto text, ultima_nossa boolean,
  esperando_desde timestamptz, pendentes integer, ia_atuando boolean, campanha text, etapa_lead text, resultado text,
  resumo text, objecao text, categoria text, meta_min integer, fonte text, sugestao_id uuid, sugestao_texto text)
language sql stable security definer set search_path = public as $$
  with b as (
    select x.*, coalesce(public.fone_chave(x.contato_telefone), x.contato_telefone) k
      from public.conversas_painel_base_bruto(p_dias) x
  ),
  n as (select k, count(*) qtd from b group by k)
  select distinct on (b.k)
         b.conversation_id, b.contato_nome, b.contato_telefone, b.lead_id, b.numero,
         case when n.qtd > 1 then coalesce(b.numero_nome, b.numero) || ' · +' || (n.qtd - 1) || (case when n.qtd = 2 then ' número' else ' números' end)
              else b.numero_nome end,
         b.uso, b.dono_numero, b.assumido_por, b.ultima_em, b.ultima_texto, b.ultima_nossa,
         b.esperando_desde, b.pendentes, b.ia_atuando, b.campanha, b.etapa_lead, b.resultado,
         b.resumo, b.objecao, b.categoria, b.meta_min, b.fonte, b.sugestao_id, b.sugestao_texto
    from b join n on n.k = b.k
   -- quem espera resposta primeiro; depois quem tem dono/IA; depois o mais recente; desempate fixo (hash do agente)
   order by b.k, (b.esperando_desde is not null) desc, (b.assumido_por is not null) desc, b.ultima_em desc, b.conversation_id nulls last
$$;
revoke all on function public.conversas_painel_base(integer) from public, anon, authenticated;
grant execute on function public.conversas_painel_base(integer) to service_role;

-- Agente do Sigma (conversas_ler): as conversas do mesmo telefone em todos os números. O agente filtra pelos números
-- liberados para ele antes de ler (service only).
create or replace function public.conversas_do_mesmo_fone(p_conversation_id uuid)
returns table (conversation_id uuid, instance_id uuid)
language sql stable security definer set search_path = public as $$
  with alvo as (
    select public.fone_chave(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1))) k
      from sigzap_conversations c left join sigzap_contacts ct on ct.id = c.contact_id
     where c.id = p_conversation_id
  )
  select c.id, c.instance_id from sigzap_conversations c where c.id = p_conversation_id
  union
  select c.id, c.instance_id
    from alvo
    join sigzap_contacts ct on public.fone_chave(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1))) = alvo.k
    join sigzap_conversations c on c.contact_id = ct.id
   where alvo.k is not null and length(alvo.k) >= 10
$$;
revoke all on function public.conversas_do_mesmo_fone(uuid) from public, anon, authenticated;
grant execute on function public.conversas_do_mesmo_fone(uuid) to service_role;

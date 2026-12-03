-- Ramone (reunião 02/12/2026): "eu não quero que ele comece nenhuma conversa sem estar em alguma campanha [...] o Vini tá
-- prospectando para um negócio, ele vai ter que vincular a campanha obrigatoriamente". Não dá para bloquear quem chama
-- o médico pelo celular ou pela Zenvia, então a conversa sem campanha fica marcada (Painel e Conversas) e esta função
-- liga o médico a uma campanha ativa com um clique.
-- O vínculo entra como conversa já assumida pela pessoa (status em_conversa, humano_assumiu): a campanha não dispara o
-- 1º contato para ele (o disparo pega 'frio') e a IA da campanha não responde no lugar da equipe.
create or replace function public.conversa_vincular_campanha(p_conversation_id uuid, p_campanha_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_lead uuid;
  v_fone text;
  v_camp record;
begin
  if v_uid is null then raise exception 'sem usuário' using errcode = '42501'; end if;
  select id, nome, status into v_camp from campanhas where id = p_campanha_id;
  if v_camp.id is null then raise exception 'Campanha não encontrada.'; end if;
  if v_camp.status <> 'ativa' then raise exception 'A campanha % não está ativa.', v_camp.nome; end if;

  select c.lead_id, public.fone_chave(regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g'))
    into v_lead, v_fone
    from sigzap_conversations c left join sigzap_contacts ct on ct.id = c.contact_id
   where c.id = p_conversation_id;
  if not found then raise exception 'Conversa não encontrada.'; end if;

  -- conversa sem lead ligado: o cadastro do médico pelo telefone (com e sem o 9 do celular)
  if v_lead is null and v_fone is not null then
    select l.id into v_lead from leads l
     where l.merged_into_id is null
       and l.phone_e164 in ('+55' || v_fone, '+55' || substr(v_fone, 1, 2) || substr(v_fone, 4))
     order by l.id limit 1;
    if v_lead is not null then
      update sigzap_conversations set lead_id = v_lead where id = p_conversation_id and lead_id is null;
    end if;
  end if;
  if v_lead is null then
    raise exception 'Este contato não tem cadastro de médico no Sigma. Cadastre o médico antes de vincular.';
  end if;

  insert into campanha_leads (campanha_id, lead_id, status, data_status, humano_assumiu, assumido_por, conversa_id)
  values (p_campanha_id, v_lead, 'em_conversa', now(), true, v_uid, p_conversation_id)
  on conflict (campanha_id, lead_id) do update
    set conversa_id = coalesce(campanha_leads.conversa_id, excluded.conversa_id),
        humano_assumiu = true,
        assumido_por = coalesce(campanha_leads.assumido_por, excluded.assumido_por),
        updated_at = now();

  return jsonb_build_object('lead_id', v_lead, 'campanha', v_camp.nome);
end $$;
revoke all on function public.conversa_vincular_campanha(uuid, uuid) from public, anon;
grant execute on function public.conversa_vincular_campanha(uuid, uuid) to authenticated, service_role;

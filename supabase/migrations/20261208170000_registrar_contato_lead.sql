-- Registrar contato fora do WhatsApp (Raul e Ramone, 08/12). Caso: o Vini ligou para o Dr. Klaus, o médico não gostou
-- da proposta, e nada disso ficou no Sigma; a conversa seguiu como "Esperando a equipe · 11 dias" no Painel.
-- O registro grava no histórico do lead (aparece no prontuário) e conta como resposta nossa em contato_ultima_nossa,
-- a mesma tabela que o Painel de conversas usa para "Respondido por ...": a conversa sai do atraso sem mexer na view.
-- Vale para todos os telefones do lead (principal e adicionais) e para o telefone da conversa de onde veio o registro.
create or replace function public.registrar_contato_lead(
  p_lead_id uuid,
  p_tipo text,                -- ligacao | proposta | reuniao | outro
  p_resultado text,           -- interessado | nao_gostou_proposta | sem_interesse | pediu_retorno | outro
  p_texto text default null,
  p_campanha_id uuid default null,
  p_conversation_id uuid default null,
  p_fones text[] default '{}'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_nome text;
  v_evento tipo_evento_lead;
  v_rotulo text;
  v_res text;
  v_fones text[];
  v_f text;
  v_id uuid;
begin
  if v_uid is null then raise exception 'sem usuário'; end if;
  if p_tipo not in ('ligacao', 'proposta', 'reuniao', 'outro') then raise exception 'tipo inválido: %', p_tipo; end if;
  if p_resultado not in ('interessado', 'nao_gostou_proposta', 'sem_interesse', 'pediu_retorno', 'outro') then
    raise exception 'resultado inválido: %', p_resultado;
  end if;

  select coalesce(initcap(nullif(split_part(btrim(nome_completo), ' ', 1), '')), 'Equipe') into v_nome from profiles where id = v_uid;
  v_nome := coalesce(v_nome, 'Equipe');
  v_rotulo := case p_tipo when 'ligacao' then 'ligação' when 'proposta' then 'proposta' when 'reuniao' then 'reunião' else 'contato' end;
  v_res := case p_resultado when 'interessado' then 'interessado' when 'nao_gostou_proposta' then 'não gostou da proposta'
                when 'sem_interesse' then 'sem interesse' when 'pediu_retorno' then 'pediu retorno' else 'outro' end;
  v_evento := case p_tipo
    when 'ligacao' then 'contato_telefonico'
    when 'proposta' then case when p_resultado in ('nao_gostou_proposta', 'sem_interesse') then 'proposta_recusada' else 'proposta_enviada' end
    when 'reuniao' then 'reuniao_agendada'
    else 'atendimento' end;

  if p_lead_id is not null then
    insert into lead_historico (lead_id, tipo_evento, descricao_resumida, metadados, usuario_id, usuario_nome)
    values (p_lead_id, v_evento,
            initcap(v_rotulo) || ': ' || v_res || coalesce(' — ' || nullif(btrim(p_texto), ''), ''),
            jsonb_build_object('origem', 'registrar_contato', 'tipo', p_tipo, 'resultado', p_resultado,
                               'campanha_id', p_campanha_id, 'conversation_id', p_conversation_id, 'texto', nullif(btrim(p_texto), '')),
            v_uid, v_nome)
    returning id into v_id;

    select array_agg(distinct x) into v_fones from (
      select phone_e164 as x from leads where id = p_lead_id
      union all select unnest(coalesce(telefones_adicionais, '{}'::text[])) from leads where id = p_lead_id
    ) t where x is not null;
  end if;

  -- Telefone da conversa (contato sem lead também sai do atraso) e os que a tela mandar.
  v_fones := coalesce(v_fones, '{}') || coalesce(p_fones, '{}');
  if p_conversation_id is not null then
    v_fones := v_fones || array(select coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1))
                                  from sigzap_conversations c join sigzap_contacts ct on ct.id = c.contact_id
                                 where c.id = p_conversation_id);
  end if;
  foreach v_f in array v_fones loop
    perform registrar_ultima_nossa(v_f, now(), null, v_nome || ' (' || v_rotulo || ')', 'registro');
  end loop;

  return jsonb_build_object('historico_id', v_id, 'fones', coalesce(array_length(v_fones, 1), 0));
end;
$$;

revoke all on function public.registrar_contato_lead(uuid, text, text, text, uuid, uuid, text[]) from public, anon;
grant execute on function public.registrar_contato_lead(uuid, text, text, text, uuid, uuid, text[]) to authenticated, service_role;

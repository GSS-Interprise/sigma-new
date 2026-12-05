-- Juntar cadastros duplicados do mesmo médico (pendência da reunião com Heron e Ramone, 01/12/2026, caso Raymarah).
--
-- merge_lead_cluster (abril) só move 12 tabelas. As que nasceram depois (campanha_leads, telefones, CNES, currículo,
-- pareceres, tarefas de captação...) ficavam presas no cadastro marcado como mesclado: a ficha do médico aparecia
-- partida. juntar_leads chama a rotina antiga e depois move o resto, linha a linha.
--
-- Linha a linha porque várias dessas tabelas têm único por (lead_id, outra coluna): se o cadastro que fica já tem a
-- mesma linha (ex.: o médico está nas duas fichas da mesma campanha), a do duplicado fica onde está em vez de
-- derrubar a mesclagem inteira. Nada é apagado; tudo que move vai para lead_merge_log.
--
-- Telefone: quando os dois são o mesmo número com e sem o 9º dígito, o principal passa a ser o com 9 (é o que o
-- WhatsApp usa hoje); o antigo fica em telefones_adicionais, onde a busca por telefone também olha.

create or replace function public.juntar_leads(
  p_canonical_id uuid,
  p_duplicate_id uuid,
  p_batch_tag text default 'manual'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_res jsonb;
  v_tab text;
  v_row record;
  v_movidos int;
  v_ficaram int;
  v_extra jsonb := '{}'::jsonb;
  v_can_tel text;
  v_dup_tel text;
  v_can_cpf text;
  v_dup_cpf text;
  -- Tabelas com lead_id que a rotina antiga não move. Lista explícita (e não pg_constraint) para ninguém mexer em
  -- tabela nova sem decidir antes se ela pode ser movida.
  v_tabelas text[] := array[
    'campanha_leads', 'campanha_perguntas_pendentes', 'disparo_lista_itens', 'disparo_manual_envios', 'email_envios',
    'instagram_conversas', 'instagram_mensagens', 'lead_contactability', 'lead_contatos', 'lead_enrichments',
    'lead_especialidades', 'lead_import_job_items', 'lead_liberacoes', 'lead_pareceres', 'lead_phone_identities',
    'lead_telefone_situacao', 'medico_cnes', 'medico_cnes_historico', 'medico_curriculos', 'tarefas_captacao',
    'trafego_pago_conversoes', 'trafego_pago_envios'
  ];
begin
  select phone_e164, nullif(trim(cpf), '') into v_can_tel, v_can_cpf from leads where id = p_canonical_id;
  select phone_e164, nullif(trim(cpf), '') into v_dup_tel, v_dup_cpf from leads where id = p_duplicate_id;

  -- CPF tem índice único: a rotina antiga copiava o CPF do duplicado para o que fica com o duplicado ainda segurando
  -- o mesmo CPF e caía em 23505. O CPF sai do duplicado antes. CPFs diferentes = pessoas diferentes: não junta.
  if v_dup_cpf is not null then
    if v_can_cpf is not null and regexp_replace(v_can_cpf, '\D', '', 'g') <> regexp_replace(v_dup_cpf, '\D', '', 'g') then
      raise exception using errcode = '22023', message = 'Os dois cadastros têm CPFs diferentes: são pessoas diferentes.';
    end if;
    update leads set cpf = null, chave_unica = null where id = p_duplicate_id;
    if v_can_cpf is null then update leads set cpf = v_dup_cpf where id = p_canonical_id; end if;
  end if;

  v_res := public.merge_lead_cluster(p_canonical_id, p_duplicate_id, p_batch_tag);

  foreach v_tab in array v_tabelas loop
    if to_regclass('public.' || v_tab) is null then continue; end if;
    v_movidos := 0; v_ficaram := 0;
    for v_row in execute format('select ctid as c, to_jsonb(t.*) ->> ''id'' as rid from public.%I t where lead_id = $1', v_tab)
      using p_duplicate_id
    loop
      begin
        execute format('update public.%I set lead_id = $1 where ctid = $2', v_tab) using p_canonical_id, v_row.c;
        insert into lead_merge_log (tabela, registro_id, lead_id_anterior, lead_id_novo, merge_batch)
        values (v_tab, coalesce(v_row.rid, v_row.c::text), p_duplicate_id, p_canonical_id, p_batch_tag);
        v_movidos := v_movidos + 1;
      exception when unique_violation then
        v_ficaram := v_ficaram + 1;
      end;
    end loop;
    if v_movidos + v_ficaram > 0 then
      v_extra := v_extra || jsonb_build_object(v_tab, jsonb_build_object('movidos', v_movidos, 'ficaram', v_ficaram));
    end if;
  end loop;

  -- Mesmo número com e sem o 9º dígito: o com 9 vira o principal.
  if v_can_tel ~ '^\+55\d{10}$' and v_dup_tel ~ '^\+55\d{2}9\d{8}$'
     and substr(v_dup_tel, 1, 5) || substr(v_dup_tel, 7) = v_can_tel then
    update leads set phone_e164 = null where id = p_duplicate_id;
    update leads set
      phone_e164 = v_dup_tel,
      telefones_adicionais = array(select distinct x from unnest(array_remove(coalesce(telefones_adicionais, '{}'), v_dup_tel) || v_can_tel) x)
    where id = p_canonical_id;
    v_extra := v_extra || jsonb_build_object('telefone_principal', v_dup_tel);
  end if;

  return v_res || jsonb_build_object('alem_das_12', v_extra);
end;
$$;

revoke all on function public.juntar_leads(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.juntar_leads(uuid, uuid, text) to service_role;

-- O botão de mesclar da tela de Leads passa a usar a rotina completa.
create or replace function public.merge_lead_cluster_for_captacao(
  p_canonical_id uuid,
  p_duplicate_id uuid,
  p_batch_tag text default 'manual_ui'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null
     or not public.has_captacao_permission(auth.uid(), 'leads') then
    raise exception using
      errcode = '42501',
      message = 'Você não tem permissão para mesclar leads';
  end if;

  if p_canonical_id is null or p_duplicate_id is null then
    raise exception using
      errcode = '22004',
      message = 'Os dois leads são obrigatórios para a mesclagem';
  end if;

  if p_canonical_id = p_duplicate_id then
    raise exception using
      errcode = '22023',
      message = 'O registro canônico e o duplicado precisam ser diferentes';
  end if;

  return public.juntar_leads(p_canonical_id, p_duplicate_id, coalesce(nullif(trim(p_batch_tag), ''), 'manual_ui'));
end;
$$;

-- Cadastro mesclado não é dono de telefone. lead_phone_identities é cache derivado do cadastro (refresh reconstrói),
-- mas continuava montando as identidades dos mesclados: em 05/12 eram 5.100 mesclados segurando 5.141 telefones de
-- cadastros ativos, e resolve_unique_lead_by_phone (que exige um único dono) devolvia nulo para eles.
create or replace function public.refresh_lead_phone_identities(p_lead_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.lead_phone_identities WHERE lead_id = p_lead_id;

  INSERT INTO public.lead_phone_identities(lead_id, phone_key, source, original_phone)
  SELECT DISTINCT ON (public.phone_identity_key(phone))
    l.id,
    public.phone_identity_key(phone),
    source,
    phone
  FROM public.leads l
  CROSS JOIN LATERAL (
    SELECT l.phone_e164 AS phone, 'principal'::text AS source, 1 AS priority
    UNION ALL
    SELECT value, 'adicional', 2
    FROM unnest(coalesce(l.telefones_adicionais, '{}'::text[])) value
    UNION ALL
    SELECT value, 'whatsapp', 3
    FROM unnest(coalesce(l.whatsapp_phones, '{}'::text[])) value
  ) phones
  WHERE l.id = p_lead_id
    AND l.merged_into_id IS NULL
    AND public.phone_identity_key(phone) IS NOT NULL
  ORDER BY public.phone_identity_key(phone), priority;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- O gatilho passa a rodar também quando o cadastro é mesclado (merged_into_id muda).
drop trigger if exists trg_leads_phone_identities on public.leads;
create trigger trg_leads_phone_identities
  after insert or update of phone_e164, telefones_adicionais, whatsapp_phones, merged_into_id on public.leads
  for each row execute function public.trg_refresh_lead_phone_identities();

delete from public.lead_phone_identities i using public.leads l where l.id = i.lead_id and l.merged_into_id is not null;

-- O telefone que o mesclado largou volta para o cadastro que ficou, quando ele também tem esse número.
select public.refresh_lead_phone_identities(l.id)
from public.leads l
where l.merged_into_id is null
  and l.id in (select merged_into_id from public.leads where merged_into_id is not null and merged_at > now() - interval '1 day');

-- Criar campanha pelo Claude dos sócios (Projeto Ramone 2, 05/12/2026).
--
-- O MCP (sigma-mcp) chama o banco com service role e sabe quem é a pessoa pelo token dela, mas as RPCs do assistente
-- de campanha (números, modelos, prévia) conferem a permissão por auth.uid(). Estas três funções rodam a mesma RPC
-- "como" a pessoa: põem o sub dela no request.jwt.claims só desta transação e chamam a original, então a regra de
-- quem pode criar campanha continua num lugar só. Só o service role executa (nunca o front).
--
-- O Claude nunca grava a campanha: ele monta a proposta (assistente_propostas) e devolve o link; a pessoa abre o
-- Sigma, confere o cartão e clica em Confirmar, que chama assistente_confirmar com o login dela.

create or replace function public.campanha_assistente_como(p_user uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  if p_user is null then raise exception 'authentication_required'; end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
end;
$$;

create or replace function public.campanha_assistente_numeros_para(p_user uuid)
returns jsonb
language plpgsql
set search_path = public
as $$
begin
  perform public.campanha_assistente_como(p_user);
  return coalesce((select jsonb_agg(to_jsonb(x)) from public.campanha_assistente_numeros() x), '[]'::jsonb);
end;
$$;

create or replace function public.campanha_assistente_modelos_para(p_user uuid)
returns jsonb
language plpgsql
set search_path = public
as $$
begin
  perform public.campanha_assistente_como(p_user);
  return coalesce((select jsonb_agg(to_jsonb(x)) from public.campanha_assistente_modelos() x), '[]'::jsonb);
end;
$$;

create or replace function public.campanha_assistente_previa_para(p_user uuid, p_especialidade_ids uuid[], p_ufs text[])
returns jsonb
language plpgsql
set search_path = public
as $$
begin
  perform public.campanha_assistente_como(p_user);
  return public.campanha_assistente_previa(p_especialidade_ids, p_ufs, null, null);
end;
$$;

revoke all on function public.campanha_assistente_como(uuid) from public, anon, authenticated;
revoke all on function public.campanha_assistente_numeros_para(uuid) from public, anon, authenticated;
revoke all on function public.campanha_assistente_modelos_para(uuid) from public, anon, authenticated;
revoke all on function public.campanha_assistente_previa_para(uuid, uuid[], text[]) from public, anon, authenticated;
grant execute on function public.campanha_assistente_como(uuid) to service_role;
grant execute on function public.campanha_assistente_numeros_para(uuid) to service_role;
grant execute on function public.campanha_assistente_modelos_para(uuid) to service_role;
grant execute on function public.campanha_assistente_previa_para(uuid, uuid[], text[]) to service_role;

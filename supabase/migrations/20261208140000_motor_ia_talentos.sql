-- Talentos GSS no Claude da GSS (Raul, 08/12/2026; docs/arquitetura/motor-ia-hermes-claude.md).
-- As edges do Talentos (outro projeto Supabase) pedem a rotina ia_claude_talentos com a service_role do Sigma para
-- analisar currículo, dar nota a perfil do LinkedIn e calcular fit, e caem no OpenRouter sem login, com erro ou demora.
-- O pedido leva o PDF do currículo (dado pessoal de candidato), então, como no robô e no agente de licitação:
-- 1) rotina_pedir aceita o tipo novo (a lista mantém tudo o que já estava no ar, inclusive o agente de licitação);
-- 2) rotina_concluir apaga o payload quando o pedido termina (a edge apaga o resultado depois de ler);
-- 3) a fila, legível por qualquer usuário logado do Sigma, não mostra as linhas do Talentos.

create or replace function public.rotina_pedir(p_tipo text, p_payload jsonb default '{}'::jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare v_id uuid;
begin
  if auth.uid() is null and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'authentication_required';
  end if;
  if p_tipo not in ('ping', 'lifeshub_lista', 'drescala_escalas',
                    'ia_claude_situacao', 'ia_claude_login', 'ia_claude_codigo', 'ia_claude_teste', 'ia_claude_sair',
                    'ia_claude_assistente_campanha', 'ia_claude_sugerir_resposta', 'ia_claude_robo_sigma',
                    'ia_claude_licitacao_agente', 'ia_claude_talentos') then
    raise exception 'rotina_desconhecida: %', p_tipo;
  end if;
  if p_tipo like 'ia\_claude\_%' and auth.uid() is not null and not public.is_admin(auth.uid()) then
    raise exception 'so_administrador';
  end if;
  insert into rotina_pedidos (tipo, payload) values (p_tipo, coalesce(p_payload, '{}'::jsonb)) returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.rotina_pedir(text, jsonb) from public, anon;
grant execute on function public.rotina_pedir(text, jsonb) to authenticated, service_role;

create or replace function public.rotina_concluir(p_id uuid, p_ok boolean, p_resultado jsonb, p_erro text)
returns void
language sql
security definer
set search_path = public
as $$
  update rotina_pedidos
     set status = case when p_ok then 'feito' else 'erro' end,
         resultado = p_resultado, erro = left(p_erro, 2000), concluido_em = now(),
         payload = case when tipo in ('ia_claude_codigo', 'ia_claude_sugerir_resposta', 'ia_claude_robo_sigma',
                                      'ia_claude_licitacao_agente', 'ia_claude_talentos')
                        then '{}'::jsonb else payload end
   where id = p_id and status = 'executando';
$$;
revoke all on function public.rotina_concluir(uuid, boolean, jsonb, text) from public, anon, authenticated;
grant execute on function public.rotina_concluir(uuid, boolean, jsonb, text) to service_role;

drop policy if exists rotina_pedidos_ler on public.rotina_pedidos;
create policy rotina_pedidos_ler on public.rotina_pedidos for select to authenticated
  using (tipo not in ('ia_claude_sugerir_resposta', 'ia_claude_robo_sigma', 'ia_claude_licitacao_agente',
                      'ia_claude_talentos'));

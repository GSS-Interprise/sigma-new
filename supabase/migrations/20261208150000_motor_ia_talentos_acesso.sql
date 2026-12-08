-- Acesso estreito do Talentos GSS à fila do Claude (Raul, 08/12/2026; complementa 20261208140000).
-- O Talentos é outro projeto Supabase. Em vez de guardar lá a service_role do Sigma (acesso a tudo), ele usa a chave
-- anon do Sigma + uma chave própria, e só estas três funções: pedir, ler e desistir de pedidos ia_claude_talentos.
-- A chave fica só como hash (sha256) em talentos_acesso, gravada fora das migrações; o valor vive no secret
-- SIGMA_TALENTOS_CHAVE do Talentos.

create table if not exists public.talentos_acesso (
  chave_hash text primary key,
  criado_em timestamptz not null default now()
);
alter table public.talentos_acesso enable row level security;  -- sem policy: só as funções abaixo leem
revoke all on public.talentos_acesso from anon, authenticated;
grant all on public.talentos_acesso to service_role;

create or replace function public.talentos_chave_ok(p_chave text)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select coalesce(length(p_chave) >= 32, false)
     and exists (select 1 from talentos_acesso where chave_hash = encode(extensions.digest(p_chave, 'sha256'), 'hex'));
$$;
revoke all on function public.talentos_chave_ok(text) from public, anon, authenticated;

create or replace function public.talentos_claude_pedir(p_chave text, p_payload jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare v_id uuid;
begin
  if not public.talentos_chave_ok(p_chave) then
    raise exception 'chave_invalida';
  end if;
  insert into rotina_pedidos (tipo, payload) values ('ia_claude_talentos', coalesce(p_payload, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end;
$$;

-- Lê o pedido; quando está feito, devolve o resultado e já apaga da fila (tem dado de candidato).
create or replace function public.talentos_claude_ler(p_chave text, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v record;
begin
  if not public.talentos_chave_ok(p_chave) then
    raise exception 'chave_invalida';
  end if;
  select status, erro, resultado into v from rotina_pedidos where id = p_id and tipo = 'ia_claude_talentos';
  if not found then
    return null;
  end if;
  if v.status = 'feito' then
    update rotina_pedidos set resultado = '{}'::jsonb where id = p_id;
  end if;
  return jsonb_build_object('status', v.status, 'erro', v.erro,
                            'resultado', case when v.status = 'feito' then v.resultado end);
end;
$$;

-- Desiste de um pedido que a VPS ainda não pegou (tira o payload, que leva o currículo).
create or replace function public.talentos_claude_desistir(p_chave text, p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.talentos_chave_ok(p_chave) then
    raise exception 'chave_invalida';
  end if;
  update rotina_pedidos
     set status = 'erro', erro = 'o Talentos desistiu de esperar', payload = '{}'::jsonb, concluido_em = now()
   where id = p_id and tipo = 'ia_claude_talentos' and status = 'pendente';
end;
$$;

revoke all on function public.talentos_claude_pedir(text, jsonb) from public;
revoke all on function public.talentos_claude_ler(text, uuid) from public;
revoke all on function public.talentos_claude_desistir(text, uuid) from public;
grant execute on function public.talentos_claude_pedir(text, jsonb) to anon, service_role;
grant execute on function public.talentos_claude_ler(text, uuid) to anon, service_role;
grant execute on function public.talentos_claude_desistir(text, uuid) to anon, service_role;

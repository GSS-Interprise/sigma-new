-- "Não contratar" com motivo na ficha do médico (Projeto Ramone 5, gestão do corpo clínico, 05/12/2026).
--
-- O que já existia não servia para isso: o bloqueio temporário (leads_bloqueio_temporario) só tira o médico dos
-- disparos, a blacklist é por telefone e medicos.status_medico não guarda motivo. Este é o aviso permanente de que a
-- GSS decidiu não contratar o médico, com o motivo, quem marcou e quando. Aparece no topo da ficha em qualquer aba.
--
-- Fica no lead (e não em medicos) porque a ficha abre pelo lead e vale também para quem nunca foi convertido.
-- Nada é apagado: tirar a marca grava removido_em/removido_por, e o histórico continua na tabela.

create table if not exists public.lead_nao_contratar (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references public.leads(id) on delete cascade,
  motivo text not null check (length(trim(motivo)) >= 3),
  criado_por uuid references auth.users(id),
  criado_em timestamptz not null default now(),
  removido_em timestamptz,
  removido_por uuid references auth.users(id)
);

-- Uma marca ativa por médico.
create unique index if not exists lead_nao_contratar_ativo on public.lead_nao_contratar (lead_id) where removido_em is null;

alter table public.lead_nao_contratar enable row level security;

-- Quem decide contratação marca e desmarca; todo mundo logado vê (o aviso precisa chegar em quem for chamar o médico).
create or replace function public.pode_marcar_nao_contratar(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_admin(p_user)
      or public.has_role(p_user, 'gestor_captacao'::app_role)
      or public.has_role(p_user, 'gestor_contratos'::app_role);
$$;

drop policy if exists "ver nao contratar" on public.lead_nao_contratar;
create policy "ver nao contratar" on public.lead_nao_contratar for select to authenticated using (true);

drop policy if exists "marcar nao contratar" on public.lead_nao_contratar;
create policy "marcar nao contratar" on public.lead_nao_contratar for insert to authenticated
  with check (criado_por = auth.uid() and public.pode_marcar_nao_contratar(auth.uid()));

drop policy if exists "tirar nao contratar" on public.lead_nao_contratar;
create policy "tirar nao contratar" on public.lead_nao_contratar for update to authenticated
  using (public.pode_marcar_nao_contratar(auth.uid()))
  with check (public.pode_marcar_nao_contratar(auth.uid()));

grant select, insert, update on public.lead_nao_contratar to authenticated;
grant all on public.lead_nao_contratar to service_role;
grant execute on function public.pode_marcar_nao_contratar(uuid) to authenticated, service_role;

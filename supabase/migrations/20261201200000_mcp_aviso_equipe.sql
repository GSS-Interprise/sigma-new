-- Aviso para a equipe pelo Claude (T5 de docs/arquitetura/responder-pelo-claude.md, 01/12/2026). Ex.: "manda o ajuste
-- para a Kauany". Mesmo mecanismo de duas etapas do envio ao contato (prévia com código e envio), tipo 'aviso_equipe'.
-- Sai pelo número de avisos (alertas_equipe_sender_id) com o modelo gss_pedido_equipe_v1 (ou o de atendimento, enquanto
-- o novo não for aprovado pela Meta). Só para quem está na lista abaixo, que nasce vazia (decisão da GSS) — ou tem
-- telefone no cadastro do Sigma.

create table if not exists public.agente_equipe_avisos (
  id uuid primary key default gen_random_uuid(),
  nome text not null,
  fone text not null check (fone ~ '^55\d{10,11}$'),
  user_id uuid references auth.users(id),
  ativo boolean not null default true,
  criado_em timestamptz not null default now()
);
alter table public.agente_equipe_avisos enable row level security;
drop policy if exists agente_equipe_avisos_admin on public.agente_equipe_avisos;
create policy agente_equipe_avisos_admin on public.agente_equipe_avisos for all to authenticated
  using (public.is_admin(auth.uid())) with check (public.is_admin(auth.uid()));
grant select, insert, update, delete on public.agente_equipe_avisos to authenticated;
grant all on public.agente_equipe_avisos to service_role;

alter table public.mcp_envios add column if not exists destino_nome text;
alter table public.mcp_envios add column if not exists destino_fone text;

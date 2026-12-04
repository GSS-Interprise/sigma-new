-- Pedidos da Ramone em 04/12/2026 nas notas e tarefas pessoais.
--
-- 1. Cor por tag ("rosa importante, azul trabalhar nisso, vermelho urgente"). A cor é de cada pessoa: a tag é texto
--    livre na nota (user_notas.tags), então a cor fica numa tabela à parte, por pessoa e tag (sem diferenciar
--    maiúscula, igual ao filtro do Workspace).
create table if not exists public.user_tag_cores (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  tag text not null check (tag = lower(tag) and length(tag) between 1 and 60),
  cor text not null check (cor in ('rosa', 'azul', 'vermelho', 'verde', 'amarelo', 'roxo', 'laranja', 'cinza')),
  updated_at timestamptz not null default now(),
  primary key (user_id, tag)
);
alter table public.user_tag_cores enable row level security;
drop policy if exists user_tag_cores_dono on public.user_tag_cores;
create policy user_tag_cores_dono on public.user_tag_cores for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.user_tag_cores to authenticated;
grant all on public.user_tag_cores to service_role;

-- 2. Tarefa pessoal que se repete ("me lembrar todos os dias"). Usa a recorrência que já existe nas Demandas
--    (worklist_tarefa_recorrencias + edge gerar-tarefas-recorrentes). A regra pessoal tem a mesma privacidade da
--    tarefa pessoal (20261203180000_tarefa_pessoal_so_dono.sql): só quem criou vê e mexe, nem o admin.
drop policy if exists worklist_tarefa_recorrencias_select on public.worklist_tarefa_recorrencias;
create policy worklist_tarefa_recorrencias_select on public.worklist_tarefa_recorrencias for select to authenticated
  using (
    case when escopo = 'pessoal' then created_by = auth.uid()
    else created_by = auth.uid() or is_admin(auth.uid())
      or (setor_destino_id is not null and setor_destino_id = user_setor_id(auth.uid()))
      or auth.uid() = any (participantes) or escopo = 'geral'
    end
  );

drop policy if exists worklist_tarefa_recorrencias_update on public.worklist_tarefa_recorrencias;
create policy worklist_tarefa_recorrencias_update on public.worklist_tarefa_recorrencias for update to authenticated
  using (
    case when escopo = 'pessoal' then created_by = auth.uid()
    else created_by = auth.uid() or is_admin(auth.uid())
      or (setor_destino_id is not null and setor_destino_id = user_setor_id(auth.uid()))
    end
  );

drop policy if exists worklist_tarefa_recorrencias_delete on public.worklist_tarefa_recorrencias;
create policy worklist_tarefa_recorrencias_delete on public.worklist_tarefa_recorrencias for delete to authenticated
  using (case when escopo = 'pessoal' then created_by = auth.uid() else created_by = auth.uid() or is_admin(auth.uid()) end);

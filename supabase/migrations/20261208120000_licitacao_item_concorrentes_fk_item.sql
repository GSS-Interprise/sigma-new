-- O vínculo licitacao_item_concorrentes.item_id → licitacao_itens(id) foi criado em 16/01 e não existe mais no
-- banco (provável perda na migração para o Supabase próprio, abril). Sem ele o PostgREST não faz o embed
-- `licitacao_itens?select=*,licitacao_item_concorrentes(*)`, a consulta do BI › Inteligência Competitiva falha
-- (PGRST200) e o painel mostra tudo zerado. 30 concorrentes apontavam para itens que já não existem: vão para
-- uma tabela de backup antes de recriar o vínculo, para quem quiser conferir de onde vieram.
create table if not exists public.licitacao_item_concorrentes_orfaos_bkp as
  select c.*, now() as movido_em from public.licitacao_item_concorrentes c where false;

insert into public.licitacao_item_concorrentes_orfaos_bkp
  select c.*, now() from public.licitacao_item_concorrentes c
   where not exists (select 1 from public.licitacao_itens i where i.id = c.item_id);

delete from public.licitacao_item_concorrentes c
 where not exists (select 1 from public.licitacao_itens i where i.id = c.item_id);

alter table public.licitacao_item_concorrentes
  drop constraint if exists licitacao_item_concorrentes_item_id_fkey,
  add constraint licitacao_item_concorrentes_item_id_fkey
    foreign key (item_id) references public.licitacao_itens(id) on delete cascade;

-- backup só para conferência por quem tem acesso ao banco: nada de leitura pelo app
alter table public.licitacao_item_concorrentes_orfaos_bkp enable row level security;
grant select on public.licitacao_item_concorrentes_orfaos_bkp to service_role;

notify pgrst, 'reload schema';

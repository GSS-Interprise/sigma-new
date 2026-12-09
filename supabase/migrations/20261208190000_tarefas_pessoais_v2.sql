-- Tarefas pessoais v2 (Projeto Ramone 12, reunião de 08/12/2026).
-- 1) Repetição com data de fim ("quero que me alerte todos os dias até tal dia").
-- 2) Limpeza das cópias: a edge gerar-tarefas-recorrentes criava 30 dias por vez e a Ramone tinha 181 tarefas abertas
--    de 3 repetições. Daqui em diante a repetição pessoal só tem hoje e amanhã gerados (a edge e o cron das 00h cuidam).
-- 3) Marcar outra pessoa: a tarefa pessoal com responsavel_id de outra pessoa já é visível para os dois (RLS de
--    20261203180000). Aqui entram os avisos no sino: "tarefa nova para você" e "respondeu na tarefa".
-- 4) Domínio "tarefas" do Claude liberado para todos os papéis (pedido do Raul em 08/12).

alter table public.worklist_tarefa_recorrencias add column if not exists data_fim date;
comment on column public.worklist_tarefa_recorrencias.data_fim is
  'Último dia em que a repetição gera tarefa (inclusive). Nulo = sem fim.';

-- Limpeza: some o que foi gerado além de amanhã nas repetições pessoais ainda abertas.
with hoje as (select (now() at time zone 'America/Sao_Paulo')::date as d)
update public.worklist_tarefas t
   set deleted_at = now()
  from hoje
 where t.recorrencia_id in (select id from public.worklist_tarefa_recorrencias where escopo = 'pessoal')
   and t.status <> 'concluida'
   and t.deleted_at is null
   and t.data_limite > hoje.d + 1;

update public.worklist_tarefa_recorrencias
   set proxima_geracao = (now() at time zone 'America/Sao_Paulo')::date + 2
 where escopo = 'pessoal' and ativo;

-- Aviso no sino quando alguém marca outra pessoa numa tarefa pessoal. Na repetição, só a primeira tarefa avisa
-- (senão a pessoa receberia um aviso por dia de cada cópia).
create or replace function public.tg_tarefa_pessoal_atribuida()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_nome text;
begin
  if new.escopo <> 'pessoal' or new.responsavel_id is null or new.responsavel_id = new.created_by then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.responsavel_id is not distinct from new.responsavel_id then
    return new;
  end if;
  if new.recorrencia_id is not null and exists (
    select 1 from public.worklist_tarefas o where o.recorrencia_id = new.recorrencia_id and o.id <> new.id
  ) then
    return new;
  end if;
  select coalesce(initcap(nullif(split_part(btrim(nome_completo), ' ', 1), '')), 'Alguém') into v_nome
    from public.profiles where id = new.created_by;
  insert into public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
  values (new.responsavel_id, 'tarefa_pessoal_atribuida',
          coalesce(v_nome, 'Alguém') || ' marcou você numa tarefa', new.titulo, '/?tarefa=' || new.id, new.id);
  return new;
end;
$$;

drop trigger if exists trg_tarefa_pessoal_atribuida on public.worklist_tarefas;
create trigger trg_tarefa_pessoal_atribuida
  after insert or update of responsavel_id on public.worklist_tarefas
  for each row execute function public.tg_tarefa_pessoal_atribuida();

-- Aviso no sino quando a outra pessoa responde na tarefa pessoal compartilhada.
create or replace function public.tg_tarefa_pessoal_comentario()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  t record;
  v_nome text;
  v_para uuid;
begin
  select id, titulo, escopo, created_by, responsavel_id into t from public.worklist_tarefas where id = new.tarefa_id;
  if t.id is null or t.escopo <> 'pessoal' or t.responsavel_id is null or t.responsavel_id = t.created_by then
    return new;
  end if;
  v_para := case when new.user_id = t.created_by then t.responsavel_id else t.created_by end;
  if v_para is null or v_para = new.user_id then return new; end if;
  select coalesce(initcap(nullif(split_part(btrim(nome_completo), ' ', 1), '')), 'Alguém') into v_nome
    from public.profiles where id = new.user_id;
  insert into public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
  values (v_para, 'tarefa_pessoal_comentario', coalesce(v_nome, 'Alguém') || ' respondeu na tarefa',
          t.titulo || ': ' || left(new.conteudo, 140), '/?tarefa=' || t.id, t.id);
  return new;
end;
$$;

drop trigger if exists trg_tarefa_pessoal_comentario on public.worklist_tarefa_comentarios;
create trigger trg_tarefa_pessoal_comentario
  after insert on public.worklist_tarefa_comentarios
  for each row execute function public.tg_tarefa_pessoal_comentario();

-- Claude: domínio "tarefas" para todos os papéis (cada um só vê e mexe nas próprias tarefas pessoais).
insert into public.agente_dominio_acessos (papel, dominio, liberado_em)
select distinct r.role, 'tarefas', now() from public.user_roles r
on conflict do nothing;

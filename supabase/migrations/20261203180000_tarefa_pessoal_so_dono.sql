-- Tarefa pessoal só do dono (Raul, 03/12/2026, a partir da Ramone: "às vezes vou colocar 'Desligar fulano'; isso não
-- pode aparecer para outros"). A 20261203120000 fechou a leitura e a edição; faltavam dois caminhos:
-- 1) comentários, anexos, atividades e menções usam can_view_worklist_tarefa, que liberava para admin e escopo 'geral';
-- 2) o admin podia apagar a tarefa pessoal de outra pessoa.
create or replace function public.can_view_worklist_tarefa(_tarefa_id uuid, _user_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select exists (
    select 1 from public.worklist_tarefas t
    where t.id = _tarefa_id
      and case when t.escopo = 'pessoal' then t.created_by = _user_id or t.responsavel_id = _user_id
          else (
            t.created_by = _user_id
            or t.responsavel_id = _user_id
            or t.escopo = 'geral'
            or (t.setor_destino_id is not null and t.setor_destino_id = public.user_setor_id(_user_id))
            or exists (select 1 from public.worklist_tarefa_mencionados m where m.tarefa_id = t.id and m.user_id = _user_id)
            or public.is_admin(_user_id)
          ) end
  );
$function$;

drop policy if exists worklist_tarefas_delete on public.worklist_tarefas;
create policy worklist_tarefas_delete on public.worklist_tarefas for delete to authenticated using (
  case when escopo = 'pessoal' then created_by = auth.uid() or responsavel_id = auth.uid()
  else created_by = auth.uid() or is_admin(auth.uid()) end);

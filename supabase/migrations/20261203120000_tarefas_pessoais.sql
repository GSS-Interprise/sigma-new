-- Tarefas pessoais (reunião com a Ramone, 02/12/2026): "só vai aparecer para ti" — a Ramone e o Maikon criam tarefas
-- para si mesmos (pela tela ou pelo Claude, domínio "tarefas" do agente). Demanda com escopo 'pessoal': só quem criou
-- e o responsável veem e mexem. Diferente das outras demandas, o admin NÃO vê (é a agenda pessoal do sócio).
drop policy if exists worklist_tarefas_select on public.worklist_tarefas;
create policy worklist_tarefas_select on public.worklist_tarefas for select to authenticated using (
  case when escopo = 'pessoal' then created_by = auth.uid() or responsavel_id = auth.uid()
  else (created_by = auth.uid()) or (responsavel_id = auth.uid())
       or exists (select 1 from worklist_tarefa_mencionados m where m.tarefa_id = worklist_tarefas.id and m.user_id = auth.uid())
       or is_admin(auth.uid()) end);

drop policy if exists worklist_tarefas_update on public.worklist_tarefas;
create policy worklist_tarefas_update on public.worklist_tarefas for update to authenticated using (
  case when escopo = 'pessoal' then created_by = auth.uid() or responsavel_id = auth.uid()
  else (created_by = auth.uid()) or (responsavel_id = auth.uid())
       or exists (select 1 from worklist_tarefa_mencionados m where m.tarefa_id = worklist_tarefas.id and m.user_id = auth.uid())
       or is_admin(auth.uid()) end);

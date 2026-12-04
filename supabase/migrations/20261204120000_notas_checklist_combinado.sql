-- Pauta de diretoria nas notas do Workspace (Ramone, 04/12/2026: "dar check antes da tarefa e campo para escrever do
-- lado o que eu combinei, de forma que eu possa ver o que combinei diferente do que escrevi"). Cada item do checklist
-- da nota guarda o que foi combinado na reunião, separado do texto da pauta.
alter table public.user_notas_checklist add column if not exists combinado text;

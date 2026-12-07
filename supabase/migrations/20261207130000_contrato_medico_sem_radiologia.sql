-- Contrato do médico fora do alcance do gestor de radiologia (Ramone pediu em 07/12/2026 tirar do Wagner; o Raul decidiu
-- tirar por enquanto só de quem tem o papel gestor_radiologia). Admin sempre vê, mesmo que tenha também esse papel.
-- Por que: medico_documentos e o bucket medicos-documentos tinham políticas antigas "true" para qualquer logado. Até 05/12
-- o contrato só aparecia na aba OLD (escondida na tela); a aba "Na GSS" passou a mostrar para todos e o Wagner viu.
-- Como: política RESTRICTIVE (soma com as permissivas por AND), só nas linhas do tipo contrato_aditivo. Os outros
-- documentos do médico (diploma, links, "outro") seguem com as regras de hoje, para não quebrar a Documentação.

create or replace function public.pode_ver_contrato_medico(p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_admin(p_user) or not public.has_role(p_user, 'gestor_radiologia'::app_role);
$$;
grant execute on function public.pode_ver_contrato_medico(uuid) to authenticated, service_role;

drop policy if exists "Contrato do médico sem gestor de radiologia" on public.medico_documentos;
create policy "Contrato do médico sem gestor de radiologia" on public.medico_documentos
  as restrictive for all to authenticated
  using (tipo_documento <> 'contrato_aditivo' or public.pode_ver_contrato_medico(auth.uid()))
  with check (tipo_documento <> 'contrato_aditivo' or public.pode_ver_contrato_medico(auth.uid()));

-- Arquivo no bucket: o caminho não diz o tipo, então consulta medico_documentos. SECURITY DEFINER porque a própria
-- política acima esconde a linha do gestor de radiologia; sem isso o "não existe contrato com esse caminho" liberaria o PDF.
create or replace function public.arquivo_e_contrato_medico(p_path text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.medico_documentos where arquivo_path = p_path and tipo_documento = 'contrato_aditivo');
$$;
grant execute on function public.arquivo_e_contrato_medico(text) to authenticated, anon, service_role;

drop policy if exists "Contrato do médico sem gestor de radiologia (arquivo)" on storage.objects;
create policy "Contrato do médico sem gestor de radiologia (arquivo)" on storage.objects
  as restrictive for all to public
  using (bucket_id <> 'medicos-documentos' or public.pode_ver_contrato_medico(auth.uid()) or not public.arquivo_e_contrato_medico(name))
  with check (bucket_id <> 'medicos-documentos' or public.pode_ver_contrato_medico(auth.uid()) or not public.arquivo_e_contrato_medico(name));

-- Equipe que pode receber tarefa num card de licitação (06/12/2026, teste do Raul nos cards).
-- Antes a tela montava a lista sozinha: papéis de licitação + quem respondeu por card nos últimos 120 dias. Dois
-- problemas: quem bloqueou o módulo (Bianca, 18/11) continuava na lista, porque usuario_modulos_bloqueados só é
-- legível pelo admin; e a lista não tinha mais ninguém além disso. Security definer para ler os bloqueios.
create or replace function public.licitacoes_equipe_tarefas()
returns table (id uuid, nome_completo text)
language sql stable security definer set search_path = public as $$
  with candidatos as (
    select r.user_id as id from public.user_roles r
     where r.role::text in ('licitador', 'lider_licitacao', 'gestor_contratos')
    union
    select l.responsavel_id from public.licitacoes l
     where l.board = 'effecti' and l.responsavel_id is not null and l.updated_at > now() - interval '120 days'
  )
  select p.id, p.nome_completo
    from candidatos c join public.profiles p on p.id = c.id
   where coalesce(p.status, 'ativo') = 'ativo'
     and not exists (select 1 from public.usuario_modulos_bloqueados b where b.user_id = p.id and b.modulo = 'licitacoes')
   order by p.nome_completo, p.id;
$$;
revoke all on function public.licitacoes_equipe_tarefas() from public, anon;
grant execute on function public.licitacoes_equipe_tarefas() to authenticated, service_role;

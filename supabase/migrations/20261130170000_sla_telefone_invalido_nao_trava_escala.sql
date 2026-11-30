-- Telefone inválido no cadastro do médico travava a sincronização da escala do SLA (30/11).
-- O cadastro do Leonardo Vilela Costa tinha um telefone de 18 dígitos. A linha dele violava
-- sla_plantao_telefone_check e o upsert inteiro de sla_sincronizar_escala() falhava a partir das 12h30.
-- Resultado: nenhuma troca do Dr. Escala chegava ao Sigma, e o saúde do SLA mandou "ninguém de tomografia
-- na escala" com o Gabriel de plantão. Agora, telefone fora do formato 55 + DDD + número conta como "sem
-- telefone": a escala segue sincronizando e o alerta "plantonista sem telefone" avisa a equipe para corrigir.
-- Médico da escala sem telefone válido fica na escala com telefone vazio (antes o NOT NULL também travava o
-- upsert). O sla-alertas pula plantonista sem telefone (o exame cai no e-mail da coordenação) e o saúde do SLA
-- avisa "plantonista sem telefone" com o nome. A check de formato continua valendo para quem tem telefone.
alter table public.sla_plantao alter column telefone drop not null;

create or replace function public.sla_telefone_do_medico(p_nome text)
returns table (medico_id uuid, telefone text)
language sql
stable
security definer
set search_path = public
as $$
  with alvo as (select lower(imm_unaccent(regexp_replace(btrim(coalesce(p_nome, '')), '\s+', ' ', 'g'))) as k),
  c as (
    select m.id, regexp_replace(coalesce(m.telefone, ''), '\D', '', 'g') as d
      from public.medicos m, alvo
     where m.nome_completo is not null and alvo.k <> ''
       and lower(imm_unaccent(regexp_replace(btrim(m.nome_completo), '\s+', ' ', 'g'))) = alvo.k
  ),
  n as (
    select id, tel from (
      select id, case when length(d) in (10, 11) then '55' || d else d end as tel from c where length(d) >= 10
    ) x
    where tel ~ '^55\d{10,11}$'  -- mesmo formato de sla_plantao_telefone_check
  )
  select (array_agg(id order by id))[1], min(tel)
    from n
  having count(distinct tel) = 1;
$$;

revoke all on function public.sla_telefone_do_medico(text) from public, anon;
grant execute on function public.sla_telefone_do_medico(text) to authenticated, service_role;

select public.sla_sincronizar_escala();

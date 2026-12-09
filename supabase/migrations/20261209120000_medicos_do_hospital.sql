-- Quem do corpo clínico já trabalhou num hospital (pedido do Raul, 09/12/2026: "quem do corpo clínico já trabalhou no
-- Bahia Sul Mulher?"). É o caminho inverso de medico_historico_gss: as mesmas duas fontes de escala (escalas_integradas,
-- até abr/2026, e drescala_plantoes, desde nov/2026) e o mesmo casamento por nome. O nome do médico casa só se não
-- houver homônimo no cadastro, e também pelos apelidos do Dr. Escala (medico_escala_apelidos, primeiro + último nome).
-- Serve ao agente do Sigma (service_role) e à tela Corpo clínico (quem tem a permissão medicos/visualizar).
create or replace function public.medicos_do_hospital(p_hospital text, p_limite int default 200)
returns table (medico_id uuid, nome text, hospital text, plantoes bigint, horas numeric, primeiro date, ultimo date)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_busca text := lower(imm_unaccent(btrim(coalesce(p_hospital, ''))));
  v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if auth.uid() is null then raise exception 'authentication_required'; end if;
    if not public.has_permission(auth.uid(), 'medicos', 'visualizar') then raise exception 'sem_permissao'; end if;
  end if;
  if length(v_busca) < 3 then raise exception 'informe ao menos 3 letras do hospital'; end if;

  return query
  with
  chaves_med as (
    select m.id, lower(imm_unaccent(regexp_replace(btrim(coalesce(m.nome_completo, '')), '\s+', ' ', 'g'))) as k
      from medicos m
  ),
  unicos as (
    select min(c.id::text)::uuid as id, c.k from chaves_med c where c.k <> '' group by c.k having count(*) = 1
  ),
  chaves as (
    select u.id, u.k from unicos u
    union
    select a.medico_id, a.nome from medico_escala_apelidos a join unicos u on u.id = a.medico_id
  ),
  esc_antigas as (
    select coalesce(nullif(btrim(e.local_nome), ''), nullif(btrim(e.unidade), ''), 'Sem hospital') as hosp,
           lower(imm_unaccent(regexp_replace(btrim(coalesce(e.profissional_nome, '')), '\s+', ' ', 'g'))) as k,
           e.data_escala as data,
           coalesce(case when e.carga_horaria_minutos > 0 then e.carga_horaria_minutos end,
             (extract(epoch from (e.hora_fim - e.hora_inicio)) / 60
              + case when e.hora_fim <= e.hora_inicio then 1440 else 0 end)::int, 0) as minutos
      from escalas_integradas e
     where lower(imm_unaccent(coalesce(e.local_nome, '') || ' ' || coalesce(e.unidade, ''))) like '%' || v_busca || '%'
       and e.data_escala < v_hoje
  ),
  esc_atuais as (
    select l.nome as hosp,
           lower(imm_unaccent(regexp_replace(btrim(coalesce(p.profissional_nome, '')), '\s+', ' ', 'g'))) as k,
           p.data, coalesce(extract(epoch from (p.fim - p.inicio)) / 60, 0)::int as minutos
      from drescala_plantoes p join drescala_locais l on l.id = p.local_id
     where not coalesce(p.furo, false) and l.nome not ilike '%local teste%'
       and lower(imm_unaccent(l.nome)) like '%' || v_busca || '%'
       and p.data < v_hoje
  ),
  -- Mesmo critério do histórico do médico: o dia que está no Dr. Escala vale e o da fonte antiga sai.
  plantoes_ as (
    select a.hosp, a.k, a.data, a.minutos from esc_antigas a
     where not exists (select 1 from esc_atuais b where b.k = a.k and b.data = a.data)
    union all
    select b.hosp, b.k, b.data, b.minutos from esc_atuais b
  )
  select c.id, m.nome_completo, p.hosp, count(*), round(sum(p.minutos) / 60.0), min(p.data), max(p.data)
    from plantoes_ p
    join chaves c on c.k = p.k
    join medicos m on m.id = c.id
   group by c.id, m.nome_completo, p.hosp
   order by max(p.data) desc, count(*) desc, c.id, p.hosp
   limit greatest(1, least(coalesce(p_limite, 200), 500));
end $$;

revoke all on function public.medicos_do_hospital(text, int) from public, anon;
grant execute on function public.medicos_do_hospital(text, int) to authenticated, service_role;

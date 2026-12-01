-- Rotinas do corpo clínico (pedido do Raul em 01/12/2026: "isso já deveria ter uma rotina de atualização").
-- 1) CNES todo mês: a edge medico-cnes ganha o modo rotina (cron de hora em hora, 10 médicos por vez). Quem já tem CNS
--    é consultado direto pelo CNS; quem nunca foi buscado entra pelo nome. Cada consulta boa guarda a foto do mês em
--    medico_cnes_historico, e assim o Sigma passa a saber onde o médico já trabalhou, não só onde trabalha hoje.
-- 2) Dr. Escala: o histórico também casa nomes que só trazem o primeiro e o último nome (12 nomes a mais em 01/12) e
--    deixa de somar carga horária negativa da API antiga.

-- primeiro + último nome de um nome já normalizado (minúsculo, sem acento, espaços simples)
create or replace function public.nome_primeiro_ultimo(p text)
returns text language sql immutable as $$
  select case when coalesce(p, '') = '' then '' else
    split_part(p, ' ', 1) || ' ' || (regexp_split_to_array(p, ' '))[array_length(regexp_split_to_array(p, ' '), 1)] end
$$;

create table if not exists public.medico_cnes_historico (
  lead_id uuid not null references public.leads(id) on delete cascade,
  competencia text not null,
  vinculos jsonb not null default '[]'::jsonb,
  gravado_em timestamptz not null default now(),
  primary key (lead_id, competencia)
);
alter table public.medico_cnes_historico enable row level security;
drop policy if exists medico_cnes_historico_ler on public.medico_cnes_historico;
create policy medico_cnes_historico_ler on public.medico_cnes_historico for select to authenticated
  using (public.has_permission(auth.uid(), 'medicos', 'visualizar'));
-- tabela criada por SQL não ganha GRANT sozinha (incidente de 18/05)
grant select on public.medico_cnes_historico to authenticated;
grant all on public.medico_cnes_historico to service_role;

-- Fila da rotina: médicos do corpo clínico sem CNES, com CNES de mais de 30 dias, ou com erro há mais de 1 dia.
-- Homônimo sem escolha e "não encontrado" voltam a cada 90 dias.
create or replace function public.medicos_cnes_para_atualizar(p_limite integer default 10)
returns table (lead_id uuid, cns text)
language sql stable security definer set search_path = public as $$
  select m.lead_id, c.cns
    from medicos m
    left join medico_cnes c on c.lead_id = m.lead_id
   where m.lead_id is not null
     and (c.lead_id is null
          or (c.status = 'ok' and c.consultado_em < now() - interval '30 days')
          or (c.status = 'erro' and c.consultado_em < now() - interval '1 day')
          or (c.status in ('ambiguo', 'nao_encontrado') and c.consultado_em < now() - interval '90 days'))
   order by c.consultado_em nulls first, m.lead_id
   limit greatest(1, least(coalesce(p_limite, 10), 30));
$$;
revoke all on function public.medicos_cnes_para_atualizar(integer) from public, anon, authenticated;
grant execute on function public.medicos_cnes_para_atualizar(integer) to service_role;


-- Apelidos do Dr. Escala: nome que só traz o primeiro e o último nome ("joao silva" para "joao pedro da silva"), quando
-- nenhum médico tem aquele nome exato e só um médico tem esse primeiro + último nome. Refeita pela rotina diária.
create table if not exists public.medico_escala_apelidos (
  medico_id uuid not null references public.medicos(id) on delete cascade,
  nome text not null,
  primary key (medico_id, nome)
);
alter table public.medico_escala_apelidos enable row level security;
grant select on public.medico_escala_apelidos to authenticated;
grant all on public.medico_escala_apelidos to service_role;
drop policy if exists medico_escala_apelidos_ler on public.medico_escala_apelidos;
create policy medico_escala_apelidos_ler on public.medico_escala_apelidos for select to authenticated
  using (public.has_permission(auth.uid(), 'medicos', 'visualizar'));

create or replace function public.atualizar_medico_escala_apelidos()
returns integer language plpgsql security definer set search_path = public as $$
declare v_n integer;
begin
  delete from medico_escala_apelidos;
  with meds as (
    select id, lower(imm_unaccent(regexp_replace(btrim(coalesce(nome_completo, '')), '\s+', ' ', 'g'))) n from medicos),
  medk as (select id, n, nome_primeiro_ultimo(n) k from meds where n <> ''),
  unicos as (select k, min(id::text)::uuid id from medk group by k having count(*) = 1),
  esc as (
    select distinct lower(imm_unaccent(regexp_replace(btrim(coalesce(profissional_nome, '')), '\s+', ' ', 'g'))) n from drescala_plantoes
    union select distinct lower(imm_unaccent(regexp_replace(btrim(coalesce(profissional_nome, '')), '\s+', ' ', 'g'))) from escalas_integradas)
  insert into medico_escala_apelidos (medico_id, nome)
  select u.id, e.n from esc e join unicos u on u.k = nome_primeiro_ultimo(e.n)
   where e.n <> '' and not exists (select 1 from meds m where m.n = e.n);
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.atualizar_medico_escala_apelidos() from public, anon, authenticated;
grant execute on function public.atualizar_medico_escala_apelidos() to service_role;
select public.atualizar_medico_escala_apelidos();
select cron.unschedule('medico-escala-apelidos') where exists (select 1 from cron.job where jobname = 'medico-escala-apelidos');
select cron.schedule('medico-escala-apelidos', '40 6 * * *', $$ select public.atualizar_medico_escala_apelidos() $$);

select cron.unschedule('medico-cnes-rotina') where exists (select 1 from cron.job where jobname = 'medico-cnes-rotina');
select cron.schedule('medico-cnes-rotina', '15 * * * *', $$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/medico-cnes',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"rotina": true}'::jsonb, timeout_milliseconds := 120000)
$$);

create or replace function public.medico_historico_gss(p_medico_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_med record;
  v_chave text;
  v_homonimos int;
  v_casa boolean;
  v_chaves text[];
  v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
  v_out jsonb;
begin
  if auth.uid() is null then raise exception 'authentication_required'; end if;
  if not public.has_permission(auth.uid(), 'medicos', 'visualizar') then raise exception 'sem_permissao'; end if;

  select id, nome_completo, lead_id into v_med from medicos where id = p_medico_id;
  if v_med.id is null then raise exception 'medico_nao_encontrado'; end if;

  v_chave := lower(imm_unaccent(regexp_replace(btrim(coalesce(v_med.nome_completo, '')), '\s+', ' ', 'g')));
  select count(*) into v_homonimos from medicos
   where lower(imm_unaccent(regexp_replace(btrim(coalesce(nome_completo, '')), '\s+', ' ', 'g'))) = v_chave;
  v_casa := v_chave <> '' and v_homonimos = 1;
  -- Nomes do Dr. Escala que só trazem o primeiro e o último nome também valem (medico_escala_apelidos, refeita 1 vez
  -- por dia: calcular aqui dentro passava do tempo limite da consulta).
  v_chaves := array[v_chave] || coalesce((select array_agg(a.nome order by a.nome) from medico_escala_apelidos a where v_casa and a.medico_id = v_med.id), '{}');

  with
  esc_antigas as (
    select coalesce(nullif(btrim(e.local_nome), ''), nullif(btrim(e.unidade), ''), 'Sem hospital') as hospital,
           nullif(btrim(coalesce(e.setor_nome, e.setor)), '') as setor, e.data_escala as data,
           -- carga_horaria_minutos vem zerada em boa parte da API de BI: sem ela, conta pelo horário (virada de dia soma 24 h).
           -- carga negativa também é lixo da API antiga (o CEPON somava -258 h): só vale o valor positivo.
           coalesce(case when e.carga_horaria_minutos > 0 then e.carga_horaria_minutos end,
             (extract(epoch from (e.hora_fim - e.hora_inicio)) / 60
              + case when e.hora_fim <= e.hora_inicio then 1440 else 0 end)::int, 0) as minutos
      from escalas_integradas e
     where v_casa and lower(imm_unaccent(regexp_replace(btrim(coalesce(e.profissional_nome, '')), '\s+', ' ', 'g'))) = any(v_chaves)
  ),
  esc_atuais as (
    select coalesce(l.nome, 'Sem hospital') as hospital, s.nome as setor, p.data, p.inicio, p.fim,
           coalesce(extract(epoch from (p.fim - p.inicio)) / 60, 0)::int as minutos, p.id
      from drescala_plantoes p
      left join drescala_locais l on l.id = p.local_id
      left join drescala_setores s on s.id = p.setor_id
     where v_casa and not coalesce(p.furo, false)
       and coalesce(l.nome, '') not ilike '%local teste%'
       and lower(imm_unaccent(regexp_replace(btrim(coalesce(p.profissional_nome, '')), '\s+', ' ', 'g'))) = any(v_chaves)
  ),
  -- Os dois períodos não se sobrepõem hoje (antigas até abr/2026, atuais desde nov/2026); se um dia se sobrepuserem,
  -- o dia que existir nas atuais vale e o da antiga sai, para não contar o mesmo plantão duas vezes.
  passados as (
    select hospital, setor, data, minutos from esc_antigas
     where data < v_hoje and not exists (select 1 from esc_atuais a where a.data = esc_antigas.data)
    union all
    select hospital, setor, data, minutos from esc_atuais where data < v_hoje
  ),
  por_hospital as (
    select hospital, count(*) as plantoes, round(sum(minutos) / 60.0) as horas, min(data) as primeiro, max(data) as ultimo,
           (array_agg(distinct setor) filter (where setor is not null))[1:4] as setores
      from passados group by hospital
  ),
  proximos as (
    select hospital, setor, inicio, fim from esc_atuais where data >= v_hoje order by inicio, id limit 10
  ),
  producao as (
    select ano_referencia as ano, mes_referencia as mes, coalesce(nullif(btrim(unidade), ''), 'Sem unidade') as unidade,
           sum(coalesce(total_plantoes, 0)) as plantoes, round(sum(coalesce(total_horas_minutos, 0)) / 60.0) as horas, max(status) as status
      from financeiro_pagamentos where medico_id = v_med.id
     group by 1, 2, 3
  ),
  campanhas_m as (
    select c.nome, cl.status, cl.data_primeiro_contato, cl.conversa_id, cl.resultado_final, cl.created_at
      from campanha_leads cl join campanhas c on c.id = cl.campanha_id
     where v_med.lead_id is not null and cl.lead_id = v_med.lead_id
  )
  select jsonb_build_object(
    'nome', v_med.nome_completo,
    'casado_pelo_nome', v_casa,
    'nomes_no_dr_escala', to_jsonb(v_chaves),
    'motivo_sem_casar', case when v_chave = '' then 'sem_nome' when v_homonimos > 1 then 'nome_repetido' end,
    'resumo', jsonb_build_object(
      'plantoes', (select count(*) from passados),
      'horas', (select coalesce(round(sum(minutos) / 60.0), 0) from passados),
      'hospitais', (select count(*) from por_hospital),
      'primeiro', (select min(data) from passados),
      'ultimo', (select max(data) from passados),
      'proximos', (select count(*) from esc_atuais where data >= v_hoje)),
    'por_hospital', coalesce((select jsonb_agg(to_jsonb(h) order by h.plantoes desc, h.hospital) from por_hospital h), '[]'::jsonb),
    'proximos', coalesce((select jsonb_agg(to_jsonb(p) order by p.inicio) from proximos p), '[]'::jsonb),
    'producao', coalesce((select jsonb_agg(to_jsonb(x) order by x.ano desc, x.mes desc, x.unidade) from producao x), '[]'::jsonb),
    'campanhas', coalesce((select jsonb_agg(to_jsonb(c) order by c.created_at desc) from campanhas_m c), '[]'::jsonb),
    'fontes', jsonb_build_object(
      -- Há um buraco entre as duas fontes (mai a out/2026 não estão em nenhuma): a tela mostra o período coberto.
      'escalas_antigas_de', (select min(data_escala) from escalas_integradas),
      'escalas_antigas_ate', (select max(data_escala) from escalas_integradas),
      'dr_escala_desde', (select min(data) from drescala_plantoes),
      'dr_escala_lido_em', (select max(concluido_em) from drescala_sincronizacoes where status = 'ok'))
  ) into v_out;
  return v_out;
end $$;

revoke all on function public.medico_historico_gss(uuid) from public, anon;
grant execute on function public.medico_historico_gss(uuid) to authenticated;

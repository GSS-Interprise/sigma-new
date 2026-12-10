-- Prazo e rescisão dos contratos dos médicos + alerta de vencimento (Projeto Ramone 5, 10/12/2026).
-- Pedido da Ramone (reunião 08/12): "alerta desses contratos que estão vencendo, porque a gente não tem maturidade para
-- monitorar isso sozinho" e "cada um é uma negociação diferente em relação à rescisão".
-- Os campos são lidos do texto do contrato por _shared/contrato_prazo.ts (medico-contrato-ler e carga inicial).

alter table public.medico_documentos
  add column if not exists doc_tipo text,            -- contrato | aditivo | distrato | rescisao | outro
  add column if not exists contrato_codigo text,     -- RD93-102025; no aditivo/distrato, o do contrato original
  add column if not exists contrato_inicio date,
  add column if not exists contrato_fim date,         -- fim do prazo inicial
  add column if not exists prazo_qtd int,
  add column if not exists prazo_unidade text,        -- dias | meses | anos
  add column if not exists renova_auto boolean,
  add column if not exists aviso_previo text,         -- "60 dias", "24 horas"
  add column if not exists clausula_prazo text,       -- trecho da cláusula de prazo e rescisão, mostrado na tela
  add column if not exists prazo_lido_em timestamptz;

-- Próximo fim de um contrato que renova sozinho: anda de período em período até passar de hoje.
-- Período = o prazo do contrato; sem prazo escrito ("firmado até 28/02/2027, renovando-se"), a distância início→fim;
-- sem nada disso, 12 meses.
create or replace function public.fn_contrato_proximo_fim(p_inicio date, p_fim date, p_qtd int, p_unidade text, p_renova boolean)
returns date language plpgsql immutable as $$
declare
  v_fim date := p_fim;
  v_periodo interval;
  i int := 0;
begin
  if p_fim is null or not coalesce(p_renova, false) then return p_fim; end if;
  v_periodo := case
    when p_qtd is not null and p_unidade = 'meses' then make_interval(months => p_qtd)
    when p_qtd is not null and p_unidade = 'anos' then make_interval(years => p_qtd)
    when p_qtd is not null and p_unidade = 'dias' then make_interval(days => p_qtd)
    when p_inicio is not null and p_fim - p_inicio >= 28 then make_interval(days => p_fim - p_inicio)
    else interval '12 months' end;
  while v_fim < current_date and i < 200 loop
    v_fim := (v_fim + v_periodo)::date;
    i := i + 1;
  end loop;
  return v_fim;
end $$;

-- Um contrato por linha, com a situação de hoje. security_invoker: quem não pode ver contrato de médico (gestor de
-- radiologia) também não vê nada aqui, pela RLS restritiva de medico_documentos.
drop view if exists public.vw_medico_contratos_prazo;
create view public.vw_medico_contratos_prazo
with (security_invoker = true) as
with c0 as (
  select d.id, d.medico_id,
         -- o Drive tinha o mesmo contrato em 2 arquivos (ex.: Karol, Daniella): conta uma vez só
         row_number() over (partition by d.medico_id, coalesce(d.contrato_codigo, d.contrato_inicio::text), d.contrato_fim
                            order by d.created_at desc, d.id) as copia, d.arquivo_nome, d.contrato_codigo, d.contrato_inicio, d.prazo_qtd, d.prazo_unidade,
         d.renova_auto, d.aviso_previo, d.clausula_prazo,
         -- aditivo que prorroga o prazo do mesmo contrato vale por cima
         greatest(d.contrato_fim, (
           select max(a.contrato_fim) from public.medico_documentos a
           where a.medico_id = d.medico_id and a.doc_tipo = 'aditivo' and a.contrato_codigo = d.contrato_codigo
         )) as fim_prazo,
         -- distrato ou rescisão do mesmo contrato (ou sem código, depois da assinatura)
         exists (
           select 1 from public.medico_documentos r
           where r.medico_id = d.medico_id and r.doc_tipo in ('distrato', 'rescisao')
             and (r.contrato_codigo = d.contrato_codigo
                  or (r.contrato_codigo is null and r.contrato_inicio >= d.contrato_inicio))
         ) as tem_distrato,
         -- contrato mais novo do mesmo médico na mesma frente (mesmas letras do código: RD, GN, PED...)
         exists (
           select 1 from public.medico_documentos n
           where n.medico_id = d.medico_id and n.doc_tipo = 'contrato' and n.id <> d.id
             and n.contrato_inicio > d.contrato_inicio
             and substring(n.contrato_codigo from '^[A-Z]+') = substring(d.contrato_codigo from '^[A-Z]+')
         ) as substituido
  from public.medico_documentos d
  where d.tipo_documento = 'contrato_aditivo' and d.doc_tipo = 'contrato'
), c as (
  select id, medico_id, arquivo_nome, contrato_codigo, contrato_inicio, prazo_qtd, prazo_unidade, renova_auto,
         aviso_previo, clausula_prazo, fim_prazo, tem_distrato, substituido
  from c0 where copia = 1
)
select c.*,
       m.nome_completo as medico_nome,
       public.fn_contrato_proximo_fim(c.contrato_inicio, c.fim_prazo, c.prazo_qtd, c.prazo_unidade, c.renova_auto) as proximo_fim,
       case when c.aviso_previo ~ '^\d+ dias$' then split_part(c.aviso_previo, ' ', 1)::int end as aviso_dias,
       case
         when c.tem_distrato then 'encerrado'
         when c.substituido then 'substituido'
         when c.fim_prazo is null then 'sem_prazo'
         when not coalesce(c.renova_auto, false) and c.fim_prazo < current_date then 'terminou'
         when public.fn_contrato_proximo_fim(c.contrato_inicio, c.fim_prazo, c.prazo_qtd, c.prazo_unidade, c.renova_auto)
              <= current_date + 60 then case when coalesce(c.renova_auto, false) then 'renova_logo' else 'vence_logo' end
         else 'vigente'
       end as situacao
from c
join public.medicos m on m.id = c.medico_id;

comment on view public.vw_medico_contratos_prazo is
  'Contratos dos médicos com prazo, próxima renovação/fim, aviso prévio e situação (vence_logo/renova_logo = até 60 dias). Projeto Ramone 5.';

grant select on public.vw_medico_contratos_prazo to authenticated, service_role;
grant execute on function public.fn_contrato_proximo_fim(date, date, int, text, boolean) to authenticated, service_role;

-- Aviso no sino das gestoras de contratos e da diretoria: 60, 30 e 7 dias antes do fim (ou da renovação automática) e no
-- próprio dia. Uma vez por marco (referencia_id + tipo evita repetir se o cron rodar de novo no mesmo dia).
create or replace function public.fn_avisar_contratos_medicos_vencendo()
returns int language plpgsql security definer set search_path = public as $$
declare
  n int := 0;
begin
  with alvo as (
    select v.id, v.medico_nome, v.proximo_fim, v.renova_auto, v.aviso_previo, (v.proximo_fim - current_date) as dias
    from public.vw_medico_contratos_prazo v
    where v.situacao in ('vence_logo', 'renova_logo') and (v.proximo_fim - current_date) in (60, 30, 7, 0)
  ), quem as (
    -- Gestoras de contratos e diretoria (a Ramone pediu o alerta); admin puro fica de fora (é TI, não gestão).
    select distinct ur.user_id from public.user_roles ur where ur.role in ('gestor_contratos', 'diretoria')
  ), ins as (
    insert into public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
    select q.user_id,
           'contrato_medico_' || a.dias,
           case when a.renova_auto then 'Contrato renova sozinho em ' || a.dias || ' dias'
                else 'Contrato de médico vence em ' || a.dias || ' dias' end,
           a.medico_nome || ': ' || case when a.renova_auto then 'renova em ' else 'vence em ' end
             || to_char(a.proximo_fim, 'DD/MM/YYYY')
             || coalesce('. Aviso prévio de ' || a.aviso_previo || ' para rescindir.', '.'),
           '/medicos?contratos=vencendo',
           a.id
    from alvo a cross join quem q
    where not exists (
      select 1 from public.system_notifications s
      where s.user_id = q.user_id and s.referencia_id = a.id and s.tipo = 'contrato_medico_' || a.dias
    )
    returning 1
  )
  select count(*) into n from ins;
  return n;
end $$;

grant execute on function public.fn_avisar_contratos_medicos_vencendo() to service_role;

select cron.unschedule('medico-contratos-vencendo') where exists (select 1 from cron.job where jobname = 'medico-contratos-vencendo');
select cron.schedule('medico-contratos-vencendo', '0 11 * * *', $$select public.fn_avisar_contratos_medicos_vencendo()$$); -- 8h de Brasília

-- Licitações: análise de edital automática, com dados estruturados no card e revisão do Claude (01/12/2026).
-- Pedido do Raul e da Ramone: a equipe de licitação perdeu editais por prazo e por não ver que eram presenciais.
-- 1) A análise (licitacao-analise-edital) devolve, além do HTML, um bloco de dados (forma de disputa, datas, visita,
--    garantia, RQE, PJ, alertas). Os dados vão para licitacao_analises.dados e para licitacoes.analise_dados, e viram
--    etiquetas automáticas no card ("Presencial", "Visita técnica"...). As etiquetas por prazo ("Disputa em 3 dias")
--    não são gravadas: a tela calcula pela data, para não ficarem velhas.
-- 2) licitacao-analise-auto (cron de 15 min) analisa sozinho o card novo com PDF que ainda não tem análise.
-- 3) A revisão do Claude entra na fila do Hermes (ia_trabalho, tipo revisar_edital): o Claude da assinatura relê o PDF
--    contra a análise e devolve correções e alertas, gravados em licitacao_analises.revisao.

alter table public.licitacao_analises add column if not exists dados jsonb;
alter table public.licitacao_analises add column if not exists revisao jsonb;
alter table public.licitacao_analises add column if not exists revisado_em timestamptz;
alter table public.licitacao_analises add column if not exists automatica boolean not null default false;

alter table public.licitacoes add column if not exists analise_dados jsonb;
alter table public.licitacoes add column if not exists analise_em timestamptz;

-- Tipo novo da fila do Hermes. Nasce no motor 'hermes': sem a rotina da VPS, o item só espera (a análise do Gemini já
-- está no card; a revisão é um extra).
alter table public.ia_motor drop constraint if exists ia_motor_tipo_check;
alter table public.ia_motor add constraint ia_motor_tipo_check check (tipo in ('classificar_conversa', 'ocr_contrato', 'revisar_edital'));
insert into public.ia_motor (tipo, motor) values ('revisar_edital', 'hermes') on conflict (tipo) do nothing;

-- Etiquetas automáticas com cor própria (a tela pinta pelo licitacoes_etiquetas_config).
insert into public.licitacoes_etiquetas_config (nome, cor_id)
select v.nome, v.cor from (values
  ('Presencial', 'red'), ('Visita técnica', 'orange'), ('Garantia', 'yellow'), ('Exige RQE', 'blue'),
  ('Só CLT', 'red'), ('Atestado técnico', 'gray'), ('Analisado pela IA', 'teal')
) as v(nome, cor)
where not exists (select 1 from public.licitacoes_etiquetas_config c where c.nome = v.nome);

-- Indicadores do topo do quadro de licitações (só cards ativos do quadro de produção). Uma linha, contada no banco para
-- não depender do que a tela carregou.
create or replace function public.licitacoes_indicadores(p_empresa text default null)
returns jsonb language sql stable security definer set search_path = public as $$
  with ativas as (
    select l.* from licitacoes l
     where l.board = 'effecti' and l.arquivado_em is null and l.status::text not in ('descarte_edital', 'nao_ganhamos', 'arrematados', 'suspenso_revogado', 'fracassado', 'reprovados', 'adjudicacao_homologacao')
       and (p_empresa is null or p_empresa = 'TODAS' or coalesce(l.empresa, 'GSS') = p_empresa)
  )
  select jsonb_build_object(
    'disputa_semana', count(*) filter (where data_disputa >= now() and data_disputa < now() + interval '7 days'),
    'disputa_3_dias', count(*) filter (where data_disputa >= now() and data_disputa < now() + interval '3 days'),
    'sem_analise', count(*) filter (where analise_em is null and (data_disputa is null or data_disputa >= now())),
    'presenciais', count(*) filter (where analise_dados->>'forma' = 'presencial' and (data_disputa is null or data_disputa >= now())),
    'esclarecimento_vencendo', count(*) filter (where (analise_dados->>'data_esclarecimento') ~ '^\d{4}-\d{2}-\d{2}'
        and (analise_dados->>'data_esclarecimento')::date between current_date and current_date + 2),
    'sem_responsavel', count(*) filter (where responsavel_id is null and (data_disputa is null or data_disputa >= now()))
  ) from ativas;
$$;
revoke all on function public.licitacoes_indicadores(text) from public, anon;
grant execute on function public.licitacoes_indicadores(text) to authenticated, service_role;

-- Cron da análise automática (15 min). A edge escolhe até 2 cards por rodada.
select cron.unschedule('licitacao-analise-auto') where exists (select 1 from cron.job where jobname = 'licitacao-analise-auto');
select cron.schedule('licitacao-analise-auto', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/licitacao-analise-auto',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{}'::jsonb, timeout_milliseconds := 30000)
$$);

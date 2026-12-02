-- Alerta "médico respondeu" (campanha manual) lê a resposta antes de avisar (02/12/2026). O recebimento só marca o
-- médico como pendente; esta rotina chama alertas-equipe/respostas_pendentes a cada minuto, que espera 90 s, pede à IA
-- a classificação e avisa só interesse, pergunta ou indicação de colega. Recusa não vira aviso.
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'alertas-respostas-pendentes';
end $$;

select cron.schedule(
  'alertas-respostas-pendentes',
  '* * * * *',
  $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/alertas-equipe',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"acao":"respostas_pendentes"}'::jsonb, timeout_milliseconds := 120000)
  $cron$
);

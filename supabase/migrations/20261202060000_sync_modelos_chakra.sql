-- Status dos modelos da Meta (Chakra) a cada 15 min (02/12/2026).
-- Caso real: gss_retomada_resposta_v1/geral_v1 foram aprovados pela Meta, mas whatsapp_official_templates seguiu
-- "pending" porque o aviso de status do webhook não chegou e nada mais sincronizava. Sem o status aprovado, a sugestão
-- da IA fora das 24 h não saía (conversa-sugerir-resposta e conversas_sugestao_candidatas só usam modelo aprovado).
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'chakra-sync-modelos';
end $$;

select cron.schedule(
  'chakra-sync-modelos',
  '*/15 * * * *',
  $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/chakra-connect',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"action":"sync_templates"}'::jsonb, timeout_milliseconds := 60000)
  $cron$
);

-- Leitura automática dos contratos dos médicos (Projeto Ramone 5, 06/12/2026). Os 140 contratos que já estavam no Sigma
-- tiveram o texto extraído por script local; contrato anexado depois ficava sem texto e a IA não sabia dele. A edge
-- medico-contrato-ler lê o arquivo (PDF com texto, DOCX, ou OCR pelo Gemini quando é escaneado/imagem) e grava em
-- medico_documentos.texto_extraido; o gatilho trg_medico_contrato_fatiar (20261206100000) faz os trechos da busca.
-- Chamada na hora pelo front ao anexar e, para o que escapar, por cron a cada 10 min.

create table if not exists public.medico_contrato_leitura (
  documento_id uuid primary key references public.medico_documentos(id) on delete cascade,
  status text not null check (status in ('ok', 'sem_texto', 'erro')),
  metodo text check (metodo in ('texto', 'docx', 'ocr')),
  caracteres int,
  tentativas int not null default 0,
  erro text,
  lido_em timestamptz not null default now()
);
alter table public.medico_contrato_leitura enable row level security;
revoke all on public.medico_contrato_leitura from anon, authenticated;
grant select, insert, update, delete on public.medico_contrato_leitura to service_role;

-- Fila: contrato sem texto que ainda não foi tentado; erro com menos de 3 tentativas, 1 h depois da última.
-- 'sem_texto' só volta se p_ocr (havia sem chave do Gemini na hora).
create or replace function public.medico_contratos_para_ler(p_limite int default 3, p_ocr boolean default true)
returns table (id uuid, arquivo_path text, arquivo_nome text)
language sql stable security definer set search_path = public as $$
  select d.id, d.arquivo_path, d.arquivo_nome
    from medico_documentos d
    left join medico_contrato_leitura l on l.documento_id = d.id
   where d.tipo_documento = 'contrato_aditivo'
     and d.arquivo_path is not null
     and length(coalesce(d.texto_extraido, '')) < 200
     and (l.documento_id is null
          or (p_ocr and l.status = 'sem_texto' and l.metodo is distinct from 'ocr')
          or (l.status = 'erro' and l.tentativas < 3 and l.lido_em < now() - interval '1 hour'))
   order by (l.documento_id is null) desc, d.id
   limit greatest(1, least(coalesce(p_limite, 3), 20));
$$;
revoke all on function public.medico_contratos_para_ler(int, boolean) from public, anon, authenticated;
grant execute on function public.medico_contratos_para_ler(int, boolean) to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'medico-contratos-ler';
-- Minuto 7, 17, 27...: fora da contratos-ler-anexos (5-59/10) e da conversas-classificar (*/10), que dividem a cota
-- por minuto do Gemini.
select cron.schedule('medico-contratos-ler', '7-59/10 * * * *', $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/medico-contrato-ler',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"limite":3}'::jsonb, timeout_milliseconds := 150000);
$cron$);

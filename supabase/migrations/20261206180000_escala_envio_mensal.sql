-- Envio da escala do mês seguinte todo dia 20 (Projeto Ramone 2 · Parte B, Dr. Escala; 06/12/2026).
-- Pedido: "envio automático das escalas todo dia 20 com 'posso enviar?'". Cada envio configurado diz: qual hospital do
-- Dr. Escala (e quais setores), para quem (e-mails), a mensagem padrão, o formato (imagem, planilha ou os dois) e se
-- precisa de aprovação antes. A edge escala-envio roda todo dia: no dia do envio cria a execução do mês seguinte e, se
-- precisar de aprovação, avisa no sino quem aprova; sem aprovação, envia direto. E-mail pelo Resend (o mesmo do
-- financeiro). WhatsApp entra depois, quando a Meta aprovar o modelo.

create table if not exists public.escala_envios (
  id uuid primary key default gen_random_uuid(),
  nome text not null check (length(btrim(nome)) >= 3),
  local_id int not null,
  setores text[],                                   -- nulo ou vazio = todos os setores do hospital
  destinatarios jsonb not null default '[]'::jsonb, -- [{ "nome": "...", "email": "..." }]
  assunto text not null,
  mensagem text not null,
  formato text not null default 'imagem' check (formato in ('imagem', 'planilha', 'ambos')),
  precisa_aprovacao boolean not null default true,
  aprovador_id uuid references auth.users(id) on delete set null,
  dia_envio int not null default 20 check (dia_envio between 1 and 28),
  ativo boolean not null default true,
  criado_por uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.escala_envio_execucoes (
  id uuid primary key default gen_random_uuid(),
  envio_id uuid not null references public.escala_envios(id) on delete cascade,
  mes date not null,                                -- 1º dia do mês da escala enviada
  status text not null check (status in ('aguardando_aprovacao', 'enviando', 'enviado', 'erro', 'descartado')),
  plantoes int,
  furos int,
  destinatarios jsonb,
  aprovado_por uuid references auth.users(id) on delete set null,
  aprovado_em timestamptz,
  enviado_em timestamptz,
  erro text,
  created_at timestamptz not null default now(),
  unique (envio_id, mes)
);

-- Quem configura e aprova: admin, diretoria e quem tem o módulo de escalas.
create or replace function public.pode_gerir_envio_escala(p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.has_role(p_user, 'admin') or public.has_role(p_user, 'diretoria')
      or exists (select 1 from public.user_roles r join public.permissoes p on p.perfil = r.role
                  where r.user_id = p_user and p.modulo = 'escalas' and p.acao = 'visualizar' and p.ativo);
$$;
revoke all on function public.pode_gerir_envio_escala(uuid) from public, anon;
grant execute on function public.pode_gerir_envio_escala(uuid) to authenticated, service_role;

alter table public.escala_envios enable row level security;
alter table public.escala_envio_execucoes enable row level security;
drop policy if exists "escala_envios: equipe de escala" on public.escala_envios;
create policy "escala_envios: equipe de escala" on public.escala_envios for all to authenticated
  using (public.pode_gerir_envio_escala(auth.uid())) with check (public.pode_gerir_envio_escala(auth.uid()));
-- Execuções: só leitura na tela; quem cria e muda é a edge (service role).
drop policy if exists "escala_envio_execucoes: equipe de escala le" on public.escala_envio_execucoes;
create policy "escala_envio_execucoes: equipe de escala le" on public.escala_envio_execucoes for select to authenticated
  using (public.pode_gerir_envio_escala(auth.uid()));
grant select, insert, update, delete on public.escala_envios to authenticated, service_role;
grant select on public.escala_envio_execucoes to authenticated;
grant select, insert, update, delete on public.escala_envio_execucoes to service_role;

create or replace function public.trg_escala_envios_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end; $$;
drop trigger if exists trg_escala_envios_updated_at on public.escala_envios;
create trigger trg_escala_envios_updated_at before update on public.escala_envios
  for each row execute function public.trg_escala_envios_updated_at();

select cron.unschedule(jobid) from cron.job where jobname = 'escala-envio-diario';
-- 8h de Brasília (11h UTC): a sincronização das 6h do Dr. Escala já rodou.
select cron.schedule('escala-envio-diario', '0 11 * * *', $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/escala-envio',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"acao":"rodada"}'::jsonb, timeout_milliseconds := 150000);
$cron$);

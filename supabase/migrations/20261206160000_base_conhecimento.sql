-- Base de conhecimento das reuniões e atas (Projeto Ramone 10, 06/12/2026). Reunião de 02/12: as reuniões gravadas
-- (diretoria, deliberação, reuniões do João) ficam no e-mail da Ramone e ninguém acha depois. Aqui o sócio sobe a
-- gravação, a transcrição ou a ata; a edge conhecimento-ler extrai o texto (PDF, DOCX, texto, imagem por OCR, áudio
-- transcrito pelo Gemini) e o gatilho corta em trechos com busca em português sem acento. O Claude dos sócios busca
-- pela ferramenta conhecimento_buscar (domínio "conhecimento"). Ata ligada a um médico aparece na ficha dele.
--
-- Acesso: só admin e diretoria (os sócios). Reunião de diretoria é sigilosa: nem a equipe operacional vê.
-- Regra da Ramone: o que sai de conversa ("a Bahia não paga em dia") é sinal de atenção, não verdade absoluta.

insert into storage.buckets (id, name, public) values ('conhecimento', 'conhecimento', false)
on conflict (id) do nothing;

create or replace function public.pode_ver_conhecimento(p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.has_role(p_user, 'admin') or public.has_role(p_user, 'diretoria');
$$;
revoke all on function public.pode_ver_conhecimento(uuid) from public, anon;
grant execute on function public.pode_ver_conhecimento(uuid) to authenticated, service_role;

drop policy if exists "conhecimento: socios leem" on storage.objects;
drop policy if exists "conhecimento: socios sobem" on storage.objects;
drop policy if exists "conhecimento: socios apagam" on storage.objects;
create policy "conhecimento: socios leem" on storage.objects for select to authenticated
  using (bucket_id = 'conhecimento' and public.pode_ver_conhecimento(auth.uid()));
create policy "conhecimento: socios sobem" on storage.objects for insert to authenticated
  with check (bucket_id = 'conhecimento' and public.pode_ver_conhecimento(auth.uid()));
create policy "conhecimento: socios apagam" on storage.objects for delete to authenticated
  using (bucket_id = 'conhecimento' and public.pode_ver_conhecimento(auth.uid()));

create table if not exists public.conhecimento_documentos (
  id uuid primary key default gen_random_uuid(),
  tipo text not null check (tipo in ('reuniao', 'ata', 'contrato', 'outro')),
  titulo text not null check (length(btrim(titulo)) >= 3),
  data_evento date,
  participantes text,
  medico_id uuid references public.medicos(id) on delete set null,
  arquivo_path text,
  arquivo_nome text,
  texto text,
  leitura_status text not null default 'pendente' check (leitura_status in ('pendente', 'ok', 'sem_texto', 'erro')),
  leitura_metodo text,
  leitura_erro text,
  tentativas int not null default 0,
  lido_em timestamptz,
  criado_por uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (arquivo_path is not null or texto is not null)
);
create index if not exists conhecimento_documentos_medico_idx on public.conhecimento_documentos (medico_id) where medico_id is not null;

alter table public.conhecimento_documentos enable row level security;
drop policy if exists "conhecimento_documentos: socios" on public.conhecimento_documentos;
create policy "conhecimento_documentos: socios" on public.conhecimento_documentos for all to authenticated
  using (public.pode_ver_conhecimento(auth.uid())) with check (public.pode_ver_conhecimento(auth.uid()));
grant select, insert, update, delete on public.conhecimento_documentos to authenticated, service_role;

create or replace function public.trg_conhecimento_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end; $$;
drop trigger if exists trg_conhecimento_updated_at on public.conhecimento_documentos;
create trigger trg_conhecimento_updated_at before update on public.conhecimento_documentos
  for each row execute function public.trg_conhecimento_updated_at();

create table if not exists public.conhecimento_trechos (
  id bigserial primary key,
  documento_id uuid not null references public.conhecimento_documentos(id) on delete cascade,
  ordem int not null,
  texto text not null,
  tsv tsvector generated always as (public.contrato_tsv(texto)) stored,
  unique (documento_id, ordem)
);
create index if not exists conhecimento_trechos_tsv_idx on public.conhecimento_trechos using gin (tsv);
alter table public.conhecimento_trechos enable row level security;
revoke all on public.conhecimento_trechos from anon, authenticated;
grant select, insert, update, delete on public.conhecimento_trechos to service_role;
grant usage, select on sequence public.conhecimento_trechos_id_seq to service_role;

-- Mesmo corte de medico_contrato_fatiar: parágrafos juntados até ~1.500 caracteres.
create or replace function public.conhecimento_fatiar(p_documento_id uuid)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_texto text;
  v_par text;
  v_atual text := '';
  v_ordem int := 0;
begin
  delete from conhecimento_trechos where documento_id = p_documento_id;
  select texto into v_texto from conhecimento_documentos where id = p_documento_id;
  if length(coalesce(v_texto, '')) < 50 then return 0; end if;
  foreach v_par in array regexp_split_to_array(v_texto, E'\n\\s*\n') loop
    v_par := btrim(regexp_replace(v_par, E'\\s+', ' ', 'g'));
    continue when v_par = '';
    while length(v_par) > 1500 loop
      if v_atual <> '' then
        insert into conhecimento_trechos (documento_id, ordem, texto) values (p_documento_id, v_ordem, v_atual);
        v_ordem := v_ordem + 1; v_atual := '';
      end if;
      insert into conhecimento_trechos (documento_id, ordem, texto) values (p_documento_id, v_ordem, left(v_par, 1500));
      v_ordem := v_ordem + 1;
      v_par := substr(v_par, 1501);
    end loop;
    if length(v_atual) + length(v_par) + 1 > 1500 and v_atual <> '' then
      insert into conhecimento_trechos (documento_id, ordem, texto) values (p_documento_id, v_ordem, v_atual);
      v_ordem := v_ordem + 1; v_atual := '';
    end if;
    v_atual := btrim(v_atual || ' ' || v_par);
  end loop;
  if v_atual <> '' then
    insert into conhecimento_trechos (documento_id, ordem, texto) values (p_documento_id, v_ordem, v_atual);
    v_ordem := v_ordem + 1;
  end if;
  return v_ordem;
end; $$;
revoke all on function public.conhecimento_fatiar(uuid) from public, anon, authenticated;
grant execute on function public.conhecimento_fatiar(uuid) to service_role;

create or replace function public.trg_conhecimento_fatiar() returns trigger
language plpgsql security definer set search_path = public as $$
begin perform public.conhecimento_fatiar(new.id); return new; end; $$;
drop trigger if exists trg_conhecimento_fatiar on public.conhecimento_documentos;
create trigger trg_conhecimento_fatiar after insert or update of texto on public.conhecimento_documentos
  for each row execute function public.trg_conhecimento_fatiar();

-- Busca: tela (sócio logado) e agente (service role, auth.uid() nulo). Todos os termos primeiro; "qualquer termo" se
-- não achar. Desempate fixo (id) para o hash do agente.
create or replace function public.conhecimento_buscar(p_consulta text, p_tipo text default null, p_medico_id uuid default null, p_limite int default 8)
returns table (documento_id uuid, titulo text, tipo text, data_evento date, medico_id uuid, ordem int, trecho text, relevancia real)
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if auth.uid() is not null and not public.pode_ver_conhecimento(auth.uid()) then
    raise exception 'sem permissão para a base de conhecimento';
  end if;
  return query
  with q as (select websearch_to_tsquery('portuguese', public.unaccent('public.unaccent', p_consulta)) as tq),
  base as (
    select t.* from conhecimento_trechos t join conhecimento_documentos d on d.id = t.documento_id
     where (p_tipo is null or d.tipo = p_tipo) and (p_medico_id is null or d.medico_id = p_medico_id)
  ),
  q2 as (
    select case when exists (select 1 from base b, q where b.tsv @@ q.tq) then (select tq from q)
                else (select to_tsquery('portuguese', string_agg(lexema, ' | '))
                        from unnest(tsvector_to_array(public.contrato_tsv(p_consulta))) lexema) end as tq
  )
  select b.documento_id, d.titulo, d.tipo, d.data_evento, d.medico_id, b.ordem, b.texto, ts_rank_cd(b.tsv, q2.tq)::real
    from base b join conhecimento_documentos d on d.id = b.documento_id cross join q2
   where q2.tq is not null and b.tsv @@ q2.tq
   order by ts_rank_cd(b.tsv, q2.tq) desc, b.id
   limit greatest(1, least(coalesce(p_limite, 8), 20));
end; $$;
revoke all on function public.conhecimento_buscar(text, text, uuid, int) from public, anon;
grant execute on function public.conhecimento_buscar(text, text, uuid, int) to authenticated, service_role;

-- Fila da leitura: arquivo ainda sem texto; erro com menos de 3 tentativas, 1 h depois da última.
create or replace function public.conhecimento_para_ler(p_limite int default 2)
returns table (id uuid, arquivo_path text, arquivo_nome text)
language sql stable security definer set search_path = public as $$
  select d.id, d.arquivo_path, d.arquivo_nome from conhecimento_documentos d
   where d.arquivo_path is not null
     and (d.leitura_status = 'pendente'
          or (d.leitura_status = 'erro' and d.tentativas < 3 and d.lido_em < now() - interval '1 hour'))
   order by (d.leitura_status = 'pendente') desc, d.created_at, d.id
   limit greatest(1, least(coalesce(p_limite, 2), 10));
$$;
revoke all on function public.conhecimento_para_ler(int) from public, anon, authenticated;
grant execute on function public.conhecimento_para_ler(int) to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'conhecimento-ler';
-- Minuto 9, 19, 29...: fora das outras leituras que dividem a cota por minuto do Gemini.
select cron.schedule('conhecimento-ler', '9-59/10 * * * *', $cron$
  select net.http_post(
    url := 'https://zupsbgtoeoixfokzkjro.supabase.co/functions/v1/conhecimento-ler',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sigzap_outbox_worker_service_role' limit 1)),
    body := '{"limite":2}'::jsonb, timeout_milliseconds := 150000);
$cron$);

-- O domínio do agente nasce sem papel nenhum (protocolo §3i): o admin libera em Configurações › Agente do Sigma.

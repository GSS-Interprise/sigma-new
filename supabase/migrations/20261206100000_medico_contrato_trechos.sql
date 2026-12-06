-- IA responde sobre o contrato de um médico (Projeto Ramone 5, 06/12/2026). Critério de aceite da Ramone: "perguntar
-- à IA sobre o contrato de um médico e ter a resposta com o trecho do contrato".
--
-- Os contratos dos médicos são medico_documentos do tipo contrato_aditivo; o texto foi extraído dos PDFs em 06/12 para
-- medico_documentos.texto_extraido (139 de 140; 1 é PDF escaneado). Aqui o texto vira trechos de até ~1.500 caracteres
-- com busca em português sem acento, no mesmo molde de contrato_texto_trechos (contratos com hospitais). Um gatilho
-- refaz os trechos sempre que o texto de um contrato muda. Leitura só pelo service role (domínio do agente).

create table if not exists public.medico_contrato_trechos (
  id bigserial primary key,
  documento_id uuid not null references public.medico_documentos(id) on delete cascade,
  medico_id uuid not null,
  ordem int not null,
  texto text not null,
  tsv tsvector generated always as (public.contrato_tsv(texto)) stored,
  unique (documento_id, ordem)
);
create index if not exists medico_contrato_trechos_tsv_idx on public.medico_contrato_trechos using gin (tsv);
create index if not exists medico_contrato_trechos_medico_idx on public.medico_contrato_trechos (medico_id);

alter table public.medico_contrato_trechos enable row level security;
revoke all on public.medico_contrato_trechos from anon, authenticated;
grant select, insert, update, delete on public.medico_contrato_trechos to service_role;
grant usage, select on sequence public.medico_contrato_trechos_id_seq to service_role;

-- Fatia por parágrafo, juntando parágrafos até ~1.500 caracteres (parágrafo maior que isso vira um trecho só, cortado
-- em pedaços de 1.500). A cláusula costuma caber inteira num trecho.
create or replace function public.medico_contrato_fatiar(p_documento_id uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_doc record;
  v_par text;
  v_atual text := '';
  v_ordem int := 0;
begin
  delete from medico_contrato_trechos where documento_id = p_documento_id;
  select id, medico_id, texto_extraido into v_doc from medico_documentos
   where id = p_documento_id and tipo_documento = 'contrato_aditivo';
  if v_doc.id is null or length(coalesce(v_doc.texto_extraido, '')) < 200 then return 0; end if;

  foreach v_par in array regexp_split_to_array(v_doc.texto_extraido, E'\n\\s*\n') loop
    v_par := btrim(regexp_replace(v_par, E'\\s+', ' ', 'g'));
    continue when v_par = '';
    while length(v_par) > 1500 loop
      if v_atual <> '' then
        insert into medico_contrato_trechos (documento_id, medico_id, ordem, texto) values (v_doc.id, v_doc.medico_id, v_ordem, v_atual);
        v_ordem := v_ordem + 1; v_atual := '';
      end if;
      insert into medico_contrato_trechos (documento_id, medico_id, ordem, texto) values (v_doc.id, v_doc.medico_id, v_ordem, left(v_par, 1500));
      v_ordem := v_ordem + 1;
      v_par := substr(v_par, 1501);
    end loop;
    if length(v_atual) + length(v_par) + 1 > 1500 and v_atual <> '' then
      insert into medico_contrato_trechos (documento_id, medico_id, ordem, texto) values (v_doc.id, v_doc.medico_id, v_ordem, v_atual);
      v_ordem := v_ordem + 1; v_atual := '';
    end if;
    v_atual := btrim(v_atual || ' ' || v_par);
  end loop;
  if v_atual <> '' then
    insert into medico_contrato_trechos (documento_id, medico_id, ordem, texto) values (v_doc.id, v_doc.medico_id, v_ordem, v_atual);
    v_ordem := v_ordem + 1;
  end if;
  return v_ordem;
end;
$$;
revoke all on function public.medico_contrato_fatiar(uuid) from public, anon, authenticated;
grant execute on function public.medico_contrato_fatiar(uuid) to service_role;

create or replace function public.trg_medico_contrato_fatiar()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.medico_contrato_fatiar(new.id);
  return new;
end;
$$;

drop trigger if exists trg_medico_contrato_fatiar on public.medico_documentos;
create trigger trg_medico_contrato_fatiar
  after insert or update of texto_extraido, tipo_documento, medico_id on public.medico_documentos
  for each row when (new.tipo_documento = 'contrato_aditivo')
  execute function public.trg_medico_contrato_fatiar();

-- Busca: os trechos mais relevantes dos contratos de alguns médicos. Mesmo comportamento de contratos_buscar_trechos:
-- todos os termos primeiro, "qualquer termo" se não achar; desempate fixo (id) para o hash do agente.
create or replace function public.medico_contrato_buscar_trechos(p_consulta text, p_medico_ids uuid[], p_limite int default 8)
returns table (medico_id uuid, documento_id uuid, arquivo text, ordem int, trecho text, relevancia real)
language sql stable security definer set search_path = public, extensions as $$
  with q as (select websearch_to_tsquery('portuguese', public.unaccent('public.unaccent', p_consulta)) as tq),
  q2 as (
    select case when exists (select 1 from medico_contrato_trechos t, q where t.tsv @@ q.tq and t.medico_id = any(p_medico_ids))
                then (select tq from q)
                else (select to_tsquery('portuguese', string_agg(lexema, ' | '))
                        from unnest(tsvector_to_array(public.contrato_tsv(p_consulta))) lexema) end as tq
  )
  select t.medico_id, t.documento_id, d.arquivo_nome, t.ordem, t.texto, ts_rank_cd(t.tsv, q2.tq)::real
    from medico_contrato_trechos t
    join medico_documentos d on d.id = t.documento_id
    cross join q2
   where q2.tq is not null and t.tsv @@ q2.tq and t.medico_id = any(p_medico_ids)
   order by ts_rank_cd(t.tsv, q2.tq) desc, t.id
   limit greatest(1, least(coalesce(p_limite, 8), 20));
$$;
revoke all on function public.medico_contrato_buscar_trechos(text, uuid[], int) from public, anon, authenticated;
grant execute on function public.medico_contrato_buscar_trechos(text, uuid[], int) to service_role;

-- Carga dos contratos que já têm texto.
select public.medico_contrato_fatiar(id) from public.medico_documentos where tipo_documento = 'contrato_aditivo';

-- Médicos com contrato no Sigma cujo nome tem todas as palavras da busca (sem acento, sem caixa). Para a ferramenta
-- contratos_medico achar "Sandra Ercinel" ou "joao da silva" sem depender de acento.
create or replace function public.agente_medicos_com_contrato(p_busca text)
returns table (medico_id uuid, nome text, contratos int, com_texto int)
language sql stable security definer set search_path = public, extensions as $$
  select m.id, m.nome_completo, count(d.id)::int, count(d.id) filter (where length(coalesce(d.texto_extraido, '')) >= 200)::int
    from medicos m
    join medico_documentos d on d.medico_id = m.id and d.tipo_documento = 'contrato_aditivo'
   where not exists (
     select 1 from unnest(regexp_split_to_array(lower(public.unaccent('public.unaccent', btrim(p_busca))), E'\s+')) p
      where length(p) >= 2 and lower(public.unaccent('public.unaccent', coalesce(m.nome_completo, ''))) not like '%' || p || '%')
   group by m.id, m.nome_completo
   order by m.nome_completo, m.id
   limit 20;
$$;
revoke all on function public.agente_medicos_com_contrato(text) from public, anon, authenticated;
grant execute on function public.agente_medicos_com_contrato(text) to service_role;

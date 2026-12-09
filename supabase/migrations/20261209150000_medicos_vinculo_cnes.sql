-- Quem do corpo clínico tem (ou teve, na última consulta) vínculo no CNES com um estabelecimento (09/12/2026). Complementa
-- medicos_do_hospital: a escala só mostra onde o médico fez plantão pela GSS; o CNES mostra onde ele trabalha em
-- qualquer lugar (o Raul perguntou pelo "Bahia Sul Mulher", que não está em nenhuma escala, mas está no CNES de 16 médicos).
-- Os vínculos vêm de medico_cnes.vinculos (a consulta do botão "Buscar no CNES" da ficha), ligados por medicos.lead_id.
--
-- Busca tolerante à grafia: compara só letras e números, sem acento e SEM a letra "h". O CNES grafa "BAIA SUL MULHER" e
-- a equipe escreve "Bahia Sul Mulher"; tirando o "h" dos dois lados, um casa com o outro. O falso positivo possível é
-- raro e aparece com o nome do estabelecimento ao lado, para a pessoa conferir.
create or replace function public.medicos_vinculo_cnes(p_hospital text, p_limite int default 200)
returns table (medico_id uuid, nome text, estabelecimento text, municipio text, uf text, cbo text, competencia text)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_busca text := regexp_replace(lower(imm_unaccent(coalesce(p_hospital, ''))), 'h|[^a-z0-9]', '', 'g');
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if auth.uid() is null then raise exception 'authentication_required'; end if;
    if not public.has_permission(auth.uid(), 'medicos', 'visualizar') then raise exception 'sem_permissao'; end if;
  end if;
  if length(v_busca) < 3 then raise exception 'informe ao menos 3 letras do hospital'; end if;

  return query
  select distinct on (m.id, v->>'estabelecimento')
         m.id, m.nome_completo, v->>'estabelecimento', v->>'municipio', v->>'uf', v->>'cbo', c.competencia
    from medico_cnes c
    join medicos m on m.lead_id = c.lead_id
    cross join lateral jsonb_array_elements(coalesce(c.vinculos, '[]'::jsonb)) v
   where regexp_replace(lower(imm_unaccent(coalesce(v->>'estabelecimento', '') || ' ' || coalesce(v->>'municipio', ''))),
                        'h|[^a-z0-9]', '', 'g') like '%' || v_busca || '%'
   order by m.id, v->>'estabelecimento'
   limit greatest(1, least(coalesce(p_limite, 200), 500));
end $$;

revoke all on function public.medicos_vinculo_cnes(text, int) from public, anon;
grant execute on function public.medicos_vinculo_cnes(text, int) to authenticated, service_role;

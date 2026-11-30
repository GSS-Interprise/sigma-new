-- Estratégia de público por UF na criação da campanha (Raul, 30/11/2026).
-- Caso de origem: campanha de eletrofisiologia "chamar primeiro todos de fora do RS, o RS só depois". O dono escreve
-- isso no "Algo especial nesta campanha?" do assistente; a IA (edge campanha-assistente-ia) devolve ufs_primeiro e
-- ufs_depois, que o assistente grava em campanhas.briefing_ia->'estrategia_publico'.
-- Aqui o banco transforma a regra em ONDA por lead: onda 1 sai antes, onda 2 só depois que a 1 acabar. O disparo
-- (campanha-disparo-processor e campanha-disparo-burst) ordena por onda antes da data. Nenhum médico é excluído:
-- quem não deve receber sai do público no próprio assistente.

alter table public.campanha_leads add column if not exists onda smallint not null default 1;
comment on column public.campanha_leads.onda is
  'Ordem do 1º contato: 1 sai antes, 2 depois. Vem de campanhas.briefing_ia->estrategia_publico (UF do lead).';

-- Regra pura, testável: UF do lead + estratégia -> onda.
-- Lead sem UF fica na onda 2 quando há estratégia: pode ser justamente da UF que o dono quis deixar para depois.
create or replace function public.campanha_onda_por_uf(p_estrategia jsonb, p_uf text)
returns smallint
language sql
immutable
as $$
  with r as (
    select
      coalesce(array(select upper(trim(x)) from jsonb_array_elements_text(
        case when jsonb_typeof(p_estrategia->'ufs_primeiro') = 'array' then p_estrategia->'ufs_primeiro' else '[]'::jsonb end) x), '{}') as primeiro,
      coalesce(array(select upper(trim(x)) from jsonb_array_elements_text(
        case when jsonb_typeof(p_estrategia->'ufs_depois') = 'array' then p_estrategia->'ufs_depois' else '[]'::jsonb end) x), '{}') as depois,
      nullif(upper(trim(coalesce(p_uf, ''))), '') as uf
  )
  select case
    when cardinality(primeiro) = 0 and cardinality(depois) = 0 then 1
    when uf is null then 2
    when uf = any(depois) then 2
    when cardinality(primeiro) > 0 and not (uf = any(primeiro)) then 2
    else 1
  end::smallint
  from r;
$$;

-- Na entrada do lead na campanha (criação pelo assistente ou "adicionar médicos" depois), a onda sai da estratégia.
-- Só mexe quando a linha chega com a onda padrão: quem grava uma onda explícita manda.
create or replace function public.campanha_leads_definir_onda()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_estrategia jsonb;
  v_uf text;
begin
  if new.onda is distinct from 1 then
    return new;
  end if;
  select c.briefing_ia->'estrategia_publico' into v_estrategia from campanhas c where c.id = new.campanha_id;
  if v_estrategia is null or jsonb_typeof(v_estrategia) <> 'object' then
    return new;
  end if;
  select l.uf into v_uf from leads l where l.id = new.lead_id;
  new.onda := public.campanha_onda_por_uf(v_estrategia, v_uf);
  return new;
end;
$$;

drop trigger if exists trg_campanha_leads_onda on public.campanha_leads;
create trigger trg_campanha_leads_onda
  before insert on public.campanha_leads
  for each row execute function public.campanha_leads_definir_onda();

-- Fila do 1º contato: mesma ordem que o disparo usa (onda, data, id).
create index if not exists idx_campanha_leads_fila_onda
  on public.campanha_leads (campanha_id, onda, created_at, id)
  where status = 'frio' and envio_status in ('not_sent', 'retry_wait');

grant execute on function public.campanha_onda_por_uf(jsonb, text) to authenticated, service_role;

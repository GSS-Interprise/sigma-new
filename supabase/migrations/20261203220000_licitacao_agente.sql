-- @agente nos comentários do card de licitação (P8 da Ramone, 03/12/2026). Edge: licitacao-agente.
--   - licitacoes_atividades ganha o tipo 'agente': a resposta do agente no card. user_id fica nulo; valor_antigo guarda
--     o id do comentário com a pergunta (uma resposta por pergunta) e valor_novo o estado (pensando, pronto, erro).
--   - licitacao_edital_paginas: o texto de cada página dos PDFs do card, lido uma vez só (o PDF não muda; ler de novo a
--     cada pergunta gastaria o processamento da edge).

alter table public.licitacoes_atividades drop constraint if exists licitacoes_atividades_tipo_check;
alter table public.licitacoes_atividades add constraint licitacoes_atividades_tipo_check
  check (tipo = any (array['comentario', 'status_alterado', 'campo_atualizado', 'anexo_adicionado', 'tarefa', 'agente']));

create unique index if not exists licitacoes_atividades_agente_pergunta_idx
  on public.licitacoes_atividades (valor_antigo) where tipo = 'agente';

create table if not exists public.licitacao_edital_paginas (
  bucket text not null,
  path text not null,
  pagina int not null,
  texto text not null,
  lido_em timestamptz not null default now(),
  primary key (bucket, path, pagina)
);
alter table public.licitacao_edital_paginas enable row level security;
revoke all on public.licitacao_edital_paginas from public, anon, authenticated;
grant all on public.licitacao_edital_paginas to service_role;

-- A edge troca o "Lendo o edital…" pela resposta: a trava de edição deixava só comentário mudar de texto. A resposta do
-- agente muda só pela service role (auth.uid() nulo); pela tela, ninguém edita.
create or replace function public.licitacao_atividade_edicao_trg()
returns trigger language plpgsql as $$
begin
  if new.descricao is distinct from old.descricao then
    if old.tipo = 'agente' and auth.uid() is null then
      null;
    elsif old.tipo <> 'comentario' then
      raise exception 'Só comentário pode ser editado';
    -- service role (auth.uid() nulo) passa; pela tela, só o autor ou o admin
    elsif auth.uid() is not null and auth.uid() is distinct from old.user_id and not is_admin(auth.uid()) then
      raise exception 'Só quem escreveu o comentário pode editá-lo';
    else
      new.editado_em := now();
    end if;
  end if;
  -- autoria e data não mudam
  new.user_id := old.user_id;
  new.created_at := old.created_at;
  new.licitacao_id := old.licitacao_id;
  return new;
end $$;

-- Rotina própria no worker da VPS (ia_claude_licitacao_agente, Sonnet, até 120 kB): a genérica
-- ia_claude_sugerir_resposta corta o pedido em 24 mil caracteres, e o Claude via só 8 páginas do edital.
-- O pedido leva o texto do edital (não é dado pessoal), mas segue a regra das outras: payload limpo ao concluir e o
-- tipo escondido da tela da fila.
create or replace function public.rotina_pedir(p_tipo text, p_payload jsonb default '{}'::jsonb)
returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare v_id uuid;
begin
  if auth.uid() is null and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'authentication_required';
  end if;
  if p_tipo not in ('ping', 'lifeshub_lista', 'drescala_escalas',
                    'ia_claude_situacao', 'ia_claude_login', 'ia_claude_codigo', 'ia_claude_teste', 'ia_claude_sair',
                    'ia_claude_assistente_campanha', 'ia_claude_sugerir_resposta', 'ia_claude_robo_sigma',
                    'ia_claude_licitacao_agente') then
    raise exception 'rotina_desconhecida: %', p_tipo;
  end if;
  if p_tipo like 'ia\_claude\_%' and auth.uid() is not null and not public.is_admin(auth.uid()) then
    raise exception 'so_administrador';
  end if;
  insert into rotina_pedidos (tipo, payload) values (p_tipo, coalesce(p_payload, '{}'::jsonb)) returning id into v_id;
  return v_id;
end;
$function$;

create or replace function public.rotina_concluir(p_id uuid, p_ok boolean, p_resultado jsonb, p_erro text)
returns void language sql security definer set search_path to 'public' as $function$
  update rotina_pedidos
     set status = case when p_ok then 'feito' else 'erro' end,
         resultado = p_resultado, erro = left(p_erro, 2000), concluido_em = now(),
         payload = case when tipo in ('ia_claude_codigo', 'ia_claude_sugerir_resposta', 'ia_claude_robo_sigma', 'ia_claude_licitacao_agente')
                        then '{}'::jsonb else payload end
   where id = p_id and status = 'executando';
$function$;

drop policy if exists rotina_pedidos_ler on public.rotina_pedidos;
create policy rotina_pedidos_ler on public.rotina_pedidos for select to authenticated
  using (tipo not in ('ia_claude_sugerir_resposta', 'ia_claude_robo_sigma', 'ia_claude_licitacao_agente'));

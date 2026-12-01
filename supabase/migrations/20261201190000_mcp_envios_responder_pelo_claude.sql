-- Responder pelo Claude (T2/T3 de docs/arquitetura/responder-pelo-claude.md, 01/12/2026).
-- Envio em duas etapas pelo MCP dos sócios: conversa_preparar_resposta grava um pedido "preparado" com o texto exato e
-- um código; conversa_enviar, com o código, manda pelo mesmo whatsapp-oficial-send da tela e grava o rastro.
-- Só envia quem estiver em agente_envio_liberados (nasce vazio: ler não dá direito de mandar).

create table if not exists public.agente_envio_liberados (
  user_id uuid primary key references auth.users(id) on delete cascade,
  liberado_por uuid references auth.users(id),
  liberado_em timestamptz not null default now(),
  observacao text
);
alter table public.agente_envio_liberados enable row level security;
-- só o admin vê e mexe (a tela de Configurações vem depois); o sigma-mcp lê com a service role
drop policy if exists agente_envio_liberados_admin on public.agente_envio_liberados;
create policy agente_envio_liberados_admin on public.agente_envio_liberados for all to authenticated
  using (public.is_admin(auth.uid())) with check (public.is_admin(auth.uid()));
grant select, insert, update, delete on public.agente_envio_liberados to authenticated;
grant all on public.agente_envio_liberados to service_role;

create table if not exists public.mcp_envios (
  id uuid primary key default gen_random_uuid(),
  tipo text not null default 'resposta' check (tipo in ('resposta', 'aviso_equipe')),
  user_id uuid not null references auth.users(id),
  token_id uuid,
  conversation_id uuid references public.sigzap_conversations(id),
  sugestao_id uuid references public.conversa_sugestoes(id),
  texto text not null check (length(texto) between 1 and 1000),
  editado boolean not null default false,
  -- código de confirmação: só o hash fica no banco; vale 10 minutos e uma vez
  codigo_hash text not null,
  expira_em timestamptz not null,
  -- última mensagem do contato quando a prévia foi feita: se ele escrever depois, o envio é recusado (prévia velha)
  ultima_do_contato_em timestamptz,
  status text not null default 'preparado' check (status in ('preparado', 'enviado', 'recusado', 'erro', 'expirado')),
  motivo text,
  mensagem_id text,
  criado_em timestamptz not null default now(),
  enviado_em timestamptz
);
create index if not exists mcp_envios_user_idx on public.mcp_envios (user_id, criado_em desc);
create index if not exists mcp_envios_conversa_idx on public.mcp_envios (conversation_id, criado_em desc);
alter table public.mcp_envios enable row level security;
drop policy if exists mcp_envios_ler on public.mcp_envios;
create policy mcp_envios_ler on public.mcp_envios for select to authenticated
  using (user_id = auth.uid() or public.is_admin(auth.uid()));
grant select on public.mcp_envios to authenticated;
grant all on public.mcp_envios to service_role;

-- Assumir a conversa em nome de alguém (o mesmo que conversa_assumir faz para quem envia pela tela): a IA da campanha
-- para com esse lead e o envio fica com dono. Só a service role chama (o sigma-mcp, depois de enviar).
create or replace function public.conversa_assumir_por(p_conversation_id uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_lead uuid;
begin
  update sigzap_conversations
     set assigned_user_id = coalesce(assigned_user_id, p_user), assigned_at = coalesce(assigned_at, now()), updated_at = now()
   where id = p_conversation_id
  returning lead_id into v_lead;
  if v_lead is not null then
    update campanha_leads cl
       set humano_assumiu = true, assumido_por = coalesce(cl.assumido_por, p_user), assumido_em = coalesce(cl.assumido_em, now()), updated_at = now()
      from campanhas c
     where c.id = cl.campanha_id and cl.lead_id = v_lead and c.status in ('ativa', 'pausada') and coalesce(cl.humano_assumiu, false) = false;
  end if;
end $$;
revoke all on function public.conversa_assumir_por(uuid, uuid) from public, anon, authenticated;
grant execute on function public.conversa_assumir_por(uuid, uuid) to service_role;

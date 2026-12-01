-- Modo rascunho da IA da campanha (T6 de docs/arquitetura/responder-pelo-claude.md, 01/12/2026).
-- Com ia_modo = 'rascunho', a IA da campanha escreve a resposta e NÃO envia: grava em conversa_sugestoes (tipo
-- 'ia_campanha'), que vira a sugestão no Painel de conversas, em Conversas e no Claude dos sócios. A pessoa aprova ou
-- edita e envia (a IA continua na conversa depois). Sem ninguém mexer em ia_rascunho_espera_min minutos, a rotina
-- conversas-sugestoes-auto envia o rascunho como está; nulo = nunca sai sozinho.
-- A conversa com a IA em rascunho deixa de contar como "IA atendendo": é pendência da equipe até alguém aprovar.

alter table public.campanhas add column if not exists ia_modo text not null default 'automatico';
alter table public.campanhas drop constraint if exists campanhas_ia_modo_check;
alter table public.campanhas add constraint campanhas_ia_modo_check check (ia_modo in ('automatico', 'rascunho'));
alter table public.campanhas add column if not exists ia_rascunho_espera_min integer
  check (ia_rascunho_espera_min is null or ia_rascunho_espera_min between 1 and 1440);

alter table public.conversa_sugestoes drop constraint if exists conversa_sugestoes_tipo_check;
alter table public.conversa_sugestoes add constraint conversa_sugestoes_tipo_check check (tipo in ('texto', 'modelo', 'ia_campanha'));
alter table public.conversa_sugestoes add column if not exists campanha_lead_id uuid references public.campanha_leads(id) on delete set null;

CREATE OR REPLACE FUNCTION public.atendimento_aguardando_base(p_dias integer DEFAULT 7)
 RETURNS TABLE(conversation_id uuid, contato_nome text, contato_telefone text, lead_id uuid, numero text, numero_nome text, uso text, responsavel_id uuid, responsavel_nome text, esperando_desde timestamp with time zone, mensagens integer, ultima_mensagem text, ultima_em timestamp with time zone, ia_atuando boolean, contato_marcado text, contato_tipo text, prioridade boolean, categoria text, meta_min integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with conv as (
    select c.id, c.contact_id, c.lead_id, i.phone_number,
           regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g') as fone
    from sigzap_conversations c
    join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
    left join sigzap_contacts ct on ct.id = c.contact_id
    where c.last_message_at > now() - make_interval(days => greatest(1, least(p_dias, 30)))
  ),
  marco as (
    select cv.*,
           (select max(m.sent_at) from sigzap_messages m where m.conversation_id = cv.id and m.from_me) as ultima_nossa,
           e.encerrada_em
    from conv cv left join atendimento_encerradas e on e.conversation_id = cv.id
  ),
  pend as (
    select mc.*, x.desde, x.n, x.ultima_em, x.ultimo_texto
    from marco mc
    cross join lateral (
      select min(m.sent_at) desde, count(*)::int n, max(m.sent_at) ultima_em,
             (array_agg(coalesce(nullif(m.message_text, ''), '[' || m.message_type || ']') order by m.sent_at desc))[1] ultimo_texto
      from sigzap_messages m
      where m.conversation_id = mc.id and not m.from_me
        and m.sent_at > greatest(coalesce(mc.ultima_nossa, '-infinity'), coalesce(mc.encerrada_em, '-infinity'))
    ) x
    where x.n > 0
      and x.desde > now() - make_interval(days => greatest(1, least(p_dias, 30)))
      -- Fecho, recusa, descadastro e mensagem automática não esperam resposta (atendimento_nao_espera).
      and not public.atendimento_nao_espera(x.ultimo_texto)
  )
  select p.id, coalesce(nullif(trim(ac.nome), ''), nullif(trim(ct.contact_name), ''), l.nome, '+' || p.fone),
         p.fone, p.lead_id,
         p.phone_number, cc.display_name, cc.uso, cc.responsavel_id, pr.nome_completo,
         p.desde, p.n, left(p.ultimo_texto, 160), p.ultima_em,
         exists (
           select 1 from campanha_leads cl join campanhas ca on ca.id = cl.campanha_id
           where p.lead_id is not null and cl.lead_id = p.lead_id and ca.status = 'ativa'
             and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos') and coalesce(ca.ia_modo, 'automatico') = 'automatico'
             and cl.status in ('contatado', 'em_conversa', 'aquecido') and not coalesce(cl.humano_assumiu, false)),
         ac.nome, ac.tipo, coalesce(ac.prioridade, false),
         atendimento_categoria(ac.tipo, ac.prioridade),
         coalesce(rg.meta_min, rp.meta_min, 10)
  from pend p
  left join sigzap_contacts ct on ct.id = p.contact_id
  left join leads l on l.id = p.lead_id
  left join whatsapp_chakra_connections cc
    on regexp_replace(cc.phone_e164, '\D', '', 'g') = regexp_replace(p.phone_number, '\D', '', 'g')
  left join profiles pr on pr.id = cc.responsavel_id
  left join atendimento_contatos ac on ac.telefone = p.fone
  left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
  left join atendimento_regras rp on rp.categoria = 'padrao'
  order by p.desde, p.id
$function$
;

CREATE OR REPLACE FUNCTION public.conversas_painel_base(p_dias integer DEFAULT 7)
 RETURNS TABLE(conversation_id uuid, contato_nome text, contato_telefone text, lead_id uuid, numero text, numero_nome text, uso text, dono_numero text, assumido_por text, ultima_em timestamp with time zone, ultima_texto text, ultima_nossa boolean, esperando_desde timestamp with time zone, pendentes integer, ia_atuando boolean, campanha text, etapa_lead text, resultado text, resumo text, objecao text, categoria text, meta_min integer, fonte text, sugestao_id uuid, sugestao_texto text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_dias int := greatest(1, least(coalesce(p_dias, 7), 30));
begin
  return query
  with conv as (
    select c.id, c.contact_id, c.lead_id, c.assigned_user_id, i.phone_number,
           regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g') as fone
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
      join whatsapp_chakra_connections cx
        on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g') and cx.uso = 'prospeccao'
      left join sigzap_contacts ct on ct.id = c.contact_id
     where c.last_message_at > now() - make_interval(days => v_dias)
       and exists (select 1 from sigzap_messages m where m.conversation_id = c.id and not m.from_me
                    and m.sent_at > now() - make_interval(days => v_dias))
  ),
  ult as (
    select cv.*, u.sent_at as u_em, u.from_me as u_nossa,
           left(coalesce(nullif(u.message_text, ''), '[' || u.message_type || ']'), 180) as u_texto,
           (select max(m.sent_at) from sigzap_messages m where m.conversation_id = cv.id and m.from_me) as ultima_nossa_em,
           e.encerrada_em
      from conv cv
      cross join lateral (select m.sent_at, m.from_me, m.message_text, m.message_type from sigzap_messages m
                           where m.conversation_id = cv.id order by m.sent_at desc, m.id desc limit 1) u
      left join atendimento_encerradas e on e.conversation_id = cv.id
  ),
  pend as (
    select ul.*, x.desde, coalesce(x.n, 0) as n, x.ultimo_texto
      from ult ul
      left join lateral (
        select min(m.sent_at) desde, count(*)::int n,
               (array_agg(coalesce(nullif(m.message_text, ''), '[' || m.message_type || ']') order by m.sent_at desc))[1] ultimo_texto
          from sigzap_messages m
         where m.conversation_id = ul.id and not m.from_me
           and m.sent_at > greatest(coalesce(ul.ultima_nossa_em, '-infinity'), coalesce(ul.encerrada_em, '-infinity'))
      ) x on true
  ),
  cl as (
    -- O lead na campanha mais recente dele (etapa e se a IA está conversando).
    select distinct on (p.id) p.id as conv_id, ca.nome as campanha, c2.status::text as etapa,
           (ca.status = 'ativa' and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos') and coalesce(ca.ia_modo, 'automatico') = 'automatico'
             and c2.status in ('contatado', 'em_conversa', 'aquecido', 'quente') and not coalesce(c2.humano_assumiu, false)) as ia,
           c2.assumido_por
      from pend p
      join campanha_leads c2 on c2.lead_id = p.lead_id
      join campanhas ca on ca.id = c2.campanha_id
     where p.lead_id is not null
     order by p.id, c2.updated_at desc, c2.id
  ),
  cls as (
    select distinct on (p.id) p.id as conv_id, k.resultado, k.trecho, k.objecao
      from pend p join conversa_classificacao k on k.lead_id = p.lead_id
     where p.lead_id is not null
     order by p.id, k.classificado_em desc, k.id
  )
  select p.id,
         coalesce(nullif(trim(ac.nome), ''), nullif(trim(ct.contact_name), ''), l.nome, '+' || p.fone),
         p.fone, p.lead_id,
         p.phone_number, cc.display_name, cc.uso, pr.nome_completo,
         coalesce(pa.nome_completo, pc.nome_completo),
         p.u_em, p.u_texto, p.u_nossa,
         case when p.n > 0 and p.desde > now() - make_interval(days => v_dias) and not public.atendimento_nao_espera(p.ultimo_texto) then p.desde end,
         p.n,
         coalesce(cl.ia, false), cl.campanha, cl.etapa,
         cls.resultado, left(cls.trecho, 200), cls.objecao,
         atendimento_categoria(ac.tipo, ac.prioridade),
         coalesce(rg.meta_min, rp.meta_min, 10), 'sigma'::text, sg.id, sg.texto_sugerido
    from pend p
    left join sigzap_contacts ct on ct.id = p.contact_id
    left join leads l on l.id = p.lead_id
    left join whatsapp_chakra_connections cc
      on regexp_replace(cc.phone_e164, '\D', '', 'g') = regexp_replace(p.phone_number, '\D', '', 'g')
    left join profiles pr on pr.id = cc.responsavel_id
    left join profiles pa on pa.id = p.assigned_user_id
    left join cl on cl.conv_id = p.id
    left join profiles pc on pc.id = cl.assumido_por
    left join cls on cls.conv_id = p.id
    left join atendimento_contatos ac on ac.telefone = p.fone
    left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
    left join atendimento_regras rp on rp.categoria = 'padrao'
    -- Sugestão da IA (Ramone, 01/12: "tem que ter"): a última gerada depois da última fala do contato e ainda não enviada.
    left join lateral (
      select s.id, s.texto_sugerido from conversa_sugestoes s
       where s.conversation_id = p.id and s.tipo in ('texto', 'ia_campanha') and s.sent_at is null
         and s.created_at > coalesce(p.desde, p.u_em - interval '1 minute')
       order by s.created_at desc limit 1) sg on true
  union all
  -- Zenvia: médico que escreveu nos últimos p_dias (webhook), com a classificação da IA.
  select null::uuid, coalesce(l.nome, '+' || zv.tel), zv.tel, zv.lead_id,
         'zenvia', 'Zenvia', 'zenvia', null::text, null::text,
         zv.u_em, left(zv.u_texto, 180), zv.u_nossa,
         case when zv.n > 0 and zv.desde > now() - make_interval(days => v_dias)
                   and not public.atendimento_nao_espera(zv.ultimo_in) then zv.desde end,
         zv.n, false, null::text, null::text,
         k.resultado, left(coalesce(k.objecao_detalhe, k.trecho), 200), k.objecao, 'padrao', 10, 'zenvia', null::uuid, null::text
    from (
      select e.telefone_norm tel, max(e.lead_id::text)::uuid lead_id,
             (array_agg(e.evento_em order by e.evento_em desc))[1] u_em,
             (array_agg(coalesce(nullif(e.texto, ''), '[mensagem]') order by e.evento_em desc))[1] u_texto,
             (array_agg(e.direcao = 'OUT' order by e.evento_em desc))[1] u_nossa,
             max(e.evento_em) filter (where e.direcao = 'OUT') ultima_out,
             min(e.evento_em) filter (where e.direcao = 'IN') primeira_in
        from zenvia_eventos e
       where e.tipo = 'MESSAGE' and e.telefone_norm is not null and e.evento_em > now() - make_interval(days => 30)
       group by e.telefone_norm
      having bool_or(e.direcao = 'IN' and e.evento_em > now() - make_interval(days => v_dias))
    ) zb
    cross join lateral (
      select zb.*, x.desde, coalesce(x.n, 0) n, x.ultimo_in
        from (select min(i.evento_em) desde, count(*)::int n,
                     (array_agg(i.texto order by i.evento_em desc))[1] ultimo_in
                from zenvia_eventos i
               where i.tipo = 'MESSAGE' and i.direcao = 'IN' and i.telefone_norm = zb.tel
                 and i.evento_em > coalesce(zb.ultima_out, '-infinity')) x
    ) zv
    left join conversa_classificacao k on k.zenvia_telefone = zv.tel
    left join leads l on l.id = zv.lead_id
   order by 10 desc, 1;
end $function$
;

-- Rascunhos que já podem sair sozinhos: campanha ativa com espera definida, rascunho mais velho que a espera, ninguém
-- respondeu depois dele (nem a equipe nem o médico) e o lead não foi assumido. Só a service role chama.
create or replace function public.campanha_rascunhos_vencidos(p_limite integer default 10)
returns table (sugestao_id uuid, conversation_id uuid, texto text)
language sql stable security definer set search_path = public as $$
  select s.id, s.conversation_id, s.texto_sugerido
    from conversa_sugestoes s
    join campanha_leads cl on cl.id = s.campanha_lead_id
    join campanhas ca on ca.id = cl.campanha_id
   where s.tipo = 'ia_campanha' and s.sent_at is null
     and ca.status = 'ativa' and ca.ia_modo = 'rascunho' and ca.ia_rascunho_espera_min is not null
     and s.created_at < now() - make_interval(mins => ca.ia_rascunho_espera_min)
     and s.created_at > now() - interval '20 hours'
     and not coalesce(cl.humano_assumiu, false)
     and not exists (select 1 from sigzap_messages m where m.conversation_id = s.conversation_id and m.sent_at > s.created_at)
   order by s.created_at, s.id
   limit greatest(1, least(coalesce(p_limite, 10), 30));
$$;
revoke all on function public.campanha_rascunhos_vencidos(integer) from public, anon, authenticated;
grant execute on function public.campanha_rascunhos_vencidos(integer) to service_role;

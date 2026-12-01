-- Reunião com Heron e Ramone (01/12/2026): o mesmo médico atendido por outro número aparecia como "sem resposta" ou
-- "lead quente esperando há 13 dias". Quando a janela de 24 h cai, a equipe chama o médico por outro número (Duda 3490,
-- Vini 3119, Zenvia) e o painel olhava cada conversa sozinha. Caso da Dra. Raymarah: respondeu pela Zenvia, ganhou um
-- lead novo, e já estava no corpo clínico (o telefone dela estava só em telefones_adicionais do cadastro convertido).
-- Agora o painel olha o TELEFONE: qualquer mensagem da GSS para ele, de qualquer número, depois da fala do médico,
-- tira a espera e mostra "Respondido por <número>"; e telefone de quem já é do corpo clínico não é pendência.

-- Chave única de telefone BR: só dígitos, sem o 55, com o 9 do celular (11 dígitos).
create or replace function public.fone_chave(p text)
returns text language sql immutable as $$
  with d as (select regexp_replace(coalesce(p, ''), '\D', '', 'g') x),
  s as (select case when length(x) >= 12 and left(x, 2) = '55' then substr(x, 3) else x end y from d)
  select case
    when length(y) = 10 and substr(y, 3, 1) in ('6', '7', '8', '9') then left(y, 2) || '9' || substr(y, 3)
    when length(y) >= 11 then right(y, 11)
    when y = '' then null
    else y end
  from s
$$;

-- Última mensagem da GSS para cada telefone, em qualquer número do Sigma (Chakra, Evolution) ou da Zenvia.
create table if not exists public.contato_ultima_nossa (
  fone text primary key,
  ultima_em timestamptz not null,
  numero text,
  numero_nome text,
  fonte text not null default 'sigma'
);
alter table public.contato_ultima_nossa enable row level security;
grant select on public.contato_ultima_nossa to authenticated;
grant all on public.contato_ultima_nossa to service_role;
drop policy if exists contato_ultima_nossa_ler on public.contato_ultima_nossa;
create policy contato_ultima_nossa_ler on public.contato_ultima_nossa for select to authenticated using (true);

-- Nome do número para o painel: "Duda (3490)" (responsável ou nome do número) com os 4 últimos dígitos.
create or replace function public.nome_do_numero(p_fone text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(nullif(split_part(trim(coalesce(pr.nome_completo, cx.display_name, '')), ' ', 1), ''), 'número')
         || ' (' || right(regexp_replace(coalesce(p_fone, ''), '\D', '', 'g'), 4) || ')'
    from (select 1) z
    left join whatsapp_chakra_connections cx on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(coalesce(p_fone, ''), '\D', '', 'g')
    left join profiles pr on pr.id = cx.responsavel_id
   limit 1
$$;

create or replace function public.registrar_ultima_nossa(p_fone text, p_em timestamptz, p_numero text, p_nome text, p_fonte text)
returns void language sql security definer set search_path = public as $$
  insert into contato_ultima_nossa (fone, ultima_em, numero, numero_nome, fonte)
  select public.fone_chave(p_fone), p_em, p_numero, p_nome, p_fonte
   where public.fone_chave(p_fone) is not null and p_em is not null
  on conflict (fone) do update set ultima_em = excluded.ultima_em, numero = excluded.numero,
         numero_nome = excluded.numero_nome, fonte = excluded.fonte
   where contato_ultima_nossa.ultima_em < excluded.ultima_em
$$;

create or replace function public.trg_sigzap_ultima_nossa()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_fone text; v_inst text;
begin
  select coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), i.phone_number into v_fone, v_inst
    from sigzap_conversations c
    join sigzap_instances i on i.id = c.instance_id
    left join sigzap_contacts ct on ct.id = c.contact_id
   where c.id = new.conversation_id;
  perform public.registrar_ultima_nossa(v_fone, new.sent_at, v_inst, public.nome_do_numero(v_inst), 'sigma');
  return new;
exception when others then
  return new; -- nunca atrapalhar a gravação da mensagem
end $$;
drop trigger if exists sigzap_ultima_nossa on public.sigzap_messages;
create trigger sigzap_ultima_nossa after insert on public.sigzap_messages
  for each row when (new.from_me) execute function public.trg_sigzap_ultima_nossa();

create or replace function public.trg_zenvia_ultima_nossa()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.tipo = 'MESSAGE' and new.direcao = 'OUT' then
    perform public.registrar_ultima_nossa(new.telefone_norm, coalesce(new.evento_em, new.recebido_em), 'zenvia', 'Zenvia', 'zenvia');
  end if;
  return new;
exception when others then
  return new;
end $$;
drop trigger if exists zenvia_ultima_nossa on public.zenvia_eventos;
create trigger zenvia_ultima_nossa after insert on public.zenvia_eventos
  for each row execute function public.trg_zenvia_ultima_nossa();

-- Carga inicial: 60 dias.
insert into contato_ultima_nossa (fone, ultima_em, numero, numero_nome, fonte)
select distinct on (k) k, em, inst, public.nome_do_numero(inst), 'sigma'
  from (select public.fone_chave(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1))) k, m.sent_at em, i.phone_number inst
          from sigzap_messages m
          join sigzap_conversations c on c.id = m.conversation_id
          join sigzap_instances i on i.id = c.instance_id
          left join sigzap_contacts ct on ct.id = c.contact_id
         where m.from_me and m.sent_at > now() - interval '60 days') x
 where k is not null
 order by k, em desc
on conflict (fone) do update set ultima_em = excluded.ultima_em, numero = excluded.numero, numero_nome = excluded.numero_nome, fonte = excluded.fonte
 where contato_ultima_nossa.ultima_em < excluded.ultima_em;
insert into contato_ultima_nossa (fone, ultima_em, numero, numero_nome, fonte)
select distinct on (k) k, em, 'zenvia', 'Zenvia', 'zenvia'
  from (select public.fone_chave(telefone_norm) k, coalesce(evento_em, recebido_em) em from zenvia_eventos
         where tipo = 'MESSAGE' and direcao = 'OUT' and coalesce(evento_em, recebido_em) > now() - interval '60 days') x
 where k is not null
 order by k, em desc
on conflict (fone) do update set ultima_em = excluded.ultima_em, numero = excluded.numero, numero_nome = excluded.numero_nome, fonte = excluded.fonte
 where contato_ultima_nossa.ultima_em < excluded.ultima_em;

-- Telefones de quem já é do corpo clínico (lead convertido ou com ficha de médico), de todos os campos de telefone.
create table if not exists public.fone_corpo_clinico (
  fone text primary key,
  lead_id uuid
);
alter table public.fone_corpo_clinico enable row level security;
grant select on public.fone_corpo_clinico to authenticated;
grant all on public.fone_corpo_clinico to service_role;
drop policy if exists fone_corpo_clinico_ler on public.fone_corpo_clinico;
create policy fone_corpo_clinico_ler on public.fone_corpo_clinico for select to authenticated using (true);

create or replace function public.atualizar_fone_corpo_clinico()
returns integer language plpgsql security definer set search_path = public as $$
declare v_n integer;
begin
  delete from fone_corpo_clinico;
  insert into fone_corpo_clinico (fone, lead_id)
  select distinct on (k) k, id from (
    select public.fone_chave(x) k, l.id
      from leads l
      cross join lateral unnest(array[l.phone_e164] || coalesce(l.telefones_adicionais, '{}') || coalesce(l.whatsapp_phones, '{}')) x
     where l.merged_into_id is null
       and (lower(coalesce(l.status, '')) = 'convertido' or exists (select 1 from medicos m where m.lead_id = l.id))) y
   where k is not null and length(k) = 11 and k !~ '^0'
   order by k, id;
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.atualizar_fone_corpo_clinico() from public, anon, authenticated;
grant execute on function public.atualizar_fone_corpo_clinico() to service_role;
select public.atualizar_fone_corpo_clinico();
select cron.unschedule('fone-corpo-clinico') where exists (select 1 from cron.job where jobname = 'fone-corpo-clinico');
select cron.schedule('fone-corpo-clinico', '20 * * * *', $$ select public.atualizar_fone_corpo_clinico() $$);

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
           (ca.status = 'ativa' and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos')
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
         coalesce(nullif(trim(ac.nome), ''), initcap(lower(nullif(trim(l.nome), ''))), nullif(trim(ct.contact_name), ''), '+' || p.fone),
         p.fone, p.lead_id,
         p.phone_number, cc.display_name, cc.uso, pr.nome_completo,
         coalesce(pa.nome_completo, pc.nome_completo,
                  case when fcc.fone is not null then 'Já no corpo clínico' end,
                  case when cun.ultima_em > coalesce(p.desde, p.u_em) then 'Respondido por ' || cun.numero_nome end),
         p.u_em, p.u_texto, p.u_nossa,
         case when p.n > 0 and p.desde > now() - make_interval(days => v_dias) and not public.atendimento_nao_espera(p.ultimo_texto)
                   and fcc.fone is null and not coalesce(cun.ultima_em > p.desde, false) then p.desde end,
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
    left join contato_ultima_nossa cun on cun.fone = public.fone_chave(p.fone)
    left join fone_corpo_clinico fcc on fcc.fone = public.fone_chave(p.fone)
    left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
    left join atendimento_regras rp on rp.categoria = 'padrao'
    -- Sugestão da IA (Ramone, 01/12: "tem que ter"): a última gerada depois da última fala do contato e ainda não enviada.
    left join lateral (
      select s.id, s.texto_sugerido from conversa_sugestoes s
       where s.conversation_id = p.id and s.tipo = 'texto' and s.sent_at is null
         and s.created_at > coalesce(p.desde, p.u_em - interval '1 minute')
       order by s.created_at desc limit 1) sg on true
  union all
  -- Zenvia: médico que escreveu nos últimos p_dias (webhook), com a classificação da IA.
  select null::uuid, coalesce(initcap(lower(nullif(trim(l.nome), ''))), '+' || zv.tel), zv.tel, zv.lead_id,
         'zenvia', 'Zenvia', 'zenvia', null::text,
         coalesce(case when fcc.fone is not null then 'Já no corpo clínico' end,
                  case when cun.ultima_em > coalesce(zv.desde, zv.u_em) and cun.fonte <> 'zenvia' then 'Respondido por ' || cun.numero_nome end),
         zv.u_em, left(zv.u_texto, 180), zv.u_nossa,
         case when zv.n > 0 and zv.desde > now() - make_interval(days => v_dias)
                   and not public.atendimento_nao_espera(zv.ultimo_in)
                   and fcc.fone is null and not coalesce(cun.ultima_em > zv.desde, false) then zv.desde end,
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
    left join contato_ultima_nossa cun on cun.fone = public.fone_chave(zv.tel)
    left join fone_corpo_clinico fcc on fcc.fone = public.fone_chave(zv.tel)
   order by 10 desc, 1;
end $function$
;
revoke all on function public.conversas_painel_base(integer) from public, anon, authenticated;
grant execute on function public.conversas_painel_base(integer) to service_role;

-- Tempo de resposta: mensagem de fecho não conta como espera (01/12/2026, Raul e Ramone).
-- Análise de 30 dias (output/tempo-de-resposta-mensagens-finais-30d.xlsx): boa parte das "esperas" terminava em
-- "obrigada", "ok", figurinha, "não tenho interesse" ou mensagem automática do WhatsApp, que não pedem resposta.
-- Uma função só decide isso (atendimento_nao_espera) e vale na fila, nos indicadores, na série, em Conversas e no
-- Painel de conversas. Continuam contando: "sim", "pode", cumprimento, pergunta, áudio, imagem e arquivo.
create or replace function public.atendimento_nao_espera(p_texto text)
returns boolean language sql immutable as $$
  with t as (select coalesce(p_texto, '') o,
                    lower(trim(regexp_replace(coalesce(p_texto, ''), '[[:punct:][:space:]]+', ' ', 'g'))) n)
  select
    -- descadastro (o Sigma já trata o "SAIR" sozinho)
    n in ('sair', 'parar', 'pare', 'stop', 'remover', 'cancelar', 'descadastrar')
    -- mensagem do sistema ou do WhatsApp, sem nada para responder
    or n ~ '(arquivo do hist[oó]rico indispon|mensagem interativa|unsupported|sem conte[uú]do|mensagem apagada|atendimento foi finalizado|^assumir laudo$|^contato compartilhado$)'
    or n in ('sticker', 'figurinha')
    -- só emoji (texto vazio conta: áudio e imagem chegam sem texto em algumas consultas)
    or (o ~ '\S' and n !~ '[[:alnum:]]')
    -- curtas, sem pergunta: agradecimento, encerramento e recusa
    or (length(n) <= 60 and o !~ '\?' and (
         n ~ '(obrigad|agrade[cç]|^de nada$|^por nada$|^imagina|abra[cç]o|n[aã]o tenho interesse|sem interesse|^n[aã]o obrigad|no momento n[aã]o|n[aã]o me interessa)'
         or n ~ '^(ok+|okay|beleza|blz|certo|combinado|t[aá] bem|t[aá] bom|feito|enviado|show|perfeito|top|valeu|vlw|entendi|ciente|tranquilo|joia|j[oó]ia)( obrigad[a-z]*)?$'))
  from t
$$;
grant execute on function public.atendimento_nao_espera(text) to authenticated, service_role;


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
             and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos')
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
$function$;

CREATE OR REPLACE FUNCTION public.atendimento_indicadores_base(p_de timestamp with time zone, p_ate timestamp with time zone, p_uso text DEFAULT NULL::text)
 RETURNS TABLE(pessoa_id uuid, pessoa text, esperas integer, respondidas integer, mediana_min numeric, em_10min integer, sem_resposta integer, em_meta integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with msgs as (
    select m.conversation_id, m.sent_at, m.from_me, m.sent_by_user_id,
           (m.raw_payload ->> 'origem') = 'celular' as celular,
           lag(m.from_me) over (partition by m.conversation_id order by m.sent_at, m.id) as anterior_nossa,
           -- mensagem que fecha o bloco do contato (próxima é nossa ou não há) e não pede resposta: não vira espera
           public.atendimento_nao_espera(m.message_text) and coalesce(lead(m.from_me) over (partition by m.conversation_id order by m.sent_at, m.id), true) as fecho
    from sigzap_messages m
    join sigzap_conversations c on c.id = m.conversation_id
    join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
    where m.sent_at >= p_de - interval '1 day' and m.sent_at < p_ate + interval '1 day'
      -- O filtro é por conversa inteira (o número é da conversa), então o lag acima não perde a mensagem anterior.
      and (p_uso is null or exists (
        select 1 from whatsapp_chakra_connections cu
        where cu.uso = p_uso
          and regexp_replace(cu.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g')))
  ),
  esperas as (
    select e.conversation_id, e.sent_at as desde from msgs e
    where not e.from_me and coalesce(e.anterior_nossa, true) and not e.fecho and e.sent_at >= p_de and e.sent_at < p_ate
  ),
  resp as (
    select es.conversation_id, es.desde, r.sent_at as respondida_em, r.sent_by_user_id, r.celular
    from esperas es
    left join lateral (
      select m.sent_at, m.sent_by_user_id, m.celular from msgs m
      where m.conversation_id = es.conversation_id and m.from_me and m.sent_at > es.desde
      order by m.sent_at limit 1
    ) r on true
  ),
  dono as (
    select r.*,
      (r.respondida_em is not null and r.sent_by_user_id is null and not coalesce(r.celular, false)) as automatica,
      case when r.sent_by_user_id is not null then r.sent_by_user_id
           when r.respondida_em is null or r.celular then cc.responsavel_id end as pessoa_id,
      -- Meta da categoria do contato (mesma regra de atendimento_aguardando_base).
      coalesce(rg.meta_min, rp.meta_min, 10) as meta_min
    from resp r
    join sigzap_conversations c on c.id = r.conversation_id
    join sigzap_instances i on i.id = c.instance_id
    left join whatsapp_chakra_connections cc
      on regexp_replace(cc.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g')
    left join sigzap_contacts ct on ct.id = c.contact_id
    left join atendimento_contatos ac
      on ac.telefone = regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g')
    left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
    left join atendimento_regras rp on rp.categoria = 'padrao'
  )
  select d.pessoa_id,
         case when d.automatica then 'Automático (IA, campanha)' else coalesce(max(p.nome_completo), 'Número sem responsável') end,
         count(*)::int, count(d.respondida_em)::int,
         round((percentile_cont(0.5) within group (order by extract(epoch from d.respondida_em - d.desde) / 60.0)
                filter (where d.respondida_em is not null))::numeric, 1),
         count(*) filter (where d.respondida_em - d.desde <= interval '10 minutes')::int,
         count(*) filter (where d.respondida_em is null)::int,
         count(*) filter (where d.respondida_em - d.desde <= make_interval(mins => d.meta_min))::int
  from dono d left join profiles p on p.id = d.pessoa_id
  group by d.pessoa_id, d.automatica
  order by d.automatica, 3 desc, 2
$function$;

CREATE OR REPLACE FUNCTION public.atendimento_serie_base(p_de timestamp with time zone, p_ate timestamp with time zone, p_bucket text DEFAULT 'hour'::text, p_uso text DEFAULT NULL::text)
 RETURNS TABLE(bucket timestamp with time zone, esperas integer, em_meta integer, depois integer, sem_resposta integer, mediana_min numeric, automaticas integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with msgs as (
    select m.conversation_id, m.sent_at, m.from_me, m.sent_by_user_id,
           (m.raw_payload ->> 'origem') = 'celular' as celular,
           lag(m.from_me) over (partition by m.conversation_id order by m.sent_at, m.id) as anterior_nossa,
           -- mensagem que fecha o bloco do contato (próxima é nossa ou não há) e não pede resposta: não vira espera
           public.atendimento_nao_espera(m.message_text) and coalesce(lead(m.from_me) over (partition by m.conversation_id order by m.sent_at, m.id), true) as fecho
    from sigzap_messages m
    join sigzap_conversations c on c.id = m.conversation_id
    join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
    where m.sent_at >= p_de - interval '1 day' and m.sent_at < p_ate + interval '1 day'
      and (p_uso is null or exists (
        select 1 from whatsapp_chakra_connections cu
        where cu.uso = p_uso
          and regexp_replace(cu.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g')))
  ),
  esperas as (
    select e.conversation_id, e.sent_at as desde, coalesce(rg.meta_min, rp.meta_min, 10) as meta_min
    from msgs e
    join sigzap_conversations c on c.id = e.conversation_id
    left join sigzap_contacts ct on ct.id = c.contact_id
    left join atendimento_contatos ac
      on ac.telefone = regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g')
    left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
    left join atendimento_regras rp on rp.categoria = 'padrao'
    where not e.from_me and coalesce(e.anterior_nossa, true) and not e.fecho and e.sent_at >= p_de and e.sent_at < p_ate
  ),
  resp as (
    select es.desde, es.meta_min, r.sent_at as respondida_em,
           (r.sent_at is not null and r.sent_by_user_id is null and not coalesce(r.celular, false)) as automatica
    from esperas es
    left join lateral (
      select m.sent_at, m.sent_by_user_id, m.celular from msgs m
      where m.conversation_id = es.conversation_id and m.from_me and m.sent_at > es.desde
      order by m.sent_at limit 1
    ) r on true
  )
  select (date_trunc(case when p_bucket = 'day' then 'day' else 'hour' end, r.desde at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo') as bucket,
         count(*) filter (where not r.automatica)::int,
         count(*) filter (where not r.automatica and r.respondida_em - r.desde <= make_interval(mins => r.meta_min))::int,
         count(*) filter (where not r.automatica and r.respondida_em - r.desde > make_interval(mins => r.meta_min))::int,
         count(*) filter (where r.respondida_em is null)::int,
         round((percentile_cont(0.5) within group (order by extract(epoch from r.respondida_em - r.desde) / 60.0)
                filter (where r.respondida_em is not null and not r.automatica))::numeric, 1),
         count(*) filter (where r.automatica)::int
  from resp r
  group by 1
  order by 1
$function$;

CREATE OR REPLACE FUNCTION public.conversas_painel(p_dias integer DEFAULT 7)
 RETURNS TABLE(conversation_id uuid, contato_nome text, contato_telefone text, lead_id uuid, numero text, numero_nome text, uso text, dono_numero text, assumido_por text, ultima_em timestamp with time zone, ultima_texto text, ultima_nossa boolean, esperando_desde timestamp with time zone, pendentes integer, ia_atuando boolean, campanha text, etapa_lead text, resultado text, resumo text, objecao text, categoria text, meta_min integer, fonte text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_dias int := greatest(1, least(coalesce(p_dias, 7), 30));
begin
  if not public.atendimento_pode_ver(auth.uid()) then raise exception 'sem permissão' using errcode = '42501'; end if;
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
         coalesce(rg.meta_min, rp.meta_min, 10), 'sigma'::text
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
  union all
  -- Zenvia: médico que escreveu nos últimos p_dias (webhook), com a classificação da IA.
  select null::uuid, coalesce(l.nome, '+' || zv.tel), zv.tel, zv.lead_id,
         'zenvia', 'Zenvia', 'zenvia', null::text, null::text,
         zv.u_em, left(zv.u_texto, 180), zv.u_nossa,
         case when zv.n > 0 and zv.desde > now() - make_interval(days => v_dias)
                   and not public.atendimento_nao_espera(zv.ultimo_in) then zv.desde end,
         zv.n, false, null::text, null::text,
         k.resultado, left(coalesce(k.objecao_detalhe, k.trecho), 200), k.objecao, 'padrao', 10, 'zenvia'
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
end $function$;

CREATE OR REPLACE FUNCTION public.conversas_precisa_resposta(p_instance_ids uuid[], p_contact_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS SETOF sigzap_conversations
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select c.*
    from sigzap_conversations c
    cross join lateral (
      select m.from_me, coalesce(m.message_text, '') as texto
        from sigzap_messages m
       where m.conversation_id = c.id
       order by m.sent_at desc
       limit 1) u
   where c.instance_id = any(p_instance_ids)
     and (p_contact_ids is null or c.contact_id = any(p_contact_ids))
     and c.last_message_at > now() - interval '30 days'
     and not u.from_me
     and not coalesce(c.not_the_doctor, false)
     and u.texto !~* '^\s*(sair|parar|pare|stop|remover|descadastrar|cancelar)\s*[.!]*\s*$'
     and not public.atendimento_nao_espera(u.texto)
     -- Resposta automática de consultório (texto típico das saudações de WhatsApp Business).
     and u.texto !~* '(mensagem|resposta) autom[aá]tica|hor[aá]rio (de|do) atendimento|agrade(ce|cemos) (o |o seu |seu |pelo )?contato|obrigad[ao] pelo (seu )?contato|seja bem.vind|deixe (a )?sua mensagem|conv[eê]nios (credenciados|atendidos)|retornaremos (o mais breve|em breve)'
     -- Recusa educada que ainda não passou pela classificação.
     and u.texto !~* 'n([aã]o)? tenho (interesse|disponibilidade|hor[aá]rio)|sem interesse|n[aã]o (me )?interessa|agenda (est[aá] )?cheia'
     -- Fecho de conversa ("Não", "Muito obrigado", "Eu que agradeço"): não pede resposta.
     and u.texto !~* '^\s*(n[aã]o|muito obrigad[ao]|obrigad[ao]|eu que agrade[cç]o|agrade[cç]o|ok|blz|beleza)[\s,.!]*(obrigad[ao])?[\s.!]*$'
     and not exists (
       select 1 from conversa_classificacao cc
        where cc.lead_id = c.lead_id
          and cc.resultado in ('sem_interesse', 'contato_errado', 'fora_do_perfil'))
   order by c.last_message_at desc;
$function$;

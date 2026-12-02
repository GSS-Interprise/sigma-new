-- Painel e sugestão da IA (02/12/2026, Raul com prints do Painel):
--  1. "IA atendendo" vazia: a IA responde em segundos, então a conversa ia direto para "Em contato". Agora a coluna
--     também mostra a conversa em que a IA respondeu e espera o médico (campanha de IA, sem humano, não quente, < 23 h).
--  2. Sugestão com "{{1}}": modelo guardado sem preencher não conta como sugestão (nem no Painel, nem na rotina).
--  3. Modelos de alerta da equipe (gss_medico_respondeu_v1, gss_atendimento_espera_v1...) eram oferecidos ao médico:
--     conversa_modelos só devolve modelos feitos para o médico.
--  4. Conversa de campanha de IA em que a IA não agiu em 15 min (ex.: áudio que não chegou à IA) entra na rotina de
--     sugestão automática: antes ficava sem sugestão e só aparecia quando alguém abria a conversa.
--  5. Cartão da Zenvia abre a conversa espelhada em Conversas.

CREATE OR REPLACE FUNCTION public.conversas_painel_base_bruto(p_dias integer DEFAULT 7)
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
           c2.assumido_por, coalesce(c2.aguarda_resposta_humana, false) as aguarda_humano, ca.ia_modo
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
                  case when icx.cuidando then 'IA atendendo' end,
                  case when cun.ultima_em > coalesce(p.desde, p.u_em) then 'Respondido por ' || cun.numero_nome end,
                  case when cl.etapa = 'descartado' and cls.resultado in ('sem_interesse', 'objecao', 'fora_do_perfil', 'contato_errado')
                       then 'Encerrada pela IA: ' || case cls.resultado when 'sem_interesse' then 'sem interesse'
                              when 'fora_do_perfil' then 'fora do perfil' when 'contato_errado' then 'número errado'
                              else 'recusou (' || replace(coalesce(cls.objecao, 'motivo'), '_', ' ') || ')' end end,
                  -- a IA leu a conversa e viu que não há o que responder (recusa, resposta automática, "ok")
                  case when ia.intencao in ('recusou', 'pediu_para_sair') or ia.proximo_passo = 'encerrar_com_agradecimento' then 'Encerrada pela IA: recusou'
                       when ia.intencao in ('resposta_automatica', 'ja_atendido') or ia.proximo_passo = 'nao_responder' then 'Nada a responder (IA)' end),
         p.u_em, p.u_texto, p.u_nossa,
         case when p.n > 0 and p.desde > now() - make_interval(days => v_dias) and not public.atendimento_nao_espera(p.ultimo_texto)
                   -- a IA da campanha vai responder: não é fila da equipe (Raul, 02/12: "o Heron não vai precisar mandar")
                   and not icx.cuidando
                   and fcc.fone is null and not coalesce(cun.ultima_em > p.desde, false)
                   -- recusa que a IA encerrou (descartado) não espera ninguém (Heron, 01/12)
                   and not (coalesce(cl.etapa, '') = 'descartado' and coalesce(cls.resultado, '') in ('sem_interesse', 'objecao', 'fora_do_perfil', 'contato_errado'))
                   and not (coalesce(ia.intencao, '') in ('recusou', 'pediu_para_sair', 'resposta_automatica', 'ja_atendido')
                            or coalesce(ia.proximo_passo, '') in ('nao_responder', 'encerrar_com_agradecimento'))
              then p.desde end,
         p.n,
         icx.cuidando, cl.campanha, cl.etapa,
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
      select s.intencao, s.proximo_passo from conversa_sugestoes s
       where s.conversation_id = p.id and s.created_at > coalesce(p.desde, p.u_em - interval '1 minute') and s.proximo_passo is not null
       order by s.created_at desc limit 1) ia on true
    left join lateral (
      select s.id, s.texto_sugerido from conversa_sugestoes s
       where s.conversation_id = p.id and s.tipo in ('texto', 'modelo') and s.sent_at is null
         -- modelo guardado com {{1}} sem preencher não é resposta (Raul, 02/12: "tá com as variáveis")
         and coalesce(s.texto_sugerido, '') !~ '\{\{[0-9]+\}\}'
         and s.created_at > coalesce(p.desde, p.u_em - interval '1 minute')
       order by s.created_at desc limit 1) sg on true
    -- A IA da campanha está atendendo e vai responder (02/12/2026). Sai da fila da equipe quando: campanha de IA ativa
    -- no modo automático, lead não quente e sem pergunta esperando o responsável, mensagem do médico com menos de 23 h
    -- (fora das 24 h da Meta a IA não manda texto), e a mensagem é recente (30 min) ou a IA ainda está nela (processando
    -- ou falha passageira que a recuperação vai tentar de novo). Passou disso sem resposta: a IA não vai responder e a
    -- equipe precisa saber.
    left join lateral (
      select coalesce(cl.ia, false) and coalesce(cl.ia_modo, 'automatico') <> 'rascunho'
             and coalesce(cl.etapa, '') <> 'quente' and not coalesce(cl.aguarda_humano, false)
             and (
               -- a IA respondeu e espera o médico (Raul, 02/12: "não tem ninguém com a IA atendendo"). Quem manda pelo
               -- Sigma assume a conversa (humano_assumiu), então a última mensagem nossa aqui é da IA.
               (p.desde is null and p.u_nossa and p.u_em > now() - interval '23 hours')
               or (p.desde is not null and p.desde > now() - interval '23 hours'
             and (
               -- recém-chegada: a IA responde em segundos (até alguns minutos com o agrupamento de mensagens)
               p.desde > now() - interval '30 minutes'
               -- ou está processando, ou falhou de forma passageira e a recuperação ainda vai tentar de novo
               or exists (
                 select 1 from sigzap_messages m join campanha_ia_processed_messages pm on pm.msg_id = m.wa_message_id
                  where m.conversation_id = p.id and not m.from_me and m.sent_at >= p.desde
                    and (pm.status = 'processing'
                         or (pm.status = 'failed' and pm.tentativas < 4
                             and coalesce(pm.result->>'error', '') ~* '(\m(429|500|502|503|504)\M|UNAVAILABLE|RESOURCE_EXHAUSTED|rate_limit|chakra_send_failed|official_ai_send_failed|recovery_window_expired|timed? ?out|fetch failed|connection)'))))))
             as cuidando) icx on true
  union all
  -- Zenvia: médico que escreveu nos últimos p_dias (webhook), com a classificação da IA.
  select zc.id, coalesce(initcap(lower(nullif(trim(l.nome), ''))), '+' || zv.tel), zv.tel, zv.lead_id,
         'zenvia', 'Zenvia', 'zenvia', null::text,
         coalesce(case when fcc.fone is not null then 'Já no corpo clínico' end,
                  case when cun.ultima_em > coalesce(zv.desde, zv.u_em) and cun.fonte <> 'zenvia' then 'Respondido por ' || cun.numero_nome end,
                  -- Zenvia não tem etapa de campanha no Sigma: a recusa classificada encerra direto
                  case when k.resultado in ('sem_interesse', 'fora_do_perfil', 'contato_errado')
                         or (k.resultado = 'objecao' and coalesce(k.objecao, '') <> 'valor')
                       then 'Encerrada pela IA: ' || case k.resultado when 'sem_interesse' then 'sem interesse'
                              when 'fora_do_perfil' then 'fora do perfil' when 'contato_errado' then 'número errado'
                              else 'recusou (' || replace(coalesce(k.objecao, 'motivo'), '_', ' ') || ')' end end),
         zv.u_em, left(zv.u_texto, 180), zv.u_nossa,
         case when zv.n > 0 and zv.desde > now() - make_interval(days => v_dias)
                   and not public.atendimento_nao_espera(zv.ultimo_in)
                   and fcc.fone is null and not coalesce(cun.ultima_em > zv.desde, false)
                   and not (coalesce(k.resultado, '') in ('sem_interesse', 'fora_do_perfil', 'contato_errado')
                            or (k.resultado = 'objecao' and coalesce(k.objecao, '') <> 'valor'))
              then zv.desde end,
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
    -- conversa espelhada da Zenvia (20261125235000_zenvia_conversas.sql): o cartão abre o histórico em Conversas
    -- calculado uma vez e ligado por hash: o lateral por telefone deixava o Painel em 60 s
    left join (
      select distinct on (f.fone) f.fone, f.id from (
        select public.fone_chave(regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g')) fone,
               c.id, c.last_message_at
          from sigzap_conversations c
          join sigzap_instances i on i.id = c.instance_id and i.provider = 'zenvia'
          join sigzap_contacts ct on ct.id = c.contact_id) f
       order by f.fone, f.last_message_at desc nulls last, f.id) zc on zc.fone = public.fone_chave(zv.tel)
    left join contato_ultima_nossa cun on cun.fone = public.fone_chave(zv.tel)
    left join fone_corpo_clinico fcc on fcc.fone = public.fone_chave(zv.tel)
   order by 10 desc, 1;
end $function$;


CREATE OR REPLACE FUNCTION public.conversas_sugestao_candidatas(p_limite integer DEFAULT 5)
 RETURNS TABLE(conversation_id uuid, desde timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  -- 02/12: sem a exigência da janela de 24 h. Fora dela a IA não escreve mensagem (só modelo aprovado sai), mas lê a
  -- conversa e diz o que entendeu; recusa e resposta automática saem da espera do Painel (conversas_painel_base_bruto).
  with base as (
    select c.id, c.lead_id,
           regexp_replace(coalesce(ct.contact_phone, split_part(ct.contact_jid, '@', 1)), '\D', '', 'g') fone,
           (select max(m.sent_at) from sigzap_messages m where m.conversation_id = c.id and m.from_me) ultima_nossa
      from sigzap_conversations c
      join sigzap_instances i on i.id = c.instance_id and i.provider = 'chakra'
      join whatsapp_chakra_connections cx
        on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(i.phone_number, '\D', '', 'g') and cx.uso = 'prospeccao'
      left join sigzap_contacts ct on ct.id = c.contact_id
     where not coalesce(c.not_the_doctor, false)
       and c.last_message_at > now() - interval '14 days'
  ), pend as (
    select b.id, x.desde, x.ultimo, b.fone
      from base b
      cross join lateral (
        select min(m.sent_at) desde, (array_agg(coalesce(nullif(m.message_text, ''), '[' || m.message_type || ']') order by m.sent_at desc))[1] ultimo
          from sigzap_messages m
         where m.conversation_id = b.id and not m.from_me and m.sent_at > coalesce(b.ultima_nossa, '-infinity')) x
     where x.desde is not null and not public.atendimento_nao_espera(x.ultimo)
       -- conversa da IA da campanha fica com a IA só enquanto ela está agindo: mensagem com menos de 15 min, ou
       -- processando, ou falha passageira que a recuperação vai tentar. Passou disso, a equipe precisa da sugestão.
       and not exists (
         select 1 from campanha_leads cl join campanhas ca on ca.id = cl.campanha_id
          where cl.lead_id = b.lead_id and ca.status = 'ativa' and coalesce(ca.tipo_envio, 'ia') in ('ia', 'ambos')
            and cl.status in ('contatado', 'em_conversa', 'aquecido') and not coalesce(cl.humano_assumiu, false)
            and (x.desde > now() - interval '15 minutes'
                 or exists (
                   select 1 from sigzap_messages m join campanha_ia_processed_messages pm on pm.msg_id = m.wa_message_id
                    where m.conversation_id = b.id and not m.from_me and m.sent_at >= x.desde
                      and (pm.status = 'processing'
                           or (pm.status = 'failed' and pm.tentativas < 4
                               and coalesce(pm.result->>'error', '') ~* '(\m(429|500|502|503|504)\M|UNAVAILABLE|RESOURCE_EXHAUSTED|rate_limit|chakra_send_failed|official_ai_send_failed|recovery_window_expired|timed? ?out|fetch failed|connection)')))))
       and not exists (
         select 1 from conversa_sugestoes s where s.conversation_id = b.id and s.created_at > x.desde
            and coalesce(s.texto_sugerido, '') !~ '\{\{[0-9]+\}\}')
       -- já respondido por outro número da GSS, ou já do corpo clínico: não gasta IA
       and not exists (select 1 from contato_ultima_nossa u where u.fone = public.fone_chave(b.fone) and u.ultima_em > x.desde)
       and not exists (select 1 from fone_corpo_clinico f where f.fone = public.fone_chave(b.fone))
  )
  select id, desde from pend order by desde desc, id limit greatest(1, least(coalesce(p_limite, 5), 20));
$function$;

CREATE OR REPLACE FUNCTION public.conversa_modelos(p_conversation_id uuid)
 RETURNS TABLE(template_id uuid, friendly_name text, body text, variables jsonb, category text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select t.id, t.friendly_name, t.body, t.variables, coalesce(t.category, t.twilio_payload ->> 'category')
  from sigzap_conversations sc
  join sigzap_instances i on i.id = sc.instance_id and i.provider = 'chakra'
  join whatsapp_official_senders s on s.provider = 'chakra' and s.sender_sid = i.external_ref
  join whatsapp_official_templates t
    on t.provider = 'chakra'
   and t.approval_status = 'approved'
   and t.content_sid like 'chakra:' || s.chakra_plugin_id || ':%'
   and t.body !~ '�|Ã'
   and t.friendly_name !~ '^gss_teste'
   -- só modelos escritos para o médico; alertas da equipe, SLA, NF e financeiro ficam de fora (02/12/2026)
   and t.friendly_name ~ '^gss_(oportunidade|vaga|retomada|detalhes|atualizacao)'
  where sc.id = p_conversation_id
    and (auth.uid() is not null or coalesce(auth.role(), '') = 'service_role')
  order by coalesce(t.category, t.twilio_payload ->> 'category') = 'MARKETING' desc, t.friendly_name;
$function$;

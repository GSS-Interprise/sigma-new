-- Inteligência de prospecção (reunião com Heron e Ramone, 01/12/2026). Críticas: a sugestão "não faz sentido com o que
-- é conversado", recusa educada fica como lead quente esperando resposta, e nas vagas de sobreaviso (São Miguel do Oeste
-- e Braço do Norte) não se passa valor por mensagem (decisão do Dr. Maikon): puxa para vídeo com o Vinícius.
-- 1) conversa_sugestoes guarda o que a IA entendeu da conversa (entendimento, intenção, próximo passo), mostrado no Painel.
-- 2) lead_contato_aplicar: recusa (sem interesse, fora do perfil, objeção que não é valor) vira "descartado" na campanha.
-- 3) Painel: conversa encerrada pela IA sai da espera e mostra o motivo.
-- 4) Campanhas de SMO e Braço do Norte: regra de não passar valor; telefone do Vinícius corrigido na de Ginecologia.
-- 5) supabase_config.sugestao_playbook_extra: regras do time que a Ramone e o Vinícius forem passando, sem deploy.

alter table public.conversa_sugestoes
  add column if not exists entendimento text,
  add column if not exists intencao text,
  add column if not exists proximo_passo text;

insert into public.supabase_config (chave, valor)
values ('sugestao_playbook_extra', '')
on conflict (chave) do nothing;

create or replace function public.lead_contato_aplicar(p_classificacao uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c record;
  v_conv uuid;
  v_fone text;
  v_principal text;
  v_outro text;
  v_m text;
  v_txt text;
  v_citado text;
  v_feito text := '';
  cl record;
begin
  select * into c from conversa_classificacao where id = p_classificacao;
  if c.lead_id is null or coalesce(c.confianca, 0) < 0.8 then return 'ignorado'; end if;
  select conversa_id into v_conv from campanha_leads where id = c.campanha_lead_id;
  select fone_br(ct.contact_phone) into v_fone
  from sigzap_conversations sc join sigzap_contacts ct on ct.id = sc.contact_id where sc.id = v_conv;
  select fone_br(phone_e164) into v_principal from leads where id = c.lead_id;
  v_fone := coalesce(v_fone, v_principal);

  -- Número que o médico ou a secretária mandaram na conversa (texto, wa.me): guarda no lead como "informado".
  for v_m, v_txt in
    select fone_br(m[1]), sm.message_text from sigzap_messages sm,
      lateral regexp_matches(sm.message_text, '((?:\+?55[\s.-]?)?\(?\d{2}\)?[\s.-]?9?\d{4}[\s.-]?\d{4})', 'g') m
    where sm.conversation_id = v_conv and not sm.from_me and sm.message_text is not null
  loop
    if v_m is not null and v_m <> v_fone and v_m <> coalesce(v_principal, '') then
      -- Número citado pelo consultório ou junto de agendamento/receita/secretária é outro canal do consultório,
      -- não o do médico (caso real: "falar com a Monique pelo WhatsApp 54…" virava o telefone principal).
      if c.resultado = 'filtro_secretaria' or v_txt ~* 'agend|consulta|receita|secret[aá]ri|exame|document|paciente|conv[eê]nio' then
        perform lead_telefone_marcar(c.lead_id, v_m, 'consultorio', 'conversa', 'Número citado como canal do consultório', null, v_conv, c.campanha_id);
      elsif lead_telefone_marcar(c.lead_id, v_m, 'informado', 'conversa', 'Número enviado na conversa', left(v_txt, 200), v_conv, c.campanha_id) then
        update leads set whatsapp_phones = array_append(coalesce(whatsapp_phones, '{}'), v_m)
        where id = c.lead_id and not (v_m = any(coalesce(whatsapp_phones, '{}')));
        v_feito := v_feito || 'informado ';
      end if;
      if v_txt !~* 'agend|consulta|receita|secret[aá]ri|exame|document|paciente|conv[eê]nio' then v_citado := coalesce(v_citado, v_m); end if;
    end if;
  end loop;

  if c.resultado = 'contato_errado' then
    perform lead_telefone_marcar(c.lead_id, v_fone, 'errado', 'classificador', 'Quem respondeu disse que o número não é do médico', c.trecho, v_conv, c.campanha_id);
    v_feito := v_feito || 'errado ';
    -- O número errado era o principal: troca pelo outro número utilizável do lead, se houver.
    if v_fone = v_principal then
      -- Quem avisou do engano e passou o número certo ("segue o número correto dele"): esse vem primeiro.
      v_outro := coalesce(
        case when v_citado is not null and not exists (select 1 from leads o where o.phone_e164 = '+' || v_citado and o.id <> c.lead_id and o.merged_into_id is null)
             then v_citado end,
        lead_outro_telefone(c.lead_id));
      if v_outro is not null then
        update leads set phone_e164 = '+' || v_outro, updated_at = now() where id = c.lead_id;
        insert into lead_historico (lead_id, tipo_evento, descricao_resumida, metadados)
        values (c.lead_id, 'outro', 'Telefone principal trocado para ' || v_outro || ' (o anterior não era do médico)',
          jsonb_build_object('tipo', 'telefone_principal', 'anterior', v_fone, 'novo', v_outro));
        v_feito := v_feito || 'trocou_principal ';
      end if;
    end if;
    -- Sai das campanhas abertas: a conversa por esse número acabou. Com outro número, entra de novo numa próxima campanha.
    for cl in select campanha_id from campanha_leads where lead_id = c.lead_id and status in ('contatado', 'em_conversa', 'aquecido') loop
      perform atualizar_status_lead_campanha(cl.campanha_id, c.lead_id, 'descartado', 'whatsapp',
        jsonb_build_object('motivo', 'contato_errado', 'telefone', v_fone, 'outro_telefone', v_outro));
    end loop;
  elsif c.resultado = 'filtro_secretaria' then
    if lead_telefone_marcar(c.lead_id, v_fone, 'consultorio', 'classificador', 'Respondeu a secretária ou o robô do consultório', c.trecho, v_conv, c.campanha_id) then
      v_feito := v_feito || 'consultorio ';
    end if;
  elsif c.resultado in ('fora_do_perfil', 'sem_interesse')
        or (c.resultado = 'objecao' and coalesce(c.objecao, '') in ('distancia', 'agenda', 'modelo_trabalho', 'so_remoto', 'estrutura')) then
    -- Heron (reunião de 01/12/2026): "respondeu educadamente que não quer, tem que finalizar e ir para descartado".
    -- Só a campanha desta conversa (o médico pode entrar numa próxima). Objeção de VALOR fica de fora: nas vagas de
    -- sobreaviso (São Miguel do Oeste, Braço do Norte) ela vira vídeo chamada com o Vinícius, não descarte.
    -- Lead que alguém da equipe assumiu não muda: a decisão é de quem está conversando.
    if exists (select 1 from campanha_leads where id = c.campanha_lead_id
                and status in ('contatado', 'em_conversa', 'aquecido', 'quente') and assumido_por is null) then
      perform atualizar_status_lead_campanha(c.campanha_id, c.lead_id, 'descartado', 'whatsapp',
        jsonb_build_object('motivo', c.resultado, 'objecao', c.objecao, 'trecho', c.trecho, 'por', 'ia'));
      v_feito := v_feito || 'descartado ';
    end if;
  end if;
  return coalesce(nullif(trim(v_feito), ''), 'nada');
end;
$function$
;

create or replace function public.conversas_painel_base_bruto(p_dias integer DEFAULT 7)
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
                  case when cun.ultima_em > coalesce(p.desde, p.u_em) then 'Respondido por ' || cun.numero_nome end,
                  case when cl.etapa = 'descartado' and cls.resultado in ('sem_interesse', 'objecao', 'fora_do_perfil', 'contato_errado')
                       then 'Encerrada pela IA: ' || case cls.resultado when 'sem_interesse' then 'sem interesse'
                              when 'fora_do_perfil' then 'fora do perfil' when 'contato_errado' then 'número errado'
                              else 'recusou (' || replace(coalesce(cls.objecao, 'motivo'), '_', ' ') || ')' end end),
         p.u_em, p.u_texto, p.u_nossa,
         case when p.n > 0 and p.desde > now() - make_interval(days => v_dias) and not public.atendimento_nao_espera(p.ultimo_texto)
                   and fcc.fone is null and not coalesce(cun.ultima_em > p.desde, false)
                   -- recusa que a IA encerrou (descartado) não espera ninguém (Heron, 01/12)
                   and not (coalesce(cl.etapa, '') = 'descartado' and coalesce(cls.resultado, '') in ('sem_interesse', 'objecao', 'fora_do_perfil', 'contato_errado'))
              then p.desde end,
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
       where s.conversation_id = p.id and s.tipo in ('texto', 'modelo') and s.sent_at is null
         and s.created_at > coalesce(p.desde, p.u_em - interval '1 minute')
       order by s.created_at desc limit 1) sg on true
  union all
  -- Zenvia: médico que escreveu nos últimos p_dias (webhook), com a classificação da IA.
  select null::uuid, coalesce(initcap(lower(nullif(trim(l.nome), ''))), '+' || zv.tel), zv.tel, zv.lead_id,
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
    left join contato_ultima_nossa cun on cun.fone = public.fone_chave(zv.tel)
    left join fone_corpo_clinico fcc on fcc.fone = public.fone_chave(zv.tel)
   order by 10 desc, 1;
end $function$
;

-- Campanhas de sobreaviso em São Miguel do Oeste e Braço do Norte (Ramone, 01/12: "tá definido pelo Maikon"): sem valor
-- por mensagem, na IA da campanha e na sugestão. A regra entra em instrucoes_especiais, que as duas leem.
update public.campanhas
   set briefing_ia = jsonb_set(coalesce(briefing_ia, '{}'::jsonb), '{instrucoes_especiais}', to_jsonb(
         ('Não passe valores nem a lista de detalhes por mensagem (decisão do Dr. Maikon, 01/12/2026: o sobreaviso desta '
          || 'região só converte em vídeo). Quando o médico pedir valor ou detalhes, convide para uma vídeo chamada rápida '
          || 'com o Vinícius, que apresenta a proposta, e pergunte o melhor dia e horário.')::text))
 where status in ('ativa', 'pausada', 'rascunho')
   and (nome ~* '(\msmo\M|miguel do oeste|bra[cç]o (do )?norte)'
        or coalesce(briefing_ia ->> 'cidade', '') ~* '(miguel do oeste|bra[cç]o do norte)')
   and coalesce(briefing_ia ->> 'instrucoes_especiais', '') = '';

-- Telefone do Vinícius na campanha de Ginecologia tinha um dígito a mais ("+55 47 9975831119").
update public.campanhas
   set briefing_ia = jsonb_set(briefing_ia, '{handoff_telefone}', to_jsonb('+5547997583119'::text))
 where briefing_ia ->> 'handoff_telefone' = '+55 47 9975831119';

-- Recusas já classificadas nos últimos 30 dias: aplica a regra nova de uma vez (a partir daqui, o gatilho aplica sozinho).
do $$
declare r record; n int := 0;
begin
  for r in select k.id from conversa_classificacao k
            where k.classificado_em > now() - interval '30 days' and coalesce(k.confianca, 0) >= 0.8
              and (k.resultado in ('sem_interesse', 'fora_do_perfil')
                   or (k.resultado = 'objecao' and coalesce(k.objecao, '') in ('distancia', 'agenda', 'modelo_trabalho', 'so_remoto', 'estrutura')))
  loop
    begin
      if public.lead_contato_aplicar(r.id) like '%descartado%' then n := n + 1; end if;
    exception when others then raise warning 'lead_contato_aplicar(%): %', r.id, sqlerrm;
    end;
  end loop;
  raise notice 'recusas descartadas: %', n;
end $$;

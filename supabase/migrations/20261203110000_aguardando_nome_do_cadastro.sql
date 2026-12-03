-- Ramone (reunião 02/12/2026): o relatório do Claude "veio sem nomes" — atendimento_aguardando listava "Desconhecido",
-- "💎" e telefone. O nome agora segue a ordem do Painel (20261201233000): contato marcado, nome do cadastro do médico
-- (também pelo telefone, para conversa sem lead ligado) e só depois o nome do WhatsApp, quando for nome de verdade.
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
  select p.id, coalesce(nullif(trim(ac.nome), ''), initcap(lower(nullif(trim(l.nome), ''))),
                       initcap(lower(nullif(trim(lq.nome), ''))),
                       -- nome do WhatsApp só se for nome mesmo ("Desconhecido", "💎" e "." não dizem quem é)
                       case when ct.contact_name ~ '[[:alpha:]]{2}' and lower(btrim(ct.contact_name)) not in ('desconhecido', 'unknown')
                            then btrim(ct.contact_name) end,
                       '+' || p.fone),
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
  -- conversa sem lead ligado: o médico do quadro com esse telefone (fone_corpo_clinico guarda o lead)
  left join fone_corpo_clinico fq on p.lead_id is null and fq.fone = public.fone_chave(p.fone)
  left join leads lq on lq.id = fq.lead_id
  left join whatsapp_chakra_connections cc
    on regexp_replace(cc.phone_e164, '\D', '', 'g') = regexp_replace(p.phone_number, '\D', '', 'g')
  left join profiles pr on pr.id = cc.responsavel_id
  left join atendimento_contatos ac on ac.telefone = p.fone
  left join atendimento_regras rg on rg.categoria = atendimento_categoria(ac.tipo, ac.prioridade)
  left join atendimento_regras rp on rp.categoria = 'padrao'
  order by p.desde, p.id
$function$;

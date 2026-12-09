-- Disparos feitos à mão pela equipe de prospecção (pedido do Vinicius e da Ramone, 09/12/2026).
-- A equipe manda mensagem pelo app do WhatsApp nos números oficiais (Chakra em coexistência); o eco volta ao Sigma
-- como mensagem from_me sem campanha. A faixa "Disparos por dia" só contava campanha do Sigma e Zenvia: em 07/12 a
-- GSS contou 1.154 e o Sigma mostrou 765.
-- Disparo à mão = conversa de um número de prospecção (uso = 'prospeccao') em que a primeira mensagem do dia é nossa
-- e nenhuma mensagem dela no dia é de campanha. Resposta a médico que escreveu primeiro não conta. Rótulo = primeiro
-- nome do responsável do número; número sem responsável aparece pelos 4 últimos dígitos, para a GSS cadastrar o dono.
create or replace function public.disparos_manuais_dia(p_dia date)
returns table (rotulo text, n int)
language sql stable security definer set search_path to 'public'
as $$
  with conv as (
    select coalesce(initcap(split_part(trim(p.nome_completo), ' ', 1)), 'Número …' || right(w.phone_e164, 4)) as rotulo,
           (array_agg(m.from_me order by m.sent_at, m.id))[1] as nossa_primeira,
           bool_or(m.campanha_lead_id is not null) as campanha
      from whatsapp_chakra_connections w
      left join profiles p on p.id = w.responsavel_id
      join sigzap_instances i on i.provider = 'chakra'
       and regexp_replace(i.phone_number, '\D', '', 'g') = regexp_replace(w.phone_e164, '\D', '', 'g')
      join sigzap_conversations c on c.instance_id = i.id
      join sigzap_messages m on m.conversation_id = c.id
       and m.sent_at >= (p_dia::timestamp at time zone 'America/Sao_Paulo')
       and m.sent_at <  ((p_dia + 1)::timestamp at time zone 'America/Sao_Paulo')
     where w.uso = 'prospeccao'
     group by 1, c.id
  )
  select rotulo, count(*)::int from conv where nossa_primeira and not campanha group by rotulo order by 2 desc, 1;
$$;
revoke all on function public.disparos_manuais_dia(date) from public, anon;
grant execute on function public.disparos_manuais_dia(date) to authenticated, service_role;

-- Faixa "Disparos por dia": série ganha 'manual'; topo ganha manual_hoje e manual_pessoas.
CREATE OR REPLACE FUNCTION public.campanhas_disparos_painel(p_dias integer DEFAULT 7)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$

declare

  v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;

  v_dias int := least(greatest(coalesce(p_dias, 7), 2), 31);

  v_serie jsonb;

  v_campanhas jsonb;

  v_zenvia jsonb;

  v_teto int;

  v_ultimo timestamptz;

  v_fila int;
  v_manual jsonb;

begin

  if auth.uid() is null then

    raise exception 'sem_permissao';

  end if;



  select coalesce(jsonb_agg(jsonb_build_object('dia', d.dia, 'medicos', d.medicos, 'falharam', d.falharam, 'zenvia', d.zenvia, 'manual', d.manual) order by d.dia), '[]'::jsonb)

    into v_serie

    from (

      select g.dia::date as dia,

             coalesce((select sum(x.enviados) from agente_campanhas_disparos_dia(g.dia::date) x), 0)::int as medicos,

             coalesce((select sum(x.falharam) from agente_campanhas_disparos_dia(g.dia::date) x), 0)::int as falharam,

             coalesce(z.n, 0)::int as zenvia,
             coalesce((select sum(x.n) from disparos_manuais_dia(g.dia::date) x), 0)::int as manual

        from generate_series(v_hoje - (v_dias - 1), v_hoje, interval '1 day') g(dia)

        left join (select dia, count(*) as n from zenvia_disparos

                    where saiu and dia >= v_hoje - (v_dias - 1) group by dia) z on z.dia = g.dia::date

    ) d;



  -- Estimativa e disparos de hoje por campanha ativa, para o sócio ver de onde vem o número.

  with est as (

    select c.id, trim(c.nome) as nome,

           (select count(*) from campanha_leads cl where cl.campanha_id = c.id and cl.status = 'frio')::int as fila,

           least(

             coalesce(nullif(c.limite_diario_campanha, 0), 250),

             floor((coalesce(c.horario_fim_brt, 17) - coalesce(c.horario_inicio_brt, 7)) * 60.0

                   / greatest(2.0, (coalesce(nullif(c.delay_between_batches_min, 0), 120)

                                    + coalesce(nullif(c.delay_between_batches_max, 0), 180)) / 120.0)),

             (select count(*) from campanha_leads cl where cl.campanha_id = c.id and cl.status = 'frio')

           )::int as estimativa

      from campanhas c

     where c.tipo_campanha = 'prospeccao' and c.status = 'ativa' and c.whatsapp_provider = 'chakra'

  ),

  hoje as (select x.campanha_id, x.enviados::int as n from agente_campanhas_disparos_dia(v_hoje) x)

  select coalesce(sum(e.estimativa), 0)::int,

         coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'campanha', e.nome, 'hoje', coalesce(h.n, 0), 'estimativa', e.estimativa, 'fila', e.fila)

                            order by e.estimativa desc, e.nome, e.id) filter (where e.id is not null), '[]'::jsonb)

    into v_teto, v_campanhas

    from est e left join hoje h on h.campanha_id = e.id;



  select coalesce(jsonb_agg(jsonb_build_object('id', z.id, 'campanha', z.nome, 'hoje', z.disparos_hoje, 'dias7', z.disparos_7d)

                            order by z.disparos_hoje desc, z.disparos_7d desc, z.id), '[]'::jsonb)

    into v_zenvia

    from zenvia_campanhas z where z.disparos_7d > 0;



  -- Disparos à mão de hoje por pessoa (09/12): quem mandou do celular, pelo responsável do número.
  select coalesce(jsonb_agg(jsonb_build_object('rotulo', x.rotulo, 'hoje', x.n) order by x.n desc, x.rotulo), '[]'::jsonb)
    into v_manual from disparos_manuais_dia(v_hoje) x;

  select count(*) into v_fila

    from campanha_leads cl join campanhas c on c.id = cl.campanha_id

   where c.tipo_campanha = 'prospeccao' and c.status = 'ativa' and c.whatsapp_provider = 'chakra' and cl.status = 'frio';



  select max(m.sent_at) into v_ultimo

    from sigzap_messages m

   where m.from_me and m.campanha_lead_id is not null and m.sent_at > now() - interval '2 days';



  return jsonb_build_object(

    'hoje', coalesce((v_serie -> -1 ->> 'medicos')::int, 0),

    'ontem', coalesce((v_serie -> -2 ->> 'medicos')::int, 0),

    'estimativa_dia', v_teto,

    'fila', v_fila,

    'ultimo_envio', v_ultimo,

    'serie', v_serie,

    'campanhas', v_campanhas,

    'zenvia_hoje', coalesce((v_serie -> -1 ->> 'zenvia')::int, 0),

    'zenvia_campanhas', v_zenvia,
    'manual_hoje', coalesce((v_serie -> -1 ->> 'manual')::int, 0),
    'manual_pessoas', v_manual

  );

end;

$function$;

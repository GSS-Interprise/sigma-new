-- Motor Hermes (28/11/2026): reserva de 30 min. A rotina da VPS (pulse/kernel/sigma-ia.mjs) transcreve contrato
-- escaneado com o Claude da assinatura, e um PDF de 40 paginas passa de 10 min.
-- Reserva até p_limite itens (máx. 25) por 30 min (OCR de contrato grande pela assinatura passa de 10 min). Antes, tira da fila o que já foi reservado 5 vezes sem entrega.
create or replace function public.ia_trabalho_reservar(p_token uuid, p_limite int default 10, p_tipos text[] default null)
returns setof jsonb language plpgsql security definer set search_path = public as $$
begin
  update ia_trabalho w
     set status = 'failed', resultado = jsonb_build_object('motivo', 'reservas_demais', 'reservas', w.reservas),
         atualizado_em = now()
   where w.status = 'claimed' and w.lease_ate < now() and w.reservas >= 5
     and (p_tipos is null or w.tipo = any (p_tipos));

  return query with escolhidos as (
    select w.id from ia_trabalho w
     where w.status in ('pending', 'claimed') and (w.status = 'pending' or w.lease_ate < now())
       and (p_tipos is null or w.tipo = any (p_tipos))
     -- Desempate fixo: mesma fila, mesma ordem.
     order by w.criado_em, w.id
     for update skip locked
     limit least(greatest(coalesce(p_limite, 10), 1), 25)
  ), reservados as (
    update ia_trabalho w
       set status = 'claimed', reservado_por = p_token, reservado_em = now(), lease_ate = now() + interval '30 minutes',
           reservas = w.reservas + 1, atualizado_em = now()
      from escolhidos e where w.id = e.id
    returning w.*
  )
  select jsonb_build_object('id', r.id, 'tipo', r.tipo, 'reservas', r.reservas, 'lease_ate', r.lease_ate, 'entrada', r.entrada)
    from reservados r order by r.criado_em, r.id;
end;
$$;


-- Tijucas com escala própria no SLA (08/12), pelo mesmo motivo do CEPON (20261208140000): o motor usava a escala do
-- Marieta, mas o Dr. Escala tem sobreaviso de TC próprio do Tijucas (setor 219, HOSPITAL IGAPS SAO JOSE TIJUCAS),
-- com médicos diferentes em parte dos turnos (08/12 13-19h: Rafael no Tijucas, Laryssa no Marieta).
-- Mobilemed continua na escala do Marieta: não há setor dele identificado no Dr. Escala.
insert into public.sla_escala_setores (setor_id, unidade, modalidade, observacao) values
  (219, 'tijucas', 'TC', 'Tijucas - Sobreaviso Tomografia')
on conflict (setor_id) do update
  set unidade = excluded.unidade, modalidade = excluded.modalidade, observacao = excluded.observacao;

select public.sla_sincronizar_escala();

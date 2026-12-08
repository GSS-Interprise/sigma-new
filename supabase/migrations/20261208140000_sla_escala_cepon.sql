-- CEPON com escala própria no SLA (08/12). Até aqui só os setores do Marieta alimentavam sla_plantao e o motor
-- (sla-alertas) usava a escala do Marieta para o CEPON. Em 08/12 a Dra. Sandra (sobreaviso TC do Marieta) recebeu os
-- avisos do CEPON, que no Dr. Escala eram da Dra. Jhulia (setor Radiologia do CEPON). Com linhas próprias da unidade,
-- o motor passa a usar só a escala do CEPON (a da Marieta continua valendo para quem não tem setor aqui).
-- O setor Radiologia do CEPON cobre 24 h (07-13, 13-19, 19-07) e o radiologista lê tudo, mas o motor só separa TC e
-- US: Radiologia entra como TC e o setor Ultrassom do CEPON como US.
insert into public.sla_escala_setores (setor_id, unidade, modalidade, observacao) values
  (26, 'cepon', 'TC', 'CEPON - Radiologia'),
  (166, 'cepon', 'US', 'CEPON - Ultrassom')
on conflict (setor_id) do update
  set unidade = excluded.unidade, modalidade = excluded.modalidade, observacao = excluded.observacao;

select public.sla_sincronizar_escala();

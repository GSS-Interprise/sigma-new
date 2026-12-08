-- Leitura geral do Dr. Escala a cada 2 h no horário comercial (6h às 20h de Brasília = 9h às 23h UTC), no lugar de
-- 6h/12h/18h (08/12/2026). A Ramone e o Heron perguntavam à tarde e o Claude respondia com a leitura de até 6 h antes.
-- Pergunta sobre um hospital específico já é relida na hora pelo próprio MCP (dominios/escalas.ts, lerNaHora).
-- A leitura geral leva ~10 min e ocupa o robô: de 2 em 2 h sobra fila livre para as leituras na hora.
select cron.unschedule('drescala-escalas') where exists (select 1 from cron.job where jobname = 'drescala-escalas');
select cron.schedule('drescala-escalas', '0 9-23/2 * * *', $$
    insert into public.rotina_pedidos (tipo, payload)
    select 'drescala_escalas', '{}'::jsonb
     where not exists (select 1 from public.rotina_pedidos
                        where tipo = 'drescala_escalas' and status in ('pendente', 'executando')
                          and coalesce(payload->'local_ids', '[]'::jsonb) = '[]'::jsonb);
$$);

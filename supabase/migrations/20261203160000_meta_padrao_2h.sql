-- Tempo de resposta: contato não cadastrado passa a ter meta de 2 h (Raul, 03/12/2026, a partir da pergunta da Ramone
-- sobre os clientes do Danilo). Antes a categoria "padrao" herdava a meta única antiga de 10 min, mais apertada que a de
-- cliente (30 min). Cliente continua em 30 min. Os avisos seguem a mesma escada da categoria "medico": quem está com o
-- número na metade da meta e na meta, coordenação e diretoria depois.
-- Vale para a tela Tempo de resposta e para o Painel de conversas (os dois usam atendimento_regras 'padrao' quando o
-- contato não está em atendimento_contatos). A GSS pode ajustar depois em Tempo de resposta › Avisos.
update public.atendimento_regras
   set meta_min = 120, pessoa_min = '{60,120}', coordenacao_min = 180, diretoria_min = 240, atualizado_em = now()
 where categoria = 'padrao';

update public.atendimento_regras
   set meta_min = 30, pessoa_min = '{10,30}', atualizado_em = now()
 where categoria = 'cliente';

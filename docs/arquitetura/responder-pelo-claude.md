# Responder pelo Claude: ver quem espera, dar ok na sugestão e avisar a equipe

Mapeamento de 01/12/2026. Rascunho para decidir com o Raul, a Ramone e o Heron antes de construir.

## 1. O pedido

- **Heron (01/12, prints do painel do Stay Home):** pelo Claude, ele pede o status e recebe a lista do que está
  pendente, agrupada (urgentes, novos, com a equipe). Cada item traz quem é, o contexto em uma linha e uma sugestão
  de resposta. Ele dá ok ou manda trocar algo, inclusive por áudio, e o Claude envia. Quando precisa de alguém da
  equipe ("mandar o ajuste para a Kauany", "se não resolver, cobro a Josi"), o próprio Claude avisa essa pessoa no
  WhatsApp.
- **Ramone (01/12):** "todo mundo pelo Claude pode dar ok na sugestão. O Claude responde e ele mesmo já manda um
  WhatsApp para a pessoa da equipe responsável quando necessário".
- **Raul:** cada mensagem enviada precisa de rastro exato (saiu pelo Claude de quem). Se a conversa já tem a IA da
  campanha, o Claude não pode atropelar: quem pede pelo Claude edita a mensagem que a IA ia mandar.
- **Limite real:** os funcionários da GSS não têm Claude. Cada assinatura custa a partir de uns R$ 120 por pessoa
  por mês. Quem não tiver Claude usa o mesmo fluxo no Sigma: a sugestão no cartão do Painel de conversas e o "Abrir e
  enviar" (no ar desde c29056a9).

## 2. O que já existe

| Peça | Onde |
|---|---|
| Claude dos sócios lendo o Sigma (MCP, só leitura, domínio por papel) | `supabase/functions/sigma-mcp`, `docs/arquitetura/protocolo-agente-sigma.md` |
| Desenho do envio em duas etapas, prévia + código + registro (fase 3, nunca construído) | `docs/arquitetura/claude-socios-gss.md` §3e |
| Quem espera, há quanto tempo, de quem é, resumo da IA, Sigma e Zenvia | RPC `conversas_painel` (Painel de conversas) |
| Sugestão de resposta gerada sozinha a cada 5 min e guardada | `conversas-sugestoes-auto`, `conversa-sugerir-resposta`, tabela `conversa_sugestoes` |
| Envio pelo número oficial com o autor gravado | `whatsapp-oficial-send` (grava `sigzap_messages.sent_by_user_id`) |
| Aviso para a equipe no WhatsApp | `alertas-equipe` |
| Quem envia pela tela assume a conversa e a IA para | `conversa_assumir`, `campanha_leads.humano_assumiu` |

## 3. Desenho

### 3a. Leitura: domínio `conversas` no MCP

- `conversas_pendentes(grupo?, pessoa?, origem?)`: a lista do jeito do print do Heron, já agrupada em urgentes,
  lead quente, esperando e com a equipe. Por item: contato, número e dono, há quanto tempo espera, a última fala do
  contato, o resumo da IA e a sugestão (texto e `sugestao_id`). Também diz se a janela de 24 h está aberta e se a
  IA da campanha está conversando. A fonte é a mesma do painel (`conversas_painel`), então o Claude e a tela nunca
  divergem.
- `conversa_ler(conversa)`: as últimas 30 mensagens, para o sócio pedir "o que ela falou antes?".
- Molde da §3i do protocolo: casos de consistência, `.order("id")` no fim de toda consulta, `PROTOCOLO_VERSAO` sobe
  e o domínio nasce sem papel.

### 3b. Escrita em duas etapas: preparar e confirmar

1. `conversa_preparar_resposta(conversa, sugestao_id? | texto)`:
   - não envia nada;
   - grava um pedido em `mcp_envios` (status `preparado`) com o autor, o token MCP, a conversa, o texto final, a
     sugestão de origem e se o texto foi editado;
   - devolve a prévia exata ("vai sair pelo número final 3416, para Dra. X: ...") e um código de 6 caracteres que
     vale 10 minutos.
2. `conversa_enviar(codigo)`:
   - só funciona com o mesmo usuário e o mesmo token;
   - confere de novo a janela de 24 h, a permissão e se o contato escreveu algo novo depois da prévia (se escreveu,
     recusa e pede nova prévia);
   - envia pelo mesmo código do `whatsapp-oficial-send`, extraído para `_shared`, e marca `enviado`.

O Claude só chama `conversa_enviar` depois do "sim" do sócio. Esse ok pode vir por áudio: o Claude transcreve, e a
confirmação continua sendo uma chamada explícita com o código. Áudio pedindo mudança gera uma prévia nova.

### 3c. Rastro de cada mensagem

- `sigzap_messages`: `sent_by_user_id` = a pessoa e `raw_payload.origem = 'claude_mcp'`, com `mcp_envio_id`.
- `mcp_envios`: autor, token, conversa, texto, sugestão de origem, `editado` (o texto mudou em relação à sugestão),
  horários de preparo e envio, status e erro.
- `conversa_sugestoes`: marca o envio (`sent_at`, `texto_enviado`, `enviado_sem_edicao`), como a tela já faz.
- `mcp_chamadas`: auditoria de toda chamada, como hoje.
- **Na tela:** a mensagem mostra "enviada pelo Claude de Heron" em Conversas e no painel.

### 3d. Quando a IA da campanha está na conversa

Hoje a IA responde em segundos, sem rascunho para alguém editar. Proposta em duas partes:

1. **Mensagem humana para a IA na hora:** um envio pelo Claude (ou pela tela) faz `humano_assumiu = true` naquele
   lead, como já acontece em Conversas. A IA não responde por cima da pessoa.
2. **Modo rascunho, opcional por campanha:** um campo `ia_modo` na campanha, com dois valores:
   - `automatico`: como hoje;
   - `rascunho`: a IA escreve a resposta em `conversa_sugestoes` (tipo `ia_campanha`) em vez de enviar. O painel e o
     Claude mostram esse rascunho como a sugestão; a pessoa dá ok ou edita, e o envio segue o 3b.

   Sem resposta em N minutos, o rascunho pode sair sozinho (`ia_rascunho_espera_min`; nulo = nunca sai sozinho).

   É isso que atende o "edita a mensagem que a IA já ia mandar" sem duas mensagens para o médico.

### 3e. Avisar a equipe

- Ferramenta `equipe_avisar(pessoa, texto, conversa?)`: WhatsApp para alguém da equipe pelo número de avisos
  (`alertas-equipe`), com o link da conversa.
- Só para pessoas cadastradas na equipe, e no máximo 20 avisos por hora por autor.
- Tem a mesma prévia, mas sem código: é mensagem interna, e o Claude mostra o texto antes.
- Rastro em `mcp_envios` (tipo `aviso_equipe`).

### 3f. Quem pode

- O domínio `conversas` nasce sem papel; o admin libera a leitura em Configurações › Agente do Sigma.
- O envio é uma permissão à parte (`pode_enviar` por pessoa), desligada por padrão: ler não dá direito de mandar.
- No começo só prospecção (o mesmo portão de LGPD da sugestão, `sugestao_resposta_usos`). Escalas e clientes entram
  depois, com o ok da GSS.

## 4. Fora de escopo

- O Claude mandar mensagem sozinho, sem o ok de uma pessoa. A exceção é a opção do modo rascunho com espera, que
  depende de decisão.
- Responder conversas da Zenvia pelo Claude: a resposta continua na Zenvia. O Claude só lê e avisa a equipe.
- Grupos de WhatsApp (a API oficial não envia para grupo).
- Comprar ou gerir as assinaturas do Claude dos funcionários.

## 5. Riscos

- **Mensagem errada para médico.** Mitigação: prévia com o texto exato, código de uso único, recusa se o contato
  escreveu depois da prévia e limite por hora.
- **IA e humano respondendo juntos.** Mitigação: o envio humano faz `humano_assumiu` (§3d), e o modo rascunho evita
  duas respostas.
- **Fora da janela de 24 h** a Meta só aceita modelo aprovado: o preparo avisa e sugere o modelo, como a tela.
- **LGPD:** o Claude do sócio passa a ver conversas com médicos (leitura já liberada por papel). O envio por
  funcionário depende do plano do Claude de cada um.
- **Custo e cota:** cada sugestão usa o Claude da GSS (Hermes) ou o Gemini. A rotina gera no máximo 4 a cada 5 min.

## 6. Plano de execução

1. **T1 (feita, 01/12, 6dd98025):** `conversas_pendentes` no domínio `conversas`, da mesma base do painel; bateria 36/36.
2. **T2 (feita, 01/12):** tabela `mcp_envios`, permissão `agente_envio_liberados` (nasce vazia; só o Raul, para teste)
   e modo "em nome de" no `whatsapp-oficial-send` (só com a chave de serviço), em vez de extrair o envio.
3. **T3 (feita, 01/12):** `conversas_preparar_resposta` e `conversas_enviar` (código de 6 caracteres, 10 min, uso
   único, preso ao usuário e ao token; recusa se o contato escreveu depois da prévia ou se a janela fechou; quem envia
   assume a conversa). Testado sem enviar (sem liberação, prévia, código errado) e primeiro envio real em 01/12 12:38, para o Raul: autor, origem claude_mcp e "humano assumiu" conferidos.
4. **T4 (feita, 01/12):** o balão em Conversas mostra "Enviada pelo Claude de fulano".
5. **T5 (feita, 01/12):** `conversas_preparar_aviso` + `conversas_enviar` (mesmas duas etapas), lista `agente_equipe_avisos`
   (nasce vazia; telefone do cadastro como reserva), 20 por hora; modelo `gss_pedido_equipe_v1` em análise na Meta, com reserva
   no `gss_atendimento_espera_v1`. Teste real para o Raul ok.
6. **T6 (feita, 01/12):** `campanhas.ia_modo` (automatico | rascunho) e `ia_rascunho_espera_min` na tela de configurar a
   campanha; a IA grava o rascunho como sugestão (tipo `ia_campanha`), e aprovar o rascunho não tira a IA da conversa;
   `campanha_rascunhos_vencidos` + `conversas-sugestoes-auto` mandam o que passou da espera. Nenhuma campanha ligada ainda
   (falta a GSS escolher) e sem teste ponta a ponta com médico.
7. **T7:** guia do domínio para o Claude (o roteiro de status no formato do Heron) e o vídeo curto para os sócios.

## 7. Decisões que faltam (GSS)

1. Quem recebe `pode_enviar` no começo: só os sócios, ou também quem a GSS assinar o Claude?
2. Modo rascunho: em quais campanhas, e o rascunho sai sozinho depois de quantos minutos, ou nunca?
3. A equipe de avisos (`equipe_avisar`): quem são as pessoas e por qual número sai o aviso?
4. Escalas e clientes entram no envio pelo Claude? Quando, e com qual ok de LGPD?

-- Reunião de 01/12/2026 (Heron): "parados há 24 h" mostrava resposta automática de consultório ("Você entrou em contato
-- com a Dra. Michele...", "Olá! Seja bem-vindo(a)!") e fecho como "Pode deixar". Nenhum dos dois espera resposta.
-- A regra vale para o painel, o tempo de resposta, a aba Sem resposta e o Claude dos sócios (todos usam esta função).
create or replace function public.atendimento_nao_espera(p_texto text)
returns boolean language sql immutable as $$
  with t as (select coalesce(p_texto, '') o,
                    lower(trim(regexp_replace(coalesce(p_texto, ''), '[[:punct:][:space:]]+', ' ', 'g'))) n)
  select
    -- descadastro (o Sigma já trata o "SAIR" sozinho)
    n in ('sair', 'parar', 'pare', 'stop', 'remover', 'cancelar', 'descadastrar')
    -- mensagem do sistema ou do WhatsApp, sem nada para responder
    or n ~ '(arquivo do hist[oó]rico indispon|mensagem interativa|unsupported|sem conte[uú]do|mensagem apagada|atendimento foi finalizado|^assumir laudo$|^contato compartilhado$)'
    or n in ('sticker', 'figurinha')
    -- só emoji (texto vazio conta: áudio e imagem chegam sem texto em algumas consultas)
    or (o ~ '\S' and n !~ '[[:alnum:]]')
    -- resposta automática de consultório ou de WhatsApp Business, de qualquer tamanho
    or n ~ '((mensagem|resposta) autom[aá]tica|voc[eê] entrou em contato com|seja bem vind|hor[aá]rio (de|do) atendimento|retornaremos (o mais|em breve|assim que)|responderei (dentro|assim que|o mais)|agradecemos (o|seu|pelo) contato|obrigad[ao] pelo (seu )?contato|deixe (a |sua )?(sua )?mensagem|conv[eê]nios (credenciados|atendidos)|no momento n[aã]o (posso|estou|consigo) (atender|responder)|em breve (retorno|responderemos|entraremos))'
    -- curtas, sem pergunta: agradecimento, encerramento e recusa
    or (length(n) <= 60 and o !~ '\?' and (
         n ~ '(obrigad|agrade[cç]|^de nada$|^por nada$|^imagina|abra[cç]o|n[aã]o tenho interesse|sem interesse|^n[aã]o obrigad|no momento n[aã]o|n[aã]o me interessa)'
         or n ~ '^(ok+|okay|beleza|blz|certo|combinado|t[aá] bem|t[aá] bom|feito|enviado|show|perfeito|top|valeu|vlw|entendi|ciente|tranquilo|joia|j[oó]ia|pode deixar|deixa comigo|fechado)( obrigad[a-z]*)?$'))
  from t
$$;
grant execute on function public.atendimento_nao_espera(text) to authenticated, service_role;

-- Nome do número no painel ("Respondido por Duda (3490)"): sem o "Dr"/"Dra" do nome e, sem cadastro em Números
-- WhatsApp (como o número da Zenvia), o nome da instância.
create or replace function public.nome_do_numero(p_fone text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(
           nullif(split_part(regexp_replace(trim(coalesce(pr.nome_completo, cx.display_name, '')), '^(dr|dra)\.?\s+', '', 'i'), ' ', 1), ''),
           case when i.name ilike 'zenvia%' then 'Zenvia' end,
           'número')
         || ' (' || right(regexp_replace(coalesce(p_fone, ''), '\D', '', 'g'), 4) || ')'
    from (select 1) z
    left join whatsapp_chakra_connections cx on regexp_replace(cx.phone_e164, '\D', '', 'g') = regexp_replace(coalesce(p_fone, ''), '\D', '', 'g')
    left join profiles pr on pr.id = cx.responsavel_id
    left join lateral (select s.name from sigzap_instances s where regexp_replace(s.phone_number, '\D', '', 'g') = regexp_replace(coalesce(p_fone, ''), '\D', '', 'g') limit 1) i on true
   limit 1
$$;
update contato_ultima_nossa set numero_nome = public.nome_do_numero(numero) where fonte = 'sigma';

-- IA da campanha tenta de novo quando falha (02/12/2026, Vinícius: "a IA não deu continuidade na conversa").
-- Falha passageira (OpenAI/Gemini 429 ou 503, limite de envio do número) deixava a mensagem do médico em 'failed' para
-- sempre: em 30 dias, 163 médicos responderam "pode enviar" e ninguém respondeu. A rotina campanha-ia-recovery passa a
-- retomar essas falhas; estas colunas contam as tentativas e guardam quando a mensagem chegou (janela de 24 h da Meta).

alter table public.campanha_ia_processed_messages
  add column if not exists tentativas integer not null default 1,
  add column if not exists primeira_em timestamptz;

update public.campanha_ia_processed_messages set primeira_em = claimed_at where primeira_em is null;
alter table public.campanha_ia_processed_messages alter column primeira_em set default now();

create index if not exists campanha_ia_processed_falhas_idx
  on public.campanha_ia_processed_messages (primeira_em) where status = 'failed';

CREATE OR REPLACE FUNCTION public.campanha_ia_claim_message(p_msg_id text, p_phone text, p_instance_name text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _claimed text;
BEGIN
  IF NULLIF(trim(p_msg_id), '') IS NULL THEN
    RETURN true;
  END IF;

  INSERT INTO campanha_ia_processed_messages (
    msg_id, phone, instance_name, status, claimed_at, updated_at, tentativas, primeira_em
  )
  VALUES (
    p_msg_id, p_phone, p_instance_name, 'processing', now(), now(), 1, now()
  )
  ON CONFLICT (msg_id) DO UPDATE
    SET phone = EXCLUDED.phone,
        instance_name = EXCLUDED.instance_name,
        status = 'processing',
        claimed_at = now(),
        completed_at = NULL,
        result = NULL,
        updated_at = now(),
        -- primeira_em fica: é a hora em que a mensagem chegou, e a recuperação só tenta dentro das 24 h da Meta.
        tentativas = campanha_ia_processed_messages.tentativas + 1
    -- Falhas podem ser tentadas novamente. Processamentos abandonados ganham
    -- uma nova tentativa depois do lease para não perder mensagem para sempre.
    WHERE campanha_ia_processed_messages.status = 'failed'
       OR (
         campanha_ia_processed_messages.status = 'processing'
         AND campanha_ia_processed_messages.claimed_at < now() - interval '5 minutes'
       )
  RETURNING msg_id INTO _claimed;

  RETURN _claimed IS NOT NULL;
END
$function$;

GRANT SELECT, INSERT, UPDATE ON public.campanha_ia_processed_messages TO service_role;

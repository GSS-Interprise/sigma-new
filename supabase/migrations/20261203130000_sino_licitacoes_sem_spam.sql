-- Sino de licitações sem spam (reunião com a Ramone, 02/12/2026; o Maikon recebeu 1.834 "licitação nova" em 14 dias).
CREATE OR REPLACE FUNCTION public.fn_licitacao_notify_sino()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_titulo text;
  v_msg text;
  v_link text;
  v_tipo text;
  v_old_label text;
  v_new_label text;
BEGIN
  v_link := '/licitacoes?open=' || NEW.id::text;

  IF TG_OP = 'INSERT' THEN
    v_tipo := 'licitacao_nova';
    v_titulo := COALESCE(NEW.numero_edital, NEW.orgao, 'Nova licitação');
    v_msg := COALESCE(LEFT(NEW.objeto, 140), NEW.subtipo_modalidade, 'Licitação criada no sistema');
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    v_tipo := 'licitacao_status';
    v_titulo := COALESCE(NEW.numero_edital, NEW.orgao, 'Licitação');

    SELECT label INTO v_old_label FROM public.kanban_status_config
      WHERE modulo = 'licitacoes' AND status_id = OLD.status::text LIMIT 1;
    SELECT label INTO v_new_label FROM public.kanban_status_config
      WHERE modulo = 'licitacoes' AND status_id = NEW.status::text LIMIT 1;

    v_msg := 'Movida de "' || COALESCE(v_old_label, OLD.status::text) ||
             '" para "' || COALESCE(v_new_label, NEW.status::text) || '"';
  ELSE
    RETURN NEW;
  END IF;

  -- Ramone e Maikon (02/12/2026): "tem notificação de tudo [...] já nem olha mais" — 22 mil avisos em 14 dias, quase
  -- todos de edital capturado automaticamente (PNCP/Effecti), para 13 pessoas.
  -- Licitação nova: só quando uma pessoa cadastra (auth.uid() presente) e só para quem trabalha licitação; a captura
  -- automática fica na Triagem. Mudança de etapa: equipe de licitação e contratos recebe todas; admin e diretoria só
  -- as que pedem a atenção deles (deliberação, arrematado, adjudicação/homologação).
  IF v_tipo = 'licitacao_nova' AND auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
  SELECT DISTINCT ur.user_id, v_tipo, v_titulo, v_msg, v_link, NEW.id
  FROM public.user_roles ur
  WHERE ur.user_id <> COALESCE(auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid)
    AND (ur.role IN ('licitador','lider_licitacao')
         OR (v_tipo = 'licitacao_status' AND ur.role = 'gestor_contratos')
         OR (v_tipo = 'licitacao_status' AND ur.role IN ('admin','diretoria')
             AND NEW.status::text IN ('deliberacao','arrematados','adjudicacao_homologacao')));

  RETURN NEW;
END;
$function$;

-- Limpeza: os avisos automáticos que já estavam no sino de admin e diretoria viram lidos (continuam na lista).
update public.system_notifications n set lida = true
 where n.tipo in ('licitacao_nova', 'licitacao_status') and not n.lida
   and exists (select 1 from public.user_roles r where r.user_id = n.user_id and r.role in ('admin', 'diretoria'))
   and not exists (select 1 from public.user_roles r where r.user_id = n.user_id and r.role in ('licitador', 'lider_licitacao'));

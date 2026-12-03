-- Suporte sem spam na diretoria (reunião com a Ramone, 02/12/2026): o Maikon tinha 431 avisos de ticket de suporte
-- não lidos. Ticket é trabalho do suporte (Raul, Fred): os avisos vão para admin que não é da diretoria.

CREATE OR REPLACE FUNCTION public.notify_ticket_aberto()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  admin_record RECORD;
BEGIN
  -- Notificar todos os admins sobre novo ticket
  FOR admin_record IN
    SELECT ur.user_id FROM public.user_roles ur WHERE ur.role = 'admin'
      AND NOT EXISTS (SELECT 1 FROM public.user_roles d WHERE d.user_id = ur.user_id AND d.role = 'diretoria')
  LOOP
    -- Não notificar o próprio solicitante se for admin
    IF admin_record.user_id != NEW.solicitante_id THEN
      INSERT INTO public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
      VALUES (
        admin_record.user_id,
        'suporte_novo_ticket',
        'Novo ticket de suporte: ' || COALESCE(NEW.numero, ''),
        COALESCE(NEW.solicitante_nome, 'Usuário') || ' abriu um ticket: ' || LEFT(COALESCE(NEW.descricao, ''), 100),
        '/suporte',
        NEW.id
      );
    END IF;
  END LOOP;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.notify_ticket_comentario()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_ticket RECORD;
  admin_record RECORD;
  v_is_admin BOOLEAN;
BEGIN
  -- Buscar dados do ticket
  SELECT * INTO v_ticket FROM public.suporte_tickets WHERE id = NEW.ticket_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  -- Verificar se o autor do comentário é admin
  v_is_admin := public.is_admin(NEW.autor_id);

  IF v_is_admin THEN
    -- Admin respondeu → notificar o solicitante
    INSERT INTO public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
    VALUES (
      v_ticket.solicitante_id,
      'suporte_resposta',
      'Resposta no ticket ' || COALESCE(v_ticket.numero, ''),
      COALESCE(NEW.autor_nome, 'Suporte') || ' respondeu: ' || LEFT(COALESCE(NEW.mensagem, ''), 100),
      '/suporte',
      v_ticket.id
    );
  ELSE
    -- Usuário respondeu → notificar admins e responsável TI
    FOR admin_record IN
      SELECT DISTINCT ur.user_id FROM public.user_roles ur WHERE ur.role = 'admin'
      AND NOT EXISTS (SELECT 1 FROM public.user_roles d WHERE d.user_id = ur.user_id AND d.role = 'diretoria')
      UNION
      SELECT v_ticket.responsavel_ti_id WHERE v_ticket.responsavel_ti_id IS NOT NULL
    LOOP
      IF admin_record.user_id != NEW.autor_id THEN
        INSERT INTO public.system_notifications (user_id, tipo, titulo, mensagem, link, referencia_id)
        VALUES (
          admin_record.user_id,
          'suporte_usuario_respondeu',
          'Resposta do usuário no ticket ' || COALESCE(v_ticket.numero, ''),
          COALESCE(NEW.autor_nome, 'Usuário') || ': ' || LEFT(COALESCE(NEW.mensagem, ''), 100),
          '/suporte',
          v_ticket.id
        );
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$function$;


update public.system_notifications n set lida = true
 where n.tipo in ('suporte_novo_ticket', 'suporte_usuario_respondeu', 'task_atrasada') and not n.lida
   and exists (select 1 from public.user_roles r where r.user_id = n.user_id and r.role = 'diretoria')
   and (n.tipo <> 'task_atrasada' or n.titulo like '%sem dono%');

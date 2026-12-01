-- Sugestão automática do Painel de conversas (01/12/2026): nasce sem pessoa (user_id nulo, automatica = true).
-- Quem vê as Conversas lê essa sugestão e, ao enviar, marca o envio e vira o dono dela (uma vez só: sent_at nulo).
drop policy if exists conversa_sugestoes_ler on public.conversa_sugestoes;
create policy conversa_sugestoes_ler on public.conversa_sugestoes for select to authenticated
  using (user_id = auth.uid() or public.is_admin(auth.uid())
         or (automatica and public.pode_modulo(auth.uid(), 'disparos', 'visualizar')));

drop policy if exists conversa_sugestoes_marcar_envio on public.conversa_sugestoes;
create policy conversa_sugestoes_marcar_envio on public.conversa_sugestoes for update to authenticated
  using (sent_at is null and (user_id = auth.uid() or (automatica and user_id is null and public.pode_modulo(auth.uid(), 'disparos', 'visualizar'))))
  with check (user_id = auth.uid());

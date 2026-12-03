-- Imagens que o agente do Sigma gera (escalas_imagem, 03/12/2026). Privado: o PNG sai só por link assinado de 7 dias
-- (escala tem nome de médico). Só a service role grava; ninguém lista pelo app.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('agente-imagens', 'agente-imagens', false, 10485760, array['image/png'])
on conflict (id) do nothing;

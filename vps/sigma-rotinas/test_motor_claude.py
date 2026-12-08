"""Testes do motor de IA (Hermes + assinatura do Claude) sem rodar nada na VPS.

Rodar: python -m unittest vps/sigma-rotinas/test_motor_claude.py   (só biblioteca padrão)
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import motor_claude as m  # noqa: E402


class TestMotorClaude(unittest.TestCase):
    def test_link_do_login_le_so_a_linha_do_roteiro(self):
        saida = "lixo de terminal\nLINK: https://claude.com/cai/oauth/authorize?code=true&client_id=9\n"
        self.assertEqual(m.link_do_login(saida), "https://claude.com/cai/oauth/authorize?code=true&client_id=9")
        self.assertIsNone(m.link_do_login("ERRO: link-nao-apareceu\n"))
        # link no meio de outra linha não vale: o roteiro sempre imprime "LINK: " no começo
        self.assertIsNone(m.link_do_login("veja LINK: https://x.y"))

    def test_motivo_do_roteiro_vira_frase(self):
        self.assertEqual(m._motivo("algo\nERRO: token-nao-apareceu\n"), "token-nao-apareceu")
        self.assertIn("código", m.ERROS[m._motivo("ERRO: token-nao-apareceu")])
        self.assertIsNone(m._motivo("OK: token gravado"))

    def test_teste_so_passa_com_ok_e_codigo_zero(self):
        self.assertTrue(m.respondeu_ok(0, "OK\n"))
        self.assertTrue(m.respondeu_ok(0, "Resposta: OK."))
        self.assertFalse(m.respondeu_ok(1, "OK"))
        self.assertFalse(m.respondeu_ok(0, "TOKEN expirado"))  # "OK" dentro de outra palavra não conta
        self.assertFalse(m.respondeu_ok(None, ""))

    def test_saida_de_erro_nunca_mostra_token(self):
        saida = "iniciando\nfalha com sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789 invalido"
        linha = m.ultima_linha_segura(saida)
        self.assertNotIn("sk-ant-", linha)
        self.assertIn("[token]", linha)
        self.assertEqual(m.ultima_linha_segura(""), "sem saída")
        self.assertLessEqual(len(m.ultima_linha_segura("x" * 500)), 200)

    def test_rotinas_registradas_batem_com_a_fila(self):
        # Os mesmos tipos ia_claude_* que rotina_pedir aceita (última versão: 20261208140000).
        self.assertEqual(sorted(m.ROTINAS), sorted([
            "ia_claude_situacao", "ia_claude_login", "ia_claude_codigo", "ia_claude_teste", "ia_claude_sair",
            "ia_claude_assistente_campanha", "ia_claude_sugerir_resposta", "ia_claude_robo_sigma",
            "ia_claude_licitacao_agente", "ia_claude_talentos"]))

    def test_json_da_resposta_tira_o_texto_em_volta(self):
        self.assertEqual(m.json_da_resposta('{"a": 1}'), {"a": 1})
        self.assertEqual(m.json_da_resposta('Claro!\n```json\n{"a": {"b": 2}}\n```\n'), {"a": {"b": 2}})
        self.assertEqual(m.json_da_resposta('use {chaves} assim: {"ok": true}'), {"ok": True})
        self.assertIsNone(m.json_da_resposta("não sei"))
        self.assertIsNone(m.json_da_resposta("[1, 2]"))

    def test_assistente_sem_login_falha_logo(self):
        token, m._token = m._token, lambda: None
        try:
            with self.assertRaisesRegex(RuntimeError, "sem-login"):
                m.assistente_campanha({"instrucoes": "x", "pedido": "y"})
        finally:
            m._token = token

    def test_sugerir_resposta_sem_login_ou_vazio_falha_logo(self):
        token, m._token = m._token, lambda: None
        try:
            with self.assertRaisesRegex(RuntimeError, "sem-login"):
                m.sugerir_resposta({"instrucoes": "x", "pedido": "y"})
        finally:
            m._token = token
        token, m._token = m._token, lambda: "tok"
        try:
            with self.assertRaisesRegex(RuntimeError, "pedido vazio"):
                m.sugerir_resposta({"instrucoes": "x", "pedido": ""})
        finally:
            m._token = token

    def test_robo_sem_login_falha_logo(self):
        token, m._token = m._token, lambda: None
        try:
            with self.assertRaisesRegex(RuntimeError, "sem-login"):
                m.robo_sigma({"instrucoes": "x", "pedido": "y"})
        finally:
            m._token = token

    def test_robo_devolve_o_passo_e_recusa_pedido_grande(self):
        token, como = m._token, m._como_usuario
        chamadas = []
        m._token = lambda: "tok"
        m._como_usuario = lambda args, entrada="", tempo=120, env_extra=None: (chamadas.append(entrada) or (0, 'ok {"resposta": "12 furos"}'))
        try:
            self.assertEqual(m.robo_sigma({"instrucoes": "regras", "pedido": "Pessoa: furos?"}), {"passo": {"resposta": "12 furos"}})
            self.assertIn("Pessoa: furos?", chamadas[0])
            with self.assertRaisesRegex(RuntimeError, "grande demais"):
                m.robo_sigma({"instrucoes": "regras", "pedido": "é" * 70_000})
            self.assertEqual(len(chamadas), 1)  # o pedido grande nem chegou ao Hermes
        finally:
            m._token, m._como_usuario = token, como

    def test_codigo_invalido_nem_chega_na_vps(self):
        with self.assertRaises(RuntimeError):
            m.login_codigo({"codigo": "curto"})
        with self.assertRaises(RuntimeError):
            m.login_codigo({"codigo": "tem espaco no meio 12345"})

    def test_talentos_poe_o_curriculo_no_marcador_e_devolve_o_texto(self):
        pedidos = []
        orig_pdf, orig_perg = m.texto_do_pdf, m._perguntar_json
        m.texto_do_pdf = lambda b64: "Bacharela em Direito. Construtora, RH."
        m._perguntar_json = lambda instr, pedido, tempo, modelo=m.MODELO: pedidos.append((pedido, modelo)) or {"score": 70}
        try:
            r = m.talentos({"instrucoes": "Avalie.", "pedido": "VAGA: X\n{{CURRICULO}}\nfim", "pdf_b64": "AAAA"})
        finally:
            m.texto_do_pdf, m._perguntar_json = orig_pdf, orig_perg
        self.assertEqual(r, {"json": {"score": 70}, "texto_extraido": "Bacharela em Direito. Construtora, RH."})
        pedido, modelo = pedidos[0]
        self.assertIn("Construtora, RH.", pedido)
        self.assertNotIn("{{CURRICULO}}", pedido)
        self.assertEqual(modelo, m.MODELO_SUGESTAO)  # nota de candidato não fica no Haiku

    def test_talentos_sem_pdf_nao_devolve_texto(self):
        orig = m._perguntar_json
        m._perguntar_json = lambda instr, pedido, tempo, modelo=m.MODELO: {"notas": []}
        try:
            self.assertEqual(m.talentos({"instrucoes": "a", "pedido": "b"}), {"json": {"notas": []}})
        finally:
            m._perguntar_json = orig

    def test_pdf_escaneado_cai_no_ocr_e_avisa_o_claude(self):
        pedidos = []
        orig = m.texto_do_pdf, m.texto_por_ocr, m._perguntar_json

        def sem_texto(_b64):
            raise RuntimeError("pdf-sem-texto")
        m.texto_do_pdf = sem_texto
        m.texto_por_ocr = lambda dados: "Tecnica em enfermagem, hospital regional."
        m._perguntar_json = lambda instr, pedido, tempo, modelo=m.MODELO: pedidos.append(pedido) or {"score": 60}
        try:
            r = m.talentos({"instrucoes": "a", "pedido": "{{CURRICULO}}", "pdf_b64": "AAAA"})
        finally:
            m.texto_do_pdf, m.texto_por_ocr, m._perguntar_json = orig
        self.assertEqual(r["texto_extraido"], "Tecnica em enfermagem, hospital regional.")
        self.assertIn("OCR", pedidos[0])

    def test_pdf_corrompido_nao_tenta_ocr(self):
        orig = m.texto_do_pdf, m.texto_por_ocr

        def corrompido(_b64):
            raise RuntimeError("pdf-ilegivel: PdfReadError")
        m.texto_do_pdf = corrompido
        m.texto_por_ocr = lambda dados: self.fail("não devia tentar OCR")
        try:
            with self.assertRaisesRegex(RuntimeError, "pdf-ilegivel"):
                m.texto_do_pdf_ou_ocr(b"x")
        finally:
            m.texto_do_pdf, m.texto_por_ocr = orig

    def test_docx_vira_texto_por_paragrafo(self):
        import io as _io
        import zipfile
        corpo = "".join(f"<w:p><w:r><w:t>Linha {i} com experiencia em contratos publicos de saude.</w:t></w:r></w:p>" for i in range(6))
        xml = ('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
               + corpo + "</w:body></w:document>")
        buf = _io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("word/document.xml", xml)
        texto = m.texto_do_docx(buf.getvalue())
        self.assertTrue(texto.startswith("Linha 0 com experiencia"))
        self.assertEqual(texto.count("\n"), 5)
        with self.assertRaises(RuntimeError):
            m.texto_do_docx(b"nao e zip")

    def test_baixar_arquivo_so_aceita_url_assinada_do_supabase(self):
        for url in ("http://x.supabase.co/storage/v1/object/sign/a", "https://evil.com/storage/v1/object/sign/a",
                    "https://abc.supabase.co/rest/v1/candidatos", ""):
            with self.assertRaises(RuntimeError):
                m.baixar_arquivo(url)


if __name__ == "__main__":
    unittest.main()

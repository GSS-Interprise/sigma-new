"""Motor de IA do Sigma: Hermes na VPS da GSS rodando pela assinatura Max do Claude da GSS.

Doc: docs/arquitetura/motor-ia-hermes-claude.md. Tudo roda como o usuário sigma-ia (nunca root):
  ~/.hermes/hermes-agent        Hermes Agent (versão fixada) com o plugin claude-subscription-directsdk
  ~/.local/bin/claude           Claude Code oficial, que o plugin usa como cliente do modelo
  ~/.config/sigma-ia/claude.env token do `claude setup-token` (1 ano, só assinatura), 0600
O login é feito pela tela Configurações › Motor de IA, em dois pedidos (iniciar → link; código → token),
com o roteiro login-claude.sh. Nenhuma saída daqui leva token, código ou a tela crua dos programas.
"""
import os
import pathlib
import re
import subprocess
from datetime import datetime, timedelta, timezone

USUARIO = "sigma-ia"
CASA = pathlib.Path("/home") / USUARIO
TOKEN = CASA / ".config" / "sigma-ia" / "claude.env"
HERMES = CASA / ".hermes" / "hermes-agent" / ".venv" / "bin" / "hermes"
CLAUDE = CASA / ".local" / "bin" / "claude"
ROTEIRO = pathlib.Path(__file__).resolve().parent / "login-claude.sh"
PROVEDOR = "claude-subscription-directsdk-experimental"
# O token do setup-token vale um ano; a data exata não vem em lugar nenhum, então é estimativa.
VALIDADE_DIAS = 365
# Modelo (26/11, Raul: "modelo mais barato, para economizar a cota"): Haiku 5.5. Nome completo, porque o alias
# "haiku" do Claude Code 2.1.323 ainda cai no Haiku 4.5. Teste na VPS: 5 s por resposta.
MODELO = "claude-haiku-5-5"
# Sugestão de resposta (02/12, reunião com Heron: "a resposta sugerida é péssima, mete uma IA mais inteligente"): o
# Haiku não entendia a conversa. A sugestão usa o Sonnet; o resto continua no Haiku por causa da cota.
MODELO_SUGESTAO = "claude-sonnet-5-5"

ERROS = {
    "sem-claude": "O Claude Code não foi encontrado na VPS.",
    "sem-script": "Falta o programa `script` na VPS para abrir o login.",
    "sem-leitor-de-tela": "Falta o leitor de tela (uv/pyte) na VPS para concluir o login.",
    "link-nao-apareceu": "O Claude não mostrou o endereço de login. Tente de novo em instantes.",
    "sem-login-aberto": "O login expirou ou não foi aberto. Comece de novo.",
    "token-nao-apareceu": "O código não foi aceito. Comece de novo e cole o código inteiro que a página mostrar.",
}


def _como_usuario(args, entrada="", tempo=120, env_extra=None):
    """Roda como sigma-ia com o ambiente limpo: nada de chave de API desviando da assinatura."""
    env = {"HOME": str(CASA), "USER": USUARIO, "LANG": "C.UTF-8", "PYTHONUTF8": "1", "PYTHONUNBUFFERED": "1",
           "PATH": f"{CASA}/.local/bin:/usr/local/bin:/usr/bin:/bin", "HERMES_HOME": str(CASA / ".hermes"),
           **(env_extra or {})}
    cmd = ["runuser", "-u", USUARIO, "--", "env", "-i", *[f"{k}={v}" for k, v in env.items()], *args]
    try:
        r = subprocess.run(cmd, input=entrada, capture_output=True, text=True, timeout=tempo, cwd=str(CASA))
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except subprocess.TimeoutExpired:
        return None, ""


def _token():
    try:
        for linha in TOKEN.read_text(encoding="utf-8").splitlines():
            if linha.startswith("CLAUDE_CODE_OAUTH_TOKEN="):
                return linha.split("=", 1)[1].strip() or None
    except OSError:
        return None
    return None


def _motivo(saida):
    m = re.search(r"^ERRO: ([a-z-]+)\s*$", saida, re.M)
    return m.group(1) if m else None


def ultima_linha_segura(saida):
    """Só a última linha da saída, sem nada que pareça token, para o Sigma mostrar o motivo."""
    return re.sub(r"sk-ant-\S+", "[token]", (saida.strip().splitlines() or ["sem saída"])[-1])[:200]


def link_do_login(saida):
    m = re.search(r"^LINK: (https://\S+)\s*$", saida, re.M)
    return m.group(1) if m else None


def respondeu_ok(codigo, saida):
    return codigo == 0 and re.search(r"\bOK\b", saida) is not None


def _versao(exe, args):
    if not exe.exists():
        return None
    _, saida = _como_usuario([str(exe), *args], tempo=30)
    linha = (saida.strip().splitlines() or [""])[0]
    return linha[:80] or None


def situacao(_payload=None):
    gravado = None
    if _token():
        gravado = datetime.fromtimestamp(TOKEN.stat().st_mtime, timezone.utc)
    return {
        "hermes": _versao(HERMES, ["--version"]),
        "claude_code": _versao(CLAUDE, ["--version"]),
        "plugin": (CASA / ".hermes" / "plugins" / PROVEDOR).exists(),
        "conectado": gravado is not None,
        "login_em": gravado.isoformat() if gravado else None,
        "vence_em_estimado": ((gravado + timedelta(days=VALIDADE_DIAS)).isoformat() if gravado else None),
    }


def login_iniciar(_payload=None):
    _, saida = _como_usuario(["bash", str(ROTEIRO), "iniciar"], tempo=70)
    link = link_do_login(saida)
    if not link:
        raise RuntimeError(ERROS.get(_motivo(saida) or "", "Não consegui abrir o login do Claude. Tente de novo."))
    return {"link": link}


def login_codigo(payload):
    codigo = str((payload or {}).get("codigo") or "").strip()
    if not re.fullmatch(r"[\x21-\x7e]{8,2000}", codigo):
        raise RuntimeError("Cole o código inteiro que a página do Claude mostrou.")
    # O código vai pela entrada padrão: como argumento ficaria à vista na lista de processos.
    _, saida = _como_usuario(["bash", str(ROTEIRO), "codigo", "-"], entrada=codigo + "\n", tempo=120,
                             env_extra={"SIGMA_LOGIN_SEM_TESTE": "1"})
    if not re.search(r"^OK: ", saida, re.M):
        raise RuntimeError(ERROS.get(_motivo(saida) or "", "Não consegui concluir o login do Claude. Comece de novo."))
    return {"conectado": True, "teste": teste()}


def teste(_payload=None):
    """Prova a cadeia inteira: Hermes → plugin → Claude Code → assinatura. Só vale a palavra OK de volta."""
    token = _token()
    if not token:
        return {"ok": False, "frase": "Ainda não há login do Claude na VPS."}
    inicio = datetime.now(timezone.utc)
    cod, saida = _como_usuario(
        [str(HERMES), "chat", "-Q", "--provider", PROVEDOR, "-m", MODELO, "-q", "Responda apenas a palavra OK."],
        tempo=180, env_extra={"CLAUDE_CODE_OAUTH_TOKEN": token},
    )
    segundos = round((datetime.now(timezone.utc) - inicio).total_seconds(), 1)
    if cod is None:
        return {"ok": False, "frase": "O Claude não respondeu em 3 minutos. Tente de novo.", "segundos": segundos}
    if respondeu_ok(cod, saida):
        return {"ok": True, "frase": "A assinatura respondeu pelo Hermes.", "segundos": segundos}
    return {"ok": False, "frase": f"O Claude não respondeu pelo Hermes: {ultima_linha_segura(saida)}", "segundos": segundos}


def json_da_resposta(saida):
    """O Claude às vezes cerca o JSON de texto ou de ```json; vale o primeiro objeto { ... } inteiro da saída."""
    import json
    inicio = saida.find("{")
    while inicio != -1:
        try:
            obj, _ = json.JSONDecoder().raw_decode(saida[inicio:])
            if isinstance(obj, dict):
                return obj
        except ValueError:
            pass
        inicio = saida.find("{", inicio + 1)
    return None


# O Linux recusa argumento de linha de comando acima de 128 KB, e a pergunta vira um argumento do Hermes ("$(cat)").
LIMITE_PERGUNTA_BYTES = 120_000


def _perguntar_json(instrucoes, pedido, tempo, modelo=MODELO):
    """Uma pergunta ao Claude pelo Hermes, sem ferramenta nenhuma; devolve o primeiro objeto JSON da resposta."""
    token = _token()
    if not token:
        raise RuntimeError("sem-login")
    if not instrucoes or not pedido:
        raise RuntimeError("pedido vazio")
    pergunta = f"{instrucoes}\n\n{pedido}\n\nResponda só com o JSON, sem texto antes ou depois."
    if len(pergunta.encode("utf-8")) > LIMITE_PERGUNTA_BYTES:
        raise RuntimeError("pedido grande demais para o Hermes")
    # A pergunta vai pela entrada padrão (como no login): como argumento direto ficaria no comando montado pelo worker.
    cod, saida = _como_usuario(
        ["bash", "-c", f'exec "{HERMES}" chat -Q --provider {PROVEDOR} -m {modelo} -q "$(cat)"'],
        entrada=pergunta, tempo=tempo, env_extra={"CLAUDE_CODE_OAUTH_TOKEN": token},
    )
    if cod is None:
        raise RuntimeError(f"o Claude não respondeu em {tempo} s")
    obj = json_da_resposta(saida) if cod == 0 else None
    if obj is None:
        raise RuntimeError(f"resposta sem JSON: {ultima_linha_segura(saida)}")
    return obj


def assistente_campanha(payload):
    """Primeiro processo do Claude da GSS (Raul, 17/11/2026): o assistente de campanha lê a "regra especial" que o dono
    escreveu e devolve os campos em JSON. As instruções vêm da edge campanha-assistente-ia (o mesmo texto que o Gemini
    de reserva usa), então mudar o pedido é mudar só a edge. Sem ferramenta nenhuma: só texto entra e sai."""
    instrucoes = str((payload or {}).get("instrucoes") or "").strip()
    pedido = str((payload or {}).get("pedido") or "").strip()
    return {"particularidades": _perguntar_json(instrucoes, pedido[:4000], 90)}


def robo_sigma(payload):
    """Robô "Perguntar ao Sigma" (Raul, 25/11/2026): um PASSO do laço de ferramentas da edge sigma-assistente.
    A edge roda as ferramentas com as permissões de quem pergunta; aqui o Claude só lê a conversa e os resultados já
    consultados e devolve {"ferramentas": [...]} ou {"resposta": "..."}. Sem ferramenta do Hermes: o Claude nunca toca
    no banco. O payload sai da fila no rotina_concluir e a edge apaga o resultado depois de ler (pode ter dado de médico)."""
    instrucoes = str((payload or {}).get("instrucoes") or "").strip()
    pedido = str((payload or {}).get("pedido") or "").strip()
    return {"passo": _perguntar_json(instrucoes, pedido, 75)}


def sugerir_resposta(payload):
    """Sugestão de resposta da tela Conversas (Raul, 25/11/2026; pedido do Heron): o Claude lê a conversa e devolve
    só o texto da próxima mensagem ({"texto"}) ou, fora da janela de 24 h, o modelo escolhido ({"json"}). Instruções e
    pedido vêm da edge conversa-sugerir-resposta, o mesmo texto que o Gemini de reserva usa. Sem ferramenta nenhuma.
    O pedido leva a conversa com o médico: o payload sai da fila no rotina_concluir, a fila esconde este tipo da tela
    e a edge apaga o resultado depois de ler. Nada é gravado em disco nem no log."""
    instrucoes = str((payload or {}).get("instrucoes") or "").strip()
    pedido = str((payload or {}).get("pedido") or "").strip()[:24000]
    if str((payload or {}).get("formato") or "texto") == "json":
        return {"json": _perguntar_json(instrucoes, pedido, 80, MODELO_SUGESTAO)}
    token = _token()
    if not token:
        raise RuntimeError("sem-login")
    if not instrucoes or not pedido:
        raise RuntimeError("pedido vazio")
    pergunta = f"{instrucoes}\n\n{pedido}\n\nResponda só com o texto da mensagem, sem aspas, sem explicação antes ou depois."
    # A pergunta vai pela entrada padrão: como argumento direto ficaria no comando montado pelo worker.
    cod, saida = _como_usuario(
        ["bash", "-c", f'exec "{HERMES}" chat -Q --provider {PROVEDOR} -m {MODELO} -q "$(cat)"'],
        entrada=pergunta, tempo=60, env_extra={"CLAUDE_CODE_OAUTH_TOKEN": token},
    )
    if cod is None:
        raise RuntimeError("o Claude não respondeu em 60 s")
    if cod != 0:
        raise RuntimeError(f"falha no Claude: {ultima_linha_segura(saida)}")
    texto = saida.strip()
    if not texto:
        raise RuntimeError("resposta vazia")
    return {"texto": texto[:2000]}


def licitacao_agente(payload):
    """@agente no card de licitação (P8 da Ramone, 03/12/2026): a edge licitacao-agente manda as instruções e as páginas
    do edital que falam do assunto (até ~90 mil caracteres, com "=== arquivo · p. N ===") e o Claude devolve
    {"encontrou", "resposta", "citacoes"}. Sonnet, porque a resposta cita item e página e não pode inventar. Rotina
    própria porque a genérica de sugestão corta o pedido em 24 mil caracteres (só 8 páginas do edital)."""
    instrucoes = str((payload or {}).get("instrucoes") or "").strip()
    pedido = str((payload or {}).get("pedido") or "").strip()
    return {"json": _perguntar_json(instrucoes, pedido, 110, MODELO_SUGESTAO)}


# Currículo maior que isso não é currículo (e não cabe na pergunta de 120 kB do Hermes).
LIMITE_TEXTO_CV = 60_000


def texto_do_pdf(pdf_b64):
    """Extrai o texto do PDF aqui no worker (pypdf no venv), para o Claude receber o currículo real. PDF escaneado
    (imagem, sem texto) dá RuntimeError("pdf-sem-texto"): a edge do Talentos cai no OpenRouter, que lê a imagem."""
    import base64
    import io
    from pypdf import PdfReader  # só carrega quando a rotina do Talentos roda
    try:
        leitor = PdfReader(io.BytesIO(base64.b64decode(pdf_b64, validate=True)))
        texto = "\n".join((p.extract_text() or "") for p in leitor.pages[:15])
    except Exception as e:  # noqa: BLE001 — PDF corrompido ou protegido: vale como sem texto
        raise RuntimeError(f"pdf-ilegivel: {type(e).__name__}") from e
    texto = re.sub(r"[ \t]+", " ", texto).strip()
    if len(texto) < 200:
        raise RuntimeError("pdf-sem-texto")
    return texto[:LIMITE_TEXTO_CV]


# OCR (Raul, 08/12/2026): 4 das 152 análises refeitas eram PDF escaneado e caíam no OpenRouter, que deu A a duas
# delas. pdftoppm + tesseract (apt: poppler-utils, tesseract-ocr, tesseract-ocr-por) leem a imagem aqui e o Claude
# recebe o texto. Só as primeiras páginas: currículo cabe em 5, e cada página leva ~3-6 s nos 2 núcleos da VPS.
PAGINAS_OCR = 5


def texto_por_ocr(dados):
    import subprocess
    import tempfile
    with tempfile.TemporaryDirectory() as pasta:
        pdf = os.path.join(pasta, "cv.pdf")
        with open(pdf, "wb") as f:
            f.write(dados)
        try:
            subprocess.run(["pdftoppm", "-r", "200", "-gray", "-l", str(PAGINAS_OCR), "-png", pdf,
                            os.path.join(pasta, "pg")], check=True, capture_output=True, timeout=60)
        except (subprocess.SubprocessError, OSError) as e:
            raise RuntimeError(f"pdf-ilegivel: {type(e).__name__}") from e
        paginas = []
        for nome in sorted(n for n in os.listdir(pasta) if n.startswith("pg") and n.endswith(".png")):
            r = subprocess.run(["tesseract", os.path.join(pasta, nome), "stdout", "-l", "por+eng"],
                               capture_output=True, text=True, timeout=60)
            paginas.append(r.stdout or "")
    texto = re.sub(r"[ \t]+", " ", "\n".join(paginas)).strip()
    texto = re.sub(r"\n{3,}", "\n\n", texto)
    if len(texto) < 200:
        raise RuntimeError("pdf-sem-texto")
    return texto[:LIMITE_TEXTO_CV]


def texto_do_pdf_ou_ocr(dados):
    """Texto do PDF; se for imagem (escaneado), OCR. Devolve (texto, veio_do_ocr)."""
    import base64
    try:
        return texto_do_pdf(base64.b64encode(dados).decode()), False
    except RuntimeError as e:
        if str(e) != "pdf-sem-texto":
            raise
    return texto_por_ocr(dados), True


def texto_do_docx(dados):
    """Word (.docx) é um zip com word/document.xml: o texto sai dos <w:t>, um parágrafo por <w:p>. Só biblioteca padrão."""
    import io
    import zipfile
    from xml.etree import ElementTree
    try:
        with zipfile.ZipFile(io.BytesIO(dados)) as z:
            raiz = ElementTree.fromstring(z.read("word/document.xml"))
    except Exception as e:  # noqa: BLE001 — .doc antigo ou arquivo corrompido
        raise RuntimeError(f"docx-ilegivel: {type(e).__name__}") from e
    w = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    paragrafos = ["".join(t.text or "" for t in p.iter(f"{w}t")) for p in raiz.iter(f"{w}p")]
    texto = re.sub(r"[ \t]+", " ", "\n".join(x for x in paragrafos if x.strip())).strip()
    if len(texto) < 200:
        raise RuntimeError("docx-sem-texto")
    return texto[:LIMITE_TEXTO_CV]


# Currículo maior que isso não é currículo (protege a memória do serviço, MemoryMax=1G).
LIMITE_ARQUIVO_BYTES = 25 * 1024 * 1024


def baixar_arquivo(url):
    """Baixa o currículo pela URL assinada do storage do Talentos (vale 10 min). Só https do Supabase."""
    import urllib.request
    if not re.match(r"^https://[a-z0-9]+\.supabase\.co/storage/v1/object/sign/", url or ""):
        raise RuntimeError("arquivo_url fora do storage do Talentos")
    with urllib.request.urlopen(url, timeout=60) as r:
        dados = r.read(LIMITE_ARQUIVO_BYTES + 1)
    if len(dados) > LIMITE_ARQUIVO_BYTES:
        raise RuntimeError("arquivo grande demais")
    return dados


def talentos(payload):
    """Talentos GSS (Raul, 08/12/2026): análise de currículo, nota dos perfis do LinkedIn e fit pelo Claude da GSS.
    Veio depois de a IA barata do OpenRouter dar 95% a uma candidata sem a experiência que ela "resumiu" (não tinha
    lido o PDF). A edge do Talentos (outro projeto Supabase) pede pela fila do Sigma com a service_role do Sigma e cai
    no OpenRouter sem login, com erro ou demora. Com `pdf_b64`, o texto do PDF entra no pedido no lugar de
    "{{CURRICULO}}" e volta em `texto_extraido` (o Talentos grava para não reler o PDF). Sonnet: a nota decide quem a
    equipe chama e não pode inventar. Payload com dado de candidato: sai da fila no rotina_concluir; a edge apaga o
    resultado depois de ler."""
    instrucoes = str((payload or {}).get("instrucoes") or "").strip()
    pedido = str((payload or {}).get("pedido") or "").strip()
    texto_cv = None
    ocr = False
    if (payload or {}).get("arquivo_url"):
        # 08/12: link em vez de base64; um PDF de 5 MB estourava a memória da edge. Word (.docx) também entra aqui.
        dados = baixar_arquivo(str(payload["arquivo_url"]))
        if str(payload.get("arquivo_tipo") or "pdf") == "docx":
            texto_cv = texto_do_docx(dados)
        else:
            texto_cv, ocr = texto_do_pdf_ou_ocr(dados)
    elif (payload or {}).get("pdf_b64"):
        import base64
        texto_cv, ocr = texto_do_pdf_ou_ocr(base64.b64decode(str(payload["pdf_b64"])))
    if texto_cv is not None:
        marcador = "{{CURRICULO}}"
        # Avisa o Claude que veio de OCR: erro de leitura em nome ou data não é sinal contra o candidato.
        origem = "lido por OCR de PDF escaneado; pode ter erros de leitura" if ocr else "texto extraído do arquivo"
        bloco = f"=== CURRÍCULO ({origem}) ===\n{texto_cv}\n=== FIM DO CURRÍCULO ==="
        pedido = pedido.replace(marcador, bloco) if marcador in pedido else f"{pedido}\n\n{bloco}"
    resultado = {"json": _perguntar_json(instrucoes, pedido, 110, MODELO_SUGESTAO)}
    if texto_cv:
        resultado["texto_extraido"] = texto_cv
    return resultado


def sair(_payload=None):
    try:
        TOKEN.unlink()
    except FileNotFoundError:
        pass
    return {"conectado": False}


ROTINAS = {
    "ia_claude_situacao": situacao,
    "ia_claude_login": login_iniciar,
    "ia_claude_codigo": login_codigo,
    "ia_claude_teste": teste,
    "ia_claude_sair": sair,
    "ia_claude_assistente_campanha": assistente_campanha,
    "ia_claude_sugerir_resposta": sugerir_resposta,
    "ia_claude_robo_sigma": robo_sigma,
    "ia_claude_licitacao_agente": licitacao_agente,
    "ia_claude_talentos": talentos,
}

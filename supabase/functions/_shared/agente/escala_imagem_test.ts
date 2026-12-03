import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@1";
import { faixaHoras, fimDoMes, lerMes, nomeCurto, svgEscala } from "./escala_imagem.ts";

Deno.test("lerMes aceita os jeitos que o sócio fala", () => {
  const hoje = "2026-12-03";
  assertEquals(lerMes("outubro", hoje), "2026-10");
  assertEquals(lerMes("Março de 2027", hoje), "2027-03");
  assertEquals(lerMes("2026-02", hoje), "2026-02");
  assertEquals(lerMes("1/2027", hoje), "2027-01");
  assertEquals(lerMes("próximo mês", hoje), "2027-01");
  assertEquals(lerMes("", hoje), "2026-12");
  assertThrows(() => lerMes("13/2026", hoje));
});

Deno.test("nome curto: primeiro e último, abrevia antes de cortar", () => {
  assertEquals(nomeCurto("Viviane Cawahisa Celidonio"), "Viviane Celidonio");
  assertEquals(nomeCurto("Carolina Farran Fiandanese"), "C. Fiandanese");
  assertEquals(nomeCurto(null), "sem nome");
});

Deno.test("faixa de horas em Brasília e plantão de 24 h", () => {
  assertEquals(faixaHoras("2026-10-01T11:00:00+00:00", "2026-10-01T20:30:00+00:00"), "08h–17:30");
  assertEquals(faixaHoras("2026-10-03T03:00:00+00:00", "2026-10-04T03:00:00+00:00"), "24h (00h)");
});

Deno.test("svg traz hospital, mês, furo e escapa o nome", () => {
  assertEquals(fimDoMes("2026-02"), "2026-02-28");
  const svg = svgEscala({
    hospital: "Hospital <Teste>", mes: "2026-10", rodape: "Fonte",
    setores: [{ nome: "UTI", plantoes: [
      { data: "2026-10-05", inicio: "2026-10-05T10:00:00+00:00", fim: "2026-10-05T22:00:00+00:00", setor: "UTI", profissional_nome: null, furo: true },
    ] }],
  });
  assertStringIncludes(svg, "Hospital &lt;Teste&gt;");
  assertStringIncludes(svg, "Escala de outubro de 2026");
  assertStringIncludes(svg, "SEM MÉDICO");
  assertStringIncludes(svg, "1 sem médico");
});

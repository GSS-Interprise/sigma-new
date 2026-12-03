import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { campanhas, lerPeriodo } from "./campanhas.ts";
import { validarRegistro } from "../registro.ts";

const HOJE = "2026-12-03";

Deno.test("lerPeriodo: sem datas = últimos 7 dias até hoje", () => {
  assertEquals(lerPeriodo({}, HOJE), { de: "2026-11-27", ate: "2026-12-03" });
});

Deno.test("lerPeriodo: só o início vai até hoje; só o fim pega 7 dias até ele", () => {
  assertEquals(lerPeriodo({ de: "01/11/2026" }, HOJE), { de: "2026-11-01", ate: "2026-12-03" });
  assertEquals(lerPeriodo({ ate: "ontem" }, HOJE), { de: "2026-11-26", ate: "2026-12-02" });
});

Deno.test("lerPeriodo: recusa fim no futuro, início depois do fim e período longo", () => {
  assertThrows(() => lerPeriodo({ ate: "2026-12-04" }, HOJE));
  assertThrows(() => lerPeriodo({ de: "2026-12-02", ate: "2026-12-01" }, HOJE));
  assertThrows(() => lerPeriodo({ de: "2026-01-01", ate: "2026-12-01" }, HOJE));
});

Deno.test("domínio campanhas segue o molde do protocolo e tem a ferramenta de período", () => {
  validarRegistro([campanhas]);
  assertEquals(campanhas.ferramentas.some((f) => f.nome === "campanhas_resultado_periodo"), true);
});

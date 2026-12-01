import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { etiquetasDosDados, lerDados, motivosDeAviso } from "./licitacao_dados.ts";

Deno.test("lerDados: texto com JSON e campos fora do formato viram null", () => {
  const d = lerDados(`bla\n{"forma":"presencial","data_disputa":"2026-12-10T09:00","data_esclarecimento":"Não consta","garantia":"sim","exige_rqe":true,"aceita_pj":false,"alertas":["a","",3]}`)!;
  assertEquals(d.forma, "presencial");
  assertEquals(d.data_disputa, "2026-12-10T09:00");
  assertEquals(d.data_esclarecimento, null);
  assertEquals(d.garantia, null);
  assertEquals(d.alertas, ["a"]);
});

Deno.test("lerDados: sem JSON = null", () => {
  assertEquals(lerDados("nada aqui"), null);
  assertEquals(lerDados("{quebrado"), null);
});

Deno.test("etiquetasDosDados", () => {
  assertEquals(etiquetasDosDados({ forma: "presencial", visita_tecnica: "obrigatoria", exige_rqe: true, aceita_pj: false }),
    ["Analisado pela IA", "Presencial", "Visita técnica", "Exige RQE", "Só CLT"]);
  assertEquals(etiquetasDosDados({ forma: "eletronica", aceita_pj: true }), ["Analisado pela IA"]);
});

Deno.test("motivosDeAviso: presencial, disputa em 2 dias e esclarecimento amanhã", () => {
  const agora = new Date("2026-12-01T12:00:00-03:00");
  const m = motivosDeAviso({ forma: "presencial", data_esclarecimento: "2026-12-02" }, "2026-12-03T09:00:00-03:00", agora);
  assertEquals(m.length, 3);
  assertEquals(motivosDeAviso({ forma: "eletronica" }, "2026-12-20T09:00:00-03:00", agora), []);
});

// Gráficos da primeira tela do Raio-X (30/11/2026, Raul e Maikon: "mais gráficos de cara", "médicos que não
// responderam", "somar a Zenvia com o Sigma"). Sem nome de médico: a tela vai para o hospital.
// Cores (uma por significado, igual em todos os blocos): verde = interessado, âmbar = disse não, azul = indicou colega,
// cinza = não era o médico certo ou não respondeu. O % sempre vem com a contagem ao lado.
import { format } from "date-fns";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { mil, type Esforco, type Funil, type Objecoes } from "./useRaioX";
import { pctTxt } from "./Blocos";

const COR = {
  interessado: "#2e7d32",
  naoMotivo: "#b45309",
  naoSem: "#f0a64a",
  indicacao: "#3b6fd4",
  errado: "#94a3b8",
  semLeitura: "#cbd5e1",
  semResposta: "#e5e7eb",
};

type Fatia = { chave: string; rotulo: string; n: number; cor: string };

/** Todas as respostas que a IA leu, mais quem não respondeu, numa barra só e numa lista com contagem. */
export function BlocoRespostas({ f, o }: { f?: Funil; o?: Objecoes }) {
  if (!f || !o) return <Skeleton className="h-80 w-full" />;
  const base = f.alcancados_whatsapp;
  const x = o.outros || {};
  const fatias: Fatia[] = [
    { chave: "interessado", rotulo: "Interessados", n: x.interessado ?? 0, cor: COR.interessado },
    { chave: "objecao", rotulo: "Disseram não, com motivo", n: o.com_motivo, cor: COR.naoMotivo },
    { chave: "sem_interesse", rotulo: "Disseram não, sem motivo", n: x.sem_interesse ?? 0, cor: COR.naoSem },
    { chave: "indicacao", rotulo: "Indicaram um colega", n: x.indicacao ?? 0, cor: COR.indicacao },
    // Inclui fora do perfil e desconfiança: nenhum dos quatro é uma resposta do médico sobre a vaga.
    { chave: "errado", rotulo: "Secretária ou número errado",
      n: (x.filtro_secretaria ?? 0) + (x.contato_errado ?? 0) + (x.fora_do_perfil ?? 0) + (x.desconfianca ?? 0), cor: COR.errado },
    { chave: "sem_leitura", rotulo: "Resposta ainda sendo lida", n: Math.max(f.responderam - o.classificadas, 0), cor: COR.semLeitura },
    { chave: "sem_resposta", rotulo: "Não responderam", n: Math.max(base - f.responderam, 0), cor: COR.semResposta },
  ].filter((s) => s.n > 0);
  // As respostas lidas contam conversas e o alcance conta médicos: a soma pode passar um pouco do alcance. A barra
  // usa a soma; o % mostrado também, para fechar em 100%.
  const total = fatias.reduce((s, a) => s + a.n, 0);

  return (
    <Card className="p-6">
      <h3 className="font-display text-lg font-semibold">O que os médicos responderam</h3>
      <p className="mt-1 text-sm text-muted-foreground">De {mil(base)} médicos alcançados no WhatsApp</p>
      {total === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">Ainda não há respostas para mostrar.</p>
      ) : (
        <>
          <div className="mt-4 flex h-4 w-full overflow-hidden rounded-full" role="img"
            aria-label={fatias.map((s) => `${s.rotulo}: ${mil(s.n)}`).join("; ")}>
            {fatias.map((s) => (
              <div key={s.chave} className="h-full" style={{ width: `${(s.n / total) * 100}%`, background: s.cor, minWidth: s.n ? 2 : 0 }} />
            ))}
          </div>
          <ul className="mt-4 space-y-2">
            {fatias.map((s) => (
              <li key={s.chave} className="flex items-center gap-3 text-sm">
                <span className="h-3 w-3 shrink-0 rounded-sm ring-1 ring-black/5" style={{ background: s.cor }} aria-hidden />
                <span className="min-w-0 flex-1 truncate" title={s.rotulo}>{s.rotulo}</span>
                <span className="shrink-0 font-semibold tabular-nums">{mil(s.n)}</span>
                <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">{pctTxt(s.n, total)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

const semanaCurta = (d: string) => format(new Date(`${d.slice(0, 10)}T12:00:00`), "dd/MM");

/** Médicos alcançados no WhatsApp por semana (bi_raiox_esforco): mostra o ritmo da prospecção. */
export function BlocoAlcanceSemanas({ e }: { e?: Esforco }) {
  if (!e) return <Skeleton className="h-80 w-full" />;
  // As últimas 16 semanas: mais que isso vira uma grade de barras finas que não se lê na TV.
  const dados = e.semanas.slice(-16).map((s) => ({ semana: semanaCurta(s.semana), medicos: s.whatsapp_medicos }));
  const pico = dados.reduce((m, d) => Math.max(m, d.medicos), 0);
  return (
    <Card className="p-6">
      <h3 className="font-display text-lg font-semibold">Médicos alcançados por semana</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        WhatsApp · {mil(e.totais.whatsapp_medicos)} no total{pico ? ` · melhor semana: ${mil(pico)}` : ""}
      </p>
      {dados.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">Nenhum médico alcançado no período.</p>
      ) : (
        <div className="mt-4 h-60">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={dados} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
              <XAxis dataKey="semana" tickLine={false} axisLine={false} fontSize={12} stroke="hsl(var(--muted-foreground))" interval="preserveStartEnd" minTickGap={12} />
              <YAxis tickLine={false} axisLine={false} fontSize={12} stroke="hsl(var(--muted-foreground))" allowDecimals={false} width={48}
                tickFormatter={(v: number) => mil(v)} />
              <Tooltip cursor={{ fill: "hsl(var(--muted))" }} formatter={(v: number) => [mil(v), "Médicos"]} labelFormatter={(l) => `Semana de ${l}`} />
              <Bar dataKey="medicos" fill={COR.interessado} radius={[3, 3, 0, 0]} maxBarSize={36} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}

/** "Todas as campanhas" = Sigma + Zenvia: quanto veio de cada uma. Quem recebeu das duas conta uma vez no total. */
export function BlocoOrigem({ total, sigma, zenvia }: { total: Funil; sigma?: Funil; zenvia?: Funil }) {
  if (!sigma || !zenvia) return <Skeleton className="h-36 w-full" />;
  const linhas = [
    { nome: "Campanhas do Sigma", f: sigma },
    { nome: "Disparos da Zenvia", f: zenvia },
  ];
  const ambos = Math.max(sigma.alcancados_whatsapp + zenvia.alcancados_whatsapp - total.alcancados_whatsapp, 0);
  return (
    <Card className="p-6">
      <h3 className="font-display text-lg font-semibold">Sigma e Zenvia somados</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        {mil(total.alcancados_whatsapp)} médicos alcançados no WhatsApp{ambos ? ` · ${mil(ambos)} receberam das duas e contam uma vez` : ""}
      </p>
      <table className="mt-4 w-full text-sm">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="pb-2 font-normal">Origem</th>
            <th className="pb-2 text-right font-normal">Alcançados</th>
            <th className="pb-2 text-right font-normal">Responderam</th>
            <th className="pb-2 text-right font-normal">Interessados</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {linhas.map(({ nome, f }) => (
            <tr key={nome}>
              <td className="py-2.5 font-medium">{nome}</td>
              <td className="py-2.5 text-right tabular-nums">{mil(f.alcancados_whatsapp)}</td>
              <td className="py-2.5 text-right tabular-nums">{mil(f.responderam)} <span className="text-muted-foreground">· {pctTxt(f.responderam, f.alcancados_whatsapp)}</span></td>
              <td className="py-2.5 text-right tabular-nums">{mil(f.interessados)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

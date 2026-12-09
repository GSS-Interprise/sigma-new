import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";

/**
 * Alerta tarefas com horário definido: dispara toast quando faltam
 * ~10 minutos para o horário (janela 9–11 min). Cada tarefa só avisa
 * uma vez por sessão por dia.
 */
export type TarefaHoraAlerta = {
  id: string;
  titulo: string;
  data_limite_hora: string;
  diff: number;
  pessoal: boolean;
};

// Tarefa pessoal (Ramone, 08/12/2026: "pedi para ele me alertar ontem e não apareceu"): a janela de 0-15 min só
// pegava quem estava com o Sigma aberto naquela hora. A pessoal agora avisa também depois da hora, até ela ver
// (Abrir ou Dispensar grava em localStorage e não volta mais naquele dia). Demais demandas seguem só na janela.
const CHAVE_VISTAS = (dia: string) => `tarefa-hora-vista:${dia}`;
function lerVistas(dia: string): string[] {
  try { return JSON.parse(localStorage.getItem(CHAVE_VISTAS(dia)) || "[]"); } catch { return []; }
}
export function marcarVista(dia: string, id: string) {
  try {
    const v = lerVistas(dia);
    if (!v.includes(id)) localStorage.setItem(CHAVE_VISTAS(dia), JSON.stringify([...v, id]));
  } catch { /* sem localStorage */ }
}

// Bipe curto em dois tons (Ramone: "alerta no cantinho da tela com barulhinho"). Sem arquivo de som; o navegador só
// toca depois de algum clique na página, o que no Sigma aberto já aconteceu.
function tocarAviso() {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [880, 1175].forEach((freq, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "sine";
      o.frequency.value = freq;
      const t0 = ctx.currentTime + i * 0.18;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + 0.17);
    });
    setTimeout(() => ctx.close(), 600);
  } catch { /* sem áudio */ }
}

const EMPTY: any[] = [];

export function useTarefasHoraAlerta() {
  const { user } = useAuth();

  // Dia local, não UTC: depois das 21h em Brasília o toISOString já é amanhã e a tarefa das 22h não avisava.
  const agoraLocal = new Date();
  const hojeISO = `${agoraLocal.getFullYear()}-${String(agoraLocal.getMonth() + 1).padStart(2, "0")}-${String(agoraLocal.getDate()).padStart(2, "0")}`;
  const [pendentes, setPendentes] = useState<TarefaHoraAlerta[]>([]);

  const { data } = useQuery({
    queryKey: ["tarefas-hora-alerta", user?.id, hojeISO],
    enabled: !!user?.id,
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const uid = user!.id;
      const [mencRes, finRes] = await Promise.all([
        supabase.from("worklist_tarefa_mencionados").select("tarefa_id").eq("user_id", uid),
        supabase.from("worklist_tarefa_finalizadores").select("tarefa_id").eq("user_id", uid),
      ]);
      const extraIds = Array.from(
        new Set([
          ...(mencRes.data ?? []).map((m: any) => m.tarefa_id),
          ...(finRes.data ?? []).map((m: any) => m.tarefa_id),
        ]),
      );
      const orParts = [`created_by.eq.${uid}`, `responsavel_id.eq.${uid}`];
      if (extraIds.length) orParts.push(`id.in.(${extraIds.join(",")})`);

      const { data } = await supabase
        .from("worklist_tarefas")
        .select("id, titulo, data_limite, data_limite_hora, status, modulo, escopo")
        .eq("modulo", "demandas")
        .neq("status", "concluida")
        .is("deleted_at", null)
        .eq("data_limite", hojeISO)
        .not("data_limite_hora", "is", null)
        .or(orParts.join(","));
      return data ?? [];
    },
  });
  const tarefas = data ?? EMPTY;

  useEffect(() => {
    if (!tarefas.length) {
      setPendentes([]);
      return;
    }
    const storageKey = `tarefa-hora-alerta:${hojeISO}`;
    const avisadas: string[] = (() => {
      try {
        return JSON.parse(sessionStorage.getItem(storageKey) || "[]");
      } catch {
        return [];
      }
    })();

    const agora = new Date();
    const nowMin = agora.getHours() * 60 + agora.getMinutes();

    const vistas = lerVistas(hojeISO);
    const novosPendentes: TarefaHoraAlerta[] = [];
    let tocar = false;
    for (const t of tarefas as any[]) {
      if (vistas.includes(t.id)) continue;
      const pessoal = t.escopo === "pessoal";
      const hora: string = t.data_limite_hora;
      const [hh, mm] = hora.split(":").map((n: string) => parseInt(n, 10));
      if (isNaN(hh) || isNaN(mm)) continue;
      const taskMin = hh * 60 + mm;
      const diff = taskMin - nowMin;
      // Janela: 0 a 15 min antes do horário => mostra modal grande (pessoal: também depois da hora, até ver)
      if (diff <= 15 && (diff >= 0 || pessoal)) {
        novosPendentes.push({ id: t.id, titulo: t.titulo, data_limite_hora: hora, diff, pessoal });
        if (!avisadas.includes(t.id)) {
          tocar = true;
          try {
            if (typeof Notification !== "undefined" && Notification.permission === "granted") {
              const quando = diff > 0 ? `Tarefa em ${diff} min` : diff === 0 ? "Tarefa agora" : `Tarefa das ${hora.slice(0, 5)}`;
              new Notification(quando, { body: `${t.titulo} • ${hora.slice(0, 5)}`, tag: `tarefa-${t.id}` });
            } else if (typeof Notification !== "undefined" && Notification.permission === "default") {
              Notification.requestPermission();
            }
          } catch {
            /* ignore */
          }
          avisadas.push(t.id);
        }
      }
    }
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(avisadas));
    } catch {
      /* ignore */
    }
    if (tocar) tocarAviso();
    setPendentes(novosPendentes);
  }, [tarefas, hojeISO]);

  // Pessoal: dispensar vale para o dia todo. Demanda comum: some até o próximo minuto (como sempre foi).
  const dispensar = (id: string) => {
    setPendentes((p) => {
      if (p.find((t) => t.id === id)?.pessoal) marcarVista(hojeISO, id);
      return p.filter((t) => t.id !== id);
    });
  };

  return { pendentes, dispensar };
}
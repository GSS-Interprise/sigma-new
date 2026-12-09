// Filtros do Corpo clínico numa linha só (09/12/2026): antes era um cartão de meia tela com "Nome", "Especialidade" e
// "Cliente Vinculado" empilhados. Especialidade e cliente abrem em menu (Hick: o caso comum é só buscar pelo nome).
import type { ReactNode } from "react";
import { useState } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatarEspecialidade } from "@/lib/especialidades";

export type PendenciaEspecialidade = "sem_especialidade" | "falta_rqe";

interface FiltroMedicosProps {
  searchNome: string;
  selectedClientes: string[];
  selectedEspecialidades: string[];
  clientes: Array<{ id: string; nome_fantasia: string }>;
  especialidades: string[];
  onSearchChange: (value: string) => void;
  onClienteToggle: (clienteId: string) => void;
  onEspecialidadeToggle: (especialidade: string) => void;
  onClearFilters: () => void;
  pendencia?: PendenciaEspecialidade | null;
  contagemPendencias?: Record<PendenciaEspecialidade, number>;
  onPendenciaToggle?: (p: PendenciaEspecialidade) => void;
  /** Filtro a mais na mesma linha (o "Já trabalhou em" do Corpo clínico). */
  extra?: ReactNode;
  /** Algum filtro de fora (extra, cartões) ativo: mostra o "Limpar". */
  outroFiltroAtivo?: boolean;
}

const PENDENCIAS: Array<{ id: PendenciaEspecialidade; rotulo: string }> = [
  { id: "falta_rqe", rotulo: "Falta RQE" },
  { id: "sem_especialidade", rotulo: "Sem especialidade" },
];

export function FiltroMedicos({
  searchNome, selectedClientes, selectedEspecialidades, clientes, especialidades,
  onSearchChange, onClienteToggle, onEspecialidadeToggle, onClearFilters,
  pendencia = null, contagemPendencias, onPendenciaToggle, extra, outroFiltroAtivo = false,
}: FiltroMedicosProps) {
  const ativos = searchNome.length > 0 || selectedClientes.length > 0 || selectedEspecialidades.length > 0 || pendencia !== null || outroFiltroAtivo;
  const nEsp = selectedEspecialidades.length + (pendencia ? 1 : 0);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-[220px] flex-1">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder="Nome, CRM, CPF ou telefone"
          aria-label="Buscar médico"
          value={searchNome}
          onChange={(e) => onSearchChange(e.target.value)}
          className="pl-8"
        />
      </div>
      {extra}
      <MenuFiltro rotulo="Especialidade" contagem={nEsp}>
        {onPendenciaToggle && contagemPendencias && (
          <div className="border-b p-2">
            <p className="px-1 pb-1 text-xs text-muted-foreground">Para completar</p>
            {PENDENCIAS.map((p) => (
              <Opcao key={p.id} marcado={pendencia === p.id} onClick={() => onPendenciaToggle(p.id)}>
                {p.rotulo} <span className="ml-auto tabular-nums text-muted-foreground">{contagemPendencias[p.id]}</span>
              </Opcao>
            ))}
          </div>
        )}
        <Lista vazio="Nenhuma especialidade" itens={especialidades.map((e) => ({ id: e, rotulo: formatarEspecialidade(e) }))}
          marcados={selectedEspecialidades} onToggle={onEspecialidadeToggle} />
      </MenuFiltro>
      <MenuFiltro rotulo="Cliente" contagem={selectedClientes.length}>
        <Lista vazio="Nenhum cliente ativo" itens={clientes.map((c) => ({ id: c.id, rotulo: c.nome_fantasia }))}
          marcados={selectedClientes} onToggle={onClienteToggle} />
      </MenuFiltro>
      {ativos && (
        <Button variant="ghost" size="sm" onClick={onClearFilters} className="h-9 text-muted-foreground">
          <X className="mr-1 h-4 w-4" />Limpar
        </Button>
      )}
    </div>
  );
}

function MenuFiltro({ rotulo, contagem, children }: { rotulo: string; contagem: number; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" className={`h-10 gap-1.5 ${contagem ? "border-primary text-primary" : ""}`}>
          {rotulo}
          {contagem > 0 && <span className="rounded-full bg-primary px-1.5 text-xs tabular-nums text-primary-foreground">{contagem}</span>}
          <ChevronDown className="h-3.5 w-3.5 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">{children}</PopoverContent>
    </Popover>
  );
}

function Lista({ itens, marcados, onToggle, vazio }: {
  itens: Array<{ id: string; rotulo: string }>; marcados: string[]; onToggle: (id: string) => void; vazio: string;
}) {
  const [busca, setBusca] = useState("");
  const b = busca.trim().toLowerCase();
  const vis = b ? itens.filter((i) => i.rotulo.toLowerCase().includes(b)) : itens;
  return (
    <div>
      {itens.length > 8 && (
        <div className="border-b p-2">
          <Input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Procurar" aria-label="Procurar na lista" className="h-8" />
        </div>
      )}
      <div className="max-h-64 overflow-y-auto p-2">
        {vis.length === 0 ? <p className="px-1 py-2 text-sm text-muted-foreground">{vazio}</p>
          : vis.map((i) => <Opcao key={i.id} marcado={marcados.includes(i.id)} onClick={() => onToggle(i.id)}>{i.rotulo}</Opcao>)}
      </div>
    </div>
  );
}

function Opcao({ marcado, onClick, children }: { marcado: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={marcado} onClick={onClick}
      className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-sm hover:bg-muted">
      <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${marcado ? "border-primary bg-primary text-primary-foreground" : "border-input"}`}>
        {marcado && <Check className="h-3 w-3" />}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">{children}</span>
    </button>
  );
}

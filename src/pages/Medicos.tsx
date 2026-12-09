import { AppLayout } from "@/components/layout/AppLayout";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CorpoClinicoTab } from "@/components/medicos/CorpoClinicoTab";
import { KanbanTab } from "@/components/medicos/KanbanTab";
import { Users, Kanban } from "lucide-react";

// 09/12/2026 (pedido do Raul para a reformulação da Ramone): saíram as abas Leads (repetia a tela Leads), Ausência,
// Remuneração e Migração. Os componentes continuam no repositório (src/components/medicos) caso alguém precise voltar.
export default function Medicos() {
  const headerActions = (
    <div>
      <h1 className="text-2xl font-bold">Médicos</h1>
      <p className="text-sm text-muted-foreground">Corpo clínico da GSS e kanban de entrada</p>
    </div>
  );

  return (
    <AppLayout headerActions={headerActions}>
      <div className="p-4 flex-1 min-h-0 flex flex-col gap-4">
        <Tabs defaultValue="corpo-clinico" className="w-full flex-1 min-h-0 flex flex-col">
          <TabsList className="w-fit flex-shrink-0">
            <TabsTrigger value="corpo-clinico" className="gap-2 px-4">
              <Users className="h-4 w-4" />
              Corpo clínico
            </TabsTrigger>
            <TabsTrigger value="kanban" className="gap-2 px-4">
              <Kanban className="h-4 w-4" />
              Kanban
            </TabsTrigger>
          </TabsList>

          <TabsContent value="corpo-clinico" className="flex-1 min-h-0 mt-4 data-[state=active]:flex flex-col overflow-auto">
            <CorpoClinicoTab />
          </TabsContent>

          <TabsContent value="kanban" className="flex-1 min-h-0 mt-4 data-[state=active]:flex flex-col">
            <KanbanTab />
          </TabsContent>
        </Tabs>
      </div>
    </AppLayout>
  );
}

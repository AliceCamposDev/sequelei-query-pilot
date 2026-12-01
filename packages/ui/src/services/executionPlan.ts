import type { ExecutionInvoker } from './execution';

export interface PlanOperatorDto {
  costPercent: number;
  description: string;
  estimateRows: number;
  isExpensive: boolean;
  logicalOp: string;
  nodeId: number;
  physicalOp: string;
  selfCost: number;
  subtreeCost: number;
}

export interface ExecutionPlanDto {
  indexSuggestions: string[];
  operators: PlanOperatorDto[];
  rawXml: string;
  totalCost: number;
}

const defaultPlanInvoker: ExecutionInvoker = async <T>(command: string, payload?: unknown) => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) {
    throw new Error('Bridge Tauri indisponível para obter o plano de execução.');
  }

  return invoke<T>(command, payload);
};

export function getExecutionPlanCommand(
  sql: string,
  connectionId?: string | null,
  invoke: ExecutionInvoker = defaultPlanInvoker,
): Promise<ExecutionPlanDto> {
  return invoke<ExecutionPlanDto>('get_execution_plan', {
    connectionId: connectionId ?? null,
    sql,
  });
}

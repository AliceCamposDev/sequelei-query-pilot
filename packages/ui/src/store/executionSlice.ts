import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

import type { ExecuteQueryResponse } from '../services/execution';
import type { ExecutionPlanDto } from '../services/executionPlan';

export type ExecutionStatus = 'cancelled' | 'error' | 'idle' | 'running' | 'success';

export type ExecutionMessageLevel = 'error' | 'info' | 'success' | 'warning';

export interface ExecutionMessage {
  id: string;
  level: ExecutionMessageLevel;
  text: string;
  timestamp: string;
}

export interface ExecutionState {
  activeExecutionId: string | null;
  durationMs: number | null;
  error: string | null;
  lastExecutableSql: string | null;
  messages: ExecutionMessage[];
  nolockApplied: boolean;
  plan: ExecutionPlanDto | null;
  planError: string | null;
  planLoading: boolean;
  result: ExecuteQueryResponse | null;
  status: ExecutionStatus;
  warnings: string[];
}

export const defaultExecutionState: ExecutionState = {
  activeExecutionId: null,
  durationMs: null,
  error: null,
  lastExecutableSql: null,
  messages: [],
  nolockApplied: false,
  plan: null,
  planError: null,
  planLoading: false,
  result: null,
  status: 'idle',
  warnings: [],
};

export const MAX_EXECUTION_MESSAGES = 200;

let messageSeq = 1;

function makeMessage(level: ExecutionMessageLevel, text: string): ExecutionMessage {
  const now = new Date();
  const timestamp = now.toTimeString().slice(0, 8);
  const id = `msg-${messageSeq}`;
  messageSeq += 1;
  return { id, level, text, timestamp };
}

function appendMessage(
  messages: ExecutionMessage[],
  level: ExecutionMessageLevel,
  text: string,
): void {
  messages.push(makeMessage(level, text));
  if (messages.length > MAX_EXECUTION_MESSAGES) {
    messages.splice(0, messages.length - MAX_EXECUTION_MESSAGES);
  }
}

const executionSlice = createSlice({
  name: 'execution',
  initialState: defaultExecutionState,
  reducers: {
    startExecution(
      state,
      action: PayloadAction<{
        executableSql: string;
        executionId: string;
        nolockApplied: boolean;
        warnings: string[];
      }>,
    ) {
      state.status = 'running';
      state.activeExecutionId = action.payload.executionId;
      state.lastExecutableSql = action.payload.executableSql;
      state.nolockApplied = action.payload.nolockApplied;
      state.warnings = action.payload.warnings;
      state.result = null;
      state.error = null;
      state.durationMs = null;

      const sqlPreview = action.payload.executableSql.replace(/\s+/g, ' ').trim().slice(0, 140);
      appendMessage(
        state.messages,
        'info',
        `Executando consulta (${action.payload.executionId}): ${sqlPreview}`,
      );
      if (action.payload.nolockApplied) {
        appendMessage(state.messages, 'info', 'NOLOCK aplicado automaticamente na cópia enviada.');
      }
      for (const warning of action.payload.warnings) {
        appendMessage(state.messages, 'warning', warning);
      }
    },
    completeExecution(state, action: PayloadAction<ExecuteQueryResponse>) {
      if (state.status !== 'running' || state.activeExecutionId !== action.payload.executionId) {
        return;
      }
      state.status = 'success';
      state.activeExecutionId = null;
      state.result = action.payload;
      state.durationMs = action.payload.durationMs;
      state.error = null;
      appendMessage(
        state.messages,
        'success',
        `Consulta concluída em ${action.payload.durationMs}ms (${action.payload.rows.length} linha(s), ${action.payload.rowsAffected} afetada(s)).`,
      );
      if (action.payload.truncated) {
        appendMessage(
          state.messages,
          'warning',
          `Resultado truncado no limite máximo de ${action.payload.maxRows ?? action.payload.rows.length} linha(s) para proteger a memória e o banco.`,
        );
      }
    },
    failExecution(state, action: PayloadAction<{ error: string; executionId: string }>) {
      if (state.status !== 'running' || state.activeExecutionId !== action.payload.executionId) {
        return;
      }
      state.status = 'error';
      state.activeExecutionId = null;
      state.error = action.payload.error;
      appendMessage(state.messages, 'error', `Erro na execução: ${action.payload.error}`);
    },
    cancelExecution(state) {
      if (state.status !== 'running') return;
      state.status = 'cancelled';
      state.activeExecutionId = null;
      state.error = null;
      appendMessage(state.messages, 'warning', 'Execução cancelada pelo usuário.');
    },
    startPlanLoad(state) {
      state.planLoading = true;
      state.planError = null;
    },
    setExecutionPlan(state, action: PayloadAction<ExecutionPlanDto>) {
      state.planLoading = false;
      state.planError = null;
      state.plan = action.payload;
    },
    failPlanLoad(state, action: PayloadAction<string>) {
      state.planLoading = false;
      state.planError = action.payload;
    },
    clearExecutionMessages(state) {
      state.messages = [];
    },
    resetExecution() {
      return defaultExecutionState;
    },
  },
});

export const {
  cancelExecution,
  clearExecutionMessages,
  completeExecution,
  failExecution,
  failPlanLoad,
  resetExecution,
  setExecutionPlan,
  startExecution,
  startPlanLoad,
} = executionSlice.actions;

export const executionReducer = executionSlice.reducer;

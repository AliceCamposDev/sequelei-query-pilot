import { classifyRisk, type RiskAssessment } from '@sequelei/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import { ConfirmDialog } from '../components/ConfirmDialog';
import { useSqlPipeline } from '../hooks/useSqlPipeline';
import {
  cancelQueryCommand,
  DEFAULT_QUERY_TIMEOUT_MS,
  executeQueryCommand,
  type ExecutionInvoker,
} from '../services/execution';
import {
  cancelExecution,
  completeExecution,
  failExecution,
  startExecution,
} from '../store/executionSlice';

import type { ConnectionEnvironment } from '../services/connections';
import type { AppDispatch, RootState } from '../store/store';

type PrepareSqlResult = ReturnType<ReturnType<typeof useSqlPipeline>['prepareSql']>;

let executionCounter = 1;

function nextExecutionId(): string {
  const id = `exec-ui-${Date.now()}-${executionCounter}`;
  executionCounter += 1;
  return id;
}

interface PendingExecution {
  assessment: RiskAssessment;
  connectionId?: string;
  environment: ConnectionEnvironment;
  executionId: string;
  prepared: PrepareSqlResult;
}

export interface ExternalRunRequest {
  id: number;
  sql: string;
}

export interface RunButtonProps {
  connectionId?: string;
  environment?: ConnectionEnvironment;
  externalRunRequest?: ExternalRunRequest | null;
  invoker?: ExecutionInvoker;
  onExternalRunHandled?: () => void;
  selectedSql?: string;
  sql: string;
}

export function RunButton({
  connectionId,
  environment = 'dev',
  externalRunRequest,
  invoker,
  onExternalRunHandled,
  selectedSql,
  sql,
}: RunButtonProps) {
  const dispatch = useDispatch<AppDispatch>();
  const { prepareSql } = useSqlPipeline();
  const execution = useSelector((state: RootState) => state.execution);
  const applyNolock = useSelector((state: RootState) => state.preferences.applyNolock);
  const queryTimeoutMs = useSelector(
    (state: RootState) => state.preferences.queryTimeoutMs || DEFAULT_QUERY_TIMEOUT_MS,
  );
  const [pendingExecution, setPendingExecution] = useState<PendingExecution | null>(null);
  const lastHandledExternalIdRef = useRef<number | null>(null);

  const isRunning = execution.status === 'running';

  const executePrepared = useCallback(
    async (
      prepared: PrepareSqlResult,
      executionId: string,
      confirmed = false,
      targetConnectionId?: string,
    ) => {
      const effectiveConnectionId =
        targetConnectionId !== undefined ? targetConnectionId : connectionId;
      dispatch(
        startExecution({
          executableSql: prepared.executableSql,
          executionId,
          nolockApplied: prepared.nolockApplied,
          warnings: prepared.warnings,
        }),
      );

      try {
        const response = await executeQueryCommand(
          prepared.executableSql,
          {
            ...(confirmed ? { confirmed: true } : {}),
            ...(effectiveConnectionId ? { connectionId: effectiveConnectionId } : {}),
            executionId,
            timeoutMs: queryTimeoutMs,
          },
          invoker,
        );
        dispatch(
          completeExecution({
            ...response,
            executionId: response.executionId || executionId,
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        dispatch(failExecution({ error: message, executionId }));
      }
    },
    [connectionId, dispatch, invoker, queryTimeoutMs],
  );

  const handleRun = useCallback(
    async (sqlOverride?: string) => {
      const rawSql =
        sqlOverride !== undefined
          ? sqlOverride
          : selectedSql && selectedSql.trim().length > 0
            ? selectedSql
            : sql;
      const executionId = nextExecutionId();

      let prepared: PrepareSqlResult;
      try {
        prepared = prepareSql(rawSql, { applyNolock });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        dispatch(
          startExecution({
            executableSql: rawSql,
            executionId,
            nolockApplied: false,
            warnings: [],
          }),
        );
        dispatch(failExecution({ error: message, executionId }));
        return;
      }

      const assessment = classifyRisk(prepared.executableSql);
      if (assessment.requiresConfirmation) {
        setPendingExecution({
          assessment,
          ...(connectionId ? { connectionId } : {}),
          environment,
          executionId,
          prepared,
        });
        return;
      }

      await executePrepared(prepared, executionId, false, connectionId);
    },
    [
      applyNolock,
      connectionId,
      dispatch,
      environment,
      executePrepared,
      prepareSql,
      selectedSql,
      sql,
    ],
  );

  useEffect(() => {
    if (!externalRunRequest) return;
    if (lastHandledExternalIdRef.current === externalRunRequest.id) return;
    lastHandledExternalIdRef.current = externalRunRequest.id;
    onExternalRunHandled?.();
    if (!isRunning && !pendingExecution) {
      void handleRun(externalRunRequest.sql);
    }
  }, [externalRunRequest, handleRun, isRunning, onExternalRunHandled, pendingExecution]);

  const handleConfirmPending = useCallback(() => {
    if (!pendingExecution) return;
    const target = pendingExecution;
    setPendingExecution(null);
    void executePrepared(target.prepared, target.executionId, true, target.connectionId);
  }, [executePrepared, pendingExecution]);

  const handleCancelPending = useCallback(() => {
    setPendingExecution(null);
  }, []);

  const handleCancel = useCallback(() => {
    const targetId = execution.activeExecutionId;
    dispatch(cancelExecution());
    void cancelQueryCommand(targetId, invoker).catch(() => undefined);
  }, [dispatch, execution.activeExecutionId, invoker]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key === 'Enter' &&
        !isRunning &&
        !pendingExecution
      ) {
        const target = event.target as HTMLElement | null;
        if (
          target?.closest?.('[role="dialog"], [role="alertdialog"], [data-testid="chat-panel"]')
        ) {
          return;
        }
        event.preventDefault();
        void handleRun();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleRun, isRunning, pendingExecution]);

  const productionWritePhrase =
    pendingExecution &&
    pendingExecution.environment === 'production' &&
    pendingExecution.assessment.commandKind !== 'read'
      ? 'CONFIRMAR EM PRODUÇÃO'
      : undefined;

  return (
    <>
      {isRunning ? (
        <button
          type="button"
          className="run-button run-button-cancel"
          aria-label="Cancelar consulta"
          onClick={handleCancel}
        >
          Cancelar
        </button>
      ) : (
        <button
          type="button"
          className="run-button"
          aria-label={selectedSql?.trim() ? 'Executar seleção' : 'Executar consulta'}
          onClick={() => void handleRun()}
        >
          {selectedSql?.trim() ? 'Executar seleção' : 'Executar'}
        </button>
      )}

      {pendingExecution && (
        <ConfirmDialog
          assessment={pendingExecution.assessment}
          isOpen
          onCancel={handleCancelPending}
          onConfirm={handleConfirmPending}
          {...(productionWritePhrase ? { requiredTextOverride: productionWritePhrase } : {})}
          sql={pendingExecution.prepared.executableSql}
        />
      )}
    </>
  );
}

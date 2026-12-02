import { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import { getExecutionPlanCommand } from '../services/executionPlan';
import {
  buildExportFilename,
  exportLogsToCsv,
  exportToCsv,
  exportToJson,
  saveExportFile,
} from '../services/export';
import {
  clearExecutionMessages,
  failPlanLoad,
  setExecutionPlan,
  startPlanLoad,
} from '../store/executionSlice';

import { ExecutionPlan } from './ExecutionPlan';
import { MessagesList } from './MessagesList';
import { ResultGrid } from './ResultGrid';

import type { ExecutionInvoker } from '../services/execution';
import type { AppDispatch, RootState } from '../store/store';

export type ResultsPanelTab = 'messages' | 'plan' | 'results';

export interface ResultsPanelProps {
  connectionId?: string;
  invoke?: ExecutionInvoker;
  sql?: string;
  tabTitle?: string;
}

export function ResultsPanel({ connectionId, invoke, sql, tabTitle = 'query' }: ResultsPanelProps) {
  const dispatch = useDispatch<AppDispatch>();
  const execution = useSelector((state: RootState) => state.execution);
  const [activeTab, setActiveTab] = useState<ResultsPanelTab>('messages');
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (execution.status === 'success' && execution.result && execution.result.columns.length > 0) {
      setActiveTab('results');
    } else if (
      execution.status === 'error' ||
      execution.status === 'cancelled' ||
      execution.status === 'running'
    ) {
      setActiveTab('messages');
    }
  }, [execution.result, execution.status]);

  const rowCount = execution.result?.rows.length ?? 0;
  const hasResults = Boolean(execution.result && execution.result.columns.length > 0);

  const handleLoadPlan = async () => {
    const targetSql = (sql ?? execution.lastExecutableSql ?? '').trim();
    if (!targetSql) {
      dispatch(failPlanLoad('Informe uma consulta SQL para analisar o plano de execução.'));
      return;
    }

    dispatch(startPlanLoad());
    try {
      const plan = await getExecutionPlanCommand(targetSql, connectionId, invoke);
      dispatch(setExecutionPlan(plan));
    } catch (err) {
      dispatch(failPlanLoad(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleExportResults = async (format: 'csv' | 'json') => {
    if (!execution.result || execution.result.columns.length === 0) return;

    const filename = buildExportFilename(tabTitle, format);
    const content =
      format === 'csv'
        ? exportToCsv(execution.result.columns, execution.result.rows)
        : exportToJson(execution.result.columns, execution.result.rows);

    try {
      const savedPath = await saveExportFile(filename, content, invoke);
      setExportFeedback(`Exportado: ${savedPath}`);
    } catch (err) {
      setExportFeedback(`Erro ao exportar: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportLogs = async () => {
    if (execution.messages.length === 0) return;

    const filename = buildExportFilename(`${tabTitle}_logs`, 'csv');
    const content = exportLogsToCsv(execution.messages);

    try {
      const savedPath = await saveExportFile(filename, content, invoke);
      setExportFeedback(`Logs exportados: ${savedPath}`);
    } catch (err) {
      setExportFeedback(
        `Erro ao exportar logs: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  return (
    <section
      className="execution-output"
      aria-label="Resultados e mensagens da execução"
      data-testid="execution-output"
    >
      <div className="execution-tabs" role="tablist" aria-label="Abas de saída">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'results'}
          className={activeTab === 'results' ? 'execution-tab-active' : ''}
          onClick={() => setActiveTab('results')}
        >
          Resultados {rowCount > 0 ? `(${rowCount})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'messages'}
          className={activeTab === 'messages' ? 'execution-tab-active' : ''}
          onClick={() => setActiveTab('messages')}
        >
          Mensagens {execution.messages.length > 0 ? `(${execution.messages.length})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'plan'}
          className={activeTab === 'plan' ? 'execution-tab-active' : ''}
          onClick={() => setActiveTab('plan')}
        >
          Plano de Execução {execution.plan ? `(${execution.plan.operators.length})` : ''}
        </button>

        <div className="execution-tabs-meta">
          {execution.result?.truncated && (
            <span
              className="execution-badge execution-badge-warning"
              data-testid="truncated-result-warning"
              role="status"
            >
              Resultado truncado ({rowCount} linhas exibidas)
            </span>
          )}
          {execution.nolockApplied && (
            <span className="execution-badge" data-testid="nolock-badge">
              NOLOCK aplicado
            </span>
          )}
          {execution.durationMs !== null && (
            <span className="execution-duration">{execution.durationMs}ms</span>
          )}
          {exportFeedback && (
            <span className="execution-export-status" data-testid="export-feedback">
              {exportFeedback}
            </span>
          )}
          {hasResults && (
            <>
              <button
                type="button"
                className="execution-export-btn"
                aria-label="Exportar CSV"
                onClick={() => {
                  void handleExportResults('csv');
                }}
              >
                CSV
              </button>
              <button
                type="button"
                className="execution-export-btn"
                aria-label="Exportar JSON"
                onClick={() => {
                  void handleExportResults('json');
                }}
              >
                JSON
              </button>
            </>
          )}
          {execution.messages.length > 0 && (
            <>
              <button
                type="button"
                className="execution-export-btn"
                aria-label="Exportar logs"
                onClick={() => {
                  void handleExportLogs();
                }}
              >
                Logs CSV
              </button>
              <button
                type="button"
                className="execution-clear-btn"
                onClick={() => dispatch(clearExecutionMessages())}
              >
                Limpar log
              </button>
            </>
          )}
        </div>
      </div>

      <div className="execution-body">
        {activeTab === 'messages' ? (
          <MessagesList
            durationMs={execution.durationMs}
            messages={execution.messages}
            rowCount={rowCount}
            rowsAffected={execution.result?.rowsAffected ?? null}
          />
        ) : activeTab === 'plan' ? (
          <ExecutionPlan
            error={execution.planError}
            loading={execution.planLoading}
            onLoadPlan={() => {
              void handleLoadPlan();
            }}
            plan={execution.plan}
          />
        ) : hasResults && execution.result ? (
          <ResultGrid
            key={execution.result.executionId}
            columns={execution.result.columns}
            rows={execution.result.rows}
          />
        ) : (
          <p className="execution-placeholder">
            {execution.error
              ? `Erro: ${execution.error}`
              : 'Nenhum conjunto de resultados disponível.'}
          </p>
        )}
      </div>
    </section>
  );
}

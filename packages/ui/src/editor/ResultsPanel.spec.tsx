import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UTF8_BOM } from '../services/export';
import {
  completeExecution,
  executionReducer,
  setExecutionPlan,
  startExecution,
} from '../store/executionSlice';
import { explorerReducer } from '../store/explorerSlice';
import { preferencesReducer } from '../store/preferencesSlice';
import { tabsReducer } from '../store/tabsSlice';

import { ResultsPanel } from './ResultsPanel';

import type { ExecutionPlanDto } from '../services/executionPlan';

function createStore() {
  return configureStore({
    reducer: {
      execution: executionReducer,
      explorer: explorerReducer,
      preferences: preferencesReducer,
      tabs: tabsReducer,
    },
  });
}

const SAMPLE_PLAN: ExecutionPlanDto = {
  indexSuggestions: ['Criar índice em [dbo].[Clientes] ([Nome])'],
  operators: [
    {
      costPercent: 65,
      description: 'Table Scan em [dbo].[Clientes]',
      estimateRows: 5000,
      isExpensive: true,
      logicalOp: 'Table Scan',
      nodeId: 0,
      physicalOp: 'Table Scan',
      selfCost: 0.65,
      subtreeCost: 0.65,
    },
  ],
  rawXml: '<ShowPlanXML />',
  totalCost: 0.65,
};

describe('ResultsPanel', () => {
  afterEach(() => {
    cleanup();
  });

  it('mantém o estado de resultados, mensagens e plano ao alternar entre as abas', () => {
    const store = createStore();
    store.dispatch(
      startExecution({
        executableSql: 'select * from dbo.Clientes with (nolock)',
        executionId: 'exec-tabs-1',
        nolockApplied: true,
        warnings: [],
      }),
    );
    store.dispatch(
      completeExecution({
        columns: ['Id', 'Nome'],
        durationMs: 27,
        executionId: 'exec-tabs-1',
        rows: [
          [
            { type: 'Int', value: 1 },
            { type: 'Text', value: 'Alice' },
          ],
        ],
        rowsAffected: 1,
      }),
    );
    store.dispatch(setExecutionPlan(SAMPLE_PLAN));

    render(
      <Provider store={store}>
        <ResultsPanel sql="select * from dbo.Clientes" tabTitle="Clientes" />
      </Provider>,
    );

    // Começa em Resultados após sucesso
    expect(screen.getByTestId('result-grid')).not.toBeNull();
    expect(screen.getByText('Alice')).not.toBeNull();

    // Troca para Mensagens: mostra timestamp, duração e contagem + severidades
    fireEvent.click(screen.getByRole('tab', { name: /Mensagens/i }));
    expect(screen.getByTestId('messages-summary').textContent).toContain('Duração: 27ms');
    expect(screen.getByTestId('messages-summary').textContent).toContain('Linhas: 1');
    expect(screen.getByTestId('messages-summary').textContent).toContain('Afetadas: 1');
    expect(screen.getAllByText(/\[\d{2}:\d{2}:\d{2}\]/).length).toBeGreaterThanOrEqual(2);

    // Troca para Plano de Execução: mantém plano carregado
    fireEvent.click(screen.getByRole('tab', { name: /Plano de Execução/i }));
    expect(screen.getByTestId('execution-plan')).not.toBeNull();
    expect(screen.getByText('65.0%')).not.toBeNull();

    // Volta para Resultados: estado preservado
    fireEvent.click(screen.getByRole('tab', { name: /Resultados/i }));
    expect(screen.getByTestId('result-grid')).not.toBeNull();
    expect(screen.getByText('Alice')).not.toBeNull();
  });

  it('exporta CSV com BOM UTF-8, JSON preservando tipos e logs em CSV via comando save_file', async () => {
    const store = createStore();
    store.dispatch(
      startExecution({
        executableSql: 'select 7 as Id, 1 as Ativo',
        executionId: 'exec-exp-1',
        nolockApplied: false,
        warnings: [],
      }),
    );
    store.dispatch(
      completeExecution({
        columns: ['Id', 'Ativo'],
        durationMs: 9,
        executionId: 'exec-exp-1',
        rows: [
          [
            { type: 'Int', value: 7 },
            { type: 'Boolean', value: true },
          ],
        ],
        rowsAffected: 1,
      }),
    );

    const savedCalls: Array<{ content: string; path: string }> = [];
    const invoke = vi.fn(async (command: string, payload?: unknown) => {
      if (command === 'save_file') {
        const args = payload as { content: string; path: string };
        savedCalls.push(args);
        return `C:/exports/${args.path}`;
      }
      if (command === 'get_execution_plan') {
        return SAMPLE_PLAN;
      }
      return null;
    });

    render(
      <Provider store={store}>
        <ResultsPanel
          connectionId="conn-1"
          invoke={invoke as never}
          sql="select 7 as Id, 1 as Ativo"
          tabTitle="Relatório Vendas"
        />
      </Provider>,
    );

    // Exportar CSV
    fireEvent.click(screen.getByRole('button', { name: 'Exportar CSV' }));
    await waitFor(() => {
      expect(savedCalls).toHaveLength(1);
    });
    expect(savedCalls[0]?.path).toMatch(/^relatorio_vendas_\d{8}-\d{6}\.csv$/);
    expect(savedCalls[0]?.content.startsWith(UTF8_BOM)).toBe(true);
    expect(savedCalls[0]?.content).toContain('Id,Ativo\r\n7,true\r\n');

    // Exportar JSON
    fireEvent.click(screen.getByRole('button', { name: 'Exportar JSON' }));
    await waitFor(() => {
      expect(savedCalls).toHaveLength(2);
    });
    expect(savedCalls[1]?.path).toMatch(/^relatorio_vendas_\d{8}-\d{6}\.json$/);
    expect(JSON.parse(savedCalls[1]!.content)).toEqual([{ Ativo: true, Id: 7 }]);

    // Exportar Logs CSV
    fireEvent.click(screen.getByRole('button', { name: 'Exportar logs' }));
    await waitFor(() => {
      expect(savedCalls).toHaveLength(3);
    });
    expect(savedCalls[2]?.path).toMatch(/^relatorio_vendas_logs_\d{8}-\d{6}\.csv$/);
    expect(savedCalls[2]?.content.startsWith(UTF8_BOM)).toBe(true);
    expect(savedCalls[2]?.content).toContain('timestamp,level,text');

    // Carregar Plano de Execução pelo botão
    fireEvent.click(screen.getByRole('tab', { name: /Plano de Execução/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Analisar plano' }));
    await waitFor(() => {
      expect(screen.getByText('65.0%')).not.toBeNull();
    });
  });

  it('exibe aviso visual quando o resultado é truncado pelo limite de linhas do backend', () => {
    const store = createStore();
    store.dispatch(
      startExecution({
        executableSql: 'select * from dbo.TabelaEnorme with (nolock)',
        executionId: 'exec-trunc-1',
        nolockApplied: true,
        warnings: [],
      }),
    );
    store.dispatch(
      completeExecution({
        columns: ['Id'],
        durationMs: 42,
        executionId: 'exec-trunc-1',
        maxRows: 10_000,
        rows: [[{ type: 'Int', value: 1 }]],
        rowsAffected: 1,
        truncated: true,
      }),
    );

    render(
      <Provider store={store}>
        <ResultsPanel sql="select * from dbo.TabelaEnorme with (nolock)" tabTitle="Enorme" />
      </Provider>,
    );

    expect(screen.getByTestId('truncated-result-warning').textContent).toContain('truncado');
    expect(
      store
        .getState()
        .execution.messages.some((msg) => msg.level === 'warning' && msg.text.includes('10000')),
    ).toBe(true);
  });
});

import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { executionReducer } from '../store/executionSlice';
import { explorerReducer } from '../store/explorerSlice';
import { preferencesReducer } from '../store/preferencesSlice';
import { tabsReducer } from '../store/tabsSlice';

import { RunButton } from './RunButton';

import type { ExecuteQueryResponse, ExecutionInvoker } from '../services/execution';

function createTestStore() {
  return configureStore({
    reducer: {
      execution: executionReducer,
      explorer: explorerReducer,
      preferences: preferencesReducer,
      tabs: tabsReducer,
    },
  });
}

describe('RunButton', () => {
  afterEach(() => {
    cleanup();
  });

  it('chama prepareSql (com nolock) e envia execute_query ao Tauri ao clicar em Executar', async () => {
    const store = createTestStore();
    const invoker = vi.fn(async (_command: string, payload?: unknown) => {
      const { options } = payload as { options: { executionId: string } };
      const response: ExecuteQueryResponse = {
        columns: ['Nome'],
        durationMs: 18,
        executionId: options.executionId,
        rows: [[{ type: 'Text', value: 'Alice' }]],
        rowsAffected: 1,
      };
      return response;
    }) as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton
          connectionId="conn-dev"
          invoker={invoker}
          sql="SELECT Nome FROM dbo.Clientes WHERE Ativo = 1"
        />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    await waitFor(() => {
      expect(store.getState().execution.status).toBe('success');
    });

    expect(invoker).toHaveBeenCalledWith('execute_query', {
      options: expect.objectContaining({
        connectionId: 'conn-dev',
        timeoutMs: 30_000,
      }),
      sql: 'SELECT Nome FROM dbo.Clientes with (nolock) WHERE Ativo = 1',
    });
    expect(store.getState().execution.nolockApplied).toBe(true);
    expect(store.getState().execution.durationMs).toBe(18);
  });

  it('envia apenas a seleção parcial quando há trecho selecionado no editor', async () => {
    const store = createTestStore();
    const invoker = vi.fn(async (_command: string, payload?: unknown) => {
      const { options } = payload as { options: { executionId: string } };
      return {
        columns: ['Id'],
        durationMs: 7,
        executionId: options.executionId,
        rows: [],
        rowsAffected: 0,
      };
    }) as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton
          invoker={invoker}
          selectedSql="select Id from dbo.Pedidos"
          sql="select * from dbo.Clientes;\nselect Id from dbo.Pedidos;"
        />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar seleção' }));

    await waitFor(() => {
      expect(store.getState().execution.status).toBe('success');
    });

    expect(invoker).toHaveBeenCalledWith('execute_query', {
      options: expect.objectContaining({ timeoutMs: 30_000 }),
      sql: 'select Id from dbo.Pedidos with (nolock)',
    });
  });

  it('botão Cancelar aborta a execução em curso enviando cancel_query ao Tauri', async () => {
    const store = createTestStore();
    let capturedExecutionId = '';

    const invoker = vi.fn((command: string, payload?: unknown) => {
      if (command === 'execute_query') {
        const { options } = payload as { options: { executionId: string } };
        capturedExecutionId = options.executionId;
        // Mantém pendente simulando query longa
        return new Promise<ExecuteQueryResponse>(() => undefined);
      }
      if (command === 'cancel_query') {
        return Promise.resolve(true);
      }
      return Promise.resolve(undefined);
    }) as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton invoker={invoker} sql="select * from dbo.TabelaGigante" />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    const cancelBtn = await screen.findByRole('button', { name: 'Cancelar consulta' });
    expect(store.getState().execution.status).toBe('running');

    fireEvent.click(cancelBtn);

    expect(store.getState().execution.status).toBe('cancelled');
    expect(invoker).toHaveBeenCalledWith('cancel_query', {
      executionId: capturedExecutionId,
    });
  });

  it('execução de update abre modal de confirmação e cancelar aborta sem enviar ao Tauri', () => {
    const store = createTestStore();
    const invoker = vi.fn() as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton
          connectionId="conn-dev"
          invoker={invoker}
          sql="update dbo.Clientes set Ativo = 0 where ClienteID = 10"
        />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog.getAttribute('data-severity')).toBe('medium');
    expect(invoker).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(invoker).not.toHaveBeenCalled();
    expect(store.getState().execution.status).toBe('idle');
  });

  it('update sem where exige digitar CONFIRMAR e confirmar envia execute_query ao Tauri', async () => {
    const store = createTestStore();
    const invoker = vi.fn(async (_command: string, payload?: unknown) => {
      const { options } = payload as { options: { executionId: string } };
      return {
        columns: [],
        durationMs: 11,
        executionId: options.executionId,
        rows: [],
        rowsAffected: 15,
      };
    }) as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton
          connectionId="conn-dev"
          invoker={invoker}
          sql="update dbo.Clientes set Ativo = 0"
        />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog.getAttribute('data-severity')).toBe('high');
    expect(invoker).not.toHaveBeenCalled();

    const input = screen.getByTestId('confirm-input');
    const confirmBtn = screen.getByRole('button', {
      name: 'Confirmar e executar',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'CONFIRMAR' } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(store.getState().execution.status).toBe('success');
    });

    expect(invoker).toHaveBeenCalledWith('execute_query', {
      options: expect.objectContaining({ connectionId: 'conn-dev' }),
      sql: 'update dbo.Clientes set Ativo = 0',
    });
  });

  it('comando DDL (drop table) exige digitar nome do objeto antes de enviar ao Tauri', async () => {
    const store = createTestStore();
    const invoker = vi.fn(async (_command: string, payload?: unknown) => {
      const { options } = payload as { options: { executionId: string } };
      return {
        columns: [],
        durationMs: 6,
        executionId: options.executionId,
        rows: [],
        rowsAffected: 0,
      };
    }) as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton invoker={invoker} sql="drop table dbo.Clientes" />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    const input = screen.getByTestId('confirm-input');
    const confirmBtn = screen.getByRole('button', {
      name: 'Confirmar e executar',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(invoker).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'dbo.Clientes' } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(store.getState().execution.status).toBe('success');
    });

    expect(invoker).toHaveBeenCalledWith('execute_query', {
      options: expect.objectContaining({ timeoutMs: 30_000 }),
      sql: 'drop table dbo.Clientes',
    });
  });

  it('execução de update em produção exige digitar CONFIRMAR EM PRODUÇÃO', async () => {
    const store = createTestStore();
    const invoker = vi.fn(async (_command: string, payload?: unknown) => {
      const { options } = payload as { options: { executionId: string } };
      return {
        columns: [],
        durationMs: 9,
        executionId: options.executionId,
        rows: [],
        rowsAffected: 1,
      };
    }) as unknown as ExecutionInvoker;

    render(
      <Provider store={store}>
        <RunButton
          connectionId="conn-prod"
          environment="production"
          invoker={invoker}
          sql="update dbo.Clientes set Ativo = 0 where ClienteID = 10"
        />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog.getAttribute('data-severity')).toBe('high');

    const input = screen.getByTestId('confirm-input');
    const confirmBtn = screen.getByRole('button', {
      name: 'Confirmar e executar',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // CONFIRMAR simples não libera em produção
    fireEvent.change(input, { target: { value: 'CONFIRMAR' } });
    expect(confirmBtn.disabled).toBe(true);

    // Frase completa de produção libera e executa
    fireEvent.change(input, { target: { value: 'CONFIRMAR EM PRODUÇÃO' } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(store.getState().execution.status).toBe('success');
    });

    expect(invoker).toHaveBeenCalledWith('execute_query', {
      options: expect.objectContaining({ confirmed: true, connectionId: 'conn-prod' }),
      sql: 'update dbo.Clientes set Ativo = 0 where ClienteID = 10',
    });
  });
});

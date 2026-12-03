import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ResultGrid } from './editor/ResultGrid';
import { TabBar } from './editor/TabBar';
import {
  completeExecution,
  executionReducer,
  MAX_EXECUTION_MESSAGES,
  startExecution,
} from './store/executionSlice';
import { explorerReducer } from './store/explorerSlice';
import { preferencesReducer } from './store/preferencesSlice';
import { savedQueriesReducer } from './store/savedQueriesSlice';
import { closeTab, newTab, setActiveTab, tabsReducer, updateTabSql } from './store/tabsSlice';

import type { SqlValueDto } from './services/execution';

function createStressStore() {
  return configureStore({
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        immutableCheck: false,
        serializableCheck: false,
      }),
    reducer: {
      execution: executionReducer,
      explorer: explorerReducer,
      preferences: preferencesReducer,
      savedQueries: savedQueriesReducer,
      tabs: tabsReducer,
    },
  });
}

describe('Testes de estresse e marcação de produção (Dias 60–62)', () => {
  afterEach(() => {
    cleanup();
  });

  it('CSS da topbar em produção utiliza explicitamente o token --cotton-candy', () => {
    const css = readFileSync(resolve(__dirname, './styles.css'), 'utf8');
    expect(css).toMatch(/\.topbar-production\s*\{[^}]*background:\s*var\(--cotton-candy\)/);
  });

  it('mantém 20 abas abertas simultaneamente, todas operacionais com SQL independente', () => {
    const store = createStressStore();

    for (let i = 2; i <= 20; i += 1) {
      store.dispatch(newTab({ sql: `select ${i} as aba;`, title: `Aba ${i}` }));
    }

    expect(store.getState().tabs.tabs).toHaveLength(20);
    const uniqueIds = new Set(store.getState().tabs.tabs.map((tab) => tab.id));
    expect(uniqueIds.size).toBe(20);

    // Atualiza SQL em cada uma das 20 abas e valida isolamento
    for (const [index, tab] of store.getState().tabs.tabs.entries()) {
      store.dispatch(setActiveTab(tab.id));
      store.dispatch(updateTabSql({ id: tab.id, sql: `select ${index + 100} as valor;` }));
    }

    const allTabs = store.getState().tabs.tabs;
    allTabs.forEach((tab, index) => {
      expect(tab.sql).toBe(`select ${index + 100} as valor;`);
      expect(tab.dirty).toBe(true);
    });

    // Renderiza TabBar com todas as 20 abas e garante que alternar e fechar funcionam
    const { rerender } = render(
      <TabBar
        activeTabId={store.getState().tabs.activeTabId}
        onAddTab={() => store.dispatch(newTab())}
        onCloseTab={(id) => store.dispatch(closeTab(id))}
        onSelectTab={(id) => store.dispatch(setActiveTab(id))}
        tabs={store.getState().tabs.tabs}
      />,
    );

    expect(screen.getAllByRole('tab')).toHaveLength(20);

    // Fecha uma aba do meio e abre nova: IDs continuam únicos sem colisão
    const tenthId = store.getState().tabs.tabs[9]!.id;
    store.dispatch(closeTab(tenthId));
    store.dispatch(newTab());
    expect(store.getState().tabs.tabs).toHaveLength(20);
    expect(new Set(store.getState().tabs.tabs.map((tab) => tab.id)).size).toBe(20);

    rerender(
      <TabBar
        activeTabId={store.getState().tabs.activeTabId}
        onAddTab={() => store.dispatch(newTab())}
        onCloseTab={(id) => store.dispatch(closeTab(id))}
        onSelectTab={(id) => store.dispatch(setActiveTab(id))}
        tabs={store.getState().tabs.tabs}
      />,
    );
    expect(screen.getAllByRole('tab')).toHaveLength(20);
  });

  it('renderiza e navega por 100k linhas no ResultGrid sem travar (windowing constante)', () => {
    const columns = ['Id', 'Nome', 'Valor', 'Ativo'];
    const totalRows = 100_000;
    const rows: SqlValueDto[][] = Array.from({ length: totalRows }, (_, i) => [
      { type: 'Int', value: i + 1 },
      { type: 'Text', value: `Registro ${i + 1}` },
      { type: 'Float', value: i * 0.5 },
      { type: 'Boolean', value: i % 2 === 0 },
    ]);

    const t0 = performance.now();
    render(<ResultGrid columns={columns} rows={rows} viewportHeight={320} />);
    const mountMs = performance.now() - t0;

    const viewport = screen.getByTestId('result-grid');
    expect(mountMs).toBeLessThan(1500);
    const initialRenderedRows = viewport.querySelectorAll('.result-grid-row').length;
    expect(initialRenderedRows).toBeGreaterThan(0);
    expect(initialRenderedRows).toBeLessThan(60);

    // Percorre o grid até o final em 20 saltos medindo fluidez
    const steps = 20;
    const scrollStart = performance.now();
    for (let step = 1; step <= steps; step += 1) {
      viewport.scrollTop = Math.floor((step / steps) * (totalRows * 28));
      fireEvent.scroll(viewport);
    }
    const avgFrameMs = (performance.now() - scrollStart) / steps;

    expect(avgFrameMs).toBeLessThan(50);
    const finalRenderedRows = viewport.querySelectorAll('.result-grid-row').length;
    expect(finalRenderedRows).toBeGreaterThan(0);
    expect(finalRenderedRows).toBeLessThan(60);
  });

  it('suporta 1.000 execuções seguidas sem vazar memória ou acumular mensagens sem limite', () => {
    const store = createStressStore();

    // Aquecimento para estabilizar heap
    for (let i = 0; i < 50; i += 1) {
      const id = `warmup-${i}`;
      store.dispatch(
        startExecution({
          executableSql: `select ${i};`,
          executionId: id,
          nolockApplied: false,
          warnings: [],
        }),
      );
      store.dispatch(
        completeExecution({
          columns: ['v'],
          durationMs: 2,
          executionId: id,
          rows: [[{ type: 'Int', value: i }]],
          rowsAffected: 1,
        }),
      );
    }

    const heapBefore = process.memoryUsage().heapUsed;

    for (let i = 1; i <= 1_000; i += 1) {
      const executionId = `stress-exec-${i}`;
      store.dispatch(
        startExecution({
          executableSql: `select ${i} as seq from dbo.Clientes with (nolock);`,
          executionId,
          nolockApplied: true,
          warnings: [],
        }),
      );
      store.dispatch(
        completeExecution({
          columns: ['seq'],
          durationMs: 3,
          executionId,
          rows: [[{ type: 'Int', value: i }]],
          rowsAffected: 1,
        }),
      );
    }

    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);

    const state = store.getState().execution;
    expect(state.status).toBe('success');
    expect(state.activeExecutionId).toBeNull();
    expect(state.result?.executionId).toBe('stress-exec-1000');
    // Limite circular evita vazamento ilimitado do log de mensagens
    expect(state.messages.length).toBeLessThanOrEqual(MAX_EXECUTION_MESSAGES);
    expect(heapDeltaMb).toBeLessThan(40);
  });
});

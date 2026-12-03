import { configureStore } from '@reduxjs/toolkit';
import { tokenize } from '@sequelei/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { ResultGrid } from './editor/ResultGrid';
import { chatReducer } from './store/chatSlice';
import { executionReducer } from './store/executionSlice';
import { explorerReducer } from './store/explorerSlice';
import { preferencesReducer } from './store/preferencesSlice';
import { savedQueriesReducer } from './store/savedQueriesSlice';
import { tabsReducer } from './store/tabsSlice';

import type { SqlValueDto } from './services/execution';

vi.mock('@monaco-editor/react', () => ({
  default: ({ onChange, value }: { onChange: (value: string) => void; value: string }) => (
    <textarea
      aria-label="Monaco SQL editor"
      onChange={(e) => onChange(e.target.value)}
      value={value}
    />
  ),
}));

function buildSqlLines(lineCount: number): string {
  const lines: string[] = [
    '-- Benchmark de syntax highlight T-SQL (1.000 linhas)',
    'with cte_vendas as (',
  ];
  for (let i = 0; i < lineCount - 4; i += 1) {
    lines.push(
      `    select c.Id as ClienteId_${i}, c.Nome, sum(p.Total) as Valor_${i} from dbo.Clientes c with (nolock) inner join dbo.Pedidos p with (nolock) on p.ClienteId = c.Id where p.Status = 'PAGO' and p.Valor > ${i + 10} group by c.Id, c.Nome`,
    );
  }
  lines.push(')');
  lines.push('select top 1000 * from cte_vendas order by ClienteId_0 desc;');
  return lines.join('\n');
}

describe('Benchmarks de Performance Final (Dia 93)', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('benchmark: startup da aplicação < 10s', () => {
    const start = performance.now();

    const store = configureStore({
      reducer: {
        chat: chatReducer,
        execution: executionReducer,
        explorer: explorerReducer,
        preferences: preferencesReducer,
        savedQueries: savedQueriesReducer,
        tabs: tabsReducer,
      },
    });

    render(
      <Provider store={store}>
        <App />
      </Provider>,
    );

    const elapsedMs = performance.now() - start;

    expect(screen.getByTestId('app-shell')).not.toBeNull();
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it('benchmark: syntax highlight (tokenização) de 1.000 linhas SQL < 200ms', () => {
    const sql1000 = buildSqlLines(1000);
    expect(sql1000.split('\n')).toHaveLength(1000);

    // Warm-up breve para JIT estabilizar
    tokenize('select top 10 * from dbo.Clientes with (nolock);');

    const start = performance.now();
    const tokens = tokenize(sql1000);
    const elapsedMs = performance.now() - start;

    expect(tokens.length).toBeGreaterThan(10_000);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('benchmark: grid virtualizado com 100.000 linhas mantém orçamento de 60fps (<= 16.67ms/frame no scroll)', () => {
    const rowCount = 100_000;
    const columns = ['Id', 'Cliente', 'Valor', 'Status'];
    const rows: SqlValueDto[][] = new Array(rowCount);
    for (let i = 0; i < rowCount; i += 1) {
      rows[i] = [
        { type: 'Int', value: i + 1 },
        { type: 'Text', value: `Cliente ${i + 1}` },
        { type: 'Decimal', value: `${(i % 997) * 1.5}` },
        i % 2 === 0 ? { type: 'Text', value: 'PAGO' } : { type: 'Null' },
      ];
    }

    const renderStart = performance.now();
    render(<ResultGrid columns={columns} rows={rows} viewportHeight={320} />);
    const initialRenderMs = performance.now() - renderStart;

    const viewport = screen.getByTestId('result-grid');
    const renderedRows = viewport.querySelectorAll('.result-grid-row');

    // Virtualização garante DOM constante (muito abaixo de 100k linhas)
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(60);
    expect(initialRenderMs).toBeLessThan(1000);

    // Simula 30 frames de scroll contínuo (~3 linhas/frame = 180 linhas/s a 60fps)
    // e salto até o final de 100k linhas, validando orçamento de 60fps (<= 16.67ms/frame)
    const steps = 30;
    const scrollStart = performance.now();
    for (let step = 1; step <= steps; step += 1) {
      Object.defineProperty(viewport, 'scrollTop', {
        configurable: true,
        value: step * 84,
      });
      fireEvent.scroll(viewport);
    }
    const avgFrameMs = (performance.now() - scrollStart) / steps;

    // Salto direto próximo ao fim das 100k linhas mantém DOM constante
    Object.defineProperty(viewport, 'scrollTop', {
      configurable: true,
      value: 2_790_000,
    });
    fireEvent.scroll(viewport);
    expect(viewport.querySelectorAll('.result-grid-row').length).toBeLessThan(60);

    // 60fps = 16.67ms por frame
    expect(avgFrameMs).toBeLessThan(16.67);
  });
});

import { configureStore } from '@reduxjs/toolkit';
import { classifyRisk } from '@sequelei/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { ConfirmDialog } from './components/ConfirmDialog';
import { ConnectionManagerDialog } from './components/ConnectionManagerDialog';
import { QueryVersionsDialog } from './components/QueryVersionsDialog';
import { SaveQueryDialog } from './components/SaveQueryDialog';
import { Settings } from './components/Settings';
import { chatReducer } from './store/chatSlice';
import { executionReducer } from './store/executionSlice';
import { explorerReducer } from './store/explorerSlice';
import { preferencesReducer } from './store/preferencesSlice';
import { savedQueriesReducer } from './store/savedQueriesSlice';
import { tabsReducer } from './store/tabsSlice';

vi.mock('@monaco-editor/react', () => ({
  default: ({ onChange, value }: { onChange: (value: string) => void; value: string }) => (
    <textarea
      aria-label="Monaco SQL editor"
      onChange={(e) => onChange(e.target.value)}
      value={value}
    />
  ),
}));

function createTestStore() {
  return configureStore({
    reducer: {
      chat: chatReducer,
      execution: executionReducer,
      explorer: explorerReducer,
      preferences: preferencesReducer,
      savedQueries: savedQueriesReducer,
      tabs: tabsReducer,
    },
  });
}

async function runAxeWcagAA(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: {
      // jsdom não implementa computed styles de canvas/contraste; contraste dos tokens
      // é validado matematicamente em src/styles/contrast.spec.ts (WCAG AA >= 4.5:1)
      'color-contrast': { enabled: false },
    },
    runOnly: {
      type: 'tag',
      values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
    },
  });

  return results.violations.map((v) => ({
    help: v.help,
    id: v.id,
    impact: v.impact,
    nodes: v.nodes.map((n) => n.html),
  }));
}

describe('Auditoria de Acessibilidade WCAG AA (axe-core + teclado — Dia 91–92)', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('tela principal <App> passa no axe-core WCAG 2.1 AA sem violações', async () => {
    const store = createTestStore();
    const { container } = render(
      <Provider store={store}>
        <App />
      </Provider>,
    );

    // Garante auditoria também com múltiplas abas abertas (exibindo controles de fechar aba)
    fireEvent.click(screen.getByRole('button', { name: 'Nova aba' }));

    const violations = await runAxeWcagAA(container);
    expect(violations).toEqual([]);
  });

  it('tela <Settings> passa no axe-core WCAG 2.1 AA sem violações', async () => {
    const store = createTestStore();
    const { container } = render(
      <Provider store={store}>
        <Settings isOpen onClose={() => undefined} />
      </Provider>,
    );

    const violations = await runAxeWcagAA(container);
    expect(violations).toEqual([]);
  });

  it('modais ConnectionManagerDialog, SaveQueryDialog, ConfirmDialog e QueryVersionsDialog passam no axe-core WCAG 2.1 AA', async () => {
    const c1 = render(
      <ConnectionManagerDialog
        activeConnectionId={null}
        connections={[]}
        error={null}
        isOpen
        loading={false}
        onClose={() => undefined}
        onCreateConnection={async () => {
          throw new Error('noop');
        }}
        onCreateDatabase={async () => undefined}
        onDeleteConnection={async () => undefined}
        onSelectConnection={() => undefined}
        onTestConnection={async () => ({ latencyMs: 10, message: 'OK', ok: true })}
      />,
    );
    expect(await runAxeWcagAA(c1.container)).toEqual([]);
    c1.unmount();

    const c2 = render(
      <SaveQueryDialog
        defaultName="Query 1"
        isOpen
        onClose={() => undefined}
        onSave={async () => undefined}
        sql="select 1;"
      />,
    );
    expect(await runAxeWcagAA(c2.container)).toEqual([]);
    c2.unmount();

    const c3 = render(
      <ConfirmDialog
        assessment={classifyRisk('delete from dbo.Clientes;')}
        isOpen
        onCancel={() => undefined}
        onConfirm={() => undefined}
        sql="delete from dbo.Clientes;"
      />,
    );
    expect(await runAxeWcagAA(c3.container)).toEqual([]);
    c3.unmount();

    const c4 = render(
      <QueryVersionsDialog
        isOpen
        onClose={() => undefined}
        onRestoreVersion={() => undefined}
        query={{
          createdAt: '2026-12-01T10:00:00Z',
          description: null,
          folder: 'Financeiro',
          id: 'q-a11y',
          name: 'Faturamento',
          sql: 'select 2;',
          updatedAt: '2026-12-01T11:00:00Z',
          versionCount: 2,
        }}
        versions={[
          {
            createdAt: '2026-12-01T11:00:00Z',
            id: 2,
            savedQueryId: 'q-a11y',
            sql: 'select 2;',
            versionNumber: 2,
          },
          {
            createdAt: '2026-12-01T10:00:00Z',
            id: 1,
            savedQueryId: 'q-a11y',
            sql: 'select 1;',
            versionNumber: 1,
          },
        ]}
      />,
    );
    expect(await runAxeWcagAA(c4.container)).toEqual([]);
  });

  it('fluxos principais operam 100% via teclado (Ctrl+S, Ctrl+,, Esc, setas em separadores e Enter no chat)', () => {
    const store = createTestStore();
    render(
      <Provider store={store}>
        <App />
      </Provider>,
    );

    // Ctrl+S abre SaveQueryDialog e Esc fecha
    fireEvent.keyDown(window, { ctrlKey: true, key: 's' });
    expect(screen.getByTestId('save-query-dialog')).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('save-query-dialog')).toBeNull();

    // Ctrl+, abre Settings e Esc fecha
    fireEvent.keyDown(window, { ctrlKey: true, key: ',' });
    expect(screen.getByTestId('settings-dialog')).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('settings-dialog')).toBeNull();

    // Separadores respondem a teclas de seta
    const explorerSep = screen.getByRole('separator', { name: 'Redimensionar painel explorador' });
    const initialVal = Number(explorerSep.getAttribute('aria-valuenow'));
    fireEvent.keyDown(explorerSep, { key: 'ArrowRight' });
    expect(Number(explorerSep.getAttribute('aria-valuenow'))).toBe(initialVal + 16);

    // Chat aceita Enter para enviar sem mouse
    const chatBox = screen.getByRole('textbox', { name: 'Mensagem para a IA' });
    fireEvent.change(chatBox, { target: { value: 'Explique esta query' } });
    fireEvent.keyDown(chatBox, { key: 'Enter' });
    expect(store.getState().chat.messages.length).toBeGreaterThanOrEqual(2);
  });
});

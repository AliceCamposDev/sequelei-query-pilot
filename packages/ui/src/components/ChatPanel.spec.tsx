import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { chatReducer } from '../store/chatSlice';
import { executionReducer } from '../store/executionSlice';
import { explorerReducer } from '../store/explorerSlice';
import { preferencesReducer } from '../store/preferencesSlice';
import { savedQueriesReducer } from '../store/savedQueriesSlice';
import { tabsReducer } from '../store/tabsSlice';

import { ChatPanel } from './ChatPanel';

import type { AgentStreamTransport } from '../services/agentChat';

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

describe('ChatPanel (Dia 73–74)', () => {
  afterEach(() => {
    cleanup();
  });

  it('envia mensagem, recebe resposta em streaming e extrai/renderiza blocos SQL com ação para o editor', async () => {
    const store = createTestStore();
    const onInsertSql = vi.fn();

    let finishStream!: () => void;
    const streamingTransport: AgentStreamTransport = async (_payload, onDelta) => {
      onDelta({
        delta: 'Aqui está a consulta otimizada:\n```sql\nselect Cidade, sum(Total) as Total\n',
        done: false,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
      });

      await new Promise<void>((resolve) => {
        finishStream = resolve;
      });

      onDelta({
        delta: 'from dbo.Pedidos with (nolock)\ngroup by Cidade;\n```',
        done: true,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
      });

      return {
        attempts: 1,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        text: 'Aqui está a consulta otimizada:\n```sql\nselect Cidade, sum(Total) as Total\nfrom dbo.Pedidos with (nolock)\ngroup by Cidade;\n```',
      };
    };

    render(
      <Provider store={store}>
        <ChatPanel onInsertSql={onInsertSql} transport={streamingTransport} />
      </Provider>,
    );

    const textarea = screen.getByRole('textbox', { name: 'Mensagem para a IA' });
    fireEvent.change(textarea, { target: { value: 'Faturamento por cidade' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    // Durante o streaming, mostra indicador e primeiro trecho
    expect(await screen.findByTestId('chat-streaming-indicator')).not.toBeNull();
    expect(store.getState().chat.streaming).toBe(true);

    // Conclui o stream
    finishStream();

    await waitFor(() => {
      expect(store.getState().chat.streaming).toBe(false);
    });

    // Bloco SQL foi extraído e renderizado com botão Abrir no editor
    const sqlBlock = screen.getByTestId('chat-sql-block');
    expect(sqlBlock.textContent).toContain('select Cidade, sum(Total) as Total');
    expect(sqlBlock.textContent).toContain('from dbo.Pedidos with (nolock)');

    fireEvent.click(screen.getByRole('button', { name: 'Abrir no editor' }));
    expect(onInsertSql).toHaveBeenCalledWith(
      'select Cidade, sum(Total) as Total\nfrom dbo.Pedidos with (nolock)\ngroup by Cidade;',
    );
  });

  it('reconecta automaticamente quando o stream cai no meio e sinaliza reconexão na UI', async () => {
    const store = createTestStore();
    let attempt = 0;

    const flakyTransport: AgentStreamTransport = async (_payload, onDelta) => {
      attempt += 1;
      if (attempt === 1) {
        onDelta({
          delta: 'parcial...',
          done: false,
          model: 'gemini-2.5-flash',
          provider: 'gemini',
        });
        throw new Error('Conexão encerrada abruptamente');
      }

      const full =
        'Consulta recuperada:\n```sql\nselect top 5 * from dbo.Clientes with (nolock);\n```';
      onDelta({ delta: full, done: true, model: 'gemini-2.5-flash', provider: 'gemini' });
      return {
        attempts: 1,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        text: full,
      };
    };

    render(
      <Provider store={store}>
        <ChatPanel retryDelayMs={5} transport={flakyTransport} />
      </Provider>,
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Top 5 clientes' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    await waitFor(() => {
      expect(store.getState().chat.streaming).toBe(false);
    });

    expect(attempt).toBe(2);
    expect(screen.getByTestId('chat-reconnected-badge')).not.toBeNull();
    expect(screen.getByTestId('chat-sql-block').textContent).toContain(
      'select top 5 * from dbo.Clientes with (nolock);',
    );
  });

  it('aplica limite maxLength, avisa quando mensagem é truncada e valida SQL gerado quanto a schema e risco', async () => {
    const store = createTestStore();

    const riskyTransport: AgentStreamTransport = async (_payload, onDelta) => {
      const reply = [
        'Sugestão gerada:',
        '```sql',
        'select c.ColunaFantasma from dbo.TabelaInexistente c with (nolock);',
        '```',
        '```sql',
        'delete from dbo.Clientes;',
        '```',
      ].join('\n');
      onDelta({ delta: reply, done: true, model: 'gemini-3.8-flash', provider: 'gemini' });
      return {
        attempts: 1,
        model: 'gemini-3.8-flash',
        provider: 'gemini',
        text: reply,
      };
    };

    render(
      <Provider store={store}>
        <ChatPanel
          maxInputChars={40}
          schema={{
            database: 'SequeleiDev',
            tables: [
              {
                columns: [{ isPrimaryKey: true, name: 'Id', type: 'int' }],
                name: 'Clientes',
                schema: 'dbo',
              },
            ],
          }}
          transport={riskyTransport}
        />
      </Provider>,
    );

    const textarea = screen.getByRole('textbox', {
      name: 'Mensagem para a IA',
    }) as HTMLTextAreaElement;
    expect(textarea.maxLength).toBe(40);

    // Exceder maxInputChars trunca e exibe aviso visível
    fireEvent.change(textarea, {
      target: { value: 'Mensagem muito longa que ultrapassa quarenta caracteres facilmente' },
    });
    expect(textarea.value.length).toBe(40);
    expect(screen.getByTestId('chat-truncation-warning').textContent).toContain('truncada');

    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    await waitFor(() => {
      expect(store.getState().chat.streaming).toBe(false);
    });

    const blocks = screen.getAllByTestId('chat-sql-block');
    expect(blocks).toHaveLength(2);
    // Bloco 1: tabela inexistente detectada pelo validador
    expect(blocks[0]?.textContent).toContain('Tabela inexistente no schema: dbo.TabelaInexistente');
    // Bloco 2: DELETE sem WHERE destacado como risco alto
    expect(blocks[1]?.getAttribute('data-risk-level')).toBe('high');
    expect(blocks[1]?.textContent).toContain('Risco alto · WRITE');
  });
});

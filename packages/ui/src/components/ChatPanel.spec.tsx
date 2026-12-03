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

import type { AgentMessagePayload, AgentStreamTransport } from '../services/agentChat';
import type { SchemaContext } from '@sequelei/core';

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

const SAMPLE_SCHEMA: SchemaContext = {
  database: 'SequeleiERP',
  tables: [
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'Nome', type: 'nvarchar(120)' },
        { name: 'Cidade', type: 'nvarchar(80)' },
      ],
      name: 'Clientes',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'ClienteId', type: 'int' },
        { name: 'Total', type: 'decimal(18,2)' },
      ],
      name: 'Pedidos',
      schema: 'dbo',
    },
  ],
};

describe('ChatPanel (Dias 73–83)', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('envia mensagem, recebe resposta em streaming e renderiza SqlBlock com Copiar / Aplicar / Executar', async () => {
    const store = createTestStore();
    const onApplySql = vi.fn();
    const onExecuteSql = vi.fn();

    let finishStream!: () => void;
    const streamingTransport: AgentStreamTransport = async (_payload, onDelta) => {
      onDelta({
        delta: 'Aqui está a consulta otimizada:\n```sql\nselect Cidade, sum(Total) as Total\n',
        done: false,
        model: 'gemini-3.8-flash',
        provider: 'gemini',
      });

      await new Promise<void>((resolve) => {
        finishStream = resolve;
      });

      onDelta({
        delta: 'from dbo.Pedidos with (nolock)\ngroup by Cidade;\n```',
        done: true,
        model: 'gemini-3.8-flash',
        provider: 'gemini',
      });

      return {
        attempts: 1,
        model: 'gemini-3.8-flash',
        provider: 'gemini',
        text: 'Aqui está a consulta otimizada:\n```sql\nselect Cidade, sum(Total) as Total\nfrom dbo.Pedidos with (nolock)\ngroup by Cidade;\n```',
      };
    };

    render(
      <Provider store={store}>
        <ChatPanel
          onApplySql={onApplySql}
          onExecuteSql={onExecuteSql}
          persistHistory={false}
          transport={streamingTransport}
        />
      </Provider>,
    );

    const textarea = screen.getByRole('textbox', { name: 'Mensagem para a IA' });
    fireEvent.change(textarea, { target: { value: 'Faturamento por cidade' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    expect(await screen.findByTestId('chat-streaming-indicator')).not.toBeNull();
    expect(store.getState().chat.streaming).toBe(true);

    finishStream();

    await waitFor(() => {
      expect(store.getState().chat.streaming).toBe(false);
    });

    const expectedSql =
      'select Cidade, sum(Total) as Total\nfrom dbo.Pedidos with (nolock)\ngroup by Cidade;';
    const sqlBlock = screen.getByTestId('chat-sql-block');
    expect(sqlBlock.textContent).toContain('select Cidade, sum(Total) as Total');

    fireEvent.click(screen.getByRole('button', { name: 'Aplicar' }));
    expect(onApplySql).toHaveBeenCalledWith(expectedSql);

    fireEvent.click(screen.getByRole('button', { name: 'Executar' }));
    expect(onExecuteSql).toHaveBeenCalledWith(expectedSql);
  });

  it('envia schema atual, enriquece contexto com tabela selecionada e exibe context chips (Dia 75)', async () => {
    const store = createTestStore();
    const capturedPayloads: AgentMessagePayload[] = [];

    const capturingTransport: AgentStreamTransport = async (payload, onDelta) => {
      capturedPayloads.push(payload);
      const reply = '```sql\nselect top 10 Id, Total from dbo.Pedidos with (nolock);\n```';
      onDelta({ delta: reply, done: true, model: 'gemini-3.8-flash', provider: 'gemini' });
      return { attempts: 1, model: 'gemini-3.8-flash', provider: 'gemini', text: reply };
    };

    render(
      <Provider store={store}>
        <ChatPanel
          activeSql="select top 10 * from dbo.Pedidos;"
          persistHistory={false}
          schema={SAMPLE_SCHEMA}
          selectedTable="dbo.Pedidos"
          transport={capturingTransport}
        />
      </Provider>,
    );

    const chips = screen.getByTestId('chat-context-chips');
    expect(chips.textContent).toContain('Banco: SequeleiERP');
    expect(chips.textContent).toContain('Tabela: dbo.Pedidos');
    expect(chips.textContent).toContain('2 tabelas no schema');
    expect(chips.textContent).toContain('SQL ativo');

    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Top 10 pedidos' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    await waitFor(() => {
      expect(capturedPayloads).toHaveLength(1);
    });

    const sentContent = capturedPayloads[0]?.messages[0]?.content ?? '';
    expect(sentContent).toContain('Schema do banco SequeleiERP:');
    expect(sentContent).toContain('Tabela selecionada no explorador: dbo.Pedidos');
    expect(sentContent).toContain('dbo.Pedidos [SELECIONADA]');
    expect(sentContent).toContain('dbo.Clientes');
  });

  it('persiste histórico e feedback 👍/👎 entre reloads e exige confirmação em Limpar conversa (Dia 78–79)', async () => {
    const simpleTransport: AgentStreamTransport = async (_payload, onDelta) => {
      const reply = '```sql\nselect top 5 Id, Nome from dbo.Clientes with (nolock);\n```';
      onDelta({ delta: reply, done: true, model: 'gemini-3.8-flash', provider: 'gemini' });
      return { attempts: 1, model: 'gemini-3.8-flash', provider: 'gemini', text: reply };
    };

    const store1 = createTestStore();
    const firstRender = render(
      <Provider store={store1}>
        <ChatPanel schema={SAMPLE_SCHEMA} transport={simpleTransport} />
      </Provider>,
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Top 5 clientes' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    await waitFor(() => {
      expect(store1.getState().chat.streaming).toBe(false);
    });

    const thumbsUp = screen.getByRole('button', { name: 'Gostei da resposta' });
    fireEvent.click(thumbsUp);
    expect(thumbsUp.getAttribute('aria-pressed')).toBe('true');

    // Simula reload da aplicação (novo store Redux, unmount + remount)
    firstRender.unmount();

    const store2 = createTestStore();
    render(
      <Provider store={store2}>
        <ChatPanel schema={SAMPLE_SCHEMA} transport={simpleTransport} />
      </Provider>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId('chat-message-assistant')).toHaveLength(1);
    });

    expect(
      screen.getByRole('button', { name: 'Gostei da resposta' }).getAttribute('aria-pressed'),
    ).toBe('true');

    // Limpar conversa exige confirmação explícita
    fireEvent.click(screen.getByRole('button', { name: 'Limpar conversa' }));
    expect(screen.getByTestId('chat-clear-confirm')).not.toBeNull();
    expect(store2.getState().chat.messages).toHaveLength(2);

    // Cancelar mantém o histórico
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(store2.getState().chat.messages).toHaveLength(2);

    // Confirmar limpeza remove mensagens do estado e do storage
    fireEvent.click(screen.getByRole('button', { name: 'Limpar conversa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar limpeza' }));
    expect(store2.getState().chat.messages).toHaveLength(0);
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
          model: 'gemini-3.8-flash',
          provider: 'gemini',
        });
        throw new Error('Conexão encerrada abruptamente');
      }

      const full =
        'Consulta recuperada:\n```sql\nselect top 5 * from dbo.Clientes with (nolock);\n```';
      onDelta({ delta: full, done: true, model: 'gemini-3.8-flash', provider: 'gemini' });
      return { attempts: 1, model: 'gemini-3.8-flash', provider: 'gemini', text: full };
    };

    render(
      <Provider store={store}>
        <ChatPanel persistHistory={false} retryDelayMs={5} transport={flakyTransport} />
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
      return { attempts: 1, model: 'gemini-3.8-flash', provider: 'gemini', text: reply };
    };

    render(
      <Provider store={store}>
        <ChatPanel
          maxInputChars={40}
          persistHistory={false}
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
    expect(blocks[0]?.textContent).toContain('Tabela inexistente no schema: dbo.TabelaInexistente');
    expect(blocks[1]?.getAttribute('data-risk-level')).toBe('high');
    expect(blocks[1]?.textContent).toContain('Risco alto · WRITE');
  });

  it('trata LLM fora do ar, rate limit e resposta malformada com avisos amigáveis no estado chat.error (Dia 83)', async () => {
    // 1. LLM fora do ar
    const offlineStore = createTestStore();
    const offlineTransport: AgentStreamTransport = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:4318');
    };
    const r1 = render(
      <Provider store={offlineStore}>
        <ChatPanel persistHistory={false} retryDelayMs={0} transport={offlineTransport} />
      </Provider>,
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Listar clientes' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    const offlineBanner = await screen.findByTestId('chat-error-banner');
    expect(offlineBanner.getAttribute('data-error-kind')).toBe('offline');
    expect(offlineBanner.textContent).toMatch(/fora do ar|inacessível/i);
    expect(offlineStore.getState().chat.errorKind).toBe('offline');
    r1.unmount();

    // 2. Rate limit (HTTP 429)
    const rateLimitStore = createTestStore();
    const rateLimitTransport: AgentStreamTransport = async () => {
      throw new Error('agent-proxy retornou status HTTP 429: Orçamento diário excedido');
    };
    const r2 = render(
      <Provider store={rateLimitStore}>
        <ChatPanel persistHistory={false} retryDelayMs={0} transport={rateLimitTransport} />
      </Provider>,
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Listar pedidos' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    const rateBanner = await screen.findByTestId('chat-error-banner');
    expect(rateBanner.getAttribute('data-error-kind')).toBe('rate_limit');
    expect(rateBanner.textContent).toMatch(/limite de requisições|rate limit/i);
    r2.unmount();

    // 3. Resposta malformada → fallback seguro
    const malformedStore = createTestStore();
    const malformedTransport: AgentStreamTransport = async () => ({
      attempts: 1,
      model: 'gemini-3.8-flash',
      provider: 'gemini',
      text: '{"candidates": [{"truncated":',
    });
    render(
      <Provider store={malformedStore}>
        <ChatPanel persistHistory={false} retryDelayMs={0} transport={malformedTransport} />
      </Provider>,
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Explique esta query' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    const malformedBanner = await screen.findByTestId('chat-error-banner');
    expect(malformedBanner.getAttribute('data-error-kind')).toBe('malformed');
    expect(screen.getByTestId('chat-message-assistant').textContent).toMatch(
      /Não foi possível interpretar a resposta/i,
    );
  });

  it('executa capacidades avançadas (Dia 80) no fallback determinístico local', async () => {
    const store = createTestStore();
    render(
      <Provider store={store}>
        <ChatPanel
          activeSql="SELECT * FROM dbo.Pedidos WHERE YEAR(CriadoEm) = 2026"
          persistHistory={false}
          schema={SAMPLE_SCHEMA}
        />
      </Provider>,
    );

    // 1. Detecte anti-patterns
    fireEvent.click(screen.getByRole('button', { name: 'Detecte anti-patterns' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));
    await waitFor(() => {
      expect(store.getState().chat.streaming).toBe(false);
    });
    expect(screen.getByTestId('chat-message-assistant').textContent).toContain('SELECT_STAR');
    expect(screen.getByTestId('chat-message-assistant').textContent).toContain('FUNCTION_IN_WHERE');

    // 2. Corrija esta query
    fireEvent.click(screen.getByRole('button', { name: 'Corrija esta query' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));
    await waitFor(() => {
      expect(store.getState().chat.messages).toHaveLength(4);
      expect(store.getState().chat.streaming).toBe(false);
    });
    const messages = screen.getAllByTestId('chat-message-assistant');
    expect(messages[1]?.textContent).toContain('with (nolock)');

    // 3. Reescreva como CTE
    fireEvent.click(screen.getByRole('button', { name: 'Reescreva como CTE' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));
    await waitFor(() => {
      expect(store.getState().chat.messages).toHaveLength(6);
      expect(store.getState().chat.streaming).toBe(false);
    });
    expect(screen.getAllByTestId('chat-message-assistant')[2]?.textContent).toContain(
      'with base_consulta as',
    );

    // 4. Explique esta query
    fireEvent.click(screen.getByRole('button', { name: 'Explique esta query' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));
    await waitFor(() => {
      expect(store.getState().chat.messages).toHaveLength(8);
      expect(store.getState().chat.streaming).toBe(false);
    });
    expect(screen.getAllByTestId('chat-message-assistant')[3]?.textContent).toContain(
      'Explicação passo a passo',
    );
  });
});

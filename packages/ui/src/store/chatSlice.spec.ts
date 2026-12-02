import { describe, expect, it } from 'vitest';

import {
  appendAgentDelta,
  chatReducer,
  clearChatMessages,
  completeAgentTurn,
  defaultChatState,
  extractSqlBlocks,
  failAgentTurn,
  setAgentReconnecting,
  setAgentTask,
  startAgentTurn,
} from './chatSlice';

describe('chatSlice e extração de blocos SQL', () => {
  it('extrai múltiplos blocos sql e tsql de texto Markdown', () => {
    const text = [
      'Aqui estão duas consultas sugeridas:',
      '```sql',
      'select top 10 * from dbo.Clientes with (nolock);',
      '```',
      'E o total por cidade:',
      '```tsql',
      'select Cidade, count(*) as Total from dbo.Clientes with (nolock) group by Cidade;',
      '```',
    ].join('\n');

    const blocks = extractSqlBlocks(text);
    expect(blocks).toEqual([
      'select top 10 * from dbo.Clientes with (nolock);',
      'select Cidade, count(*) as Total from dbo.Clientes with (nolock) group by Cidade;',
    ]);
  });

  it('gerencia ciclo completo de streaming, reconexão, conclusão, erro e limpeza', () => {
    let state = chatReducer(
      defaultChatState,
      startAgentTurn({
        assistantMessageId: 'a1',
        requestId: 'req-1',
        userMessageId: 'u1',
        userText: 'Faturamento por cidade',
      }),
    );

    expect(state.streaming).toBe(true);
    expect(state.messages).toHaveLength(2);

    state = chatReducer(state, setAgentReconnecting({ reconnecting: true, requestId: 'req-1' }));
    expect(state.reconnecting).toBe(true);
    expect(state.messages[1]?.reconnected).toBe(true);

    state = chatReducer(
      state,
      appendAgentDelta({
        delta: 'Resultado:\n```sql\nselect 1;\n```',
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        requestId: 'req-1',
      }),
    );
    expect(state.reconnecting).toBe(false);
    expect(state.messages[1]?.sqlBlocks).toEqual(['select 1;']);

    state = chatReducer(
      state,
      completeAgentTurn({
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        requestId: 'req-1',
      }),
    );
    expect(state.streaming).toBe(false);
    expect(state.activeRequestId).toBeNull();

    state = chatReducer(state, setAgentTask('plan_optimization'));
    expect(state.selectedTask).toBe('plan_optimization');

    state = chatReducer(
      state,
      startAgentTurn({
        assistantMessageId: 'a2',
        requestId: 'req-2',
        userMessageId: 'u2',
        userText: 'Falhar',
      }),
    );
    state = chatReducer(state, failAgentTurn({ error: 'Timeout', requestId: 'req-2' }));
    expect(state.error).toBe('Timeout');
    expect(state.streaming).toBe(false);

    state = chatReducer(state, clearChatMessages());
    expect(state.messages).toHaveLength(0);
  });
});

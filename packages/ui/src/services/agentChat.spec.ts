import { describe, expect, it, vi } from 'vitest';

import {
  sendAgentMessageWithReconnect,
  type AgentMessagePayload,
  type AgentStreamTransport,
} from './agentChat';

const BASE_PAYLOAD: AgentMessagePayload = {
  messages: [{ content: 'Liste os 10 últimos pedidos', role: 'user' }],
  requestId: 'req-reconnect-1',
  task: 'sql_generation',
};

describe('sendAgentMessageWithReconnect', () => {
  it('reconecta automaticamente quando o stream cai no meio e conclui com os chunks finais', async () => {
    let callCount = 0;
    const flakyTransport: AgentStreamTransport = async (_payload, onDelta) => {
      callCount += 1;
      if (callCount === 1) {
        onDelta({ delta: 'select ', done: false, model: 'gemini-2.5-flash', provider: 'gemini' });
        throw new Error('SSE stream dropped unexpectedly');
      }

      onDelta({
        delta: '```sql\nselect top 10 * ',
        done: false,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
      });
      onDelta({
        delta: 'from dbo.Pedidos with (nolock);\n```',
        done: true,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
      });

      return {
        attempts: 1,
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        text: '```sql\nselect top 10 * from dbo.Pedidos with (nolock);\n```',
      };
    };

    const reconnects: number[] = [];
    let assembled = '';

    const result = await sendAgentMessageWithReconnect(
      BASE_PAYLOAD,
      {
        onDelta: (chunk, replaceText) => {
          assembled = replaceText ? chunk.delta : `${assembled}${chunk.delta}`;
        },
        onReconnect: (attempt) => reconnects.push(attempt),
      },
      { maxRetries: 2, retryDelayMs: 5, transport: flakyTransport },
    );

    expect(reconnects).toEqual([1]);
    expect(result.attempts).toBe(2);
    expect(assembled).toBe('```sql\nselect top 10 * from dbo.Pedidos with (nolock);\n```');
  });

  it('propaga erro após esgotar todas as tentativas de reconexão', async () => {
    const failingTransport: AgentStreamTransport = vi.fn(async () => {
      throw new Error('Proxy offline');
    });

    await expect(
      sendAgentMessageWithReconnect(
        BASE_PAYLOAD,
        { onDelta: vi.fn() },
        { maxRetries: 1, retryDelayMs: 1, transport: failingTransport },
      ),
    ).rejects.toThrow('Proxy offline');

    expect(failingTransport).toHaveBeenCalledTimes(2);
  });

  it('degrada graciosamente e retorna resposta do comando Tauri mesmo se event.listen for negado', async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === 'send_agent_message') {
        return {
          attempts: 1,
          model: 'gemini-2.5-flash',
          provider: 'gemini',
          text: '```sql\nselect 1;\n```',
        };
      }
      return undefined;
    });

    const listen = vi.fn(async () => {
      throw new Error('event.listen not allowed');
    });

    (window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke },
      event: { listen },
    };

    try {
      let received = '';
      const result = await sendAgentMessageWithReconnect(
        BASE_PAYLOAD,
        {
          onDelta: (chunk) => {
            received += chunk.delta;
          },
        },
        { maxRetries: 0 },
      );

      expect(listen).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith('send_agent_message', { payload: BASE_PAYLOAD });
      expect(result.text).toBe('```sql\nselect 1;\n```');
      expect(received).toBe('```sql\nselect 1;\n```');
    } finally {
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    }
  });

  it('nunca repete chamadas em erros 4xx/429/cota e desativa retry duplicado quando rodando no Tauri', async () => {
    const quotaTransport: AgentStreamTransport = vi.fn(async () => {
      throw new Error('agent-proxy retornou status HTTP 429: Orçamento diário excedido');
    });

    await expect(
      sendAgentMessageWithReconnect(
        BASE_PAYLOAD,
        { onDelta: vi.fn() },
        { maxRetries: 1, retryDelayMs: 1, transport: quotaTransport },
      ),
    ).rejects.toThrow(/429/);

    expect(quotaTransport).toHaveBeenCalledTimes(1);

    // No shell Tauri, o frontend usa 0 retries por padrão (camada única no Rust)
    const invoke = vi.fn(async () => {
      throw new Error('falha de conexão temporária');
    });
    (window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke },
    };
    try {
      await expect(
        sendAgentMessageWithReconnect(BASE_PAYLOAD, { onDelta: vi.fn() }, { retryDelayMs: 1 }),
      ).rejects.toThrow(/temporária/);
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    }
  });
});

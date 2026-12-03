import { describe, expect, it, vi } from 'vitest';

import { createLlmProviderFromEnv } from './llm/factory.ts';
import { GeminiLlmProvider } from './llm/gemini-provider.ts';
import { OpenAiCompatibleProvider } from './llm/openai-compatible-provider.ts';
import { assertUpstreamTls, LlmProviderError } from './llm/provider.ts';
import {
  authenticateBearerToken,
  DailyBudgetTracker,
  loadSecurityConfigFromEnv,
} from './security.ts';
import { createAgentProxyHandler } from './server.ts';

function sseStreamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream' },
    status,
  });
}

describe('Auditoria de segurança e provedores do Agent Proxy', () => {
  it('OpenAiCompatibleProvider.stream envia max_tokens, usa redirect: error, faz flush de EOF e detecta erro mid-stream', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const capturedRedirects: Array<RequestRedirect | undefined> = [];

    const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
      capturedRedirects.push(init?.redirect);
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return sseStreamResponse([
        'data: {"choices":[{"delta":{"content":"select "}}]}\n',
        // Sem quebra de linha final (deve ser processado no flush de EOF!)
        'data: {"choices":[{"delta":{"content":"1;"}}]}',
      ]);
    });

    const provider = new OpenAiCompatibleProvider({
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      fetchImpl: mockFetch,
    });

    const parts: string[] = [];
    for await (const chunk of provider.stream({
      maxOutputTokens: 1024,
      messages: [{ content: 'select 1', role: 'user' }],
    })) {
      if (chunk.text) parts.push(chunk.text);
    }

    expect(parts.join('')).toBe('select 1;');
    expect(capturedBodies[0]?.max_tokens).toBe(1024);
    expect(capturedRedirects[0]).toBe('error');

    // Erro mid-stream (HTTP 200 com objeto error no SSE) deve rejeitar em vez de mascarar sucesso
    const midStreamErrFetch: typeof fetch = vi.fn(async () =>
      sseStreamResponse(['data: {"error":{"message":"upstream failed"}}\n']),
    );
    const failingProvider = new OpenAiCompatibleProvider({
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      fetchImpl: midStreamErrFetch,
    });
    const collect = async () => {
      const out: string[] = [];
      for await (const chunk of failingProvider.stream({
        messages: [{ content: 'oi', role: 'user' }],
      })) {
        out.push(chunk.text);
      }
      return out;
    };
    await expect(collect()).rejects.toBeInstanceOf(LlmProviderError);
  });

  it('GeminiLlmProvider.stream usa redirect: error, faz flush de EOF e mapeia 401 para AUTH', async () => {
    let seenRedirect: RequestRedirect | undefined;
    const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
      seenRedirect = init?.redirect;
      return sseStreamResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"olá "}]}}]}\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"mundo"}]}}]}',
      ]);
    });

    const provider = new GeminiLlmProvider({
      apiKey: 'gm-secret',
      fetchImpl: mockFetch,
    });

    let assembled = '';
    for await (const chunk of provider.stream({
      maxOutputTokens: 512,
      messages: [{ content: 'oi', role: 'user' }],
    })) {
      assembled += chunk.text;
    }
    expect(assembled).toBe('olá mundo');
    expect(seenRedirect).toBe('error');

    const authFailProvider = new GeminiLlmProvider({
      apiKey: 'gm-bad',
      fetchImpl: vi.fn(async () => new Response('{}', { status: 401 })),
    });
    const runAuthFail = async () => {
      const chunks: string[] = [];
      for await (const chunk of authFailProvider.stream({
        messages: [{ content: 'oi', role: 'user' }],
      })) {
        chunks.push(chunk.text);
      }
      return chunks;
    };
    await expect(runAuthFail()).rejects.toMatchObject({ code: 'AUTH', statusCode: 401 });
  });

  it('autenticação timing-safe por SHA-256, rejeição de TLS parcial, credenciais na URL e fallback de env vazio', () => {
    expect(authenticateBearerToken('Bearer tok-b', ['tok-a', 'tok-b'])).toBe('tok-b');
    expect(authenticateBearerToken('Bearer tok-curto', ['tok-muito-mais-longo'])).toBeNull();
    expect(authenticateBearerToken('Basic abc', ['abc'])).toBeNull();

    expect(() =>
      loadSecurityConfigFromEnv({
        AGENT_PROXY_API_TOKEN: 't1',
        TLS_CERT_PATH: '/tmp/cert.pem',
      }),
    ).toThrow(/TLS parcial/i);

    expect(
      loadSecurityConfigFromEnv({
        AGENT_PROXY_API_TOKEN: 'fallback-token',
        AGENT_PROXY_TOKENS: '',
      }).validTokens,
    ).toEqual(['fallback-token']);

    expect(() => assertUpstreamTls('https://user:pass@api.openai.com/v1')).toThrow(
      /Credenciais embutidas/i,
    );

    const openai = createLlmProviderFromEnv({
      LLM_API_KEY: '',
      LLM_BASE_URL: '',
      LLM_MODEL: '',
      LLM_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-from-openai',
    });
    expect(openai.defaultModel).toBe('gpt-4o-mini');

    expect(() => createLlmProviderFromEnv({ LLM_PROVIDER: 'desconhecido' })).toThrow(
      /não suportado/i,
    );
  });

  it('rejeita role/task inválidos, maxOutputTokens fracionário e estorna orçamento em falha upstream', async () => {
    const budget = new DailyBudgetTracker({ maxDailyRequests: 5, maxDailyTokens: 200 });
    expect(budget.reserve(150).allowed).toBe(true);
    expect(budget.reserve(100).allowed).toBe(false);
    budget.refund(150, true);
    expect(budget.reserve(100).allowed).toBe(true);

    const failingProvider = new OpenAiCompatibleProvider({
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      fetchImpl: vi.fn(async () => new Response('{}', { status: 503 })),
    });

    const handler = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      dailyRequestBudget: 1,
      dailyTokenBudget: 5000,
      defaultMaxOutputTokens: 256,
      hardMaxOutputTokens: 512,
      host: '127.0.0.1',
      provider: failingProvider,
      validTokens: ['tok-1'],
    });

    const badRole = await handler.handle(
      new Request('http://127.0.0.1/v1/chat', {
        body: JSON.stringify({ messages: [{ content: 'oi', role: 'system' }] }),
        headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    expect(badRole.status).toBe(400);

    const badTask = await handler.handle(
      new Request('http://127.0.0.1/v1/chat', {
        body: JSON.stringify({ messages: [{ content: 'oi', role: 'user' }], task: 'hack' }),
        headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    expect(badTask.status).toBe(400);

    const badTokens = await handler.handle(
      new Request('http://127.0.0.1/v1/chat', {
        body: JSON.stringify({ maxOutputTokens: 0.5, messages: [{ content: 'oi', role: 'user' }] }),
        headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    expect(badTokens.status).toBe(400);

    // Falha upstream 503 estorna a reserva de orçamento diário (1 requisição) para não punir usuário
    const first = await handler.handle(
      new Request('http://127.0.0.1/v1/chat', {
        body: JSON.stringify({ messages: [{ content: 'oi', role: 'user' }] }),
        headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    expect(first.status).toBe(503);

    const second = await handler.handle(
      new Request('http://127.0.0.1/v1/chat', {
        body: JSON.stringify({ messages: [{ content: 'oi de novo', role: 'user' }] }),
        headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    // Se não tivesse estornado, teria retornado 429 (orçamento 1 req/dia)
    expect(second.status).toBe(503);
  });
});

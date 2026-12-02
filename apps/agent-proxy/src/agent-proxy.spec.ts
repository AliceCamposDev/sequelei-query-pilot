import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { createLlmProviderFromEnv } from './llm/factory';
import {
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_PRO_MODEL,
  GeminiLlmProvider,
} from './llm/gemini-provider';
import { OpenAiCompatibleProvider } from './llm/openai-compatible-provider';
import {
  assertUpstreamTls,
  type LlmGenerateRequest,
  type LlmProvider,
  type LlmStreamChunk,
} from './llm/provider';
import { TokenRateLimiter, validateServerTlsPolicy } from './security';
import { createAgentProxyHandler, createAgentProxyServer } from './server';

class FakeLlmProvider implements LlmProvider {
  readonly complexModel = DEFAULT_GEMINI_PRO_MODEL;
  readonly defaultModel = DEFAULT_GEMINI_FLASH_MODEL;
  readonly name = 'gemini';

  lastRequest: LlmGenerateRequest | null = null;
  aborted = false;

  constructor(private readonly delayMs = 0) {}

  resolveModel(task: 'plan_optimization' | 'sql_generation' = 'sql_generation', explicit?: string) {
    if (explicit) return explicit;
    return task === 'plan_optimization' ? this.complexModel : this.defaultModel;
  }

  async generate(request: LlmGenerateRequest, signal?: AbortSignal) {
    this.lastRequest = request;
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          this.aborted = true;
          reject(new Error('Aborted'));
        });
      });
    }
    const model = this.resolveModel(request.task, request.model);
    return {
      model,
      provider: this.name,
      text: `select top 10 * from dbo.Clientes with (nolock); -- via ${model}`,
    };
  }

  async *stream(request: LlmGenerateRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk> {
    this.lastRequest = request;
    const model = this.resolveModel(request.task, request.model);
    const parts = ['select top 10 * ', 'from dbo.Clientes with (nolock);'];

    for (const part of parts) {
      if (this.delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, this.delayMs);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            this.aborted = true;
            reject(new Error('Stream aborted'));
          });
        });
      }
      if (signal?.aborted) {
        this.aborted = true;
        return;
      }
      yield { done: false, model, provider: this.name, text: part };
    }

    yield { done: true, model, provider: this.name, text: '' };
  }
}

describe('Sequelei Agent Proxy (Dias 66–67 e 71–72)', () => {
  it('endpoint GET /health retorna 200 OK com provedor e modelos sem expor chaves', async () => {
    const proxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      provider: new FakeLlmProvider(),
      validTokens: ['tok-secret-1'],
    });

    const res = await proxy.handle(new Request('http://127.0.0.1:8787/health'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      complexModel: 'gemini-3.8-pro',
      defaultModel: 'gemini-3.8-flash',
      provider: 'gemini',
      status: 'ok',
      tls: false,
    });
    expect(JSON.stringify(body)).not.toContain('tok-secret-1');
  });

  it('sem autenticação ou com token inválido retorna 401 Unauthorized', async () => {
    const proxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      provider: new FakeLlmProvider(),
      validTokens: ['tok-valido'],
    });

    const missingAuth = await proxy.handle(
      new Request('http://127.0.0.1:8787/v1/chat', {
        body: JSON.stringify({ prompt: 'liste clientes' }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await proxy.handle(
      new Request('http://127.0.0.1:8787/v1/chat', {
        body: JSON.stringify({ prompt: 'liste clientes' }),
        headers: {
          authorization: 'Bearer tok-errado',
          'content-type': 'application/json',
        },
        method: 'POST',
      }),
    );
    expect(wrongAuth.status).toBe(401);
  });

  it('aplica rate limit configurável por token retornando 429 com Retry-After', async () => {
    let now = 1_700_000_000_000;
    const proxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      nowFn: () => now,
      provider: new FakeLlmProvider(),
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
      validTokens: ['tok-a', 'tok-b'],
    });

    const callChat = (token: string) =>
      proxy.handle(
        new Request('http://127.0.0.1:8787/v1/chat', {
          body: JSON.stringify({ prompt: 'select 1' }),
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          method: 'POST',
        }),
      );

    expect((await callChat('tok-a')).status).toBe(200);
    expect((await callChat('tok-a')).status).toBe(200);

    const limited = await callChat('tok-a');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // Token independente ainda tem cota livre
    expect((await callChat('tok-b')).status).toBe(200);

    // Após janela expirar, tok-a volta a funcionar
    now += 61_000;
    expect((await callChat('tok-a')).status).toBe(200);
  });

  it('impõe TLS obrigatório fora de localhost e quando allowInsecureLocalhost=false', () => {
    expect(() =>
      createAgentProxyServer({
        host: '0.0.0.0',
        provider: new FakeLlmProvider(),
        validTokens: ['tok'],
      }),
    ).toThrow(/TLS obrigatório/i);

    expect(() =>
      validateServerTlsPolicy({
        allowInsecureLocalhost: false,
        host: '127.0.0.1',
      }),
    ).toThrow(/TLS obrigatório/i);

    expect(() => assertUpstreamTls('http://api.externa.com/v1')).toThrow(/TLS/i);
    // Loopback para LLM local (ex.: Ollama) é permitido
    expect(() => assertUpstreamTls('http://127.0.0.1:11434/v1')).not.toThrow();
  });

  it('responde em SSE no endpoint /v1/chat/stream e aborta upstream ao cancelar ou exceder timeout', async () => {
    const provider = new FakeLlmProvider();
    const proxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      provider,
      validTokens: ['tok-stream'],
    });

    const res = await proxy.handle(
      new Request('http://127.0.0.1:8787/v1/chat/stream', {
        body: JSON.stringify({ prompt: 'faturamento por cidade', task: 'plan_optimization' }),
        headers: {
          authorization: 'Bearer tok-stream',
          'content-type': 'application/json',
        },
        method: 'POST',
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await res.text();
    expect(sseText).toContain('event: delta');
    expect(sseText).toContain('gemini-3.8-pro');
    expect(sseText).toContain('event: done');

    // Cancelamento pelo cliente aborta o upstream imediatamente
    const cancellableProvider = new FakeLlmProvider(400);
    const cancellableProxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      provider: cancellableProvider,
      validTokens: ['tok-cancel'],
    });
    const clientAbort = new AbortController();
    const pendingRes = cancellableProxy.handle(
      new Request('http://127.0.0.1:8787/v1/chat', {
        body: JSON.stringify({ prompt: 'query cancelada' }),
        headers: {
          authorization: 'Bearer tok-cancel',
          'content-type': 'application/json',
        },
        method: 'POST',
        signal: clientAbort.signal,
      }),
    );
    setTimeout(() => clientAbort.abort(), 30);
    const abortedRes = await pendingRes;
    expect(abortedRes.status).toBe(504);
    expect(cancellableProvider.aborted).toBe(true);

    // Timeout de requisição aborta o upstream
    const slowProvider = new FakeLlmProvider(500);
    const slowProxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      provider: slowProvider,
      requestTimeoutMs: 50,
      validTokens: ['tok-slow'],
    });

    const timedOut = await slowProxy.handle(
      new Request('http://127.0.0.1:8787/v1/chat', {
        body: JSON.stringify({ prompt: 'query demorada' }),
        headers: {
          authorization: 'Bearer tok-slow',
          'content-type': 'application/json',
        },
        method: 'POST',
      }),
    );
    expect(timedOut.status).toBe(504);
    expect(slowProvider.aborted).toBe(true);
  });

  it('GeminiLlmProvider roteia sql_generation -> gemini-2.5-flash e plan_optimization -> gemini-2.5-pro usando chave via header', async () => {
    const capturedUrls: string[] = [];
    const capturedHeaders: Record<string, string>[] = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrls.push(String(input));
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: 'select top 10 * from dbo.Clientes with (nolock);' }],
              },
            },
          ],
          usageMetadata: { candidatesTokenCount: 18, promptTokenCount: 42 },
        }),
        { headers: { 'content-type': 'application/json' }, status: 200 },
      );
    }) as unknown as typeof fetch;

    const provider = createLlmProviderFromEnv(
      {
        GEMINI_API_KEY: 'test-key-from-env',
        LLM_PROVIDER: 'gemini',
      },
      mockFetch,
    );

    expect(provider).toBeInstanceOf(GeminiLlmProvider);

    const fastResult = await provider.generate({
      messages: [{ content: 'liste 10 clientes', role: 'user' }],
      task: 'sql_generation',
    });
    expect(fastResult.model).toBe('gemini-3.8-flash');
    expect(fastResult.usage).toEqual({ inputTokens: 42, outputTokens: 18 });
    expect(capturedUrls[0]).toContain('/models/gemini-3.8-flash:generateContent');
    expect(capturedUrls[0]).not.toContain('test-key-from-env');
    expect(capturedHeaders[0]?.['x-goog-api-key']).toBe('test-key-from-env');

    const proResult = await provider.generate({
      messages: [{ content: 'otimize este plano de execução', role: 'user' }],
      task: 'plan_optimization',
    });
    expect(proResult.model).toBe('gemini-3.8-pro');
    expect(capturedUrls[1]).toContain('/models/gemini-3.8-pro:generateContent');
  });

  it('factory suporta troca para LLM local (Ollama / OpenAI-compatible) pela mesma interface LlmProvider', async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'select 1;' } }],
          usage: { completion_tokens: 5, prompt_tokens: 12 },
        }),
        { headers: { 'content-type': 'application/json' }, status: 200 },
      );
    }) as unknown as typeof fetch;

    const localProvider = createLlmProviderFromEnv(
      {
        LLM_BASE_URL: 'http://127.0.0.1:11434/v1',
        LLM_MODEL: 'qwen2.5-coder:14b',
        LLM_PROVIDER: 'local',
      },
      mockFetch,
    );

    expect(localProvider).toBeInstanceOf(OpenAiCompatibleProvider);
    const reply = await localProvider.generate({
      messages: [{ content: 'retorne 1', role: 'user' }],
    });
    expect(reply.provider).toBe('local');
    expect(reply.model).toBe('qwen2.5-coder:14b');
    expect(reply.text).toBe('select 1;');
  });

  it('adaptador HTTP Node não aborta stream quando req emite close após término do body POST', async () => {
    const { server } = createAgentProxyServer({
      allowInsecureLocalhost: true,
      provider: new FakeLlmProvider(),
      validTokens: ['tok-http'],
    });

    const bodyJson = JSON.stringify({ prompt: 'oi' });
    const fakeReq = Readable.from([Buffer.from(bodyJson, 'utf8')]) as unknown as EventEmitter & {
      headers: Record<string, string>;
      method: string;
      url: string;
    };
    fakeReq.method = 'POST';
    fakeReq.url = '/v1/chat/stream';
    fakeReq.headers = {
      authorization: 'Bearer tok-http',
      'content-type': 'application/json',
    };

    const writtenChunks: string[] = [];
    let statusCode = 0;
    const fakeRes = new EventEmitter() as EventEmitter & {
      end: () => void;
      writableEnded: boolean;
      write: (chunk: Uint8Array | string) => boolean;
      writeHead: (code: number) => void;
    };
    fakeRes.writableEnded = false;
    fakeRes.writeHead = (code: number) => {
      statusCode = code;
    };
    fakeRes.write = (chunk: Uint8Array | string) => {
      writtenChunks.push(Buffer.from(chunk).toString('utf8'));
      return true;
    };

    const done = new Promise<void>((resolve) => {
      fakeRes.end = () => {
        fakeRes.writableEnded = true;
        resolve();
      };
    });

    server.emit('request', fakeReq, fakeRes);
    await done;

    expect(statusCode).toBe(200);
    const fullSse = writtenChunks.join('');
    expect(fullSse).toContain('event: delta');
    expect(fullSse).toContain('from dbo.Clientes with (nolock);');
    expect(fullSse).toContain('event: done');
  });

  it('exige ao menos um token válido configurado (sem fallback estático)', () => {
    expect(() =>
      createAgentProxyHandler({
        allowInsecureLocalhost: true,
        provider: new FakeLlmProvider(),
        validTokens: [],
      }),
    ).toThrow(/AGENT_PROXY_API_TOKEN/i);
  });

  it('impõe teto de payload (128 KiB), teto de entrada, maxOutputTokens padrão/máximo e allowlist de modelos', async () => {
    const provider = new FakeLlmProvider();
    const proxy = createAgentProxyHandler({
      allowedModels: ['gemini-3.8-flash-lite'],
      allowInsecureLocalhost: true,
      maxBodyBytes: 4 * 1024,
      maxInputChars: 500,
      provider,
      validTokens: ['tok-sec'],
    });

    const post = (body: unknown) =>
      proxy.handle(
        new Request('http://127.0.0.1:8787/v1/chat', {
          body: JSON.stringify(body),
          headers: {
            authorization: 'Bearer tok-sec',
            'content-type': 'application/json',
          },
          method: 'POST',
        }),
      );

    // Default maxOutputTokens = 2048
    expect((await post({ prompt: 'select 1' })).status).toBe(200);
    expect(provider.lastRequest?.maxOutputTokens).toBe(2048);

    // Hard cap em 4096 mesmo se o cliente pedir 65536
    expect((await post({ maxOutputTokens: 65536, prompt: 'select 1' })).status).toBe(200);
    expect(provider.lastRequest?.maxOutputTokens).toBe(4096);

    // maxOutputTokens inválido -> 400
    expect((await post({ maxOutputTokens: -10, prompt: 'select 1' })).status).toBe(400);

    // Modelo fora da allowlist -> 400; modelo na allowlist -> 200
    expect((await post({ model: 'modelo-arbitrario-caro', prompt: 'select 1' })).status).toBe(400);
    expect((await post({ model: 'gemini-3.8-flash-lite', prompt: 'select 1' })).status).toBe(200);

    // Excesso de caracteres de entrada -> 413
    expect((await post({ prompt: 'a'.repeat(600) })).status).toBe(413);

    // Excesso de bytes do payload -> 413
    expect((await post({ prompt: 'a'.repeat(5000) })).status).toBe(413);
  });

  it('limita concorrência simultânea e orçamento diário de requisições e tokens', async () => {
    let now = Date.UTC(2026, 11, 1, 12, 0, 0);
    const slowProvider = new FakeLlmProvider(80);
    const proxy = createAgentProxyHandler({
      allowInsecureLocalhost: true,
      dailyRequestBudget: 2,
      dailyTokenBudget: 500,
      maxConcurrentRequests: 1,
      nowFn: () => now,
      provider: slowProvider,
      validTokens: ['tok-budget'],
    });

    const post = (prompt = 'select 1') =>
      proxy.handle(
        new Request('http://127.0.0.1:8787/v1/chat', {
          body: JSON.stringify({ prompt }),
          headers: {
            authorization: 'Bearer tok-budget',
            'content-type': 'application/json',
          },
          method: 'POST',
        }),
      );

    // 2 chamadas simultâneas com maxConcurrentRequests=1 -> segunda retorna 429
    const firstPromise = post();
    const secondImmediate = await post();
    expect(secondImmediate.status).toBe(429);
    expect((await firstPromise).status).toBe(200);

    // Segunda requisição sequencial passa (total 2/2 no dia)
    expect((await post()).status).toBe(200);

    // Terceira requisição no mesmo dia excede dailyRequestBudget -> 429
    const overDaily = await post();
    expect(overDaily.status).toBe(429);

    // Dia seguinte UTC reseta o orçamento
    now = Date.UTC(2026, 11, 2, 0, 0, 1);
    expect((await post()).status).toBe(200);
  });

  it('TokenRateLimiter remove buckets expirados automaticamente para evitar vazamento de memória', () => {
    let now = 1_700_000_000_000;
    const limiter = new TokenRateLimiter({
      maxRequests: 5,
      nowFn: () => now,
      windowMs: 10_000,
    });

    limiter.consume('tok-old-1');
    limiter.consume('tok-old-2');
    expect(limiter.bucketCount).toBe(2);

    now += 15_000;
    limiter.consume('tok-new');
    expect(limiter.bucketCount).toBe(1);
  });
});

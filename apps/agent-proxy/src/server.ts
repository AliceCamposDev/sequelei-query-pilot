import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

import {
  LlmProviderError,
  type LlmGenerateRequest,
  type LlmMessage,
  type LlmProvider,
  type LlmTask,
} from './llm/provider.ts';
import {
  authenticateBearerToken,
  DailyBudgetTracker,
  DEFAULT_DAILY_REQUEST_BUDGET,
  DEFAULT_DAILY_TOKEN_BUDGET,
  DEFAULT_HARD_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  TokenRateLimiter,
  validateServerTlsPolicy,
  type TlsCredentials,
} from './security.ts';

import type { AddressInfo } from 'node:net';

export interface AgentProxyServerOptions {
  allowedModels?: readonly string[];
  allowInsecureLocalhost?: boolean;
  dailyRequestBudget?: number;
  dailyTokenBudget?: number;
  defaultMaxOutputTokens?: number;
  hardMaxOutputTokens?: number;
  host?: string;
  maxBodyBytes?: number;
  maxConcurrentRequests?: number;
  maxInputChars?: number;
  nowFn?: () => number;
  port?: number;
  provider: LlmProvider;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  requestTimeoutMs?: number;
  tls?: TlsCredentials;
  validTokens: readonly string[];
}

export interface AgentProxyHandler {
  handle(request: Request): Promise<Response>;
  readonly tlsEnabled: boolean;
}

export interface RunningAgentProxy {
  close(): Promise<void>;
  readonly port: number;
  readonly server: Server;
  readonly tlsEnabled: boolean;
  readonly url: string;
}

interface RequestParsePolicy {
  allowedModels: ReadonlySet<string>;
  defaultMaxOutputTokens: number;
  hardMaxOutputTokens: number;
  maxInputChars: number;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
    status,
  });
}

function parseChatRequest(
  raw: unknown,
  policy: RequestParsePolicy,
): { inputChars: number; request: LlmGenerateRequest } {
  if (typeof raw !== 'object' || raw === null) {
    throw new LlmProviderError('Corpo da requisição deve ser um objeto JSON.', 'UPSTREAM', 400);
  }

  const body = raw as Record<string, unknown>;
  const rawMessages = body.messages;

  let messages: LlmMessage[];
  if (Array.isArray(rawMessages) && rawMessages.length > 0) {
    messages = rawMessages.map((item) => {
      if (typeof item !== 'object' || item === null) {
        throw new LlmProviderError('Mensagem inválida em messages[].', 'UPSTREAM', 400);
      }
      const entry = item as Record<string, unknown>;
      if (entry.role !== undefined && entry.role !== 'user' && entry.role !== 'assistant') {
        throw new LlmProviderError(
          "Campo role em messages[] deve ser 'user' ou 'assistant'.",
          'UPSTREAM',
          400,
        );
      }
      const role = entry.role === 'assistant' ? 'assistant' : 'user';
      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!content) {
        throw new LlmProviderError('Conteúdo da mensagem não pode estar vazio.', 'UPSTREAM', 400);
      }
      return { content, role };
    });
  } else if (typeof body.prompt === 'string' && body.prompt.trim().length > 0) {
    messages = [{ content: body.prompt.trim(), role: 'user' }];
  } else {
    throw new LlmProviderError('Informe messages[] ou prompt não vazio.', 'UPSTREAM', 400);
  }

  const systemInstruction =
    typeof body.systemInstruction === 'string' && body.systemInstruction.trim()
      ? body.systemInstruction.trim()
      : undefined;

  const inputChars =
    (systemInstruction?.length ?? 0) +
    messages.reduce((total, message) => total + message.content.length, 0);

  if (inputChars > policy.maxInputChars) {
    throw new LlmProviderError(
      `Entrada excede o teto máximo de ${policy.maxInputChars} caracteres.`,
      'UPSTREAM',
      413,
    );
  }

  let explicitModel: string | undefined;
  if (typeof body.model === 'string' && body.model.trim().length > 0) {
    const candidate = body.model.trim();
    if (!policy.allowedModels.has(candidate)) {
      throw new LlmProviderError(
        `Modelo '${candidate}' não está na allowlist configurada do agent-proxy.`,
        'UPSTREAM',
        400,
      );
    }
    explicitModel = candidate;
  }

  let maxOutputTokens = policy.defaultMaxOutputTokens;
  if (body.maxOutputTokens !== undefined) {
    if (
      typeof body.maxOutputTokens !== 'number' ||
      !Number.isFinite(body.maxOutputTokens) ||
      Math.floor(body.maxOutputTokens) < 1
    ) {
      throw new LlmProviderError(
        'maxOutputTokens deve ser um inteiro positivo (>= 1).',
        'UPSTREAM',
        400,
      );
    }
    maxOutputTokens = Math.min(Math.floor(body.maxOutputTokens), policy.hardMaxOutputTokens);
  }

  let temperature: number | undefined;
  if (body.temperature !== undefined) {
    if (
      typeof body.temperature !== 'number' ||
      !Number.isFinite(body.temperature) ||
      body.temperature < 0 ||
      body.temperature > 2
    ) {
      throw new LlmProviderError('temperature deve estar entre 0 e 2.', 'UPSTREAM', 400);
    }
    temperature = body.temperature;
  }

  if (
    body.task !== undefined &&
    body.task !== 'sql_generation' &&
    body.task !== 'plan_optimization'
  ) {
    throw new LlmProviderError(
      "task inválida. Use 'sql_generation' ou 'plan_optimization'.",
      'UPSTREAM',
      400,
    );
  }
  const task: LlmTask = body.task === 'plan_optimization' ? 'plan_optimization' : 'sql_generation';

  return {
    inputChars,
    request: {
      maxOutputTokens,
      messages,
      ...(explicitModel ? { model: explicitModel } : {}),
      ...(systemInstruction ? { systemInstruction } : {}),
      task,
      ...(temperature !== undefined ? { temperature } : {}),
    },
  };
}

/**
 * Cria o handler HTTP agnóstico de transporte (Web `Request` -> `Response`) do Sequelei Agent Proxy:
 * - `GET /health`: status e modelos configurados (sem expor segredos).
 * - `POST /v1/chat`: resposta JSON com auth Bearer, rate limit, concorrência, orçamento diário e timeout.
 * - `POST /v1/chat/stream`: resposta SSE com cancelamento cooperativo de upstream.
 */
export function createAgentProxyHandler(options: AgentProxyServerOptions): AgentProxyHandler {
  if (options.validTokens.length === 0) {
    throw new Error(
      'Ao menos um token válido deve ser configurado em AGENT_PROXY_API_TOKEN (ou AGENT_PROXY_TOKENS).',
    );
  }

  const host = options.host ?? '127.0.0.1';
  const allowInsecureLocalhost = options.allowInsecureLocalhost ?? false;
  validateServerTlsPolicy({
    allowInsecureLocalhost,
    host,
    ...(options.tls ? { tls: options.tls } : {}),
  });

  const tlsEnabled = Boolean(options.tls);
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const maxInputChars = Math.max(256, options.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS);
  const hardMaxOutputTokens = Math.max(
    64,
    options.hardMaxOutputTokens ?? DEFAULT_HARD_MAX_OUTPUT_TOKENS,
  );
  const defaultMaxOutputTokens = Math.min(
    Math.max(64, options.defaultMaxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
    hardMaxOutputTokens,
  );
  const maxConcurrentRequests = Math.max(
    1,
    options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
  );

  const allowedModels = new Set<string>([
    options.provider.defaultModel,
    options.provider.complexModel,
    ...(options.allowedModels ?? []).map((item) => item.trim()).filter((item) => item.length > 0),
  ]);

  const parsePolicy: RequestParsePolicy = {
    allowedModels,
    defaultMaxOutputTokens,
    hardMaxOutputTokens,
    maxInputChars,
  };

  const rateLimiter = new TokenRateLimiter({
    maxRequests: options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
    ...(options.nowFn ? { nowFn: options.nowFn } : {}),
    windowMs: options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
  });

  const dailyBudget = new DailyBudgetTracker({
    maxDailyRequests: options.dailyRequestBudget ?? DEFAULT_DAILY_REQUEST_BUDGET,
    maxDailyTokens: options.dailyTokenBudget ?? DEFAULT_DAILY_TOKEN_BUDGET,
    ...(options.nowFn ? { nowFn: options.nowFn } : {}),
  });

  let activeRequests = 0;

  const handle = async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    const pathname = new URL(request.url, 'http://localhost').pathname;

    if (method === 'GET' && pathname === '/health') {
      return jsonResponse(200, {
        complexModel: options.provider.complexModel,
        defaultModel: options.provider.defaultModel,
        provider: options.provider.name,
        status: 'ok',
        tls: tlsEnabled,
      });
    }

    if (method !== 'POST' || (pathname !== '/v1/chat' && pathname !== '/v1/chat/stream')) {
      return jsonResponse(404, { error: 'Rota não encontrada.' });
    }

    const token = authenticateBearerToken(
      request.headers.get('authorization') ?? undefined,
      options.validTokens,
    );
    if (!token) {
      return jsonResponse(
        401,
        { error: 'Autenticação obrigatória. Informe Authorization: Bearer <token>.' },
        { 'www-authenticate': 'Bearer realm="sequelei-agent-proxy"' },
      );
    }

    const rate = rateLimiter.consume(token);
    if (!rate.allowed) {
      return jsonResponse(
        429,
        { error: 'Limite de requisições excedido para este token.' },
        {
          'retry-after': String(rate.retryAfterSeconds),
          'x-ratelimit-remaining': '0',
        },
      );
    }

    const rawText = await request.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBodyBytes) {
      return jsonResponse(413, {
        error: `Payload excede o limite máximo de ${Math.round(maxBodyBytes / 1024)} KiB.`,
      });
    }

    let parsedBody: unknown = {};
    if (rawText.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawText) as unknown;
      } catch {
        return jsonResponse(400, { error: 'Corpo JSON inválido.' });
      }
    }

    let chatRequest: LlmGenerateRequest;
    let inputChars: number;
    try {
      const parsed = parseChatRequest(parsedBody, parsePolicy);
      chatRequest = parsed.request;
      inputChars = parsed.inputChars;
    } catch (err) {
      if (err instanceof LlmProviderError) {
        return jsonResponse(err.statusCode, { code: err.code, error: err.message });
      }
      return jsonResponse(400, { error: 'Requisição inválida.' });
    }

    if (activeRequests >= maxConcurrentRequests) {
      return jsonResponse(
        429,
        { error: 'Limite de requisições simultâneas do agent-proxy excedido.' },
        { 'retry-after': '2' },
      );
    }

    const estimatedInputTokens = Math.max(1, Math.ceil(inputChars / 4));
    const remainingDailyTokens = dailyBudget.getRemainingTokens();
    const requestedMaxOutput = chatRequest.maxOutputTokens ?? defaultMaxOutputTokens;
    const effectiveMaxOutput = Math.min(
      requestedMaxOutput,
      Math.max(1, remainingDailyTokens - estimatedInputTokens),
    );
    chatRequest = { ...chatRequest, maxOutputTokens: effectiveMaxOutput };

    const totalReservedTokens = estimatedInputTokens + effectiveMaxOutput;
    const budget = dailyBudget.reserve(totalReservedTokens);
    if (!budget.allowed) {
      return jsonResponse(
        429,
        { error: budget.reason ?? 'Orçamento diário do agent-proxy excedido.' },
        {
          'retry-after': String(budget.retryAfterSeconds),
          'x-daily-requests-remaining': String(budget.remainingRequests),
          'x-daily-tokens-remaining': String(budget.remainingTokens),
        },
      );
    }

    activeRequests += 1;
    let released = false;
    const releaseSlot = () => {
      if (!released) {
        released = true;
        activeRequests = Math.max(0, activeRequests - 1);
      }
    };

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => {
      controller.abort(new Error(`Timeout de ${requestTimeoutMs}ms excedido.`));
    }, requestTimeoutMs);

    const onRequestAbort = () => {
      controller.abort(new Error('Cliente cancelou a requisição.'));
    };
    if (request.signal.aborted) {
      onRequestAbort();
    } else {
      request.signal.addEventListener('abort', onRequestAbort, { once: true });
    }

    if (pathname === '/v1/chat') {
      try {
        const result = await options.provider.generate(chatRequest, controller.signal);
        const actualOutputTokens = result.usage?.outputTokens ?? Math.ceil(result.text.length / 4);
        const actualInputTokens = result.usage?.inputTokens ?? estimatedInputTokens;
        const actualTotal = actualInputTokens + actualOutputTokens;
        if (actualTotal > totalReservedTokens) {
          dailyBudget.recordAdditionalTokens(actualTotal - totalReservedTokens);
        } else if (actualTotal < totalReservedTokens) {
          dailyBudget.refund(totalReservedTokens - actualTotal, false);
        }

        return jsonResponse(200, result, {
          'x-ratelimit-remaining': String(rate.remaining),
        });
      } catch (err) {
        dailyBudget.refund(totalReservedTokens, true);
        if (err instanceof LlmProviderError) {
          return jsonResponse(err.statusCode, { code: err.code, error: err.message });
        }
        return jsonResponse(controller.signal.aborted ? 504 : 500, {
          error: controller.signal.aborted
            ? 'Tempo limite excedido ou requisição cancelada.'
            : 'Erro interno no agent-proxy.',
        });
      } finally {
        clearTimeout(timeoutHandle);
        request.signal.removeEventListener('abort', onRequestAbort);
        releaseSlot();
      }
    }

    // Streaming SSE (`POST /v1/chat/stream`)
    const encoder = new TextEncoder();
    let streamedOutputChars = 0;
    let streamClosed = false;
    let budgetSettled = false;
    const settleStreamBudget = (failedBeforeOutput: boolean) => {
      if (budgetSettled) return;
      budgetSettled = true;
      if (failedBeforeOutput && streamedOutputChars === 0) {
        dailyBudget.refund(totalReservedTokens, true);
        return;
      }
      const actualOutputTokens = Math.ceil(streamedOutputChars / 4);
      const actualTotal = estimatedInputTokens + actualOutputTokens;
      if (actualTotal > totalReservedTokens) {
        dailyBudget.recordAdditionalTokens(actualTotal - totalReservedTokens);
      } else if (actualTotal < totalReservedTokens) {
        dailyBudget.refund(totalReservedTokens - actualTotal, false);
      }
    };

    const safeEnqueue = (
      streamController: ReadableStreamDefaultController<Uint8Array>,
      data: Uint8Array,
    ) => {
      if (streamClosed) return;
      try {
        streamController.enqueue(data);
      } catch {
        streamClosed = true;
      }
    };
    const safeClose = (streamController: ReadableStreamDefaultController<Uint8Array>) => {
      if (streamClosed) return;
      streamClosed = true;
      try {
        streamController.close();
      } catch {
        // Stream já encerrado/cancelado pelo consumidor
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      async start(streamController) {
        let failed = false;
        try {
          for await (const chunk of options.provider.stream(chatRequest, controller.signal)) {
            if (controller.signal.aborted || streamClosed) {
              break;
            }
            streamedOutputChars += chunk.text.length;
            const eventName = chunk.done ? 'done' : 'delta';
            safeEnqueue(
              streamController,
              encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(chunk)}\n\n`),
            );
          }
          safeClose(streamController);
        } catch (err) {
          failed = true;
          if (!controller.signal.aborted && !streamClosed) {
            const safeMessage =
              err instanceof LlmProviderError ? err.message : 'Erro interno durante o stream.';
            const statusCode = err instanceof LlmProviderError ? err.statusCode : 500;
            console.error(
              '[sequelei-agent-proxy] erro no stream:',
              err instanceof Error ? err.message : String(err),
            );
            safeEnqueue(
              streamController,
              encoder.encode(
                `event: error\ndata: ${JSON.stringify({ error: safeMessage, statusCode })}\n\n`,
              ),
            );
          }
          safeClose(streamController);
        } finally {
          settleStreamBudget(failed);
          clearTimeout(timeoutHandle);
          request.signal.removeEventListener('abort', onRequestAbort);
          releaseSlot();
        }
      },
      cancel() {
        streamClosed = true;
        controller.abort(new Error('Stream cancelado pelo cliente.'));
        settleStreamBudget(false);
        clearTimeout(timeoutHandle);
        request.signal.removeEventListener('abort', onRequestAbort);
        releaseSlot();
      },
    });

    return new Response(stream, {
      headers: {
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'x-ratelimit-remaining': String(rate.remaining),
      },
      status: 200,
    });
  };

  return { handle, tlsEnabled };
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Payload excede o limite máximo de ${Math.round(maxBytes / 1024)} KiB.`);
    this.name = 'PayloadTooLargeError';
  }
}

async function readNodeRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createAgentProxyServer(options: AgentProxyServerOptions): {
  server: Server;
  tlsEnabled: boolean;
} {
  const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const { handle, tlsEnabled } = createAgentProxyHandler({ ...options, maxBodyBytes });

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const controller = new AbortController();
        // Em Node 18+, `req` emite 'close' assim que o body do POST termina de ser lido;
        // somente `res.on('close')` com `!res.writableEnded` indica desconexão prematura do cliente.
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(req.url ?? '/', 'http://localhost');
        } catch {
          res.writeHead(400, {
            'cache-control': 'no-store',
            'content-type': 'application/json; charset=utf-8',
            'x-content-type-options': 'nosniff',
          });
          res.end(JSON.stringify({ error: 'URL da requisição inválida.' }));
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        let body: string | undefined;
        if (method !== 'GET' && method !== 'HEAD') {
          try {
            body = await readNodeRequestBody(req, maxBodyBytes);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              res.writeHead(413, {
                'cache-control': 'no-store',
                connection: 'close',
                'content-type': 'application/json; charset=utf-8',
                'x-content-type-options': 'nosniff',
              });
              res.end(JSON.stringify({ error: err.message }));
              req.destroy();
              return;
            }
            if (!res.writableEnded) {
              res.writeHead(400, {
                'cache-control': 'no-store',
                'content-type': 'application/json; charset=utf-8',
                'x-content-type-options': 'nosniff',
              });
              res.end(JSON.stringify({ error: 'Falha ao ler corpo da requisição.' }));
            }
            return;
          }
        }

        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === 'string') headers.set(key, value);
          else if (Array.isArray(value)) headers.set(key, value.join(', '));
        }

        const webRequest = new Request(parsedUrl.toString(), {
          ...(body !== undefined ? { body } : {}),
          headers,
          method,
          signal: controller.signal,
        });

        const webResponse = await handle(webRequest);
        const outHeaders: Record<string, string> = {};
        webResponse.headers.forEach((val, key) => {
          outHeaders[key] = val;
        });
        if (!res.headersSent) {
          res.writeHead(webResponse.status, outHeaders);
        }

        if (!webResponse.body) {
          if (!res.writableEnded) res.end();
          return;
        }

        const reader = webResponse.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.writableEnded) {
              res.write(value);
            }
          }
        } catch {
          await reader.cancel().catch(() => undefined);
        } finally {
          reader.releaseLock();
          if (!res.writableEnded) {
            res.end();
          }
        }
      } catch (err) {
        console.error(
          '[sequelei-agent-proxy] erro inesperado na requisição HTTP:',
          err instanceof Error ? err.message : String(err),
        );
        if (!res.headersSent) {
          res.writeHead(500, {
            'cache-control': 'no-store',
            'content-type': 'application/json; charset=utf-8',
            'x-content-type-options': 'nosniff',
          });
          res.end(JSON.stringify({ error: 'Erro interno no agent-proxy.' }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    })();
  };

  const server = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, listener)
    : createHttpServer(listener);

  return { server, tlsEnabled };
}

export async function startAgentProxyServer(
  options: AgentProxyServerOptions,
): Promise<RunningAgentProxy> {
  const rawHost = options.host ?? '127.0.0.1';
  const listenHost =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const port = options.port ?? 0;
  const { server, tlsEnabled } = createAgentProxyServer({ ...options, host: rawHost, port });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, listenHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const protocol = tlsEnabled ? 'https' : 'http';
  const formattedHost = listenHost.includes(':') ? `[${listenHost}]` : listenHost;
  const url = `${protocol}://${formattedHost}:${address.port}`;

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
    port: address.port,
    server,
    tlsEnabled,
    url,
  };
}

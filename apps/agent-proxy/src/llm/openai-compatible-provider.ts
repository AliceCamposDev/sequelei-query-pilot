import {
  assertUpstreamTls,
  LlmProviderError,
  type LlmGenerateRequest,
  type LlmGenerateResponse,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmTask,
} from './provider.ts';

export interface OpenAiCompatibleProviderOptions {
  apiKey?: string;
  baseUrl: string;
  complexModel?: string;
  defaultModel: string;
  fetchImpl?: typeof fetch;
  name?: string;
}

interface OpenAiChatPayload {
  choices?: Array<{
    delta?: { content?: string };
    message?: { content?: string };
  }>;
  error?: { message?: string };
  usage?: {
    completion_tokens?: number;
    prompt_tokens?: number;
  };
}

/**
 * Provedor compatível com a API OpenAI (`/chat/completions`):
 * funciona com OpenAI, Ollama local (`http://127.0.0.1:11434/v1`), LM Studio, vLLM e gateways corporativos.
 */
const MAX_SSE_BUFFER_CHARS = 256 * 1024;

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly complexModel: string;
  readonly defaultModel: string;
  readonly name: string;

  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiCompatibleProviderOptions) {
    const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    assertUpstreamTls(baseUrl);

    this.name = options.name?.trim() || 'openai-compatible';
    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.defaultModel = options.defaultModel.trim();
    this.complexModel = options.complexModel?.trim() || this.defaultModel;
    this.fetchImpl = options.fetchImpl ?? fetch;

    if (!this.defaultModel) {
      throw new LlmProviderError('LLM_MODEL deve ser informado.', 'CONFIG', 500);
    }
  }

  resolveModel(task: LlmTask = 'sql_generation', explicitModel?: string): string {
    if (explicitModel && explicitModel.trim().length > 0) {
      return explicitModel.trim();
    }
    return task === 'plan_optimization' ? this.complexModel : this.defaultModel;
  }

  private buildMessages(request: LlmGenerateRequest): Array<{ content: string; role: string }> {
    const out: Array<{ content: string; role: string }> = [];
    if (request.systemInstruction) {
      out.push({ content: request.systemInstruction, role: 'system' });
    }
    for (const msg of request.messages) {
      out.push({ content: msg.content, role: msg.role });
    }
    return out;
  }

  private buildHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }

  async generate(request: LlmGenerateRequest, signal?: AbortSignal): Promise<LlmGenerateResponse> {
    const model = this.resolveModel(request.task, request.model);
    const url = `${this.baseUrl}/chat/completions`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        body: JSON.stringify({
          messages: this.buildMessages(request),
          model,
          stream: false,
          ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
          ...(typeof request.maxOutputTokens === 'number'
            ? { max_tokens: request.maxOutputTokens }
            : {}),
        }),
        headers: this.buildHeaders(),
        method: 'POST',
        redirect: 'error',
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) {
        throw new LlmProviderError('Requisição ao LLM cancelada ou expirada.', 'TIMEOUT', 504);
      }
      throw new LlmProviderError(
        `Falha de rede ao contatar provedor ${this.name}.`,
        'NETWORK',
        502,
      );
    }

    const body = (await response.json().catch(() => ({}))) as OpenAiChatPayload;
    if (!response.ok) {
      const errorCode = response.status === 401 || response.status === 403 ? 'AUTH' : 'UPSTREAM';
      throw new LlmProviderError(
        `Erro no provedor ${this.name}: HTTP ${response.status}`,
        errorCode,
        response.status >= 400 && response.status < 600 ? response.status : 502,
      );
    }

    const inputTokens = body.usage?.prompt_tokens;
    const outputTokens = body.usage?.completion_tokens;

    return {
      model,
      provider: this.name,
      text: body.choices?.[0]?.message?.content ?? '',
      ...(inputTokens !== undefined || outputTokens !== undefined
        ? {
            usage: {
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
            },
          }
        : {}),
    };
  }

  async *stream(request: LlmGenerateRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk> {
    const model = this.resolveModel(request.task, request.model);
    const url = `${this.baseUrl}/chat/completions`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        body: JSON.stringify({
          messages: this.buildMessages(request),
          model,
          stream: true,
          ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
          ...(typeof request.maxOutputTokens === 'number'
            ? { max_tokens: request.maxOutputTokens }
            : {}),
        }),
        headers: this.buildHeaders(),
        method: 'POST',
        redirect: 'error',
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) {
        throw new LlmProviderError('Stream do LLM cancelado ou expirado.', 'TIMEOUT', 504);
      }
      throw new LlmProviderError(
        `Falha de rede ao iniciar stream em ${this.name}.`,
        'NETWORK',
        502,
      );
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      const errorCode = response.status === 401 || response.status === 403 ? 'AUTH' : 'UPSTREAM';
      throw new LlmProviderError(
        `Erro no stream do provedor ${this.name}: HTTP ${response.status}`,
        errorCode,
        response.status >= 400 && response.status < 600 ? response.status : 502,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let completed = false;

    const parseLine = (rawLine: string): LlmStreamChunk | null => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return null;
      const jsonPart = line.slice(5).trim();
      if (!jsonPart || jsonPart === '[DONE]') return null;

      let parsed: OpenAiChatPayload;
      try {
        parsed = JSON.parse(jsonPart) as OpenAiChatPayload;
      } catch {
        throw new LlmProviderError(
          `Evento SSE malformado recebido de ${this.name}.`,
          'UPSTREAM',
          502,
        );
      }
      if (parsed.error?.message) {
        throw new LlmProviderError(`Erro durante stream em ${this.name}.`, 'UPSTREAM', 502);
      }
      const text = parsed.choices?.[0]?.delta?.content ?? '';
      return text ? { done: false, model, provider: this.name, text } : null;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new LlmProviderError('Buffer SSE excedeu o limite de segurança.', 'UPSTREAM', 502);
        }
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const chunk = parseLine(rawLine);
          if (chunk) yield chunk;
        }
      }

      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        for (const rawLine of buffer.split(/\r?\n/)) {
          const chunk = parseLine(rawLine);
          if (chunk) yield chunk;
        }
      }
      completed = true;
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }

    yield { done: true, model, provider: this.name, text: '' };
  }
}

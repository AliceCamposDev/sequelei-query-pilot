import {
  assertUpstreamTls,
  LlmProviderError,
  type LlmGenerateRequest,
  type LlmGenerateResponse,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmTask,
} from './provider.ts';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_FLASH_MODEL = 'gemini-3.8-flash';
export const DEFAULT_GEMINI_PRO_MODEL = 'gemini-3.8-pro';

export interface GeminiProviderOptions {
  apiKey: string;
  baseUrl?: string;
  complexModel?: string;
  defaultModel?: string;
  fetchImpl?: typeof fetch;
}

interface GeminiCandidatePart {
  text?: string;
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: GeminiCandidatePart[];
    };
  }>;
  error?: {
    message?: string;
  };
  usageMetadata?: {
    candidatesTokenCount?: number;
    promptTokenCount?: number;
  };
}

function extractGeminiText(payload: GeminiResponsePayload): string {
  const parts = payload.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((part) => part.text ?? '').join('');
}

const MAX_SSE_BUFFER_CHARS = 256 * 1024;

export class GeminiLlmProvider implements LlmProvider {
  readonly complexModel: string;
  readonly defaultModel: string;
  readonly name = 'gemini';

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GeminiProviderOptions) {
    const trimmedKey = options.apiKey.trim();
    if (!trimmedKey) {
      throw new LlmProviderError(
        'GEMINI_API_KEY ausente. Defina a chave exclusivamente no ambiente do servidor.',
        'CONFIG',
        500,
      );
    }

    const baseUrl = (options.baseUrl ?? DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
    assertUpstreamTls(baseUrl);

    this.apiKey = trimmedKey;
    this.baseUrl = baseUrl;
    this.defaultModel = options.defaultModel?.trim() || DEFAULT_GEMINI_FLASH_MODEL;
    this.complexModel = options.complexModel?.trim() || DEFAULT_GEMINI_PRO_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  resolveModel(task: LlmTask = 'sql_generation', explicitModel?: string): string {
    if (explicitModel && explicitModel.trim().length > 0) {
      return explicitModel.trim();
    }
    return task === 'plan_optimization' ? this.complexModel : this.defaultModel;
  }

  private buildPayload(request: LlmGenerateRequest): Record<string, unknown> {
    const contents = request.messages.map((message) => ({
      parts: [{ text: message.content }],
      role: message.role === 'assistant' ? 'model' : 'user',
    }));

    const generationConfig: Record<string, unknown> = {};
    if (typeof request.temperature === 'number') {
      generationConfig.temperature = request.temperature;
    }
    if (typeof request.maxOutputTokens === 'number') {
      generationConfig.maxOutputTokens = request.maxOutputTokens;
    }

    return {
      contents,
      ...(request.systemInstruction
        ? { systemInstruction: { parts: [{ text: request.systemInstruction }] } }
        : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    };
  }

  async generate(request: LlmGenerateRequest, signal?: AbortSignal): Promise<LlmGenerateResponse> {
    const model = this.resolveModel(request.task, request.model);
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        body: JSON.stringify(this.buildPayload(request)),
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        method: 'POST',
        redirect: 'error',
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) {
        throw new LlmProviderError('Requisição ao Gemini cancelada ou expirada.', 'TIMEOUT', 504);
      }
      throw new LlmProviderError('Falha de rede ao contatar Gemini API.', 'NETWORK', 502);
    }

    const body = (await response.json().catch(() => ({}))) as GeminiResponsePayload;
    if (!response.ok) {
      throw new LlmProviderError(
        `Erro na Gemini API: HTTP ${response.status}`,
        response.status === 401 || response.status === 403 ? 'AUTH' : 'UPSTREAM',
        response.status >= 400 && response.status < 600 ? response.status : 502,
      );
    }

    const inputTokens = body.usageMetadata?.promptTokenCount;
    const outputTokens = body.usageMetadata?.candidatesTokenCount;

    return {
      model,
      provider: this.name,
      text: extractGeminiText(body),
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
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        body: JSON.stringify(this.buildPayload(request)),
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        method: 'POST',
        redirect: 'error',
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) {
        throw new LlmProviderError('Stream do Gemini cancelado ou expirado.', 'TIMEOUT', 504);
      }
      throw new LlmProviderError('Falha de rede ao iniciar stream na Gemini API.', 'NETWORK', 502);
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      const errorCode = response.status === 401 || response.status === 403 ? 'AUTH' : 'UPSTREAM';
      throw new LlmProviderError(
        `Erro no stream da Gemini API: HTTP ${response.status}`,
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

      let parsed: GeminiResponsePayload;
      try {
        parsed = JSON.parse(jsonPart) as GeminiResponsePayload;
      } catch {
        throw new LlmProviderError(
          'Evento SSE malformado recebido da Gemini API.',
          'UPSTREAM',
          502,
        );
      }
      if (parsed.error?.message) {
        throw new LlmProviderError('Erro durante o stream da Gemini API.', 'UPSTREAM', 502);
      }
      const text = extractGeminiText(parsed);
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

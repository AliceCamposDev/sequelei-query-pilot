export type LlmTask = 'plan_optimization' | 'sql_generation';

export interface LlmMessage {
  content: string;
  role: 'assistant' | 'user';
}

export interface LlmGenerateRequest {
  maxOutputTokens?: number;
  messages: readonly LlmMessage[];
  model?: string;
  systemInstruction?: string;
  task?: LlmTask;
  temperature?: number;
}

export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface LlmGenerateResponse {
  model: string;
  provider: string;
  text: string;
  usage?: LlmUsage;
}

export interface LlmStreamChunk {
  done: boolean;
  model: string;
  provider: string;
  text: string;
}

/**
 * Contrato desacoplado de provedores de LLM para o Sequelei Agent Proxy (ADR-0004).
 * Permite alternar entre Gemini, OpenAI, Claude ou LLMs locais sem alterar o servidor ou a UI.
 */
export interface LlmProvider {
  readonly complexModel: string;
  readonly defaultModel: string;
  readonly name: string;

  generate(request: LlmGenerateRequest, signal?: AbortSignal): Promise<LlmGenerateResponse>;
  resolveModel(task?: LlmTask, explicitModel?: string): string;
  stream(request: LlmGenerateRequest, signal?: AbortSignal): AsyncIterable<LlmStreamChunk>;
}

export class LlmProviderError extends Error {
  readonly code: 'AUTH' | 'CONFIG' | 'NETWORK' | 'TIMEOUT' | 'UPSTREAM';
  readonly statusCode: number;

  constructor(
    message: string,
    code: 'AUTH' | 'CONFIG' | 'NETWORK' | 'TIMEOUT' | 'UPSTREAM',
    statusCode = 502,
  ) {
    super(message);
    this.name = 'LlmProviderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function assertUpstreamTls(baseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new LlmProviderError(`URL de provedor LLM inválida: ${baseUrl}`, 'CONFIG', 500);
  }

  if (parsed.username || parsed.password) {
    throw new LlmProviderError(
      'Credenciais embutidas na URL do provedor LLM não são permitidas.',
      'CONFIG',
      500,
    );
  }

  if (parsed.protocol === 'https:') {
    return;
  }

  if (parsed.protocol === 'http:' && isLocalhostUrl(baseUrl)) {
    return;
  }

  throw new LlmProviderError(
    `TLS (https://) é obrigatório para provedores LLM remotos (${parsed.hostname}).`,
    'CONFIG',
    500,
  );
}

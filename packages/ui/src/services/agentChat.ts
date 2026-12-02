import type { AgentTaskMode } from '../store/chatSlice';

export interface AgentMessagePayload {
  messages: Array<{ content: string; role: 'assistant' | 'user' }>;
  model?: string;
  requestId: string;
  systemInstruction?: string;
  task: AgentTaskMode;
}

export interface AgentStreamDelta {
  delta: string;
  done: boolean;
  model?: string;
  provider?: string;
  reconnected?: boolean;
  requestId?: string;
}

export interface SendAgentResult {
  attempts: number;
  model: string;
  provider: string;
  text: string;
}

export interface AgentStreamCallbacks {
  onDelta: (chunk: AgentStreamDelta, replaceText?: boolean) => void;
  onReconnect?: (attempt: number) => void;
}

export type AgentStreamTransport = (
  payload: AgentMessagePayload,
  onDelta: (chunk: AgentStreamDelta) => void,
  signal?: AbortSignal,
) => Promise<SendAgentResult>;

export interface SendAgentOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  transport?: AgentStreamTransport;
}

/**
 * Máximo de 1 retry em camada única (quando o backend Tauri está ativo, o retry fica
 * exclusivamente no Rust e o frontend usa 0 retries para evitar amplificação de chamadas).
 */
export const DEFAULT_AGENT_MAX_RETRIES = 1;
export const DEFAULT_AGENT_RETRY_DELAY_MS = 150;

type TauriEventUnlisten = () => void;
type TauriEventListen = <T>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<TauriEventUnlisten>;

interface TauriGlobal {
  core?: {
    invoke?: <T>(command: string, payload?: unknown) => Promise<T>;
  };
  event?: {
    listen?: TauriEventListen;
  };
}

function getTauriGlobal(): TauriGlobal | undefined {
  return (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
}

/**
 * Identifica erros definitivos (4xx, 429, cota/orçamento, autenticação, validação)
 * que NUNCA devem ser reenviados para evitar consumo desnecessário de tokens.
 */
export function isNonRetryableAgentError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  if (!message) return false;

  return (
    /\bstatus\s+http\s+4\d\d\b/.test(message) ||
    /\bhttp\s+4\d\d\b/.test(message) ||
    /\b429\b/.test(message) ||
    /\b40[0134]\b/.test(message) ||
    /\b413\b/.test(message) ||
    message.includes('quota') ||
    message.includes('cota') ||
    message.includes('rate limit') ||
    message.includes('limite de requisições') ||
    message.includes('orçamento diário') ||
    message.includes('agent_proxy_api_token') ||
    message.includes('autenticação obrigatória') ||
    message.includes('allowlist') ||
    message.includes('excede o limite') ||
    message.includes('excede o teto')
  );
}

/**
 * Transporte padrão: usa o comando Tauri `send_agent_message` (com eventos `agent-chat-chunk`),
 * ou fallback determinístico offline quando fora do shell Tauri (ex.: preview/testes locais).
 */
export const defaultAgentTransport: AgentStreamTransport = async (payload, onDelta) => {
  const tauri = getTauriGlobal();
  const invoke = tauri?.core?.invoke;

  if (invoke) {
    let unlisten: TauriEventUnlisten | undefined;
    let receivedStreamDelta = false;

    if (tauri?.event?.listen) {
      try {
        unlisten = await tauri.event.listen<AgentStreamDelta>('agent-chat-chunk', (event) => {
          if (event.payload.requestId && event.payload.requestId !== payload.requestId) {
            return;
          }
          receivedStreamDelta = true;
          onDelta(event.payload);
        });
      } catch {
        // Sem permissão de event.listen: segue chamando send_agent_message e entrega resposta completa
        unlisten = undefined;
      }
    }

    try {
      const response = await invoke<
        | {
            attempts?: number;
            model?: string;
            provider?: string;
            text?: string;
          }
        | undefined
      >('send_agent_message', { payload });

      if (response && typeof response.text === 'string') {
        if (!receivedStreamDelta) {
          onDelta({
            delta: response.text,
            done: true,
            ...(response.model ? { model: response.model } : {}),
            ...(response.provider ? { provider: response.provider } : {}),
            requestId: payload.requestId,
          });
        }
        return {
          attempts: response.attempts ?? 1,
          model: response.model ?? 'gemini-3.8-flash',
          provider: response.provider ?? 'gemini',
          text: response.text,
        };
      }
    } finally {
      unlisten?.();
    }
  }

  // Fallback local quando nenhum agent-proxy/Tauri handler está conectado
  const lastUserMessage = [...payload.messages].reverse().find((m) => m.role === 'user');
  const rawQuestion =
    lastUserMessage?.content.split('Solicitação do usuário:\n').pop()?.trim() ?? '';
  const text = `Contexto recebido para consulta: "${rawQuestion}".`;

  onDelta({
    delta: text,
    done: true,
    model: payload.task === 'plan_optimization' ? 'gemini-3.8-pro' : 'gemini-3.8-flash',
    provider: 'local-fallback',
    requestId: payload.requestId,
  });

  return {
    attempts: 1,
    model: payload.task === 'plan_optimization' ? 'gemini-3.8-pro' : 'gemini-3.8-flash',
    provider: 'local-fallback',
    text,
  };
};

/**
 * Envia mensagem ao agente com suporte a streaming progressivo e reconexão em camada única
 * (máximo 1 retry em falhas transitórias; nunca repete erros 4xx/429/cota).
 */
export async function sendAgentMessageWithReconnect(
  payload: AgentMessagePayload,
  callbacks: AgentStreamCallbacks,
  options: SendAgentOptions = {},
): Promise<SendAgentResult> {
  const usingTauriBackend = !options.transport && Boolean(getTauriGlobal()?.core?.invoke);
  const defaultRetries = usingTauriBackend ? 0 : DEFAULT_AGENT_MAX_RETRIES;
  const maxRetries = Math.min(Math.max(0, options.maxRetries ?? defaultRetries), 1);
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_AGENT_RETRY_DELAY_MS;
  const transport = options.transport ?? defaultAgentTransport;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    const isReconnect = attempt > 1;
    let resetDoneForAttempt = false;

    if (isReconnect) {
      callbacks.onReconnect?.(attempt - 1);
    }

    try {
      const result = await transport(
        payload,
        (chunk) => {
          const shouldReplace = isReconnect && !resetDoneForAttempt;
          if (shouldReplace) {
            resetDoneForAttempt = true;
          }
          callbacks.onDelta(
            {
              ...chunk,
              reconnected: isReconnect || Boolean(chunk.reconnected),
            },
            shouldReplace,
          );
        },
        options.signal,
      );

      return {
        ...result,
        attempts: Math.max(attempt, result.attempts),
      };
    } catch (err) {
      lastError = err;
      if (options.signal?.aborted || isNonRetryableAgentError(err) || attempt > maxRetries) {
        break;
      }
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError ?? 'Stream interrompido após tentativas de reconexão.'));
}

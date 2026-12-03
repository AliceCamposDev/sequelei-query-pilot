import {
  detectAgentCapability,
  detectSqlAntiPatterns,
  explainSqlSteps,
  fixCommonSqlIssues,
  rewriteSqlAsCte,
} from '@sequelei/core';

import type { AgentTaskMode, ChatErrorKind } from '../store/chatSlice';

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
  malformed?: boolean;
  model: string;
  provider: string;
  text: string;
}

export interface ClassifiedAgentError {
  kind: ChatErrorKind;
  technicalMessage: string;
  userMessage: string;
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

export const MALFORMED_RESPONSE_FALLBACK_TEXT =
  'Não foi possível interpretar a resposta recebida do modelo (formato malformado ou vazio). Tente reformular sua pergunta ou verificar o SQL ativo.';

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
 * Classifica erros do agente/LLM em categorias amigáveis para exibição na UI (Dia 83):
 * - `rate_limit`: HTTP 429, cota ou orçamento diário atingido
 * - `offline`: serviço LLM/proxy fora do ar, erro de rede ou timeout
 * - `malformed`: resposta corrompida, vazia ou JSON malformado
 * - `unknown`: demais falhas técnicas
 */
export function classifyAgentError(error: unknown): ClassifiedAgentError {
  const technicalMessage = (
    error instanceof Error ? error.message : String(error ?? 'Erro desconhecido ao consultar a IA.')
  ).trim();
  const normalized = technicalMessage.toLowerCase();

  if (
    /\b429\b/.test(normalized) ||
    normalized.includes('rate limit') ||
    normalized.includes('too many requests') ||
    normalized.includes('limite de requisições') ||
    normalized.includes('orçamento diário') ||
    normalized.includes('quota') ||
    normalized.includes('cota')
  ) {
    return {
      kind: 'rate_limit',
      technicalMessage,
      userMessage:
        'Limite de requisições atingido (rate limit ou orçamento diário). Aguarde alguns instantes antes de tentar novamente.',
    };
  }

  if (
    normalized.includes('econnrefused') ||
    normalized.includes('os error 10061') ||
    normalized.includes('failed to fetch') ||
    normalized.includes('networkerror') ||
    normalized.includes('network error') ||
    normalized.includes('enotfound') ||
    normalized.includes('etimedout') ||
    normalized.includes('timeout') ||
    normalized.includes('timed out') ||
    normalized.includes('offline') ||
    normalized.includes('fora do ar') ||
    normalized.includes('indisponível') ||
    normalized.includes('unavailable') ||
    normalized.includes('conexão recusada') ||
    /\b50[234]\b/.test(normalized)
  ) {
    return {
      kind: 'offline',
      technicalMessage,
      userMessage:
        'O serviço de IA está temporariamente fora do ar ou inacessível. Verifique a conexão com o agent-proxy e tente novamente.',
    };
  }

  if (
    normalized.includes('malform') ||
    normalized.includes('invalid json') ||
    normalized.includes('unexpected token') ||
    normalized.includes('unexpected end of json') ||
    normalized.includes('resposta vazia') ||
    normalized.includes('formato inválido')
  ) {
    return {
      kind: 'malformed',
      technicalMessage,
      userMessage:
        'A resposta recebida do modelo veio malformada. Aplicamos um fallback seguro — tente reformular sua pergunta.',
    };
  }

  return {
    kind: 'unknown',
    technicalMessage,
    userMessage: technicalMessage || 'Não foi possível concluir a consulta ao assistente de IA.',
  };
}

/**
 * Valida o texto retornado pelo modelo e aplica fallback seguro quando vier vazio,
 * não-string, com bytes NUL ou JSON corrompido/sem conteúdo útil.
 */
export function normalizeAgentResponseText(raw: unknown): { malformed: boolean; text: string } {
  if (typeof raw !== 'string') {
    return { malformed: true, text: MALFORMED_RESPONSE_FALLBACK_TEXT };
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\u0000')) {
    return { malformed: true, text: MALFORMED_RESPONSE_FALLBACK_TEXT };
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed === null || typeof parsed !== 'object') {
        return { malformed: true, text: MALFORMED_RESPONSE_FALLBACK_TEXT };
      }
      if (Array.isArray(parsed)) {
        return { malformed: true, text: MALFORMED_RESPONSE_FALLBACK_TEXT };
      }
      const record = parsed as Record<string, unknown>;
      const extracted =
        typeof record.text === 'string' && record.text.trim()
          ? record.text.trim()
          : typeof record.content === 'string' && record.content.trim()
            ? record.content.trim()
            : null;
      if (extracted) {
        return { malformed: false, text: extracted };
      }
      return { malformed: true, text: MALFORMED_RESPONSE_FALLBACK_TEXT };
    } catch {
      return { malformed: true, text: MALFORMED_RESPONSE_FALLBACK_TEXT };
    }
  }

  return { malformed: false, text: raw };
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

function extractActiveSqlFromPrompt(content: string): string {
  const match =
    /(?:Query ativa no editor|SQL ativo no editor):\s*```sql\s*\r?\n([\s\S]*?)```/i.exec(content);
  return match?.[1]?.trim() ?? '';
}

function buildLocalCapabilityFallback(question: string, activeSql: string): string {
  const capability = detectAgentCapability(question);

  if (capability === 'explain' && activeSql) {
    const steps = explainSqlSteps(activeSql);
    return ['Explicação passo a passo da consulta ativa:', ...steps].join('\n');
  }

  if (capability === 'fix' && activeSql) {
    const fixed = fixCommonSqlIssues(activeSql);
    const notes =
      fixed.fixes.length > 0
        ? fixed.fixes.map((item) => `- ${item}`).join('\n')
        : '- Consulta revisada e normalizada para SQL Server (T-SQL).';
    return ['Versão corrigida da consulta:', notes, '', '```sql', fixed.fixedSql, '```'].join('\n');
  }

  if (capability === 'rewrite_cte' && activeSql) {
    const cteSql = rewriteSqlAsCte(activeSql);
    return ['Reescrita equivalente usando CTE:', '```sql', cteSql, '```'].join('\n');
  }

  if (capability === 'detect_antipatterns' && activeSql) {
    const findings = detectSqlAntiPatterns(activeSql);
    if (findings.length === 0) {
      return 'Nenhum anti-pattern crítico foi identificado na consulta ativa.';
    }
    const items = findings.map(
      (item, index) =>
        `${index + 1}. **${item.code}** (${item.severity}): ${item.detail} Sugestão: ${item.suggestion}`,
    );
    return ['Anti-patterns detectados na consulta ativa:', ...items].join('\n');
  }

  return `Contexto recebido para consulta: "${question}".`;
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

      // Quando o bridge Tauri mock/parcial não implementa `send_agent_message` (retorna undefined),
      // cai para o fallback determinístico local em vez de exibir erro de resposta malformada.
      if (response !== undefined) {
        const normalized = normalizeAgentResponseText(response?.text);
        const model = response?.model ?? 'gemini-3.8-flash';
        const provider = response?.provider ?? 'gemini';

        if (!receivedStreamDelta || normalized.malformed) {
          onDelta({
            delta: normalized.text,
            done: true,
            model,
            provider,
            requestId: payload.requestId,
          });
        }

        return {
          attempts: response?.attempts ?? 1,
          ...(normalized.malformed ? { malformed: true } : {}),
          model,
          provider,
          text: normalized.text,
        };
      }
    } finally {
      unlisten?.();
    }
  }

  // Fallback local quando nenhum agent-proxy/Tauri handler está conectado
  const lastUserMessage = [...payload.messages].reverse().find((m) => m.role === 'user');
  const fullContent = lastUserMessage?.content ?? '';
  const rawQuestion = fullContent.split('Solicitação do usuário:\n').pop()?.trim() ?? '';
  const activeSql = extractActiveSqlFromPrompt(fullContent);
  const text = buildLocalCapabilityFallback(rawQuestion, activeSql);
  const model = payload.task === 'plan_optimization' ? 'gemini-3.8-pro' : 'gemini-3.8-flash';

  onDelta({
    delta: text,
    done: true,
    model,
    provider: 'local-fallback',
    requestId: payload.requestId,
  });

  return {
    attempts: 1,
    model,
    provider: 'local-fallback',
    text,
  };
};

/**
 * Envia mensagem ao agente com suporte a streaming progressivo, normalização de resposta
 * malformada (fallback seguro) e reconexão em camada única (máximo 1 retry em falhas
 * transitórias; nunca repete erros 4xx/429/cota).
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

      const safeResult =
        result && typeof result === 'object'
          ? result
          : ({
              attempts: attempt,
              model: payload.task === 'plan_optimization' ? 'gemini-3.8-pro' : 'gemini-3.8-flash',
              provider: 'unknown',
              text: '',
            } as SendAgentResult);

      const normalized = normalizeAgentResponseText(safeResult.text);
      const isMalformed = Boolean(safeResult.malformed) || normalized.malformed;

      if (isMalformed) {
        callbacks.onDelta(
          {
            delta: normalized.text,
            done: true,
            model: safeResult.model || 'unknown',
            provider: safeResult.provider || 'unknown',
            reconnected: isReconnect,
            requestId: payload.requestId,
          },
          true,
        );
      }

      return {
        ...safeResult,
        attempts: Math.max(attempt, safeResult.attempts ?? 1),
        ...(isMalformed ? { malformed: true } : {}),
        text: normalized.text,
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

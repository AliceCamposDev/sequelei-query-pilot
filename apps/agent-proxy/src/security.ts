import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const DEFAULT_RATE_LIMIT_MAX = 30;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024; // 128 KiB
export const DEFAULT_MAX_INPUT_CHARS = 64_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 2_048;
export const DEFAULT_HARD_MAX_OUTPUT_TOKENS = 4_096;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 4;
export const DEFAULT_DAILY_REQUEST_BUDGET = 200;
export const DEFAULT_DAILY_TOKEN_BUDGET = 500_000;

export interface TlsCredentials {
  cert: string;
  key: string;
}

export interface AgentProxySecurityConfig {
  allowedModels: string[];
  allowInsecureLocalhost: boolean;
  dailyRequestBudget: number;
  dailyTokenBudget: number;
  defaultMaxOutputTokens: number;
  hardMaxOutputTokens: number;
  host: string;
  maxBodyBytes: number;
  maxConcurrentRequests: number;
  maxInputChars: number;
  port: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  requestTimeoutMs: number;
  tls?: TlsCredentials;
  validTokens: string[];
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface DailyBudgetCheckResult {
  allowed: boolean;
  reason?: string;
  remainingRequests: number;
  remainingTokens: number;
  retryAfterSeconds: number;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

/**
 * Garante política de TLS obrigatório:
 * - Em qualquer host não-loopback, TLS é estritamente obrigatório.
 * - Mesmo em localhost, TLS é exigido a menos que `allowInsecureLocalhost` seja explicitamente `true`.
 */
export function validateServerTlsPolicy(config: {
  allowInsecureLocalhost?: boolean;
  host: string;
  tls?: TlsCredentials;
}): void {
  if (config.tls) {
    if (!config.tls.cert.trim() || !config.tls.key.trim()) {
      throw new Error('Configuração TLS inválida: cert e key são obrigatórios.');
    }
    return;
  }

  if (config.allowInsecureLocalhost && isLoopbackHost(config.host)) {
    return;
  }

  throw new Error(
    `TLS obrigatório para o agent-proxy no host '${config.host}'. Configure TLS_CERT_PATH e TLS_KEY_PATH.`,
  );
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Comparação timing-safe de Bearer token contra a lista de tokens autorizados.
 * Utiliza digest SHA-256 de tamanho fixo e percorre todos os tokens sem saída antecipada
 * para evitar oráculo de tamanho ou posição.
 */
export function authenticateBearerToken(
  authorizationHeader: string | undefined,
  validTokens: readonly string[],
): string | null {
  if (!authorizationHeader || validTokens.length === 0) {
    return null;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  const candidate = match?.[1]?.trim();
  if (!candidate) {
    return null;
  }

  const candidateDigest = sha256Digest(candidate);
  let matchedToken: string | null = null;
  for (const token of validTokens) {
    const tokenDigest = sha256Digest(token);
    if (timingSafeEqual(candidateDigest, tokenDigest) && matchedToken === null) {
      matchedToken = token;
    }
  }

  return matchedToken;
}

/**
 * Rate limiter por token com janela configurável e limpeza periódica de chaves expiradas.
 */
export class TokenRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastPrunedAt = 0;
  private readonly maxRequests: number;
  private readonly nowFn: () => number;
  private readonly windowMs: number;

  constructor(options: { maxRequests: number; nowFn?: () => number; windowMs: number }) {
    this.maxRequests = Math.max(1, options.maxRequests);
    this.windowMs = Math.max(1_000, options.windowMs);
    this.nowFn = options.nowFn ?? Date.now;
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  pruneExpired(now = this.nowFn()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.resetAt) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    this.lastPrunedAt = now;
    return removed;
  }

  consume(tokenKey: string): RateLimitResult {
    const now = this.nowFn();
    if (now - this.lastPrunedAt >= this.windowMs || this.buckets.size >= 256) {
      this.pruneExpired(now);
    }

    const existing = this.buckets.get(tokenKey);

    if (!existing || now >= existing.resetAt) {
      this.buckets.set(tokenKey, { count: 1, resetAt: now + this.windowMs });
      return {
        allowed: true,
        remaining: Math.max(0, this.maxRequests - 1),
        retryAfterSeconds: 0,
      };
    }

    if (existing.count >= this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - existing.count),
      retryAfterSeconds: 0,
    };
  }
}

/**
 * Controla orçamento diário (UTC) de requisições e tokens para evitar consumo descontrolado da API.
 */
export class DailyBudgetTracker {
  private dayKey = '';
  private readonly maxDailyRequests: number;
  private readonly maxDailyTokens: number;
  private readonly nowFn: () => number;
  private requestsUsed = 0;
  private tokensUsed = 0;

  constructor(options: { maxDailyRequests: number; maxDailyTokens: number; nowFn?: () => number }) {
    this.maxDailyRequests = Math.max(1, options.maxDailyRequests);
    this.maxDailyTokens = Math.max(100, options.maxDailyTokens);
    this.nowFn = options.nowFn ?? Date.now;
  }

  private rollDayIfNeeded(now: number): void {
    const key = new Date(now).toISOString().slice(0, 10);
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.requestsUsed = 0;
      this.tokensUsed = 0;
    }
  }

  private secondsUntilNextUtcDay(now: number): number {
    const d = new Date(now);
    const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    return Math.max(1, Math.ceil((nextMidnight - now) / 1000));
  }

  getRemainingTokens(): number {
    const now = this.nowFn();
    this.rollDayIfNeeded(now);
    return Math.max(0, this.maxDailyTokens - this.tokensUsed);
  }

  reserve(estimatedInputTokens: number): DailyBudgetCheckResult {
    const now = this.nowFn();
    this.rollDayIfNeeded(now);

    const safeInput = Math.max(1, Math.ceil(estimatedInputTokens));

    if (this.requestsUsed + 1 > this.maxDailyRequests) {
      return {
        allowed: false,
        reason: 'Orçamento diário de requisições do agent-proxy excedido.',
        remainingRequests: 0,
        remainingTokens: Math.max(0, this.maxDailyTokens - this.tokensUsed),
        retryAfterSeconds: this.secondsUntilNextUtcDay(now),
      };
    }

    if (this.tokensUsed + safeInput > this.maxDailyTokens) {
      return {
        allowed: false,
        reason: 'Orçamento diário de tokens do agent-proxy excedido.',
        remainingRequests: Math.max(0, this.maxDailyRequests - this.requestsUsed),
        remainingTokens: Math.max(0, this.maxDailyTokens - this.tokensUsed),
        retryAfterSeconds: this.secondsUntilNextUtcDay(now),
      };
    }

    this.requestsUsed += 1;
    this.tokensUsed += safeInput;

    return {
      allowed: true,
      remainingRequests: Math.max(0, this.maxDailyRequests - this.requestsUsed),
      remainingTokens: Math.max(0, this.maxDailyTokens - this.tokensUsed),
      retryAfterSeconds: 0,
    };
  }

  recordAdditionalTokens(tokens: number): void {
    const now = this.nowFn();
    this.rollDayIfNeeded(now);
    if (tokens > 0 && Number.isFinite(tokens)) {
      this.tokensUsed += Math.ceil(tokens);
    }
  }

  refund(tokensToRefund: number, refundRequest = false): void {
    const now = this.nowFn();
    this.rollDayIfNeeded(now);
    if (tokensToRefund > 0 && Number.isFinite(tokensToRefund)) {
      this.tokensUsed = Math.max(0, this.tokensUsed - Math.floor(tokensToRefund));
    }
    if (refundRequest) {
      this.requestsUsed = Math.max(0, this.requestsUsed - 1);
    }
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function loadSecurityConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): AgentProxySecurityConfig {
  const host = (env.AGENT_PROXY_HOST ?? '127.0.0.1').trim();
  const port = parsePositiveInt(env.AGENT_PROXY_PORT, 8787);
  const rawTokens =
    (env.AGENT_PROXY_TOKENS?.trim() ? env.AGENT_PROXY_TOKENS : undefined) ??
    env.AGENT_PROXY_API_TOKEN ??
    '';
  const validTokens = rawTokens
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const allowedModels = (env.AGENT_PROXY_ALLOWED_MODELS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const hardMaxOutputTokens = parsePositiveInt(
    env.AGENT_PROXY_MAX_OUTPUT_TOKENS,
    DEFAULT_HARD_MAX_OUTPUT_TOKENS,
  );
  const defaultMaxOutputTokens = Math.min(
    parsePositiveInt(env.AGENT_PROXY_DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
    hardMaxOutputTokens,
  );

  const certPath = env.TLS_CERT_PATH?.trim();
  const keyPath = env.TLS_KEY_PATH?.trim();
  if ((certPath && !keyPath) || (!certPath && keyPath)) {
    throw new Error('Configuração TLS parcial: defina ambos TLS_CERT_PATH e TLS_KEY_PATH.');
  }
  const tls =
    certPath && keyPath
      ? {
          cert: readFileSync(certPath, 'utf8'),
          key: readFileSync(keyPath, 'utf8'),
        }
      : undefined;

  return {
    allowedModels,
    allowInsecureLocalhost: (env.ALLOW_INSECURE_LOCALHOST ?? 'false').toLowerCase() === 'true',
    dailyRequestBudget: parsePositiveInt(
      env.AGENT_PROXY_DAILY_REQUEST_BUDGET,
      DEFAULT_DAILY_REQUEST_BUDGET,
    ),
    dailyTokenBudget: parsePositiveInt(
      env.AGENT_PROXY_DAILY_TOKEN_BUDGET,
      DEFAULT_DAILY_TOKEN_BUDGET,
    ),
    defaultMaxOutputTokens,
    hardMaxOutputTokens,
    host,
    maxBodyBytes: parsePositiveInt(env.AGENT_PROXY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    maxConcurrentRequests: parsePositiveInt(
      env.AGENT_PROXY_MAX_CONCURRENCY,
      DEFAULT_MAX_CONCURRENT_REQUESTS,
    ),
    maxInputChars: parsePositiveInt(env.AGENT_PROXY_MAX_INPUT_CHARS, DEFAULT_MAX_INPUT_CHARS),
    port,
    rateLimitMax: parsePositiveInt(env.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX),
    rateLimitWindowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, DEFAULT_RATE_LIMIT_WINDOW_MS),
    requestTimeoutMs: parsePositiveInt(env.REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    ...(tls ? { tls } : {}),
    validTokens,
  };
}

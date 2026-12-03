import {
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_PRO_MODEL,
  GeminiLlmProvider,
} from './gemini-provider.ts';
import { OpenAiCompatibleProvider } from './openai-compatible-provider.ts';
import { LlmProviderError, type LlmProvider } from './provider.ts';

export type ProviderEnv = Record<string, string | undefined>;

/**
 * Instancia o provedor de LLM exclusivamente a partir de variáveis de ambiente do servidor.
 *
 * Padrão: `gemini` (`gemini-2.5-flash` para geração rápida de SQL e `gemini-2.5-pro`
 * para otimização de planos de execução complexos).
 * Também suporta `openai-compatible`, `openai`, `local` e `ollama`.
 */
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function createLlmProviderFromEnv(
  env: ProviderEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): LlmProvider {
  const providerKind = (nonEmpty(env.LLM_PROVIDER) ?? 'gemini').toLowerCase();

  if (providerKind === 'gemini') {
    const apiKey = env.GEMINI_API_KEY ?? '';
    const baseUrl = nonEmpty(env.GEMINI_BASE_URL);
    return new GeminiLlmProvider({
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      complexModel: nonEmpty(env.GEMINI_PRO_MODEL) ?? DEFAULT_GEMINI_PRO_MODEL,
      defaultModel: nonEmpty(env.GEMINI_MODEL) ?? DEFAULT_GEMINI_FLASH_MODEL,
      fetchImpl,
    });
  }

  if (
    providerKind === 'openai-compatible' ||
    providerKind === 'openai' ||
    providerKind === 'local' ||
    providerKind === 'ollama'
  ) {
    const defaultBaseUrl =
      providerKind === 'local' || providerKind === 'ollama'
        ? 'http://127.0.0.1:11434/v1'
        : 'https://api.openai.com/v1';

    const apiKey = nonEmpty(env.LLM_API_KEY) ?? nonEmpty(env.OPENAI_API_KEY);
    const complexModel = nonEmpty(env.LLM_PRO_MODEL);

    return new OpenAiCompatibleProvider({
      ...(apiKey ? { apiKey } : {}),
      baseUrl: nonEmpty(env.LLM_BASE_URL) ?? defaultBaseUrl,
      ...(complexModel ? { complexModel } : {}),
      defaultModel:
        nonEmpty(env.LLM_MODEL) ??
        (providerKind === 'openai' ? 'gpt-4o-mini' : 'qwen2.5-coder:14b'),
      fetchImpl,
      name: providerKind,
    });
  }

  throw new LlmProviderError(
    `LLM_PROVIDER não suportado: '${providerKind}'. Use 'gemini', 'openai-compatible', 'openai', 'local' ou 'ollama'.`,
    'CONFIG',
    500,
  );
}

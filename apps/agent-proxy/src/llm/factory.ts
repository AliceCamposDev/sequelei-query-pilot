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
export function createLlmProviderFromEnv(
  env: ProviderEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): LlmProvider {
  const providerKind = (env.LLM_PROVIDER ?? 'gemini').trim().toLowerCase();

  if (providerKind === 'gemini') {
    const apiKey = env.GEMINI_API_KEY ?? '';
    return new GeminiLlmProvider({
      apiKey,
      ...(env.GEMINI_BASE_URL ? { baseUrl: env.GEMINI_BASE_URL } : {}),
      complexModel: env.GEMINI_PRO_MODEL ?? DEFAULT_GEMINI_PRO_MODEL,
      defaultModel: env.GEMINI_MODEL ?? DEFAULT_GEMINI_FLASH_MODEL,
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

    return new OpenAiCompatibleProvider({
      ...(env.LLM_API_KEY || env.OPENAI_API_KEY
        ? { apiKey: env.LLM_API_KEY ?? env.OPENAI_API_KEY ?? '' }
        : {}),
      baseUrl: env.LLM_BASE_URL ?? defaultBaseUrl,
      ...(env.LLM_PRO_MODEL ? { complexModel: env.LLM_PRO_MODEL } : {}),
      defaultModel:
        env.LLM_MODEL ?? (providerKind === 'openai' ? 'gpt-4o-mini' : 'qwen2.5-coder:14b'),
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

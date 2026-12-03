import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLlmProviderFromEnv } from './llm/factory.ts';
import { isLoopbackHost, loadSecurityConfigFromEnv } from './security.ts';
import { startAgentProxyServer } from './server.ts';

function loadDotEnvIfPresent(): void {
  const loader = (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (typeof loader !== 'function') return;

  const candidates = [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      loader(candidate);
      return;
    }
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();

  const security = loadSecurityConfigFromEnv(process.env);
  const loopback = isLoopbackHost(security.host);

  if (security.validTokens.length === 0) {
    throw new Error(
      'Defina AGENT_PROXY_API_TOKEN (ou AGENT_PROXY_TOKENS) no ambiente (.env) antes de iniciar o agent-proxy.',
    );
  }

  const explicitInsecure = process.env.ALLOW_INSECURE_LOCALHOST?.trim().toLowerCase();
  const allowInsecureLocalhost =
    explicitInsecure !== undefined && explicitInsecure.length > 0
      ? explicitInsecure === 'true'
      : !security.tls && loopback && process.env.NODE_ENV !== 'production';

  const provider = createLlmProviderFromEnv(process.env);
  const running = await startAgentProxyServer({
    allowedModels: security.allowedModels,
    allowInsecureLocalhost,
    dailyRequestBudget: security.dailyRequestBudget,
    dailyTokenBudget: security.dailyTokenBudget,
    defaultMaxOutputTokens: security.defaultMaxOutputTokens,
    hardMaxOutputTokens: security.hardMaxOutputTokens,
    host: security.host,
    maxBodyBytes: security.maxBodyBytes,
    maxConcurrentRequests: security.maxConcurrentRequests,
    maxInputChars: security.maxInputChars,
    port: security.port,
    provider,
    rateLimitMax: security.rateLimitMax,
    rateLimitWindowMs: security.rateLimitWindowMs,
    requestTimeoutMs: security.requestTimeoutMs,
    ...(security.tls ? { tls: security.tls } : {}),
    validTokens: security.validTokens,
  });

  const shutdown = () => {
    void running.close().catch(() => undefined);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  console.log(
    `[sequelei-agent-proxy] ativo em ${running.url} | provider=${provider.name} | flash=${provider.defaultModel} | pro=${provider.complexModel} | maxOut=${security.defaultMaxOutputTokens}/${security.hardMaxOutputTokens} | dailyBudget=${security.dailyRequestBudget}req/${security.dailyTokenBudget}tok`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
const isEntrypoint = Boolean(process.argv[1] && resolve(process.argv[1]) === resolve(currentFile));
if (isEntrypoint) {
  void main().catch((err) => {
    console.error(
      '[sequelei-agent-proxy] falha ao iniciar:',
      err instanceof Error ? err.message : err,
    );
    process.exitCode = 1;
  });
}

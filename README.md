# Sequelei QueryPilot

> Ambiente de trabalho desktop para analistas e engenheiros de dados escreverem, entenderem e executarem consultas SQL Server com assistência de IA e proteção contra operações destrutivas.

O Sequelei QueryPilot reúne editor SQL profissional, explorador de objetos em tempo real, execução segura com grid virtualizado, análise de plano de execução e um assistente de IA que gera e valida T-SQL contra o schema do banco. O foco inicial é **Microsoft SQL Server 2016+**.

---

## Status do projeto

- **Fase 0 — Fundação:** concluída (monorepo pnpm, CI/CD, tokens de design, Stylelint/ESLint/Prettier, preview assinado).
- **Fase 1 — Núcleo SQL (`@sequelei/core`):** concluída com cobertura > 95% (tokenizer, classificador multi-comando/CTE/`SELECT INTO`/`IF`/`BEGIN`/`DECLARE`, injetor automático de `with (nolock)`, formatador T-SQL em minúsculas, motor de risco, construtor de prompts e validador de SQL contra schema).
- **Fase 2 — Editor, Explorador e Execução:** concluída (driver Rust `tiberius` + `deadpool`, cofre nativo `keyring`, introspecção `sys.*` com cache, Monaco Editor com temas dark/light, abas com recuperação de crash em SQLite, `execute_query` com cancelamento/timeout e biblioteca de queries salvas versionadas).
- **Fase 3 — Resultados, Planos, Auditoria e Segurança:** concluída (grid virtualizado 100k+ linhas, exportação CSV/JSON segura, `SHOWPLAN_XML` com destaque de operadores > 30% e sugestões de índice, logs de auditoria em SQLite + JSONL rotativo, proteção de ambiente `production` com confirmação dupla).
- **Fase 4 — Agente de IA (`apps/agent-proxy` + `<ChatPanel>`):** em andamento (interface `LlmProvider` desacoplada com Google Gemini `gemini-3.8-flash` / `gemini-3.8-pro` e suporte a provedores OpenAI-compatíveis/Ollama, streaming SSE com reconexão, extração de blocos SQL e validação automática de schema e risco).

---

## Principais recursos

### Editor, Explorador e Execução
- Editor **Monaco** com realce T-SQL, temas `dark`/`light`, múltiplas abas persistidas em SQLite e recuperação automática após crash.
- Explorador de objetos dinâmico (`sys.databases`, tabelas, views, procedures, colunas e FKs) com cache em memória (TTL de 5 min), filtro rápido e menu de contexto (`SELECT TOP 1000`, `Perguntar à IA`).
- Grid de resultados virtualizado (`@tanstack/react-virtual`) com suporte a conjuntos grandes, navegação por teclado, cópia de células/linhas/colunas e exportação **CSV (UTF-8 BOM)** e **JSON**.
- Análise de **Plano de Execução estimado** (`SHOWPLAN_XML`) destacando operadores com custo > 30% e sugestões de índices.
- Biblioteca local de **queries salvas** com histórico das últimas 10 versões.

### Segurança e Proteção de Banco de Dados
- **Classificação de risco multi-comando** (TypeScript + validação defensiva no backend Rust): inspeciona todas as instruções do batch (`;`, `GO` ou sem `;`), CTEs com escrita (`WITH ... DELETE/UPDATE/INSERT/MERGE`), `SELECT ... INTO`, `EXECUTE` e blocos `IF`/`BEGIN`/`DECLARE`.
- **Proteção de ambiente `production` e modo somente leitura:** o backend Rust resolve o ambiente real no SQLite e bloqueia comandos de escrita/DDL em produção sem confirmação explícita (`CONFIRMAR EM PRODUÇÃO`), além de suportar criação de banco com confirmação e allowlist estrita.
- **Teto de linhas em streaming:** coleta limitada no Rust (padrão `10.000` linhas, configurável até `100.000`) com sinalização `truncated: true` e aviso visual na UI para evitar OOM e sobrecarga no SQL Server.
- **Proteção do plano de execução:** bloqueia diretivas `SHOWPLAN*`, separadores `GO` e múltiplos comandos antes de ativar `SET SHOWPLAN_XML ON`.
- **Credenciais e auditoria:** senhas armazenadas exclusivamente no keyring nativo do SO (DPAPI / Keychain / libsecret), encapsuladas em `SecretString` com redação `[REDACTED]` e zeroização no `Drop`; literais `PASSWORD = '...'` e `SECRET = '...'` são redigidos antes de gravar em `execution_log` e `audit.jsonl`.
- **Exportação segura:** `save_file` aceita apenas nomes de arquivo sanitizados dentro de `<app_data_dir>/exports/` (rejeita caminhos absolutos e traversal) e a exportação CSV neutraliza fórmulas (*CSV Formula Injection*) preservando números negativos puros.

### Assistente de IA e Proteção de Cota
- **Arquitetura desacoplada (`LlmProvider` — [ADR-0004](docs/ADR-0004-escolha-do-llm.md)):** padrão Google Gemini (`gemini-3.8-flash` para geração rápida de SQL e `gemini-3.8-pro` para otimização de planos), com troca via variáveis de ambiente para OpenAI-compatível ou LLM local (Ollama, LM Studio, vLLM).
- **Proxy autenticado (`apps/agent-proxy`):** exige `AGENT_PROXY_API_TOKEN` configurado (sem fallback estático), comunicação loopback-only em HTTP local, validação anti-SSRF/CRLF no Rust e retry em camada única (máximo 1 retry, nunca repetindo erros 4xx/429/cota).
- **Controles de custo e tokens:** payload máximo de `128 KiB`, teto de entrada (`64.000` chars), `maxOutputTokens` padrão `2048` / máximo `4096`, allowlist de modelos, limite de concorrência (`4`), rate limit por token com limpeza de buckets expirados e orçamento diário de requisições e tokens.
- **Validação no `<ChatPanel>`:** limite `maxLength` com aviso de truncamento e inspeção automática de todos os blocos SQL gerados via `validateGeneratedSql` e `classifyRisk` antes de abrir no editor.

---

## Arquitetura

| Camada | Tecnologia |
| :--- | :--- |
| Aplicação desktop | Tauri 2 |
| Interface | React 19, TypeScript (strict), Vite |
| Estado | Redux Toolkit |
| Editor SQL | Monaco Editor |
| Backend local | Rust (`tokio`, `rusqlite`, `keyring`) |
| Driver SQL Server | `tiberius` + `deadpool` |
| Persistência local | SQLite (estado, histórico, auditoria e queries salvas) |
| Agente de IA | `apps/agent-proxy` (Node/TS) + `LlmProvider` (Gemini / OpenAI-compatible / Ollama) |
| Testes | Vitest, Testing Library, Cargo test e Playwright |

### Estrutura do monorepo

```text
packages/
  core/        Domínio puro: tokenizer, classificador, nolock, formatador, risco, prompt e validador SQL
  ui/          Interface React, Redux, Monaco Editor, grid virtualizado e ChatPanel
  db/          Contratos tipados e adaptadores de metadados
  desktop/     Shell Tauri 2 e backend Rust (SQL Server, keyring, SQLite, auditoria, exportação, agent IPC)
apps/
  agent-proxy/ Proxy HTTP/HTTPS + SSE autenticado para provedores de LLM
e2e/           Testes end-to-end com Playwright
docs/          ADRs e documentação técnica (ex.: ADR-0004, formato de prompt)
```

---

## Pré-requisitos

- **Node.js 22+** (ou 20+) com **Corepack** habilitado
- **pnpm 9** (`corepack pnpm`)
- **Rust e Cargo** (para o shell desktop Tauri e testes de integração Rust)
- **SQL Server 2016+** (opcional para testes de integração reais via `TEST_SQL_SERVER_CONN`)

---

## Começando

### 1. Instalar dependências

```powershell
corepack pnpm install
```

### 2. Configurar variáveis de ambiente do Agente de IA

Copie `.env.example` para `.env` na raiz do projeto (arquivo ignorado pelo Git) e preencha sua chave e um token forte para o proxy:

```powershell
Copy-Item .env.example .env
```

Campos essenciais no `.env`:

```env
LLM_PROVIDER=gemini
GEMINI_API_KEY=sua_chave_gemini_aqui
GEMINI_MODEL=gemini-3.8-flash
GEMINI_PRO_MODEL=gemini-3.8-pro
AGENT_PROXY_API_TOKEN=gere_um_token_aleatorio_forte
```

> Nunca commite o arquivo `.env` nem exponha `GEMINI_API_KEY` no frontend. O proxy e o backend Rust falham fechados se `AGENT_PROXY_API_TOKEN` não estiver definido.

### 3. Executar em desenvolvimento

Em um terminal, inicie o `agent-proxy`:

```powershell
corepack pnpm --filter @sequelei/agent-proxy dev
```

Em outro terminal, inicie o aplicativo desktop Tauri:

```powershell
corepack pnpm dev:desktop
```

### 4. Build de preview assinado

Configure `TAURI_SIGNING_PRIVATE_KEY` e execute:

```powershell
corepack pnpm build:preview
```

O workflow [Preview release](.github/workflows/preview.yml) gera artefatos para Windows, macOS e Linux (manual ou via tag `v0.0.1-alpha`).

---

## Comandos disponíveis

```powershell
corepack pnpm lint             # ESLint em todo o monorepo
corepack pnpm lint:styles      # Stylelint (paleta de tokens obrigatória)
corepack pnpm format           # Formata código e configuração com Prettier
corepack pnpm format:check     # Verifica formatação Prettier
corepack pnpm typecheck        # TypeScript strict (tsc --noEmit)
corepack pnpm test             # Testes unitários do @sequelei/core
corepack pnpm test:coverage    # Cobertura V8 do @sequelei/core (>= 95%)
corepack pnpm test:all         # Testes JS/TS (@sequelei/core, @sequelei/ui, @sequelei/agent-proxy)
corepack pnpm test:rust        # Testes unitários e de integração Rust (cargo test)
corepack pnpm test:e2e         # Testes E2E com Playwright
corepack pnpm run ci           # Pipeline completa local (typecheck, lint, styles, format, tests, rust, build)
corepack pnpm build            # Valida o build TypeScript
corepack pnpm dev:desktop      # Inicia o shell Tauri + Vite
```

> Use `corepack pnpm run ci`: `ci` é reservado pelo pnpm quando chamado sem `run`.

---

## Qualidade e CI

Cada push em `main` e pull request executa automaticamente via [.github/workflows/ci.yml](.github/workflows/ci.yml):

1. `pnpm lint` (ESLint)
2. `pnpm lint:styles` (Stylelint)
3. `pnpm typecheck` (`tsc --noEmit`)
4. `pnpm test:all` (`@sequelei/core`, `@sequelei/ui`, `@sequelei/agent-proxy`)
5. `pnpm test:rust` (`cargo test` multiplataforma)
6. `pnpm build`

O workflow [.github/workflows/e2e.yml](.github/workflows/e2e.yml) instala o Chromium e executa a suíte Playwright quando um pull request recebe o label `e2e`.

---

## Documentação técnica

- [ADR-0004 — Escolha do LLM e arquitetura desacoplada](docs/ADR-0004-escolha-do-llm.md)
- [Formato do prompt e validação de SQL do agente](docs/agent-prompt-format.md)
- [Tokens de design](docs/design-tokens.md)

---

## Contribuindo

Antes de abrir um pull request, execute:

```powershell
corepack pnpm format:check
corepack pnpm lint
corepack pnpm lint:styles
corepack pnpm typecheck
corepack pnpm test:all
corepack pnpm test:rust
```

O projeto segue **TDD**: toda nova regra ou correção de segurança deve vir acompanhada de testes automatizados de regressão.

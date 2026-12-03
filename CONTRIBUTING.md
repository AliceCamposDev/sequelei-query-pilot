# Guia de Contribuição — Sequelei QueryPilot

Obrigado pelo interesse em contribuir com o **Sequelei QueryPilot**! Este guia descreve a estrutura do repositório, o fluxo de desenvolvimento e os critérios obrigatórios antes de abrir um Pull Request.

---

## 1. Arquitetura do Monorepo

```text
sequelei-query-pilot/
├── packages/
│   ├── core/       # Motor SQL puro (TS): parser, formatter, nolock, risk, validator, prompts
│   ├── db/         # Tipos e contratos de metadados SQL Server
│   ├── ui/         # Interface React 19 + Redux Toolkit + Monaco + Virtual Grid
│   └── desktop/    # Shell Tauri v2 + backend Rust (tiberius, SQLite, keyring, audit, chat)
├── apps/
│   └── agent-proxy/# Proxy HTTP/SSE para provedores LLM (Gemini / OpenAI-compatible)
├── e2e/            # Testes end-to-end com Playwright
└── docs/           # Manuais, relatórios de qualidade/acessibilidade e especificações
```

---

## 2. Pré-requisitos e Setup Local

- **Node.js** 20+ e **pnpm 9.15** (via `corepack enable`)
- **Rust** (stable, `cargo`) + dependências do Tauri v2 para compilar `packages/desktop/src-tauri`
- *(Opcional)* **Docker** com SQL Server para testes de integração reais (`SQLSERVER_TEST_CONNECTION`)

```bash
# Instalar dependências
corepack pnpm install

# Copiar variáveis de exemplo (nunca commitar .env)
cp .env.example .env

# Rodar UI em desenvolvimento
corepack pnpm --filter @sequelei/ui dev

# Rodar proxy do agente de IA
corepack pnpm --filter @sequelei/agent-proxy dev

# Rodar aplicativo desktop Tauri
corepack pnpm dev:desktop
```

---

## 3. Regras de Engenharia e Qualidade

Seguimos **TDD (Test-Driven Development)** e mantemos gates rígidos no CI:

1. **Cobertura mínima:** `@sequelei/core` exige **≥ 95%** em statements, branches, functions e lines.
2. **Tipagem estrita:** TypeScript com `strict: true`, `exactOptionalPropertyTypes: true` e `noUncheckedIndexedAccess: true`. Evite `any`.
3. **Design Tokens obrigatórios:** nunca use cores hexadecimais (`#fff`) ou `rgb()` diretamente em `packages/ui/src/**/*.css`. Utilize exclusivamente tokens definidos em `packages/ui/src/styles/tokens.css` (verificado pelo plugin Stylelint customizado).
4. **Acessibilidade WCAG 2.1 AA:** toda tela ou modal novo deve ser auditado com `axe-core` em `packages/ui/src/accessibility.spec.tsx` e operar 100% via teclado.
5. **Segurança inegociável:**
   - Chaves de API de LLM ficam exclusivamente no `agent-proxy` (nunca no frontend/cliente).
   - Caminhos de exportação e backup devem ser relativos e confinados a `<app_data_dir>`.
   - Comandos destrutivos e ambiente `production` exigem confirmação explícita tanto na UI quanto no backend Rust.
   - Nunca faça commit de `.env`, credenciais ou tokens.

---

## 4. Comandos de Verificação (Antes do PR)

Execute todos os checks localmente antes de enviar seu Pull Request:

```bash
corepack pnpm format:check
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm lint:styles
corepack pnpm test:coverage
corepack pnpm test:all
corepack pnpm test:rust
```

Para rodar os testes E2E com Playwright (requer navegadores instalados via `pnpm exec playwright install`):

```bash
corepack pnpm test:e2e
```

---

## 5. Convenção de Commits e Pull Requests

- Utilize **Conventional Commits** (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `perf:`, `chore:`).
- Mantenha PRs focados em um escopo coeso, descrevendo:
  - Problema resolvido ou funcionalidade adicionada;
  - Testes adicionados/atualizados (incluindo regressão de prompts em `packages/core/agent-quality.spec.ts` se mexer em prompts);
  - Evidência de que todos os checks de CI passaram.

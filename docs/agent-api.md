# Documentação da API do Agente de IA (`agent-proxy` e Tauri IPC)

Este documento especifica os contratos HTTP/SSE do serviço **`apps/agent-proxy`**, a camada IPC Tauri (`send_agent_message`), os controles de segurança/orçamento e o tratamento de erros do assistente de IA do **Sequelei QueryPilot**.

---

## 1. Arquitetura de Fluxo

```text
[React ChatPanel]
   │ buildPrompt() (@sequelei/core)
   ▼
[Tauri IPC: send_agent_message]  ── eventos SSE ──►  window event "agent-chat-chunk"
   │ HTTP/1.1 + Bearer Token (lido exclusivamente do ambiente Rust)
   ▼
[apps/agent-proxy]  (validação, allowlist, concorrência, rate limit, orçamento diário)
   │
   ▼
[Provedor LLM: Gemini / OpenAI-compatible / Ollama local]
```

> **Princípio de segurança:** o frontend **nunca** envia `proxy_url`, `api_token` ou chaves de provedor LLM. O backend Rust lê `AGENT_PROXY_URL` (restrito a `http://` em loopback com validação pós-conexão do IP resolvido contra DNS rebinding) e `AGENT_PROXY_API_TOKEN` exclusivamente do ambiente do processo (fallback `.env` apenas em builds `debug_assertions`).

---

## 2. Endpoints HTTP do `agent-proxy`

Base URL padrão em desenvolvimento: `http://127.0.0.1:8787` (`AGENT_PROXY_HOST` / `AGENT_PROXY_PORT`).

### 2.1 `GET /health`

Retorna o status do proxy, provedor, modelos configurados e estado de TLS (sem expor segredos).

**Resposta `200 OK`:**

```json
{
  "complexModel": "gemini-3.8-pro",
  "defaultModel": "gemini-3.8-flash",
  "provider": "gemini",
  "status": "ok",
  "tls": false
}
```

### 2.2 `POST /v1/chat` (resposta JSON completa)

Executa uma geração síncrona e retorna o payload JSON consolidado do provedor (`{ text, model, provider, usage? }`).

### 2.3 `POST /v1/chat/stream` (streaming SSE)

Inicia uma geração em streaming (**Server-Sent Events — `text/event-stream`**) com cancelamento cooperativo de upstream via `AbortController`.

#### Headers obrigatórios (`POST /v1/chat` e `POST /v1/chat/stream`)

| Header | Valor |
| --- | --- |
| `Content-Type` | `application/json` |
| `Authorization` | `Bearer <AGENT_PROXY_API_TOKEN>` |

#### Payload JSON (Request)

```json
{
  "task": "sql_generation",
  "model": "gemini-3.8-flash",
  "maxOutputTokens": 2048,
  "temperature": 0.2,
  "systemInstruction": "Você é o assistente SQL Server do Sequelei QueryPilot...",
  "messages": [
    {
      "role": "user",
      "content": "Schema do banco SequeleiERP:\n- dbo.Pedidos [SELECIONADA] (Id int pk, Cidade nvarchar(80), Total decimal(18,2))\n\nSolicitação do usuário:\nFaturamento por cidade"
    }
  ]
}
```

| Campo | Tipo | Obrigatório | Descrição |
| --- | --- | --- | --- |
| `task` | `"sql_generation" \| "plan_optimization"` | Não (padrão `"sql_generation"`) | Seleciona o modelo padrão (Flash para SQL rápido; Pro para otimização de plano). |
| `model` | `string` | Não | Sobrescreve o modelo, desde que esteja na allowlist configurada (`AGENT_PROXY_ALLOWED_MODELS`). |
| `maxOutputTokens` | `number` | Não | Inteiro ≥ 1; padrão `2048`, limitado ao teto `AGENT_PROXY_MAX_OUTPUT_TOKENS` (`4096`) e ao saldo restante do orçamento diário. |
| `temperature` | `number` | Não | Opcional entre `0` e `2`. |
| `systemInstruction` | `string` | Não | Instrução de sistema gerada por `buildPrompt()` no `@sequelei/core`. |
| `messages` | `Array<{ role: "user" \| "assistant"; content: string }>` | Sim (ou `prompt`) | Histórico e turno atual do usuário (sujeito ao teto de caracteres de entrada). |
| `prompt` | `string` | Alternativa a `messages` | Atalho para envio de turno único do usuário. |

#### Resposta Streaming (`POST /v1/chat/stream` — `text/event-stream`)

Cada evento SSE usa `event: delta` durante a geração, `event: done` no encerramento normal ou `event: error` em falha mid-stream:

```text
event: delta
data: {"text":"Aqui está a consulta:\n```sql\nselect Cidade, sum(Total) as Faturamento\n","done":false,"model":"gemini-3.8-flash","provider":"gemini"}

event: delta
data: {"text":"from dbo.Pedidos with (nolock)\ngroup by Cidade;\n```","done":false,"model":"gemini-3.8-flash","provider":"gemini"}

event: done
data: {"text":"","done":true,"model":"gemini-3.8-flash","provider":"gemini"}
```

Em caso de erro durante o streaming:

```text
event: error
data: {"error":"Mensagem segura de erro","statusCode":502}
```

---

## 3. Controles de Segurança, Limites e Códigos HTTP

| Controle | Variável de Ambiente | Padrão | Código HTTP em violação |
| --- | --- | --- | --- |
| Autenticação Bearer (comparação constant-time via SHA-256) | `AGENT_PROXY_API_TOKEN` / `AGENT_PROXY_TOKENS` | Obrigatório (sem fallback) | `401 Unauthorized` |
| TLS obrigatório fora de loopback | `TLS_CERT_PATH` + `TLS_KEY_PATH` / `ALLOW_INSECURE_LOCALHOST` | Obrigatório fora de localhost | Falha no startup (fail-closed) |
| Tamanho máximo do corpo HTTP | `AGENT_PROXY_MAX_BODY_BYTES` | `131072` (128 KiB) | `413 Payload Too Large` |
| Teto de caracteres de entrada | `AGENT_PROXY_MAX_INPUT_CHARS` | `64000` caracteres | `413 Payload Too Large` |
| Allowlist de modelos | `AGENT_PROXY_ALLOWED_MODELS` | Modelos padrão do provedor | `400 Bad Request` |
| Tokens de saída | `AGENT_PROXY_DEFAULT_MAX_OUTPUT_TOKENS` / `AGENT_PROXY_MAX_OUTPUT_TOKENS` | `2048` / teto `4096` | `400 Bad Request` (< 1) ou clamp no teto/orçamento |
| Limite de concorrência | `AGENT_PROXY_MAX_CONCURRENCY` | `4` requisições simultâneas | `429 Too Many Requests` |
| Rate limit por janela | `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `30` req / `60000` ms | `429 Too Many Requests` |
| Orçamento diário (com reserva e reembolso de tokens não usados) | `AGENT_PROXY_DAILY_REQUEST_BUDGET` / `AGENT_PROXY_DAILY_TOKEN_BUDGET` | `200` req / `500000` tokens | `429 Too Many Requests` |
| Timeout por requisição | `REQUEST_TIMEOUT_MS` | `60000` ms (60s) | `504 Gateway Timeout` |

---

## 4. Contrato IPC Tauri (`send_agent_message`)

Comando registrado em `packages/desktop/src-tauri/src/lib.rs` (implementação em `packages/desktop/src-tauri/src/agent_chat.rs`):

- **Entrada:** `{ payload: { requestId?, task?, model?, systemInstruction?, messages } }`
- **Destino interno:** chama `POST <AGENT_PROXY_URL>/v1/chat/stream` com `Authorization: Bearer <AGENT_PROXY_API_TOKEN>`.
- **Eventos emitidos durante o stream:** `agent-chat-chunk` com `{ requestId, delta, done, model, provider, reconnected }`.
- **Retorno final:** `{ requestId, text, model, provider, attempts }`.
- **Retry em camada única:** no shell Tauri, o retry (máximo 1 tentativa em falhas transitórias de transporte/EOF/timeout) ocorre exclusivamente no backend Rust; erros `4xx`, `429` e cota nunca são reenviados.

---

## 5. Classificação de Erros na UI (`agentChat.ts`)

| Categoria (`errorKind`) | Causa | Comportamento na UI |
| --- | --- | --- |
| `offline` | Proxy/LLM fora do ar (`ECONNREFUSED`, timeout, HTTP 502/503/504) | Exibe banner amigável orientando verificar conexão e `agent-proxy`. |
| `rate_limit` | HTTP `429`, rate limit ou orçamento diário atingido | Exibe aviso de limite atingido sem reenviar a requisição. |
| `malformed` | Resposta vazia, NUL ou JSON truncado/corrompido | Aplica fallback textual seguro e sinaliza aviso no banner `chat.error`. |
| `unknown` | Demais erros técnicos | Exibe mensagem limpa no banner `chat.error` com botão para dispensar. |

---

## 6. Exemplos de Chamada (`curl`)

### Streaming SSE (`POST /v1/chat/stream`)

```bash
curl -N -X POST http://127.0.0.1:8787/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $AGENT_PROXY_API_TOKEN" \
  -d '{
    "task": "sql_generation",
    "messages": [
      { "role": "user", "content": "Liste os 10 últimos pedidos da tabela dbo.Pedidos" }
    ]
  }'
```

### Resposta JSON (`POST /v1/chat`)

```bash
curl -X POST http://127.0.0.1:8787/v1/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $AGENT_PROXY_API_TOKEN" \
  -d '{
    "task": "sql_generation",
    "messages": [
      { "role": "user", "content": "Liste os 10 últimos pedidos da tabela dbo.Pedidos" }
    ]
  }'
```

---

## 7. Variáveis de Ambiente do `agent-proxy`

Consulte [`.env.example`](../.env.example) na raiz do repositório para a lista completa de variáveis (`LLM_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_PRO_MODEL`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_PRO_MODEL`, `AGENT_PROXY_HOST`, `AGENT_PROXY_PORT`, `AGENT_PROXY_API_TOKEN`, `AGENT_PROXY_ALLOWED_MODELS`, `AGENT_PROXY_MAX_BODY_BYTES`, `AGENT_PROXY_MAX_INPUT_CHARS`, `AGENT_PROXY_DEFAULT_MAX_OUTPUT_TOKENS`, `AGENT_PROXY_MAX_OUTPUT_TOKENS`, `AGENT_PROXY_MAX_CONCURRENCY`, `AGENT_PROXY_DAILY_REQUEST_BUDGET`, `AGENT_PROXY_DAILY_TOKEN_BUDGET`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`, `REQUEST_TIMEOUT_MS`, `TLS_CERT_PATH`, `TLS_KEY_PATH`, `ALLOW_INSECURE_LOCALHOST`).

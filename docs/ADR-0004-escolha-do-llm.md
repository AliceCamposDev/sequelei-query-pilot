# ADR-0004: Escolha do LLM e Abstração `LlmProvider`

- **Status:** Aceito
- **Data:** 2026-12-01
- **Contexto:** Fase 4 — Agente de IA (`apps/agent-proxy`)

## Contexto e Motivação

O assistente de IA do **Sequelei** precisa gerar consultas T-SQL seguras a partir de linguagem natural com contexto do schema real do SQL Server, além de analisar e otimizar planos de execução complexos. Requisitos principais:

1. **Baixa latência** para perguntas corriqueiras de geração de SQL.
2. **Alta capacidade de raciocínio** para tuning de planos de execução, CTEs e múltiplos `join`s.
3. **Janela de contexto longa** para acomodar schemas corporativos sem truncamento agressivo.
4. **Zero vendor lock-in**: permitir troca futura para OpenAI, Anthropic Claude ou LLMs locais (Ollama, LM Studio, vLLM) sem alterar o app desktop nem o fluxo de chat.
5. **Segurança (`SEC`):** nenhuma chave de API pode residir no cliente Tauri/React — toda comunicação com provedores de LLM passa pelo proxy backend (`apps/agent-proxy`) com credenciais lidas exclusivamente de variáveis de ambiente.

## Decisão

1. **Provedor padrão:** **Google Gemini** via Gemini API (`GEMINI_API_KEY` lida exclusivamente no servidor).
2. **Roteamento por tarefa:**
   - `sql_generation` (padrão): **`gemini-3.8-flash`** — resposta rápida, baixo custo por token e janela de 1M tokens.
   - `plan_optimization` (opcional / tarefas complexas): **`gemini-3.8-pro`** — raciocínio profundo para planos de execução e refatorações SQL complexas.
3. **Interface desacoplada `LlmProvider`** (`apps/agent-proxy/src/llm/provider.ts`):
   - Define `resolveModel(task)`, `generate(request, signal)` e `stream(request, signal)`.
   - Implementações incluídas desde o início:
     - `GeminiLlmProvider` (`LLM_PROVIDER=gemini`)
     - `OpenAiCompatibleProvider` (`LLM_PROVIDER=openai-compatible` / `local` / `ollama`) para OpenAI, gateways compatíveis e LLMs locais.
   - A seleção de provedor e modelos ocorre puramente por variáveis de ambiente (`LLM_PROVIDER`, `GEMINI_MODEL`, `GEMINI_PRO_MODEL`, `LLM_BASE_URL`, `LLM_MODEL`).

## Consequências

### Positivas
- Migrar de Gemini para Claude, OpenAI ou um modelo local (ex.: Ollama com Qwen/Llama) exige apenas configurar variáveis de ambiente ou registrar uma nova classe implementando `LlmProvider`.
- A UI e o cliente Tauri conhecem apenas o protocolo do `apps/agent-proxy` (`/health`, `/v1/chat`, `/v1/chat/stream`), nunca segredos ou formatos proprietários de cada vendor.
- O streaming SSE e o cancelamento cooperativo via `AbortSignal` funcionam de maneira uniforme entre provedores.

### Riscos e Mitigações
- **Privacidade de schema em tier gratuito:** em ambientes produtivos com schemas sensíveis, recomenda-se conta faturada no Google AI Studio, Vertex AI ou provedor local (`LLM_PROVIDER=local`).
- **Alucinação de tabelas/colunas:** mitigada pela validação estática obrigatória de `validateGeneratedSql(sql, schema)` em `@sequelei/core` antes de exibir ou executar qualquer SQL sugerido.

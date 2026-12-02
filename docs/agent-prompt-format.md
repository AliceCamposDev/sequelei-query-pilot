# Formato do Prompt do Agente SQL — Sequelei

Este documento descreve o contrato de construção de prompts em [prompt-builder.ts](../packages/core/prompt-builder.ts) (`buildPrompt`).

## Estrutura

O `buildPrompt()` produz um objeto `BuiltPrompt`:

- `systemInstruction`: diretrizes fixas e inegociáveis para o LLM:
  - Escrever **keywords, funções nativas e tipos T-SQL em minúsculas** (`select`, `from`, `where`, `join`, `getdate()`, `int`).
  - Aplicar **`with (nolock)`** em todas as tabelas de consultas de leitura (`select` / `from` / `join`).
  - Validar estritamente contra o **schema fornecido** — nunca inventar tabelas ou colunas ausentes.
  - Retornar consultas em bloco Markdown ` ```sql `.
  - No modo `plan_optimization`, orientar foco em gargalos do plano de execução, índices e redução de scans.
- `messages`: histórico de conversa normalizado (`user` / `assistant`) seguido da mensagem atual enriquecida com:
  - **Contexto do schema** (tabelas, colunas com tipo/PK e relacionamentos FK).
  - **Query ativa** do editor (quando informada).
  - **Pergunta do usuário**.
- `recommendedTask`: `'sql_generation'` (roteado para `gemini-2.5-flash`) ou `'plan_optimization'` (roteado para `gemini-2.5-pro`).
- `estimatedTokens` e `truncated`: controle determinístico de orçamento de tokens (`maxTokens`, padrão `12_000`).

## Política de Truncamento por Limite de Tokens

Quando o prompt excede `maxTokens` (estimativa conservadora `ceil(chars / 4)`):

1. Remove turnos mais antigos do `history` preservando os mais recentes.
2. Compacta/trunca a listagem de tabelas e colunas do `schema` adicionando o indicador `[schema truncado por limite de tokens]`.
3. Se necessário, trunca o bloco `activeSql` mantendo a pergunta do usuário intacta.
4. Marca `truncated: true` no resultado para transparência na UI (context chips).

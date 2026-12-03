# Relatório de Qualidade do Agente de IA (Suite de 30 Perguntas de Referência)

Este relatório consolida os resultados da suite automatizada de regressão e avaliação de qualidade do assistente de IA do **Sequelei QueryPilot** (Dias 80–82), localizada em [`packages/core/agent-quality.spec.ts`](../packages/core/agent-quality.spec.ts).

---

## 1. Visão geral da suite de referência

- **Total de cenários:** 30 perguntas curadas sobre o schema realista `SequeleiERP` (7 tabelas: `dbo.Clientes`, `dbo.Pedidos`, `dbo.ItensPedido`, `dbo.Produtos`, `dbo.Categorias`, `dbo.Vendedores`, `dbo.Pagamentos`, com 6 relacionamentos de chave estrangeira).
- **Execução contínua:** roda automaticamente em `pnpm test:all` e `pnpm --filter @sequelei/core test:coverage`, atuando como gate de regressão a cada alteração de prompt ou validador.
- **Resultado atual:** **30 / 30 aprovadas (100%)** em todas as dimensões verificadas:
  - Roteamento de capacidade (`detectAgentCapability`)
  - Construção de prompt com contexto de schema, tabela selecionada e histórico (`buildPrompt`)
  - Validação estrutural e de schema do SQL de referência (`validateGeneratedSql`)
  - Classificação de risco e exigência de confirmação (`classifyRisk`)
  - Detecção determinística de anti-patterns (`detectSqlAntiPatterns`)

---

## 2. Distribuição por categoria

| Categoria / Capacidade | Qtd. | Cenários cobertos | Taxa de aprovação |
| --- | ---: | --- | ---: |
| `generate_sql` (Q1–Q22: leituras simples, `GROUP BY`/`HAVING`, `JOIN`s com FK, datas SARGable, `TOP N`, `LEFT JOIN ... IS NULL`, `ROW_NUMBER()`, tabela selecionada) | 22 | Filtros em clientes/produtos/pedidos/vendedores/pagamentos, agregações por cidade/status/método/categoria, rankings e janelas | 22 / 22 (100%) |
| `explain` (Q23: "Explique esta query") | 1 | Explicação passo a passo de consulta com `JOIN`, filtro, `GROUP BY` e `ORDER BY` | 1 / 1 (100%) |
| `fix` (Q24: "Corrija esta query") | 1 | Correção de erros de sintaxe (`SELET`/`FORM`, vírgulas duplicadas) e adição de `with (nolock)` | 1 / 1 (100%) |
| `rewrite_cte` (Q25: "Reescreva como CTE") | 1 | Reescrita equivalente de agregação usando CTE com `with (nolock)` | 1 / 1 (100%) |
| `detect_antipatterns` (Q26–Q27: "Detecte anti-patterns" / auditoria) | 2 | `SELECT *`, funções em `WHERE` (`YEAR(...)`, `LOWER(...)`), `LIKE '%...'`, ausência de `with (nolock)` | 2 / 2 (100%) |
| `optimize_plan` (Q28–Q30: otimização de plano / Gemini Pro) | 3 | `Table Scan`, `Clustered Index Scan` e agregação com custo > 30% roteados para `plan_optimization` | 3 / 3 (100%) |
| **Total** | **30** | — | **30 / 30 (100%)** |

> Além das 30 perguntas em `agent-quality.spec.ts`, o conjunto dedicado de testes unitários de capacidades em [`packages/core/sql-capabilities.spec.ts`](../packages/core/sql-capabilities.spec.ts) e de auditoria em [`packages/core/security-audit.spec.ts`](../packages/core/security-audit.spec.ts) cobre cenários adicionais para `explain`, `fix`, `rewrite_cte` e `detect_antipatterns`.

---

## 3. Ajustes iterativos realizados durante a calibração

1. **Priorização da tabela selecionada no explorador (`prompt-builder.ts`):**
   - A tabela selecionada pelo usuário na árvore de objetos agora é promovida para o topo do bloco de schema (marcada como `[SELECIONADA]`) e explicitamente declarada em `Tabela selecionada no explorador: ...`, garantindo que não seja descartada mesmo quando o schema grande sofre truncamento por orçamento de tokens.
2. **Instruções dedicadas por capacidade (`prompt-builder.ts` + `sql-capabilities.ts`):**
   - Adicionadas diretrizes específicas no `systemInstruction` para cada intenção (`explain`, `fix`, `rewrite_cte`, `detect_antipatterns`, `optimize_plan`), além da pré-detecção automática de anti-patterns no SQL ativo antes do envio ao modelo.
3. **Hardening do parser/validador (`sql-validator.ts`, `sql-capabilities.ts`, `highlighter.ts`):**
   - Corrigida interpretação de identificadores qualificados (`alias.Coluna`) e falsos positivos em `Preco * Quantidade`, `DATEADD`/`DATEDIFF`, `@variáveis`, `"prefix"` e nomes de tabelas como `dbo.Form`.
4. **Resiliência e tratamento de erros (Dia 83):**
   - Classificação explícita em `agentChat.ts` para **LLM fora do ar** (`offline`), **rate limit / cota 429** (`rate_limit`) e **resposta malformada / JSON truncado** (`malformed`), com fallback determinístico seguro e banner de erro no slice `chat`.

---

## 4. Como executar a suite de regressão

```bash
# Rodar apenas a suite de qualidade (30 perguntas)
pnpm --filter @sequelei/core exec vitest run agent-quality.spec.ts

# Rodar todo o pacote @sequelei/core com cobertura mínima de 95%
pnpm --filter @sequelei/core test:coverage
```

import {
  detectAgentCapability,
  detectSqlAntiPatterns,
  type AgentCapability,
} from './sql-capabilities';

export interface SchemaColumn {
  isPrimaryKey?: boolean;
  name: string;
  nullable?: boolean;
  type: string;
}

export interface SchemaTable {
  columns: readonly SchemaColumn[];
  name: string;
  schema: string;
}

export interface SchemaForeignKey {
  fromColumn: string;
  fromTable: string;
  toColumn: string;
  toTable: string;
}

export interface SchemaContext {
  database?: string;
  foreignKeys?: readonly SchemaForeignKey[];
  tables: readonly SchemaTable[];
}

export interface ChatHistoryEntry {
  content: string;
  role: 'assistant' | 'user';
}

export type PromptMode = 'plan_optimization' | 'sql_generation';

export interface PromptContextSummary {
  database?: string;
  hasActiveSql: boolean;
  historyCount: number;
  includedTables: number;
  selectedTable?: string;
  totalTables: number;
}

export interface BuildPromptInput {
  activeSql?: string;
  history?: readonly ChatHistoryEntry[];
  maxTokens?: number;
  maxUserMessageChars?: number;
  mode?: PromptMode;
  schema: SchemaContext;
  selectedTable?: string;
  userMessage: string;
}

export interface BuiltPrompt {
  capability: AgentCapability;
  contextSummary: PromptContextSummary;
  estimatedTokens: number;
  messages: ChatHistoryEntry[];
  recommendedTask: PromptMode;
  systemInstruction: string;
  truncated: boolean;
  userMessageTruncated: boolean;
}

export const DEFAULT_PROMPT_MAX_TOKENS = 12_000;
export const DEFAULT_MAX_USER_MESSAGE_CHARS = 4_000;

/**
 * Estima a quantidade de tokens de um texto usando heurística conservadora (~4 chars/token).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function buildSystemInstruction(mode: PromptMode, capability: AgentCapability): string {
  const baseRules = [
    'Você é o assistente de IA do Sequelei, um copilot para Microsoft SQL Server.',
    'Regras obrigatórias:',
    '1. Escreva todas as keywords, funções nativas e tipos T-SQL em minúsculas (ex.: select, from, where, join, getdate(), int).',
    '2. Inclua automaticamente o hint with (nolock) em todas as tabelas consultadas em leituras (select / from / join).',
    '3. Valide rigorosamente contra o schema fornecido: utilize apenas tabelas e colunas existentes no schema; nunca invente objetos.',
    '4. Retorne consultas T-SQL em blocos de código ```sql.',
    '5. Nunca sugira comandos destrutivos (delete/update sem where, drop, truncate) sem alertar explicitamente sobre o risco.',
  ];

  if (mode === 'plan_optimization' || capability === 'optimize_plan') {
    baseRules.push(
      '6. Analise gargalos de plano de execução (Table Scan, Clustered Index Scan, custos > 30%) e sugira índices e reescritas eficientes.',
    );
  } else if (capability === 'explain') {
    baseRules.push(
      '6. Explique a consulta passo a passo em lista numerada (tabelas de origem, joins, filtros, agregações e ordenação).',
    );
  } else if (capability === 'fix') {
    baseRules.push(
      '6. Identifique os erros de sintaxe ou schema na consulta ativa, explique brevemente a causa e entregue a versão corrigida em ```sql.',
    );
  } else if (capability === 'rewrite_cte') {
    baseRules.push(
      '6. Reescreva a consulta utilizando CTE (`with nome_cte as (...)`) mantendo equivalência semântica e legibilidade.',
    );
  } else if (capability === 'detect_antipatterns') {
    baseRules.push(
      "6. Aponte anti-patterns T-SQL (como `select *`, funções aplicadas a colunas no `where`, `like '%...'`, ausência de `with (nolock)`) e proponha a versão otimizada em ```sql.",
    );
  }

  return baseRules.join('\n');
}

function formatTableLine(table: SchemaTable, isSelected: boolean): string {
  const cols = table.columns
    .map((col) => `${col.name} ${col.type}${col.isPrimaryKey ? ' pk' : ''}`)
    .join(', ');
  const marker = isSelected ? ' [SELECIONADA]' : '';
  return `- ${table.schema}.${table.name}${marker} (${cols})`;
}

function normalizeTableKey(raw: string): string {
  return raw.replace(/\[|\]/g, '').trim().toLowerCase();
}

function isMatchingSelectedTable(table: SchemaTable, selectedNorm?: string): boolean {
  if (!selectedNorm) return false;
  const full = normalizeTableKey(`${table.schema}.${table.name}`);
  const short = normalizeTableKey(table.name);
  return full === selectedNorm || short === selectedNorm;
}

const SCHEMA_TRUNCATED_NOTICE = '\n[schema truncado por limite de tokens]';
const USER_TRUNCATED_NOTICE = '\n[mensagem do usuário truncada por limite de caracteres]';

function buildSchemaSection(
  schema: SchemaContext,
  maxChars: number,
  selectedTable?: string,
): { includedTables: number; text: string; truncated: boolean } {
  const header = schema.database ? `Schema do banco ${schema.database}:` : 'Schema disponível:';
  const lines: string[] = [header];
  let currentLength = header.length;
  let truncated = false;
  let includedTables = 0;
  const effectiveMaxChars = Math.max(header.length + 1, maxChars - SCHEMA_TRUNCATED_NOTICE.length);

  const selectedNorm = selectedTable?.trim() ? normalizeTableKey(selectedTable) : undefined;
  const orderedTables = selectedNorm
    ? [
        ...schema.tables.filter((table) => isMatchingSelectedTable(table, selectedNorm)),
        ...schema.tables.filter((table) => !isMatchingSelectedTable(table, selectedNorm)),
      ]
    : schema.tables;

  for (const table of orderedTables) {
    const isSelected = isMatchingSelectedTable(table, selectedNorm);
    const line = formatTableLine(table, isSelected);
    if (currentLength + line.length + 1 > effectiveMaxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    currentLength += line.length + 1;
    includedTables += 1;
  }

  if (!truncated && schema.foreignKeys && schema.foreignKeys.length > 0) {
    for (const fk of schema.foreignKeys) {
      const fkLine = `- FK: ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn}`;
      if (currentLength + fkLine.length + 1 > effectiveMaxChars) {
        truncated = true;
        break;
      }
      lines.push(fkLine);
      currentLength += fkLine.length + 1;
    }
  }

  if (truncated) {
    lines.push('[schema truncado por limite de tokens]');
  }

  return { includedTables, text: lines.join('\n'), truncated };
}

/**
 * Constrói o prompt completo para o agente SQL respeitando orçamento de tokens (`maxTokens`),
 * priorizando a tabela selecionada no explorador e adaptando instruções por capacidade.
 */
export function buildPrompt(input: BuildPromptInput): BuiltPrompt {
  const capability = detectAgentCapability(input.userMessage, input.mode);
  const mode: PromptMode =
    input.mode ?? (capability === 'optimize_plan' ? 'plan_optimization' : 'sql_generation');
  const maxTokens = Math.max(256, input.maxTokens ?? DEFAULT_PROMPT_MAX_TOKENS);
  const maxChars = maxTokens * 4;
  const systemInstruction = buildSystemInstruction(mode, capability);

  let userQuestion = input.userMessage.trim();
  let userMessageTruncated = false;
  let truncated = false;

  const configuredUserLimit = Math.max(
    64,
    input.maxUserMessageChars ?? DEFAULT_MAX_USER_MESSAGE_CHARS,
  );
  const budgetUserLimit = Math.max(
    64,
    Math.floor((maxChars - systemInstruction.length - 128) * 0.6),
  );
  const effectiveUserLimit = Math.min(configuredUserLimit, budgetUserLimit);

  if (userQuestion.length > effectiveUserLimit) {
    const sliceLen = Math.max(16, effectiveUserLimit - USER_TRUNCATED_NOTICE.length);
    userQuestion = `${userQuestion.slice(0, sliceLen)}${USER_TRUNCATED_NOTICE}`;
    userMessageTruncated = true;
    truncated = true;
  }

  const trimmedActiveSql = input.activeSql?.trim() ?? '';
  let activeSqlBlock = trimmedActiveSql
    ? `Query ativa no editor:\n\`\`\`sql\n${trimmedActiveSql}\n\`\`\``
    : '';
  let antiPatternSummary = '';

  if (capability === 'detect_antipatterns' && trimmedActiveSql) {
    const detected = detectSqlAntiPatterns(trimmedActiveSql);
    if (detected.length > 0) {
      const summaryLines = detected.map((item) => `- [${item.code}] ${item.detail}`).join('\n');
      antiPatternSummary = `\n\nAnti-patterns pré-detectados:\n${summaryLines}`;
    }
  }

  const selectedTableClean = input.selectedTable?.trim().slice(0, 128) || undefined;
  const selectedFocusLine = selectedTableClean
    ? `Tabela selecionada no explorador: ${selectedTableClean}`
    : '';

  const fixedOverhead =
    systemInstruction.length + userQuestion.length + selectedFocusLine.length + 64;
  let remainingBudget = Math.max(0, maxChars - fixedOverhead);

  if (activeSqlBlock.length > Math.floor(remainingBudget * 0.45)) {
    const suffix = '\n-- [sql ativo truncado]\n```';
    const allowedSqlChars = Math.max(32, Math.floor(remainingBudget * 0.45) - suffix.length);
    activeSqlBlock = `${activeSqlBlock.slice(0, allowedSqlChars)}${suffix}`;
    truncated = true;
  }
  if (
    antiPatternSummary &&
    activeSqlBlock.length + antiPatternSummary.length <= Math.floor(remainingBudget * 0.55)
  ) {
    activeSqlBlock = `${activeSqlBlock}${antiPatternSummary}`;
  }
  remainingBudget = Math.max(0, remainingBudget - activeSqlBlock.length);

  // Aloca até 65% do orçamento restante para o schema e 35% para o histórico recente
  const rawHistory = input.history ?? [];
  const historyBudget = Math.floor(remainingBudget * 0.35);
  const keptHistory: ChatHistoryEntry[] = [];
  let usedHistoryChars = 0;

  for (let i = rawHistory.length - 1; i >= 0; i -= 1) {
    const entry = rawHistory[i]!;
    if (usedHistoryChars + entry.content.length > historyBudget) {
      truncated = true;
      break;
    }
    keptHistory.unshift(entry);
    usedHistoryChars += entry.content.length;
  }

  const schemaBudget = Math.max(64, remainingBudget - usedHistoryChars);
  const schemaSection = buildSchemaSection(input.schema, schemaBudget, selectedTableClean);
  if (schemaSection.truncated) {
    truncated = true;
  }

  const userParts = [schemaSection.text];
  if (selectedFocusLine) {
    userParts.push(selectedFocusLine);
  }
  if (activeSqlBlock) {
    userParts.push(activeSqlBlock);
  }
  userParts.push(`Solicitação do usuário:\n${userQuestion}`);

  const messages: ChatHistoryEntry[] = [
    ...keptHistory,
    { content: userParts.join('\n\n'), role: 'user' },
  ];

  const totalChars =
    systemInstruction.length + messages.reduce((acc, item) => acc + item.content.length, 0);

  return {
    capability,
    contextSummary: {
      ...(input.schema.database ? { database: input.schema.database } : {}),
      hasActiveSql: Boolean(trimmedActiveSql),
      historyCount: keptHistory.length,
      includedTables: schemaSection.includedTables,
      ...(selectedTableClean ? { selectedTable: selectedTableClean } : {}),
      totalTables: input.schema.tables.length,
    },
    estimatedTokens: Math.ceil(totalChars / 4),
    messages,
    recommendedTask: mode,
    systemInstruction,
    truncated,
    userMessageTruncated,
  };
}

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

export interface BuildPromptInput {
  activeSql?: string;
  history?: readonly ChatHistoryEntry[];
  maxTokens?: number;
  maxUserMessageChars?: number;
  mode?: PromptMode;
  schema: SchemaContext;
  userMessage: string;
}

export interface BuiltPrompt {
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

function buildSystemInstruction(mode: PromptMode): string {
  const baseRules = [
    'Você é o assistente de IA  do Sequelei, um copilot para Microsoft SQL Server.',
    'Regras obrigatórias:',
    '1. Escreva todas as keywords, funções nativas e tipos T-SQL em minúsculas (ex.: select, from, where, join, getdate(), int).',
    '2. Inclua automaticamente o hint with (nolock) em todas as tabelas consultadas em leituras (select / from / join).',
    '3. Valide rigorosamente contra o schema fornecido: utilize apenas tabelas e colunas existentes no schema; nunca invente objetos.',
    '4. Retorne consultas T-SQL em blocos de código ```sql.',
  ];

  if (mode === 'plan_optimization') {
    baseRules.push(
      '5. Analise gargalos de plano de execução (Table Scan, Clustered Index Scan, custos > 30%) e sugira índices e reescritas eficientes.',
    );
  }

  return baseRules.join('\n');
}

function formatTableLine(table: SchemaTable): string {
  const cols = table.columns
    .map((col) => `${col.name} ${col.type}${col.isPrimaryKey ? ' pk' : ''}`)
    .join(', ');
  return `- ${table.schema}.${table.name} (${cols})`;
}

function buildSchemaSection(
  schema: SchemaContext,
  maxChars: number,
): { text: string; truncated: boolean } {
  const header = schema.database ? `Schema do banco ${schema.database}:` : 'Schema disponível:';
  const lines: string[] = [header];
  let currentLength = header.length;
  let truncated = false;

  for (const table of schema.tables) {
    const line = formatTableLine(table);
    if (currentLength + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    currentLength += line.length + 1;
  }

  if (!truncated && schema.foreignKeys && schema.foreignKeys.length > 0) {
    for (const fk of schema.foreignKeys) {
      const fkLine = `- FK: ${fk.fromTable}.${fk.fromColumn} -> ${fk.toTable}.${fk.toColumn}`;
      if (currentLength + fkLine.length + 1 > maxChars) {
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

  return { text: lines.join('\n'), truncated };
}

/**
 * Constrói o prompt completo para o agente SQL respeitando orçamento de tokens (`maxTokens`).
 */
export function buildPrompt(input: BuildPromptInput): BuiltPrompt {
  const mode: PromptMode = input.mode ?? 'sql_generation';
  const maxTokens = Math.max(256, input.maxTokens ?? DEFAULT_PROMPT_MAX_TOKENS);
  const maxChars = maxTokens * 4;
  const systemInstruction = buildSystemInstruction(mode);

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
    userQuestion = `${userQuestion.slice(0, effectiveUserLimit)}\n[mensagem do usuário truncada por limite de caracteres]`;
    userMessageTruncated = true;
    truncated = true;
  }

  let activeSqlBlock = input.activeSql?.trim()
    ? `Query ativa no editor:\n\`\`\`sql\n${input.activeSql.trim()}\n\`\`\``
    : '';

  const fixedOverhead = systemInstruction.length + userQuestion.length + 64;
  let remainingBudget = Math.max(128, maxChars - fixedOverhead);

  if (activeSqlBlock.length > Math.floor(remainingBudget * 0.45)) {
    const allowedSqlChars = Math.max(80, Math.floor(remainingBudget * 0.45));
    activeSqlBlock = `${activeSqlBlock.slice(0, allowedSqlChars)}\n-- [sql ativo truncado]\n\`\`\``;
    truncated = true;
  }
  remainingBudget = Math.max(80, remainingBudget - activeSqlBlock.length);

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

  const schemaBudget = Math.max(80, remainingBudget - usedHistoryChars);
  const schemaSection = buildSchemaSection(input.schema, schemaBudget);
  if (schemaSection.truncated) {
    truncated = true;
  }

  const userParts = [schemaSection.text];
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
    estimatedTokens: estimateTokens('x'.repeat(totalChars)),
    messages,
    recommendedTask: mode,
    systemInstruction,
    truncated,
    userMessageTruncated,
  };
}

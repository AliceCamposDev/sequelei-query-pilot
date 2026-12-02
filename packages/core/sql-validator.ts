import { classifyCommand } from './command-classifier';
import { tokenize, type Token } from './highlighter';
import { findTableReferences } from './nolock-injector';
import { prepareSql } from './sql-pipeline';

import type { SchemaContext, SchemaTable } from './prompt-builder';

export interface SqlValidationIssue {
  code: 'DYNAMIC_SQL' | 'INVALID_SQL' | 'UNKNOWN_COLUMN' | 'UNKNOWN_TABLE';
  message: string;
}

export interface SqlValidationResult {
  canValidate: boolean;
  errors: SqlValidationIssue[];
  executableSql: string;
  formattedSql: string;
  valid: boolean;
  warnings: SqlValidationIssue[];
}

function normalizeIdentifier(raw: string): string {
  return raw
    .replace(/^\[|\]$/g, '')
    .trim()
    .toLowerCase();
}

function buildSchemaLookup(schema: SchemaContext): {
  byFullName: Map<string, SchemaTable>;
  byShortName: Map<string, SchemaTable>;
} {
  const byFullName = new Map<string, SchemaTable>();
  const byShortName = new Map<string, SchemaTable>();

  for (const table of schema.tables) {
    const normSchema = normalizeIdentifier(table.schema);
    const normName = normalizeIdentifier(table.name);
    byFullName.set(`${normSchema}.${normName}`, table);
    byShortName.set(normName, table);
  }

  return { byFullName, byShortName };
}

function resolveTable(
  rawTableName: string,
  lookup: ReturnType<typeof buildSchemaLookup>,
): SchemaTable | undefined {
  const parts = rawTableName.split('.').map(normalizeIdentifier);
  if (parts.length >= 2) {
    const schemaPart = parts[parts.length - 2]!;
    const tablePart = parts[parts.length - 1]!;
    return lookup.byFullName.get(`${schemaPart}.${tablePart}`);
  }
  return lookup.byShortName.get(parts[0]!);
}

function hasColumn(table: SchemaTable, columnName: string): boolean {
  const target = normalizeIdentifier(columnName);
  return table.columns.some((col) => normalizeIdentifier(col.name) === target);
}

function extractQualifiedColumns(
  codeTokens: readonly Token[],
  aliasToTable: Map<string, SchemaTable>,
): Array<{ column: string; qualifier: string; table: SchemaTable }> {
  const found: Array<{ column: string; qualifier: string; table: SchemaTable }> = [];

  for (let i = 0; i < codeTokens.length - 2; i += 1) {
    const left = codeTokens[i]!;
    const dot = codeTokens[i + 1]!;
    const right = codeTokens[i + 2]!;

    if (
      dot.text === '.' &&
      left.kind === 'identifier' &&
      (right.kind === 'identifier' || right.kind === 'keyword')
    ) {
      const qualifier = normalizeIdentifier(left.text);
      const table = aliasToTable.get(qualifier);
      if (table) {
        found.push({ column: right.text, qualifier: left.text, table });
      }
    }
  }

  return found;
}

function extractUnqualifiedSelectColumns(codeTokens: readonly Token[]): string[] {
  const selectIndex = codeTokens.findIndex(
    (token) => token.kind === 'keyword' && token.text.toLowerCase() === 'select',
  );
  const fromIndex = codeTokens.findIndex(
    (token, idx) =>
      idx > selectIndex && token.kind === 'keyword' && token.text.toLowerCase() === 'from',
  );
  if (selectIndex === -1 || fromIndex === -1) return [];

  const columns: string[] = [];
  let depth = 0;
  for (let i = selectIndex + 1; i < fromIndex; i += 1) {
    const token = codeTokens[i]!;
    if (token.text === '(') {
      depth += 1;
      continue;
    }
    if (token.text === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;

    const prev = codeTokens[i - 1];
    const next = codeTokens[i + 1];
    if (
      token.kind === 'identifier' &&
      prev?.text !== '.' &&
      prev?.text.toLowerCase() !== 'as' &&
      next?.text !== '.' &&
      next?.text !== '('
    ) {
      columns.push(token.text);
    }
  }

  return columns;
}

/**
 * Valida SQL gerado pela IA contra o schema em memória e sempre aplica
 * formatação em minúsculas + `with (nolock)` via `prepareSql()`.
 */
export function validateGeneratedSql(sql: string, schema: SchemaContext): SqlValidationResult {
  const errors: SqlValidationIssue[] = [];
  const warnings: SqlValidationIssue[] = [];

  let prepared;
  try {
    prepared = prepareSql(sql, { applyNolock: true });
  } catch (err) {
    return {
      canValidate: false,
      errors: [
        {
          code: 'INVALID_SQL',
          message: err instanceof Error ? err.message : String(err),
        },
      ],
      executableSql: sql,
      formattedSql: sql,
      valid: false,
      warnings,
    };
  }

  const codeTokens = tokenize(prepared.executableSql).filter((token) => token.kind !== 'comment');
  const firstWord = codeTokens[0]?.text.toLowerCase() ?? '';
  const commandKind = classifyCommand(prepared.executableSql);

  if (
    firstWord === 'exec' ||
    firstWord === 'execute' ||
    codeTokens.some((token) => token.text.toLowerCase() === 'sp_executesql')
  ) {
    warnings.push({
      code: 'DYNAMIC_SQL',
      message: 'SQL dinâmico ou chamada EXEC não pode ser validado estaticamente contra o schema.',
    });
    return {
      canValidate: false,
      errors,
      executableSql: prepared.executableSql,
      formattedSql: prepared.formattedSql,
      valid: true,
      warnings,
    };
  }

  const lookup = buildSchemaLookup(schema);
  const refs = findTableReferences(codeTokens).filter((ref) => !ref.isCte);
  const resolvedTables: SchemaTable[] = [];
  const aliasToTable = new Map<string, SchemaTable>();

  for (const ref of refs) {
    const table = resolveTable(ref.tableName, lookup);
    if (!table) {
      errors.push({
        code: 'UNKNOWN_TABLE',
        message: `Tabela inexistente no schema: ${ref.tableName}`,
      });
      continue;
    }

    resolvedTables.push(table);
    aliasToTable.set(normalizeIdentifier(table.name), table);
    if (ref.alias) {
      aliasToTable.set(normalizeIdentifier(ref.alias), table);
    }
  }

  // Valida colunas qualificadas (ex.: c.ColunaInexistente)
  for (const item of extractQualifiedColumns(codeTokens, aliasToTable)) {
    if (!hasColumn(item.table, item.column)) {
      errors.push({
        code: 'UNKNOWN_COLUMN',
        message: `Coluna '${item.column}' não existe na tabela ${item.table.schema}.${item.table.name}.`,
      });
    }
  }

  // Em SELECT sobre tabela única resolvida, valida também colunas não qualificadas
  if (commandKind === 'read' && resolvedTables.length === 1 && errors.length === 0) {
    const singleTable = resolvedTables[0]!;
    for (const colName of extractUnqualifiedSelectColumns(codeTokens)) {
      if (!hasColumn(singleTable, colName)) {
        errors.push({
          code: 'UNKNOWN_COLUMN',
          message: `Coluna '${colName}' não existe na tabela ${singleTable.schema}.${singleTable.name}.`,
        });
      }
    }
  }

  return {
    canValidate: true,
    errors,
    executableSql: prepared.executableSql,
    formattedSql: prepared.formattedSql,
    valid: errors.length === 0,
    warnings,
  };
}

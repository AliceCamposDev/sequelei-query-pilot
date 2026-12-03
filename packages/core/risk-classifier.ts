import {
  parseSqlStatements,
  type CommandKind,
  type ParsedSqlStatement,
} from './command-classifier';
import { findTableReferences } from './nolock-injector';

import type { Token } from './highlighter';

export type RiskLevel = 'high' | 'low' | 'medium' | 'none';

export type ConfirmationMode = 'keyword' | 'none' | 'object_name' | 'simple';

export interface RiskAssessment {
  commandKind: CommandKind;
  confirmationMode: ConfirmationMode;
  level: RiskLevel;
  reason: string;
  requiresConfirmation: boolean;
  targetObject?: string;
}

const RISK_LEVEL_RANK: Record<RiskLevel, number> = {
  high: 3,
  low: 1,
  medium: 2,
  none: 0,
};

const CONFIRMATION_MODE_RANK: Record<ConfirmationMode, number> = {
  keyword: 2,
  none: 0,
  object_name: 3,
  simple: 1,
};

const COMMAND_KIND_RANK: Record<CommandKind, number> = {
  ddl: 2,
  read: 0,
  write: 1,
};

/**
 * Classifica o nível de risco operacional de uma consulta ou batch T-SQL (RF-SG-01).
 * Avalia todas as instruções do batch e retorna o maior risco encontrado.
 *
 * - `select` com `nolock` (ou sem tabelas): `none`
 * - `select` sem `nolock`: `low` (aviso leve)
 * - `insert`: `low` (confirmação simples)
 * - `select ... into`: `medium` (cria tabela e grava dados)
 * - `update` / `delete` com `where` válido: `medium`
 * - `update` / `delete` sem `where` ou com predicado sempre-verdadeiro (`where 1=1`): `high`
 * - `merge`: `medium`
 * - `truncate` / `drop`: `high`
 * - `create` / `alter` / `exec` / `execute`: `medium`
 */
export function classifyRisk(sql: string): RiskAssessment {
  const statements = parseSqlStatements(sql);
  let highestRisk = classifyStatementRisk(statements[0]!);

  for (let i = 1; i < statements.length; i += 1) {
    const candidate = classifyStatementRisk(statements[i]!);
    if (isHigherRisk(candidate, highestRisk)) {
      highestRisk = candidate;
    }
  }

  return highestRisk;
}

function isHigherRisk(candidate: RiskAssessment, current: RiskAssessment): boolean {
  if (RISK_LEVEL_RANK[candidate.level] !== RISK_LEVEL_RANK[current.level]) {
    return RISK_LEVEL_RANK[candidate.level] > RISK_LEVEL_RANK[current.level];
  }
  if (
    CONFIRMATION_MODE_RANK[candidate.confirmationMode] !==
    CONFIRMATION_MODE_RANK[current.confirmationMode]
  ) {
    return (
      CONFIRMATION_MODE_RANK[candidate.confirmationMode] >
      CONFIRMATION_MODE_RANK[current.confirmationMode]
    );
  }
  return COMMAND_KIND_RANK[candidate.commandKind] > COMMAND_KIND_RANK[current.commandKind];
}

function classifyStatementRisk(statement: ParsedSqlStatement): RiskAssessment {
  const { commandKind, isSelectInto, mainKeyword, mainTokens, tokens } = statement;

  if (commandKind === 'read') {
    const refs = findTableReferences(tokens).filter((ref) => !ref.isCte);
    const missingNolock = refs.some((ref) => !ref.hasNolock);

    if (missingNolock) {
      return {
        commandKind,
        confirmationMode: 'simple',
        level: 'low',
        reason: 'Consulta SELECT sem hint with (nolock) em uma ou mais tabelas.',
        requiresConfirmation: true,
      };
    }

    return {
      commandKind,
      confirmationMode: 'none',
      level: 'none',
      reason: 'Consulta de leitura segura.',
      requiresConfirmation: false,
    };
  }

  if (commandKind === 'write') {
    if (isSelectInto) {
      const target = extractTargetObject(mainTokens, 'into');
      return {
        commandKind,
        confirmationMode: 'simple',
        level: 'medium',
        reason: 'Comando SELECT ... INTO cria tabela e grava dados no banco.',
        requiresConfirmation: true,
        ...(target ? { targetObject: target } : {}),
      };
    }

    if (mainKeyword === 'insert') {
      return {
        commandKind,
        confirmationMode: 'simple',
        level: 'low',
        reason: 'Comando INSERT modifica dados na tabela destino.',
        requiresConfirmation: true,
      };
    }

    if (mainKeyword === 'merge') {
      return {
        commandKind,
        confirmationMode: 'simple',
        level: 'medium',
        reason: 'Comando MERGE pode inserir, atualizar e excluir registros simultaneamente.',
        requiresConfirmation: true,
      };
    }

    if (mainKeyword === 'truncate') {
      const target = extractTargetObject(mainTokens, 'truncate');
      return {
        commandKind,
        confirmationMode: 'keyword',
        level: 'high',
        reason: 'TRUNCATE remove todas as linhas da tabela de forma irreversível.',
        requiresConfirmation: true,
        ...(target ? { targetObject: target } : {}),
      };
    }

    if (mainKeyword === 'update' || mainKeyword === 'delete') {
      const whereIndex = findTopLevelWhereIndex(mainTokens);
      if (whereIndex === -1) {
        return {
          commandKind,
          confirmationMode: 'keyword',
          level: 'high',
          reason: `Comando ${mainKeyword.toUpperCase()} sem cláusula WHERE afeta toda a tabela.`,
          requiresConfirmation: true,
        };
      }

      const whereTokens = sliceWhereCondition(mainTokens, whereIndex + 1);
      if (isAlwaysTruePredicate(whereTokens)) {
        return {
          commandKind,
          confirmationMode: 'keyword',
          level: 'high',
          reason: `Comando ${mainKeyword.toUpperCase()} possui cláusula WHERE sempre verdadeira.`,
          requiresConfirmation: true,
        };
      }

      return {
        commandKind,
        confirmationMode: 'simple',
        level: 'medium',
        reason: `Comando ${mainKeyword.toUpperCase()} com filtro WHERE altera registros existentes.`,
        requiresConfirmation: true,
      };
    }
  }

  const targetObject = extractTargetObject(mainTokens, mainKeyword);

  if (mainKeyword === 'drop') {
    return {
      commandKind,
      confirmationMode: 'object_name',
      level: 'high',
      reason: 'DROP remove permanentemente o objeto do banco de dados.',
      requiresConfirmation: true,
      ...(targetObject ? { targetObject } : {}),
    };
  }

  return {
    commandKind,
    confirmationMode:
      mainKeyword === 'exec' || mainKeyword === 'execute' ? 'simple' : 'object_name',
    level: 'medium',
    reason: `Operação DDL/procedimento (${mainKeyword.toUpperCase()}) altera estrutura ou executa rotina no banco.`,
    requiresConfirmation: true,
    ...(targetObject ? { targetObject } : {}),
  };
}

function findTopLevelWhereIndex(codeTokens: readonly Token[]): number {
  let depth = 0;

  for (let index = 0; index < codeTokens.length; index += 1) {
    const token = codeTokens[index]!;
    if (token.text === '(') {
      depth += 1;
      continue;
    }
    if (token.text === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth === 0 && token.kind === 'keyword' && token.text.toLowerCase() === 'where') {
      return index;
    }
  }

  return -1;
}

const WHERE_STOP_KEYWORDS = new Set([
  'option',
  'output',
  'order',
  'group',
  'having',
  'union',
  'except',
  'intersect',
]);

function sliceWhereCondition(codeTokens: readonly Token[], startIndex: number): Token[] {
  const result: Token[] = [];
  let depth = 0;

  for (let index = startIndex; index < codeTokens.length; index += 1) {
    const token = codeTokens[index]!;
    if (token.text === '(') depth += 1;
    else if (token.text === ')') depth = Math.max(0, depth - 1);

    if (depth === 0) {
      if (token.text === ';') break;
      if (WHERE_STOP_KEYWORDS.has(token.text.toLowerCase())) break;
    }
    result.push(token);
  }

  return result;
}

function normalizeIdentifierName(token: Token): string {
  return token.text
    .replace(/^\[|\]$/g, '')
    .replace(/^"|"$/g, '')
    .trim()
    .toLowerCase();
}

function evaluateConstantNumeric(tokens: readonly Token[]): number | null {
  const unwrapped = unwrapOuterParens(tokens);
  if (unwrapped.length === 0) return null;

  if (unwrapped.length === 1 && unwrapped[0]!.kind === 'number') {
    const num = Number(unwrapped[0]!.text);
    return Number.isNaN(num) ? null : num;
  }

  if (
    unwrapped.length === 2 &&
    (unwrapped[0]!.text === '+' || unwrapped[0]!.text === '-') &&
    unwrapped[1]!.kind === 'number'
  ) {
    const num = Number(unwrapped[1]!.text);
    if (Number.isNaN(num)) return null;
    return unwrapped[0]!.text === '-' ? -num : num;
  }

  // Soma / subtração simples constante no nível superior (ex.: 1 + 1, 2 - 1)
  let depth = 0;
  for (let i = unwrapped.length - 1; i >= 1; i -= 1) {
    const text = unwrapped[i]!.text;
    if (text === ')') depth += 1;
    else if (text === '(') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (text === '+' || text === '-')) {
      const left = evaluateConstantNumeric(unwrapped.slice(0, i));
      const right = evaluateConstantNumeric(unwrapped.slice(i + 1));
      if (left !== null && right !== null) {
        return text === '+' ? left + right : left - right;
      }
    }
  }

  return null;
}

function isAlwaysFalsePredicate(conditionTokens: readonly Token[]): boolean {
  const unwrapped = unwrapOuterParens(conditionTokens);
  if (unwrapped.length === 1 && unwrapped[0]!.text.toLowerCase() === 'false') return true;
  if (unwrapped[0]?.text.toLowerCase() === 'not') {
    return isAlwaysTruePredicate(unwrapped.slice(1));
  }
  const cmp = evaluateConstantComparison(unwrapped);
  return cmp === false;
}

function evaluateConstantComparison(tokens: readonly Token[]): boolean | null {
  let depth = 0;
  let opIndex = -1;
  const ops = new Set(['=', '<>', '!=', '>', '<', '>=', '<=']);

  for (let i = 0; i < tokens.length; i += 1) {
    const text = tokens[i]!.text;
    if (text === '(') depth += 1;
    else if (text === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ops.has(text)) {
      opIndex = i;
      break;
    }
  }

  if (opIndex <= 0 || opIndex >= tokens.length - 1) return null;

  const leftSlice = unwrapOuterParens(tokens.slice(0, opIndex));
  const op = tokens[opIndex]!.text;
  const rightSlice = unwrapOuterParens(tokens.slice(opIndex + 1));

  const leftNum = evaluateConstantNumeric(leftSlice);
  const rightNum = evaluateConstantNumeric(rightSlice);
  if (leftNum !== null && rightNum !== null) {
    if (op === '=') return leftNum === rightNum;
    if (op === '<>' || op === '!=') return leftNum !== rightNum;
    if (op === '>') return leftNum > rightNum;
    if (op === '<') return leftNum < rightNum;
    if (op === '>=') return leftNum >= rightNum;
    if (op === '<=') return leftNum <= rightNum;
  }

  if (leftSlice.length === 1 && rightSlice.length === 1) {
    const leftLit = normalizeLiteral(leftSlice[0]!);
    const rightLit = normalizeLiteral(rightSlice[0]!);
    if (leftLit !== null && rightLit !== null) {
      if (op === '=') return leftLit === rightLit;
      if (op === '<>' || op === '!=') return leftLit !== rightLit;
      if (op === '>') return leftLit > rightLit;
      if (op === '<') return leftLit < rightLit;
      if (op === '>=') return leftLit >= rightLit;
      if (op === '<=') return leftLit <= rightLit;
    }
  }

  return null;
}

function isAlwaysTruePredicate(conditionTokens: readonly Token[]): boolean {
  const unwrapped = unwrapOuterParens(conditionTokens);
  if (unwrapped.length === 0) return true;

  const orBranches = splitTopLevelByKeyword(unwrapped, 'or');
  if (orBranches.length > 1) {
    return orBranches.some((branch) => isAlwaysTruePredicate(branch));
  }

  const andBranches = splitTopLevelByKeyword(unwrapped, 'and');
  if (andBranches.length > 1) {
    return andBranches.every((branch) => isAlwaysTruePredicate(branch));
  }

  if (unwrapped[0]?.text.toLowerCase() === 'not') {
    return isAlwaysFalsePredicate(unwrapped.slice(1));
  }

  // `1 IS NOT NULL`, `'a' IS NOT NULL`
  if (
    unwrapped.length === 4 &&
    unwrapped[1]?.text.toLowerCase() === 'is' &&
    unwrapped[2]?.text.toLowerCase() === 'not' &&
    unwrapped[3]?.text.toLowerCase() === 'null' &&
    normalizeLiteral(unwrapped[0]!) !== null
  ) {
    return true;
  }

  // `1 IN (1)` / `'a' IN ('a', 'b')`
  if (
    unwrapped.length >= 4 &&
    unwrapped[1]?.text.toLowerCase() === 'in' &&
    unwrapped[2]?.text === '(' &&
    unwrapped[unwrapped.length - 1]?.text === ')'
  ) {
    const lhs = normalizeLiteral(unwrapped[0]!);
    if (lhs !== null) {
      const list = unwrapped.slice(3, -1).filter((t) => t.text !== ',');
      if (list.some((item) => normalizeLiteral(item) === lhs)) {
        return true;
      }
    }
  }

  // `EXISTS (SELECT 1)` sem FROM
  if (
    unwrapped.length >= 4 &&
    unwrapped[0]?.text.toLowerCase() === 'exists' &&
    unwrapped[1]?.text === '(' &&
    unwrapped[unwrapped.length - 1]?.text === ')'
  ) {
    const inner = unwrapped.slice(2, -1);
    const hasFrom = inner.some((t) => t.kind === 'keyword' && t.text.toLowerCase() === 'from');
    if (inner[0]?.text.toLowerCase() === 'select' && !hasFrom) {
      return true;
    }
  }

  // `1 BETWEEN 0 AND 2`
  if (
    unwrapped.length === 5 &&
    unwrapped[1]?.text.toLowerCase() === 'between' &&
    unwrapped[3]?.text.toLowerCase() === 'and'
  ) {
    const val = evaluateConstantNumeric([unwrapped[0]!]);
    const low = evaluateConstantNumeric([unwrapped[2]!]);
    const high = evaluateConstantNumeric([unwrapped[4]!]);
    if (val !== null && low !== null && high !== null && val >= low && val <= high) {
      return true;
    }
  }

  const cmp = evaluateConstantComparison(unwrapped);
  if (cmp === true) return true;

  if (unwrapped.length === 3) {
    const left = unwrapped[0]!;
    const op = unwrapped[1]!.text;
    const right = unwrapped[2]!;

    if (
      op === '=' &&
      left.kind === 'identifier' &&
      right.kind === 'identifier' &&
      normalizeIdentifierName(left) === normalizeIdentifierName(right)
    ) {
      return true;
    }
  }

  if (unwrapped.length === 1 && unwrapped[0]!.text.toLowerCase() === 'true') {
    return true;
  }

  return false;
}

function unwrapOuterParens(tokens: readonly Token[]): Token[] {
  let slice = [...tokens];

  while (slice.length >= 2 && slice[0]?.text === '(' && slice[slice.length - 1]?.text === ')') {
    let depth = 0;
    let wrapsAll = true;
    for (let index = 0; index < slice.length - 1; index += 1) {
      if (slice[index]?.text === '(') depth += 1;
      else if (slice[index]?.text === ')') depth -= 1;
      if (depth === 0) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    slice = slice.slice(1, -1);
  }

  return slice;
}

function splitTopLevelByKeyword(tokens: readonly Token[], keyword: string): Token[][] {
  const parts: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  let pendingBetweenAnd = false;

  for (const token of tokens) {
    if (token.text === '(') depth += 1;
    else if (token.text === ')') depth = Math.max(0, depth - 1);

    const lower = token.text.toLowerCase();
    if (depth === 0 && keyword === 'and' && token.kind === 'keyword' && lower === 'between') {
      pendingBetweenAnd = true;
      current.push(token);
      continue;
    }

    if (depth === 0 && token.kind === 'keyword' && lower === keyword) {
      if (keyword === 'and' && pendingBetweenAnd) {
        pendingBetweenAnd = false;
        current.push(token);
        continue;
      }
      parts.push(current);
      current = [];
      continue;
    }

    current.push(token);
  }

  parts.push(current);
  return parts;
}

function normalizeLiteral(token: Token): string | null {
  if (token.kind === 'number') return String(Number(token.text));
  if (token.kind === 'string') {
    const stripped =
      token.text.startsWith("N'") || token.text.startsWith("n'") ? token.text.slice(1) : token.text;
    return stripped.toLowerCase();
  }
  return null;
}

function extractTargetObject(codeTokens: readonly Token[], keyword: string): string | undefined {
  const kwIndex = codeTokens.findIndex((token) => token.text.toLowerCase() === keyword);
  if (kwIndex === -1) return undefined;

  let cursor = kwIndex + 1;

  // `CREATE OR ALTER ...`
  if (
    codeTokens[cursor]?.text.toLowerCase() === 'or' &&
    codeTokens[cursor + 1]?.text.toLowerCase() === 'alter'
  ) {
    cursor += 2;
  }

  // `EXEC @ret = dbo.sp_Foo`
  if (
    (keyword === 'exec' || keyword === 'execute') &&
    codeTokens[cursor]?.text.startsWith('@') &&
    codeTokens[cursor + 1]?.text === '='
  ) {
    cursor += 2;
  }

  // Modificadores de índice (`UNIQUE`, `CLUSTERED`, `NONCLUSTERED`)
  const indexModifiers = new Set(['unique', 'clustered', 'nonclustered']);
  while (codeTokens[cursor] && indexModifiers.has(codeTokens[cursor]!.text.toLowerCase())) {
    cursor += 1;
  }

  const objectTypes = new Set([
    'table',
    'view',
    'procedure',
    'proc',
    'function',
    'trigger',
    'index',
    'database',
    'schema',
    'synonym',
    'type',
    'sequence',
  ]);

  if (codeTokens[cursor] && objectTypes.has(codeTokens[cursor]!.text.toLowerCase())) {
    cursor += 1;
  }

  if (
    codeTokens[cursor]?.text.toLowerCase() === 'if' &&
    codeTokens[cursor + 1]?.text.toLowerCase() === 'exists'
  ) {
    cursor += 2;
  }

  const first = codeTokens[cursor];
  if (!first || (first.kind !== 'identifier' && first.kind !== 'function')) return undefined;

  let name = first.text;
  while (
    codeTokens[cursor + 1]?.text === '.' &&
    codeTokens[cursor + 2] &&
    (codeTokens[cursor + 2]!.kind === 'identifier' || codeTokens[cursor + 2]!.kind === 'function')
  ) {
    name += `.${codeTokens[cursor + 2]!.text}`;
    cursor += 2;
  }

  return name;
}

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

function sliceWhereCondition(codeTokens: readonly Token[], startIndex: number): Token[] {
  const result: Token[] = [];
  let depth = 0;

  for (let index = startIndex; index < codeTokens.length; index += 1) {
    const token = codeTokens[index]!;
    if (token.text === '(') depth += 1;
    else if (token.text === ')') depth = Math.max(0, depth - 1);

    if (depth === 0 && token.text === ';') break;
    result.push(token);
  }

  return result;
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
    const inner = unwrapOuterParens(unwrapped.slice(1));
    if (inner.length === 3 && inner[1]?.text === '=') {
      const left = normalizeLiteral(inner[0]!);
      const right = normalizeLiteral(inner[2]!);
      return left !== null && right !== null && left !== right;
    }
    return false;
  }

  if (unwrapped.length === 3) {
    const left = unwrapped[0]!;
    const op = unwrapped[1]!.text;
    const right = unwrapped[2]!;

    const leftLit = normalizeLiteral(left);
    const rightLit = normalizeLiteral(right);

    if (leftLit !== null && rightLit !== null) {
      if (op === '=') return leftLit === rightLit;
      if (op === '<>' || op === '!=') return leftLit !== rightLit;
      const leftNum = Number(leftLit);
      const rightNum = Number(rightLit);
      if (!Number.isNaN(leftNum) && !Number.isNaN(rightNum)) {
        if (op === '>') return leftNum > rightNum;
        if (op === '<') return leftNum < rightNum;
        if (op === '>=') return leftNum >= rightNum;
        if (op === '<=') return leftNum <= rightNum;
      }
    }

    if (
      op === '=' &&
      left.kind === 'identifier' &&
      right.kind === 'identifier' &&
      left.text.toLowerCase() === right.text.toLowerCase()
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

  for (const token of tokens) {
    if (token.text === '(') depth += 1;
    else if (token.text === ')') depth = Math.max(0, depth - 1);

    if (depth === 0 && token.kind === 'keyword' && token.text.toLowerCase() === keyword) {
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
  if (token.kind === 'string') return token.text;
  return null;
}

function extractTargetObject(codeTokens: readonly Token[], keyword: string): string | undefined {
  const kwIndex = codeTokens.findIndex((token) => token.text.toLowerCase() === keyword);
  if (kwIndex === -1) return undefined;

  let cursor = kwIndex + 1;
  const objectTypes = new Set([
    'table',
    'view',
    'procedure',
    'proc',
    'index',
    'database',
    'schema',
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

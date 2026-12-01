import { classifyCommand, type CommandKind } from './command-classifier';
import { tokenize, type Token } from './highlighter';
import { findTableReferences } from './nolock-injector';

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

/**
 * Classifica o nível de risco operacional de uma consulta T-SQL (RF-SG-01).
 *
 * - `select` com `nolock` (ou sem tabelas): `none`
 * - `select` sem `nolock`: `low` (aviso leve)
 * - `insert`: `low` (confirmação simples)
 * - `update` / `delete` com `where` válido: `medium`
 * - `update` / `delete` sem `where` ou com predicado sempre-verdadeiro (`where 1=1`): `high`
 * - `merge`: `medium`
 * - `truncate` / `drop`: `high`
 * - `create` / `alter` / `exec`: `medium` (DDL exige nome do objeto)
 */
export function classifyRisk(sql: string): RiskAssessment {
  const commandKind = classifyCommand(sql);
  const tokens = tokenize(sql).filter((token) => token.kind !== 'comment');
  const mainKeyword = extractMainKeyword(tokens);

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
      const target = extractTargetObject(tokens, 'truncate');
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
      const whereIndex = findTopLevelWhereIndex(tokens);
      if (whereIndex === -1) {
        return {
          commandKind,
          confirmationMode: 'keyword',
          level: 'high',
          reason: `Comando ${mainKeyword.toUpperCase()} sem cláusula WHERE afeta toda a tabela.`,
          requiresConfirmation: true,
        };
      }

      const whereTokens = sliceWhereCondition(tokens, whereIndex + 1);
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

  const targetObject = extractTargetObject(tokens, mainKeyword);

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
    confirmationMode: mainKeyword === 'exec' ? 'simple' : 'object_name',
    level: 'medium',
    reason: `Operação DDL/procedimento (${mainKeyword.toUpperCase()}) altera estrutura ou executa rotina no banco.`,
    requiresConfirmation: true,
    ...(targetObject ? { targetObject } : {}),
  };
}

function extractMainKeyword(codeTokens: readonly Token[]): string {
  let index = 0;

  while (index < codeTokens.length) {
    const token = codeTokens[index]!;
    const lower = token.text.toLowerCase();

    if (lower === 'use') {
      index += 2;
      if (codeTokens[index]?.text === ';') index += 1;
      continue;
    }

    if (lower === 'if' && codeTokens[index + 1]?.text.toLowerCase() === 'exists') {
      const openIdx = index + 2;
      if (codeTokens[openIdx]?.text === '(') {
        let depth = 0;
        let probe = openIdx;
        while (probe < codeTokens.length) {
          if (codeTokens[probe]?.text === '(') depth += 1;
          else if (codeTokens[probe]?.text === ')') {
            depth -= 1;
            if (depth === 0) {
              index = probe + 1;
              break;
            }
          }
          probe += 1;
        }
        continue;
      }
    }

    return lower;
  }

  return '';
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

  // Divide por OR no nível 0: se qualquer ramo do OR for sempre verdadeiro, o predicado inteiro é!
  const orBranches = splitTopLevelByKeyword(unwrapped, 'or');
  if (orBranches.length > 1) {
    return orBranches.some((branch) => isAlwaysTruePredicate(branch));
  }

  // Divide por AND no nível 0: todos os ramos precisam ser sempre verdadeiros
  const andBranches = splitTopLevelByKeyword(unwrapped, 'and');
  if (andBranches.length > 1) {
    return andBranches.every((branch) => isAlwaysTruePredicate(branch));
  }

  // `not 1 = 0` ou `not 0 = 1`
  if (unwrapped[0]?.text.toLowerCase() === 'not') {
    const inner = unwrapOuterParens(unwrapped.slice(1));
    if (inner.length === 3 && inner[1]?.text === '=') {
      const left = normalizeLiteral(inner[0]!);
      const right = normalizeLiteral(inner[2]!);
      return left !== null && right !== null && left !== right;
    }
    return false;
  }

  // `1 = 1`, `'a' = 'a'`, `0 = 0`, `1 <> 0`, `1 != 0`, `2 > 1`, `1 < 2`, `1 >= 1`, `1 <= 1`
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

    // Identidade trivial coluna = coluna (ex.: Id = Id)
    if (
      op === '=' &&
      left.kind === 'identifier' &&
      right.kind === 'identifier' &&
      left.text.toLowerCase() === right.text.toLowerCase()
    ) {
      return true;
    }
  }

  // `true` isolado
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

  // `drop table if exists dbo.Clientes`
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

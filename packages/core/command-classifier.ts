import { InvalidSqlError } from './errors';
import { tokenize, type Token } from './highlighter';

export { InvalidSqlError } from './errors';

export type CommandKind = 'read' | 'write' | 'ddl';

export interface ParsedSqlStatement {
  commandKind: CommandKind;
  isSelectInto: boolean;
  mainKeyword: string;
  mainTokens: Token[];
  tokens: Token[];
}

const WRITE_KEYWORDS = new Set(['insert', 'update', 'delete', 'merge', 'truncate']);
const DDL_KEYWORDS = new Set(['create', 'alter', 'drop', 'exec', 'execute']);

const STATEMENT_STARTERS = new Set([
  'alter',
  'begin',
  'create',
  'declare',
  'delete',
  'drop',
  'exec',
  'execute',
  'if',
  'insert',
  'merge',
  'select',
  'set',
  'truncate',
  'update',
  'use',
  'with',
]);

const ALWAYS_NEW_STATEMENT_KEYWORDS = new Set([
  'alter',
  'begin',
  'create',
  'declare',
  'drop',
  'else',
  'exec',
  'execute',
  'merge',
  'truncate',
  'use',
]);

const IF_EXISTS_PRECEDING_OBJECTS = new Set([
  'database',
  'function',
  'index',
  'proc',
  'procedure',
  'schema',
  'table',
  'trigger',
  'view',
]);

const DML_NON_BOUNDARY_PREV = new Set(['after', 'for', 'instead', 'of', 'on', 'then', ',']);
const SELECT_CONTINUATION_PREV = new Set([
  'all',
  'as',
  'except',
  'intersect',
  'into',
  'union',
  'values',
]);

const COMMAND_KIND_RANK: Record<CommandKind, number> = {
  ddl: 2,
  read: 0,
  write: 1,
};

/** Remove comentários e espaços antes do primeiro comando SQL. */
export function stripLeadingComments(sql: string): string {
  let remaining = sql.trimStart();

  while (remaining.startsWith('--') || remaining.startsWith('/*')) {
    if (remaining.startsWith('--')) {
      const lineEnd = remaining.indexOf('\n');
      remaining = lineEnd === -1 ? '' : remaining.slice(lineEnd + 1).trimStart();
      continue;
    }

    let depth = 1;
    let cursor = 2;
    while (cursor < remaining.length && depth > 0) {
      if (remaining[cursor] === '/' && remaining[cursor + 1] === '*') {
        depth += 1;
        cursor += 2;
      } else if (remaining[cursor] === '*' && remaining[cursor + 1] === '/') {
        depth -= 1;
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    remaining = depth > 0 ? '' : remaining.slice(cursor).trimStart();
  }

  return remaining;
}

/**
 * Extrai e classifica todas as instruções executáveis de um batch T-SQL,
 * tratando múltiplos comandos (`;`, `GO` ou sem `;`), CTEs (`WITH ...`),
 * `SELECT ... INTO`, `EXECUTE`, `DECLARE`, `IF` e blocos `BEGIN ... END`.
 */
export function parseSqlStatements(sql: string): ParsedSqlStatement[] {
  const cleanedSql = stripLeadingComments(sql);

  if (!cleanedSql) {
    throw new InvalidSqlError('SQL vazio ou composto apenas por comentários', 'EMPTY_SQL');
  }

  if (!/^[A-Za-z;(]/.test(cleanedSql)) {
    throw new InvalidSqlError('Não foi possível identificar o comando SQL', 'INVALID_SQL');
  }

  const codeTokens = tokenize(cleanedSql).filter((token) => token.kind !== 'comment');
  const rawSegments = splitBySemicolonAndGo(cleanedSql, codeTokens);

  if (rawSegments.length === 0) {
    throw new InvalidSqlError('Não foi possível identificar o comando SQL', 'INVALID_SQL');
  }

  const statements: ParsedSqlStatement[] = [];
  let sawReadOnlySetup = false;

  for (const segment of rawSegments) {
    const expanded = expandSegmentIntoStatements(segment, rawSegments.length > 1);
    sawReadOnlySetup = sawReadOnlySetup || expanded.sawReadOnlySetup;
    for (const stmtTokens of expanded.statements) {
      statements.push(classifySingleStatement(stmtTokens));
    }
  }

  if (statements.length === 0) {
    if (sawReadOnlySetup) {
      return [
        {
          commandKind: 'read',
          isSelectInto: false,
          mainKeyword: 'use',
          mainTokens: codeTokens,
          tokens: codeTokens,
        },
      ];
    }
    throw new InvalidSqlError('Não foi possível identificar o comando SQL', 'INVALID_SQL');
  }

  return statements;
}

/**
 * Classifica um comando ou batch SQL como leitura, escrita ou DDL,
 * retornando o maior nível de impacto entre todas as instruções do batch.
 */
export function classifyCommand(sql: string): CommandKind {
  const statements = parseSqlStatements(sql);
  let strongest: CommandKind = 'read';

  for (const statement of statements) {
    if (COMMAND_KIND_RANK[statement.commandKind] > COMMAND_KIND_RANK[strongest]) {
      strongest = statement.commandKind;
    }
  }

  return strongest;
}

function splitBySemicolonAndGo(sql: string, codeTokens: readonly Token[]): Token[][] {
  const segments: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;

  for (let i = 0; i < codeTokens.length; i += 1) {
    const token = codeTokens[i]!;
    if (token.text === '(') {
      depth += 1;
    } else if (token.text === ')') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && token.text === ';') {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    } else if (depth === 0 && isStandaloneGo(sql, token)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      const next = codeTokens[i + 1];
      if (next && next.kind === 'number' && !sql.slice(token.end, next.start).includes('\n')) {
        i += 1;
      }
      continue;
    }

    current.push(token);
  }

  if (current.length > 0) {
    segments.push(current);
  }

  return segments;
}

function isStandaloneGo(sql: string, token: Token): boolean {
  if (token.text.toLowerCase() !== 'go') return false;

  const lineStart = sql.lastIndexOf('\n', Math.max(0, token.start - 1)) + 1;
  const nextNewline = sql.indexOf('\n', token.end);
  const lineEnd = nextNewline === -1 ? sql.length : nextNewline;

  return (
    /^[ \t\r]*$/.test(sql.slice(lineStart, token.start)) &&
    /^[ \t\r]*(?:\d+[ \t\r]*)?(?:--.*|\/\*[\s\S]*\*\/[ \t\r]*)?$/.test(
      sql.slice(token.end, lineEnd),
    )
  );
}

function findMatchingParen(tokens: readonly Token[], openIndex: number): number {
  if (tokens[openIndex]?.text !== '(') return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const text = tokens[i]!.text;
    if (text === '(') depth += 1;
    else if (text === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function expandSegmentIntoStatements(
  segment: readonly Token[],
  hasSiblingSegments: boolean,
): {
  sawReadOnlySetup: boolean;
  statements: Token[][];
} {
  const statements: Token[][] = [];
  let sawReadOnlySetup = false;
  let index = 0;

  while (index < segment.length) {
    const lower = segment[index]!.text.toLowerCase();

    if (lower === 'use') {
      sawReadOnlySetup = true;
      index += 2;
      continue;
    }

    if (lower === 'begin' || lower === 'commit' || lower === 'rollback') {
      const nextLower = segment[index + 1]?.text.toLowerCase();
      if (nextLower === 'tran' || nextLower === 'transaction' || nextLower === 'work') {
        sawReadOnlySetup = true;
        index += 2;
        if (
          nextLower !== 'work' &&
          segment[index]?.kind === 'identifier' &&
          !STATEMENT_STARTERS.has(segment[index]!.text.toLowerCase())
        ) {
          index += 1;
        }
        continue;
      }
      if (lower === 'begin') {
        index += nextLower === 'try' || nextLower === 'catch' ? 2 : 1;
        continue;
      }
      sawReadOnlySetup = true;
      index += 1;
      continue;
    }

    if (lower === 'end') {
      const nextLower = segment[index + 1]?.text.toLowerCase();
      index += nextLower === 'try' || nextLower === 'catch' ? 2 : 1;
      continue;
    }

    if (lower === 'else') {
      index += 1;
      continue;
    }

    if (lower === 'if') {
      index = advancePastIfCondition(segment, index);
      continue;
    }

    if (lower === 'declare' || lower === 'set') {
      const nextStmt = advanceUntilNextStatement(segment, index + 1);
      const setTarget = segment[index + 1]?.text.toLowerCase() ?? '';
      const isShowplanDirective = setTarget.startsWith('showplan');
      const isAllowedMultiSegmentSet =
        lower === 'set' &&
        hasSiblingSegments &&
        !isShowplanDirective &&
        (setTarget.startsWith('@') ||
          segment[index + 1]?.kind === 'identifier' ||
          segment[index + 1]?.kind === 'keyword');
      if (lower === 'declare' || nextStmt < segment.length || isAllowedMultiSegmentSet) {
        sawReadOnlySetup = true;
        index = nextStmt;
        continue;
      }
      statements.push(segment.slice(index));
      break;
    }

    if (segment[index]?.text === '(') {
      const closeIdx = findMatchingParen(segment, index);
      if (closeIdx !== -1) {
        const innerFirst = segment[index + 1]?.text.toLowerCase();
        if (innerFirst === 'select' || innerFirst === 'with') {
          const endIndex = scanStatementEnd(segment, index + 1);
          statements.push(segment.slice(index + 1, closeIdx));
          index = Math.max(closeIdx + 1, endIndex > closeIdx ? closeIdx + 1 : endIndex);
          while (
            segment[index] &&
            (segment[index]!.text.toLowerCase() === 'union' ||
              segment[index]!.text.toLowerCase() === 'all' ||
              segment[index]!.text.toLowerCase() === 'intersect' ||
              segment[index]!.text.toLowerCase() === 'except')
          ) {
            index += 1;
          }
          continue;
        }
      }
    }

    const endIndex = scanStatementEnd(segment, index);
    statements.push(segment.slice(index, endIndex));
    index = endIndex;
  }

  return { sawReadOnlySetup, statements };
}

function advancePastIfCondition(segment: readonly Token[], ifIndex: number): number {
  if (segment[ifIndex + 1]?.text.toLowerCase() === 'exists') {
    const closeIdx = findMatchingParen(segment, ifIndex + 2);
    if (closeIdx === -1) {
      throw new InvalidSqlError('Bloco condicional SQL sem fechamento', 'MALFORMED_SQL');
    }
    return closeIdx + 1;
  }

  let probe = ifIndex + 1;
  while (probe < segment.length) {
    const token = segment[probe]!;
    if (token.text === '(') {
      const closeIdx = findMatchingParen(segment, probe);
      if (closeIdx === -1) {
        throw new InvalidSqlError('Bloco condicional SQL sem fechamento', 'MALFORMED_SQL');
      }
      probe = closeIdx + 1;
      continue;
    }

    if (STATEMENT_STARTERS.has(token.text.toLowerCase())) {
      return probe;
    }
    probe += 1;
  }

  throw new InvalidSqlError('Bloco condicional SQL sem instrução alvo', 'MALFORMED_SQL');
}

function advanceUntilNextStatement(segment: readonly Token[], startIndex: number): number {
  let probe = startIndex;
  let depth = 0;

  while (probe < segment.length) {
    const token = segment[probe]!;
    if (token.text === '(') depth += 1;
    else if (token.text === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && STATEMENT_STARTERS.has(token.text.toLowerCase())) {
      return probe;
    }
    probe += 1;
  }

  return segment.length;
}

function skipCteHeader(tokens: readonly Token[], startIndex: number): number {
  let cursor = startIndex + 1;

  while (cursor < tokens.length) {
    const nameToken = tokens[cursor];
    if (
      !nameToken ||
      nameToken.kind === 'operator' ||
      nameToken.kind === 'string' ||
      nameToken.kind === 'number'
    ) {
      throw new InvalidSqlError('Definição de CTE SQL malformada', 'MALFORMED_SQL');
    }
    cursor += 1;

    if (tokens[cursor]?.text === '(') {
      const colClose = findMatchingParen(tokens, cursor);
      if (colClose === -1) {
        throw new InvalidSqlError('Lista de colunas da CTE sem fechamento', 'MALFORMED_SQL');
      }
      cursor = colClose + 1;
    }

    if (tokens[cursor]?.text.toLowerCase() !== 'as') {
      throw new InvalidSqlError('CTE SQL sem palavra-chave AS', 'MALFORMED_SQL');
    }
    cursor += 1;

    const bodyClose = findMatchingParen(tokens, cursor);
    if (bodyClose === -1) {
      throw new InvalidSqlError('Corpo da CTE SQL sem fechamento', 'MALFORMED_SQL');
    }
    cursor = bodyClose + 1;

    if (tokens[cursor]?.text === ',') {
      cursor += 1;
      continue;
    }

    return cursor;
  }

  throw new InvalidSqlError('CTE SQL sem instrução principal', 'MALFORMED_SQL');
}

function isNewCteStart(segment: readonly Token[], index: number): boolean {
  const next = segment[index + 1];
  if (!next || (next.kind !== 'identifier' && next.kind !== 'function')) return false;

  let probe = index + 2;
  if (segment[probe]?.text === '(') {
    const closeIdx = findMatchingParen(segment, probe);
    if (closeIdx === -1) return false;
    probe = closeIdx + 1;
  }

  return segment[probe]?.text.toLowerCase() === 'as' && segment[probe + 1]?.text === '(';
}

function scanStatementEnd(segment: readonly Token[], startIndex: number): number {
  const firstLower = segment[startIndex]!.text.toLowerCase();
  const mainVerbIndex = firstLower === 'with' ? skipCteHeader(segment, startIndex) : startIndex;
  const mainVerb = segment[mainVerbIndex]?.text.toLowerCase() ?? '';

  let depth = 0;
  let caseDepth = 0;

  for (let probe = mainVerbIndex + 1; probe < segment.length; probe += 1) {
    const token = segment[probe]!;
    if (token.text === '(') {
      depth += 1;
      continue;
    }
    if (token.text === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;

    const lower = token.text.toLowerCase();
    const prev = segment[probe - 1]?.text.toLowerCase() ?? '';

    if (lower === 'case') {
      caseDepth += 1;
      continue;
    }
    if (lower === 'end') {
      if (caseDepth > 0) {
        caseDepth -= 1;
        continue;
      }
      return probe;
    }
    if (caseDepth > 0) continue;

    if (ALWAYS_NEW_STATEMENT_KEYWORDS.has(lower)) {
      if (lower === 'alter' && prev === 'or') {
        continue;
      }
      return probe;
    }

    if (lower === 'if' && !IF_EXISTS_PRECEDING_OBJECTS.has(prev)) {
      return probe;
    }

    if (
      (lower === 'delete' || lower === 'update' || lower === 'insert') &&
      mainVerb !== 'merge' &&
      !DML_NON_BOUNDARY_PREV.has(prev)
    ) {
      return probe;
    }

    if (
      lower === 'select' &&
      mainVerb !== 'insert' &&
      mainVerb !== 'create' &&
      mainVerb !== 'alter' &&
      !SELECT_CONTINUATION_PREV.has(prev)
    ) {
      return probe;
    }

    if (lower === 'with' && isNewCteStart(segment, probe)) {
      return probe;
    }
  }

  return segment.length;
}

function hasTopLevelSelectInto(mainTokens: readonly Token[]): boolean {
  let depth = 0;

  for (let i = 1; i < mainTokens.length; i += 1) {
    const token = mainTokens[i]!;
    if (token.text === '(') {
      depth += 1;
      continue;
    }
    if (token.text === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;

    const lower = token.text.toLowerCase();
    if (lower === 'from' || lower === 'union' || lower === 'except' || lower === 'intersect') {
      return false;
    }
    if (lower === 'into') {
      return true;
    }
  }

  return false;
}

function classifySingleStatement(stmtTokens: readonly Token[]): ParsedSqlStatement {
  const firstLower = stmtTokens[0]!.text.toLowerCase();
  const mainStartIndex = firstLower === 'with' ? skipCteHeader(stmtTokens, 0) : 0;
  const mainTokens = stmtTokens.slice(mainStartIndex);
  const mainToken = mainTokens[0];

  if (!mainToken || !/^[a-z]+$/i.test(mainToken.text)) {
    throw new InvalidSqlError('Não foi possível identificar o comando SQL', 'INVALID_SQL');
  }

  const mainKeyword = mainToken.text.toLowerCase();

  if (mainKeyword === 'select') {
    if (hasTopLevelSelectInto(mainTokens)) {
      return {
        commandKind: 'write',
        isSelectInto: true,
        mainKeyword: 'select_into',
        mainTokens,
        tokens: [...stmtTokens],
      };
    }

    return {
      commandKind: 'read',
      isSelectInto: false,
      mainKeyword: 'select',
      mainTokens,
      tokens: [...stmtTokens],
    };
  }

  if (WRITE_KEYWORDS.has(mainKeyword)) {
    return {
      commandKind: 'write',
      isSelectInto: false,
      mainKeyword,
      mainTokens,
      tokens: [...stmtTokens],
    };
  }

  if (DDL_KEYWORDS.has(mainKeyword)) {
    return {
      commandKind: 'ddl',
      isSelectInto: false,
      mainKeyword,
      mainTokens,
      tokens: [...stmtTokens],
    };
  }

  throw new InvalidSqlError(`Comando SQL não suportado: ${mainKeyword}`, 'UNSUPPORTED_COMMAND');
}

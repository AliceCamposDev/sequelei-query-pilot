export type TokenKind =
  | 'comment'
  | 'function'
  | 'identifier'
  | 'keyword'
  | 'nolock'
  | 'number'
  | 'operator'
  | 'string'
  | 'type';

export interface Token {
  end: number;
  kind: TokenKind;
  start: number;
  text: string;
}

export const KEYWORDS = new Set([
  'all',
  'alter',
  'and',
  'any',
  'apply',
  'as',
  'asc',
  'begin',
  'between',
  'by',
  'case',
  'create',
  'cross',
  'declare',
  'default',
  'delete',
  'desc',
  'distinct',
  'drop',
  'else',
  'end',
  'except',
  'exec',
  'execute',
  'exists',
  'fetch',
  'from',
  'full',
  'group',
  'having',
  'if',
  'in',
  'inner',
  'insert',
  'intersect',
  'into',
  'is',
  'join',
  'left',
  'like',
  'merge',
  'next',
  'not',
  'null',
  'offset',
  'on',
  'only',
  'or',
  'order',
  'outer',
  'over',
  'partition',
  'percent',
  'right',
  'rows',
  'select',
  'set',
  'table',
  'then',
  'top',
  'truncate',
  'union',
  'update',
  'use',
  'using',
  'values',
  'view',
  'when',
  'where',
  'with',
]);

export const FUNCS = new Set([
  'avg',
  'cast',
  'coalesce',
  'concat',
  'convert',
  'count',
  'dateadd',
  'datediff',
  'datename',
  'datepart',
  'day',
  'dense_rank',
  'format',
  'getdate',
  'getutcdate',
  'isnull',
  'left',
  'len',
  'lower',
  'ltrim',
  'max',
  'min',
  'month',
  'nullif',
  'rank',
  'replace',
  'right',
  'round',
  'row_number',
  'rtrim',
  'substring',
  'sum',
  'trim',
  'upper',
  'year',
]);

export const TYPES = new Set([
  'bigint',
  'bit',
  'date',
  'datetime',
  'datetime2',
  'decimal',
  'float',
  'int',
  'money',
  'nvarchar',
  'real',
  'smallint',
  'text',
  'uniqueidentifier',
  'varchar',
]);

function isWordStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isHexDigit(ch: string): boolean {
  return isDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function hasNextOpenParen(sql: string, end: number): boolean {
  let cursor = end;
  while (cursor < sql.length && isWhitespace(sql[cursor]!)) {
    cursor += 1;
  }
  return sql[cursor] === '(';
}

function canStartNegativeNumber(prevToken: Token | undefined): boolean {
  if (!prevToken) return true;
  if (prevToken.kind === 'keyword') return true;
  if (prevToken.kind === 'operator') {
    return prevToken.text !== ')' && prevToken.text !== '.';
  }
  return false;
}

/**
 * Tokeniza T-SQL tratando strings Unicode (`N'...'`), identificadores entre colchetes (`[...]`)
 * e aspas duplas (`"..."`), comentários de bloco aninhados, operadores compostos
 * e subtração vs números negativos sem interpretar palavras dentro de strings ou comentários.
 */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let cursor = 0;
  const len = sql.length;

  while (cursor < len) {
    const ch = sql[cursor]!;

    if (isWhitespace(ch)) {
      cursor += 1;
      continue;
    }

    // Comentário de linha --
    if (ch === '-' && sql[cursor + 1] === '-') {
      const start = cursor;
      cursor += 2;
      while (cursor < len && sql[cursor] !== '\n' && sql[cursor] !== '\r') {
        cursor += 1;
      }
      tokens.push({ end: cursor, kind: 'comment', start, text: sql.slice(start, cursor) });
      continue;
    }

    // Comentário de bloco /* ... */ com suporte a aninhamento T-SQL e proteção a não-fechamento
    if (ch === '/' && sql[cursor + 1] === '*') {
      const start = cursor;
      cursor += 2;
      let depth = 1;
      while (cursor < len && depth > 0) {
        if (sql[cursor] === '/' && sql[cursor + 1] === '*') {
          depth += 1;
          cursor += 2;
        } else if (sql[cursor] === '*' && sql[cursor + 1] === '/') {
          depth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
      tokens.push({ end: cursor, kind: 'comment', start, text: sql.slice(start, cursor) });
      continue;
    }

    // String Unicode N'...' ou string simples '...' (com escape '' e proteção a não-fechamento)
    if (ch === "'" || ((ch === 'N' || ch === 'n') && sql[cursor + 1] === "'")) {
      const start = cursor;
      cursor += ch === "'" ? 1 : 2;
      while (cursor < len) {
        if (sql[cursor] === "'") {
          if (sql[cursor + 1] === "'") {
            cursor += 2;
            continue;
          }
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      tokens.push({ end: cursor, kind: 'string', start, text: sql.slice(start, cursor) });
      continue;
    }

    // Identificador entre aspas duplas "..." (escape "")
    if (ch === '"') {
      const start = cursor;
      cursor += 1;
      while (cursor < len) {
        if (sql[cursor] === '"') {
          if (sql[cursor + 1] === '"') {
            cursor += 2;
            continue;
          }
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      tokens.push({ end: cursor, kind: 'identifier', start, text: sql.slice(start, cursor) });
      continue;
    }

    // Identificador entre colchetes [...] (escape ]])
    if (ch === '[') {
      const start = cursor;
      cursor += 1;
      while (cursor < len) {
        if (sql[cursor] === ']') {
          if (sql[cursor + 1] === ']') {
            cursor += 2;
            continue;
          }
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      tokens.push({ end: cursor, kind: 'identifier', start, text: sql.slice(start, cursor) });
      continue;
    }

    // Literal hexadecimal 0x...
    if (ch === '0' && (sql[cursor + 1] === 'x' || sql[cursor + 1] === 'X')) {
      const start = cursor;
      cursor += 2;
      while (cursor < len && isHexDigit(sql[cursor]!)) {
        cursor += 1;
      }
      tokens.push({ end: cursor, kind: 'number', start, text: sql.slice(start, cursor) });
      continue;
    }

    // Número (só aceita sinal negativo unário quando o contexto permite)
    const prevCodeToken = tokens[tokens.length - 1];
    if (
      isDigit(ch) ||
      (ch === '-' && isDigit(sql[cursor + 1] ?? '') && canStartNegativeNumber(prevCodeToken))
    ) {
      const start = cursor;
      if (ch === '-') cursor += 1;
      while (cursor < len && isDigit(sql[cursor]!)) {
        cursor += 1;
      }
      if (sql[cursor] === '.' && isDigit(sql[cursor + 1] ?? '')) {
        cursor += 1;
        while (cursor < len && isDigit(sql[cursor]!)) {
          cursor += 1;
        }
      }
      tokens.push({ end: cursor, kind: 'number', start, text: sql.slice(start, cursor) });
      continue;
    }

    // Operadores compostos (2 caracteres)
    const twoChar = sql.slice(cursor, cursor + 2);
    if (
      twoChar === '<>' ||
      twoChar === '<=' ||
      twoChar === '>=' ||
      twoChar === '!=' ||
      twoChar === '+=' ||
      twoChar === '-=' ||
      twoChar === '*=' ||
      twoChar === '/=' ||
      twoChar === '%=' ||
      twoChar === '::'
    ) {
      tokens.push({ end: cursor + 2, kind: 'operator', start: cursor, text: twoChar });
      cursor += 2;
      continue;
    }

    // Operadores e pontuação de 1 caractere
    if ('=<>+-*/%&|^~(),.;:'.includes(ch)) {
      tokens.push({ end: cursor + 1, kind: 'operator', start: cursor, text: ch });
      cursor += 1;
      continue;
    }

    // Variáveis (@var, @@var) e tabelas temporárias (#tmp, ##tmp)
    if (ch === '@' || ch === '#') {
      const start = cursor;
      cursor += 1;
      if (sql[cursor] === ch) cursor += 1;
      if (cursor < len && isWordStart(sql[cursor]!)) {
        while (cursor < len && isWordPart(sql[cursor]!)) {
          cursor += 1;
        }
        tokens.push({ end: cursor, kind: 'identifier', start, text: sql.slice(start, cursor) });
        continue;
      }
      cursor = start + 1;
      continue;
    }

    // Palavras, keywords, funções, tipos e identificadores compostos (schema.Tabela)
    if (isWordStart(ch)) {
      const start = cursor;
      while (cursor < len && isWordPart(sql[cursor]!)) {
        cursor += 1;
      }
      while (sql[cursor] === '.' && isWordStart(sql[cursor + 1] ?? '')) {
        cursor += 1;
        while (cursor < len && isWordPart(sql[cursor]!)) {
          cursor += 1;
        }
      }
      const text = sql.slice(start, cursor);
      const kind = classifyWordToken(text, sql, cursor);
      tokens.push({ end: cursor, kind, start, text });
      continue;
    }

    cursor += 1;
  }

  return tokens;
}

function classifyWordToken(text: string, sql: string, end: number): TokenKind {
  const normalized = text.toLowerCase();
  const followedByParen = hasNextOpenParen(sql, end);

  if (normalized === 'nolock') return 'nolock';
  if ((normalized === 'left' || normalized === 'right') && followedByParen) return 'function';
  if (TYPES.has(normalized)) return 'type';
  if (KEYWORDS.has(normalized)) return 'keyword';
  if (FUNCS.has(normalized) || followedByParen) return 'function';

  return 'identifier';
}

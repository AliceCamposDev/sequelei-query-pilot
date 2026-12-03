import { classifyCommand } from './command-classifier';
import { formatSQL } from './formatter';
import { FUNCS, tokenize, type Token } from './highlighter';
import { findTableReferences } from './nolock-injector';
import { classifyRisk } from './risk-classifier';
import { prepareSql } from './sql-pipeline';

export type AgentCapability =
  'detect_antipatterns' | 'explain' | 'fix' | 'generate_sql' | 'optimize_plan' | 'rewrite_cte';

export type AntiPatternCode =
  | 'FUNCTION_IN_WHERE'
  | 'LEADING_WILDCARD_LIKE'
  | 'MISSING_NOLOCK'
  | 'SELECT_STAR'
  | 'UNBOUNDED_WRITE';

export interface SqlAntiPattern {
  code: AntiPatternCode;
  detail: string;
  severity: 'high' | 'low' | 'medium';
  suggestion: string;
}

/**
 * Identifica a capacidade avançada solicitada na mensagem do usuário (Dia 80).
 */
export function detectAgentCapability(
  userMessage: string,
  explicitMode?: 'plan_optimization' | 'sql_generation',
): AgentCapability {
  const text = userMessage.trim().toLowerCase();

  if (/(?:anti-?patterns?|boas pr[aá]ticas|code smell|audite esta query)/.test(text)) {
    return 'detect_antipatterns';
  }
  if (/(?:reescrev\w*|convert\w*|transform\w*).*\bcte\b|\bcomo cte\b/.test(text)) {
    return 'rewrite_cte';
  }
  if (/(?:corrij\w*|corrig\w*|consert\w*|erro de sintaxe|\bfix\b)/.test(text)) {
    return 'fix';
  }
  if (/(?:expliqu\w*|explic\w*|passo a passo|o que (?:esta|essa) query faz)/.test(text)) {
    return 'explain';
  }
  if (
    explicitMode === 'plan_optimization' ||
    /(?:plano de execu[cç][aã]o|index scan|table scan|otimiz\w*)/.test(text)
  ) {
    return 'optimize_plan';
  }

  return 'generate_sql';
}

/**
 * Detecta anti-patterns comuns de T-SQL (select *, funções em WHERE, like '%...',
 * ausência de with (nolock) e escrita sem filtro WHERE seguro).
 */
export function detectSqlAntiPatterns(sql: string): SqlAntiPattern[] {
  const trimmed = sql.trim();
  if (!trimmed) return [];

  const tokens = tokenize(trimmed).filter((token) => token.kind !== 'comment');
  if (tokens.length === 0) return [];

  const findings: SqlAntiPattern[] = [];

  if (hasSelectStar(tokens)) {
    findings.push({
      code: 'SELECT_STAR',
      detail: 'Uso de `select *` retorna colunas desnecessárias e aumenta I/O e tráfego de rede.',
      severity: 'medium',
      suggestion: 'Liste explicitamente apenas as colunas necessárias na cláusula select.',
    });
  }

  const whereFunctions = findFunctionsInWhere(tokens);
  if (whereFunctions.length > 0) {
    findings.push({
      code: 'FUNCTION_IN_WHERE',
      detail: `Função aplicada na cláusula WHERE (${whereFunctions.join(', ')}) torna o predicado não-SARGable e impede Index Seek.`,
      severity: 'high',
      suggestion:
        'Reescreva o filtro usando intervalos diretos na coluna (ex.: Data >= ... and Data < ...).',
    });
  }

  if (hasLeadingWildcardLike(tokens)) {
    findings.push({
      code: 'LEADING_WILDCARD_LIKE',
      detail: "Filtro `like '%...'` com curinga inicial impede o uso eficiente de índices B-Tree.",
      severity: 'medium',
      suggestion: "Prefira busca por prefixo (`like 'termo%'`) ou Full-Text Search.",
    });
  }

  try {
    const kind = classifyCommand(trimmed);
    if (kind === 'read') {
      const refs = findTableReferences(tokens).filter((ref) => !ref.isCte);
      if (refs.some((ref) => !ref.hasNolock)) {
        findings.push({
          code: 'MISSING_NOLOCK',
          detail:
            'Consulta de leitura sem hint `with (nolock)` pode causar bloqueios em tabelas movimentadas.',
          severity: 'low',
          suggestion: 'Adicione `with (nolock)` às tabelas consultadas em leituras.',
        });
      }
    } else if (kind === 'write') {
      const risk = classifyRisk(trimmed);
      if (risk.level === 'high') {
        const isTruncate = /\btruncate\b/i.test(trimmed);
        findings.push({
          code: 'UNBOUNDED_WRITE',
          detail: risk.reason,
          severity: 'high',
          suggestion: isTruncate
            ? 'Confirme se TRUNCATE TABLE é realmente necessário ou prefira DELETE com filtro WHERE em transação controlada.'
            : 'Adicione uma cláusula WHERE específica antes de executar a escrita.',
        });
      }
    }
  } catch {
    // SQL parcialmente inválido ainda mantém os anti-patterns sintáticos já detectados
  }

  return findings;
}

/**
 * Produz explicação estruturada passo a passo de uma consulta T-SQL (Dia 80).
 */
export function explainSqlSteps(sql: string): string[] {
  const trimmed = sql.trim();
  if (!trimmed) return [];

  const tokens = tokenize(trimmed).filter((token) => token.kind !== 'comment');
  const lowerWords = tokens.map((token) => token.text.toLowerCase());
  const steps: string[] = [];

  const refs = findTableReferences(tokens);
  const cteRefs = refs.filter((ref) => ref.isCte).map((ref) => ref.tableName);
  const realRefs = refs.filter((ref) => !ref.isCte).map((ref) => ref.tableName);

  if (cteRefs.length > 0) {
    steps.push(`1. Define CTE(s) intermediária(s): ${cteRefs.join(', ')}.`);
  }

  if (realRefs.length > 0) {
    steps.push(
      `${steps.length + 1}. Lê os dados a partir de ${realRefs.join(', ')}${
        refs.some((ref) => !ref.isCte && ref.hasNolock) ? ' utilizando hint with (nolock)' : ''
      }.`,
    );
  }

  if (lowerWords.includes('join')) {
    steps.push(`${steps.length + 1}. Combina registros relacionados por meio de cláusula JOIN.`);
  }

  if (lowerWords.includes('where')) {
    steps.push(`${steps.length + 1}. Filtra os registros conforme os critérios da cláusula WHERE.`);
  }

  if (lowerWords.includes('group')) {
    steps.push(`${steps.length + 1}. Agrupa e agrega os resultados com GROUP BY.`);
  }

  if (lowerWords.includes('having')) {
    steps.push(`${steps.length + 1}. Filtra os grupos agregados usando HAVING.`);
  }

  if (lowerWords.includes('order')) {
    steps.push(`${steps.length + 1}. Ordena o conjunto final conforme ORDER BY.`);
  }

  if (lowerWords.includes('top')) {
    steps.push(`${steps.length + 1}. Limita a quantidade de linhas retornadas com TOP.`);
  }

  if (steps.length === 0) {
    steps.push('1. Executa a instrução SQL informada diretamente no banco ativo.');
  }

  return steps;
}

/**
 * Reescreve uma consulta SELECT em formato CTE equivalente, normalizada e com `with (nolock)`.
 * Não envolve comandos de escrita/DDL em CTE (preserva o comando original).
 */
export function rewriteSqlAsCte(sql: string, cteName = 'base_consulta'): string {
  const prepared = prepareSql(sql, { applyNolock: true });
  const body = prepared.formattedSql.replace(/;\s*$/, '').trim();
  if (prepared.commandKind !== 'read') {
    return `${body};`;
  }

  const safeName = /^[A-Za-z_][\w]*$/.test(cteName) ? cteName : 'base_consulta';
  const firstCodeToken = tokenize(body).find((token) => token.kind !== 'comment');

  if (firstCodeToken?.text.toLowerCase() === 'with') {
    return `${body};`;
  }

  const indentedBody = body
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');

  return `with ${safeName} as (\n${indentedBody}\n)\nselect *\nfrom ${safeName};`;
}

/**
 * Corrige problemas comuns em T-SQL respeitando tokens (nunca altera strings ou identificadores
 * compostos como `dbo.Form`), removendo vírgulas duplicadas/sobrando antes de FROM, corrigindo
 * typos (`selet`/`form`), padronizando keywords em minúsculas e aplicando `with (nolock)`.
 */
export function fixCommonSqlIssues(sql: string): { fixedSql: string; fixes: string[] } {
  const fixes: string[] = [];
  const trimmed = sql.trim();
  const rawTokens = tokenize(trimmed);

  // Aplica correções estritamente em offsets de tokens fora de strings/comentários
  const replacements: Array<{ end: number; reason: string; start: number; text: string }> = [];
  const seenReasons = new Set<string>();

  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i]!;
    if (token.kind === 'string' || token.kind === 'comment') continue;

    const lower = token.text.toLowerCase();
    const prev = rawTokens[i - 1];
    const next = rawTokens[i + 1];

    if (token.text === ',' && next?.text === ',') {
      replacements.push({
        end: token.end,
        reason: 'Removidas vírgulas duplicadas.',
        start: token.start,
        text: '',
      });
      continue;
    }

    if (token.text === ',' && next?.text.toLowerCase() === 'from' && next.kind === 'keyword') {
      replacements.push({
        end: token.end,
        reason: 'Removida vírgula sobrando antes da cláusula FROM.',
        start: token.start,
        text: '',
      });
      continue;
    }

    if (token.kind === 'identifier' && lower === 'selet' && prev?.text !== '.') {
      replacements.push({
        end: token.end,
        reason: 'Corrigido erro de digitação `selet` para `select`.',
        start: token.start,
        text: 'select',
      });
      continue;
    }

    if (
      token.kind === 'identifier' &&
      lower === 'form' &&
      !token.text.includes('.') &&
      prev?.text !== '.' &&
      next &&
      (next.kind === 'identifier' || next.kind === 'function')
    ) {
      replacements.push({
        end: token.end,
        reason: 'Corrigido erro de digitação `form` para `from`.',
        start: token.start,
        text: 'from',
      });
    }
  }

  let candidate = trimmed;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const rep = replacements[i]!;
    candidate = `${candidate.slice(0, rep.start)}${rep.text}${candidate.slice(rep.end)}`;
    if (!seenReasons.has(rep.reason)) {
      seenReasons.add(rep.reason);
      fixes.push(rep.reason);
    }
  }

  const prepared = prepareSql(candidate, { applyNolock: true });
  if (prepared.nolockApplied) {
    fixes.push('Aplicado hint `with (nolock)` nas tabelas de leitura.');
  }
  const formatted = formatSQL(prepared.executableSql);
  if (formatted !== prepared.executableSql) {
    fixes.push('Padronizadas keywords T-SQL em minúsculas e indentação.');
  }

  return { fixedSql: formatted, fixes };
}

const SELECT_STAR_PREV_ALLOWED = new Set(['select', 'distinct', 'all', ',', '.']);

function hasSelectStar(tokens: readonly Token[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'keyword' || token.text.toLowerCase() !== 'select') continue;

    let depth = 0;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const probe = tokens[j]!;
      if (probe.text === '(') {
        depth += 1;
        continue;
      }
      if (probe.text === ')') {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth > 0) continue;

      const lower = probe.text.toLowerCase();
      if (lower === 'from' || lower === ';') break;
      if (probe.text === '*') {
        const prev = tokens[j - 1];
        const prevLower = prev?.text.toLowerCase() ?? '';
        const isTopCountBeforeStar =
          prev?.kind === 'number' &&
          (tokens[j - 2]?.text.toLowerCase() === 'top' ||
            (tokens[j - 1]?.text.toLowerCase() === 'percent' &&
              tokens[j - 3]?.text.toLowerCase() === 'top'));
        if (SELECT_STAR_PREV_ALLOWED.has(prevLower) || isTopCountBeforeStar) {
          return true;
        }
      }
    }
  }
  return false;
}

const DATEPART_KEYWORDS = new Set([
  'yy',
  'yyyy',
  'year',
  'qq',
  'q',
  'quarter',
  'mm',
  'm',
  'month',
  'dy',
  'y',
  'dayofyear',
  'dd',
  'd',
  'day',
  'wk',
  'ww',
  'week',
  'dw',
  'weekday',
  'hh',
  'hour',
  'mi',
  'n',
  'minute',
  'ss',
  's',
  'second',
  'ms',
  'millisecond',
]);

const WHERE_SCAN_STOP_KEYWORDS = new Set([
  'group',
  'order',
  'having',
  'union',
  'except',
  'intersect',
  'option',
  'for',
  'go',
  ';',
]);

function findFunctionsInWhere(tokens: readonly Token[]): string[] {
  const found = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'keyword' || token.text.toLowerCase() !== 'where') continue;

    let depth = 0;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const probe = tokens[j]!;
      if (probe.text === '(') {
        depth += 1;
        continue;
      }
      if (probe.text === ')') {
        depth = Math.max(0, depth - 1);
        continue;
      }

      const lower = probe.text.toLowerCase();
      if (depth === 0 && WHERE_SCAN_STOP_KEYWORDS.has(lower)) {
        break;
      }

      if (
        (probe.kind === 'function' || FUNCS.has(lower)) &&
        tokens[j + 1]?.text === '(' &&
        tokens[j + 2]?.text !== ')'
      ) {
        // Verifica se a função recebe um identificador de coluna real (ignora @variáveis e dateparts de DATEADD/DATEDIFF)
        const closeIdx = findCloseParen(tokens, j + 1);
        const inside = tokens.slice(j + 2, closeIdx);
        const isDatePartFn =
          lower === 'dateadd' ||
          lower === 'datediff' ||
          lower === 'datepart' ||
          lower === 'datename';
        const hasColumnArg = inside.some((inner, argIdx) => {
          if (inner.kind !== 'identifier') return false;
          if (inner.text.startsWith('@')) return false;
          if (isDatePartFn && argIdx === 0 && DATEPART_KEYWORDS.has(inner.text.toLowerCase())) {
            return false;
          }
          return true;
        });
        if (hasColumnArg) {
          found.add(`${lower}()`);
        }
      }
    }
  }

  return [...found];
}

function findCloseParen(tokens: readonly Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i]!.text === '(') depth += 1;
    else if (tokens[i]!.text === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length;
}

function hasLeadingWildcardLike(tokens: readonly Token[]): boolean {
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i]!;
    const next = tokens[i + 1]!;
    if (
      token.text.toLowerCase() === 'like' &&
      next.kind === 'string' &&
      /^(?:[nN])?'%/.test(next.text)
    ) {
      return true;
    }
  }
  return false;
}

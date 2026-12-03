import type { ExecutionInvoker, SqlValueDto } from './execution';
import type { ExecutionMessage } from '../store/executionSlice';

export const UTF8_BOM = '\uFEFF';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function bytesToHex(bytes: number[]): string {
  return `0x${bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const PURE_NUMERIC_LITERAL = /^[+-]?\d+(?:\.\d+)?$/;

function neutralizeCsvFormula(value: string, isNumericCell: boolean): string {
  if (isNumericCell || value.length === 0) {
    return value;
  }
  const leadingTrimmed = value.replace(/^[ \t\r\n\u00A0]+/, '');
  if (
    (FORMULA_INJECTION_PREFIX.test(value) || FORMULA_INJECTION_PREFIX.test(leadingTrimmed)) &&
    !PURE_NUMERIC_LITERAL.test(value.trim())
  ) {
    return `'${value}`;
  }
  return value;
}

function escapeCsvCell(value: string, isNumericCell = false): string {
  const safeValue = neutralizeCsvFormula(value, isNumericCell);
  if (/[",\r\n]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
}

function isNumericSqlCell(cell: SqlValueDto | undefined): boolean {
  return cell?.type === 'Int' || cell?.type === 'Float' || cell?.type === 'Decimal';
}

function formatSqlValueForCsv(cell: SqlValueDto | undefined): string {
  if (!cell || cell.type === 'Null' || cell.value === undefined) {
    return '';
  }
  if (cell.type === 'Binary' && Array.isArray(cell.value)) {
    return bytesToHex(cell.value);
  }
  return String(cell.value);
}

function formatSqlValueForJson(cell: SqlValueDto | undefined): boolean | number | string | null {
  if (!cell || cell.type === 'Null' || cell.value === undefined) {
    return null;
  }
  if (cell.type === 'Int' || cell.type === 'Float') {
    return typeof cell.value === 'number' ? cell.value : Number(cell.value);
  }
  if (cell.type === 'Boolean') {
    return Boolean(cell.value);
  }
  if (cell.type === 'Decimal') {
    const asNumber = Number(cell.value);
    return Number.isFinite(asNumber) ? asNumber : String(cell.value);
  }
  if (cell.type === 'Binary' && Array.isArray(cell.value)) {
    return bytesToHex(cell.value);
  }
  return String(cell.value);
}

/**
 * Serializa resultado tabular em CSV com BOM UTF-8 (`\uFEFF`) compatível com Excel.
 */
export function exportToCsv(columns: readonly string[], rows: readonly SqlValueDto[][]): string {
  const header = columns.map((col) => escapeCsvCell(col, false)).join(',');
  const lines = rows.map((row) =>
    columns
      .map((_, index) =>
        escapeCsvCell(formatSqlValueForCsv(row[index]), isNumericSqlCell(row[index])),
      )
      .join(','),
  );

  return `${UTF8_BOM}${[header, ...lines].join('\r\n')}\r\n`;
}

/**
 * Serializa resultado tabular em JSON preservando tipos nativos (number, boolean, null, string).
 */
export function exportToJson(columns: readonly string[], rows: readonly SqlValueDto[][]): string {
  const records = rows.map((row) => {
    const record = Object.create(null) as Record<string, boolean | number | string | null>;
    columns.forEach((column, index) => {
      record[column] = formatSqlValueForJson(row[index]);
    });
    return record;
  });

  return JSON.stringify(records, null, 2);
}

/**
 * Serializa mensagens do painel de logs em CSV com BOM UTF-8.
 */
export function exportLogsToCsv(messages: readonly ExecutionMessage[]): string {
  const header = 'timestamp,level,text';
  const lines = messages.map((msg) =>
    [escapeCsvCell(msg.timestamp), escapeCsvCell(msg.level), escapeCsvCell(msg.text)].join(','),
  );

  return `${UTF8_BOM}${[header, ...lines].join('\r\n')}\r\n`;
}

/**
 * Gera nome de arquivo padronizado incluindo nome da aba sanitizado e timestamp.
 */
export function buildExportFilename(
  tabTitle: string,
  extension: 'csv' | 'json',
  date: Date = new Date(),
): string {
  const safeTab = tabTitle
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  const prefix = safeTab || 'consulta';
  const timestamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;

  return `${prefix}_${timestamp}.${extension}`;
}

/**
 * Persiste arquivo exportado via comando Tauri `save_file` (com fallback para download no navegador).
 */
export async function saveExportFile(
  path: string,
  content: string,
  invoke?: ExecutionInvoker,
): Promise<string> {
  const resolvedInvoke = invoke ?? window.__TAURI__?.core?.invoke;
  if (resolvedInvoke) {
    return resolvedInvoke<string>('save_file', { content, path });
  }

  if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = path;
    link.click();
    URL.revokeObjectURL(url);
  }

  return path;
}

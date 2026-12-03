export interface SavedQueryDto {
  createdAt: string;
  description: string | null;
  folder: string | null;
  id: string;
  name: string;
  sql: string;
  updatedAt: string;
  versionCount: number;
}

export interface SavedQueryVersionDto {
  createdAt: string;
  id: number;
  savedQueryId: string;
  sql: string;
  versionNumber: number;
}

export interface SaveQueryInput {
  description?: string;
  folder?: string;
  id?: string;
  name: string;
  sql: string;
}

export type SavedQueriesInvoker = <T>(command: string, payload?: unknown) => Promise<T>;

export const MAX_SAVED_QUERY_VERSIONS = 10;

const LOCAL_QUERIES_KEY = 'sequelei_saved_queries_v1';
const LOCAL_VERSIONS_KEY = 'sequelei_saved_query_versions_v1';

function readLocalQueries(): SavedQueryDto[] {
  try {
    const raw = localStorage.getItem(LOCAL_QUERIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SavedQueryDto[]) : [];
  } catch {
    return [];
  }
}

function writeLocalQueries(items: SavedQueryDto[]): void {
  try {
    localStorage.setItem(LOCAL_QUERIES_KEY, JSON.stringify(items));
  } catch {
    // Ignora storage indisponível
  }
}

function readLocalVersions(): Record<string, SavedQueryVersionDto[]> {
  try {
    const raw = localStorage.getItem(LOCAL_VERSIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, SavedQueryVersionDto[]>)
      : {};
  } catch {
    return {};
  }
}

function writeLocalVersions(map: Record<string, SavedQueryVersionDto[]>): void {
  try {
    localStorage.setItem(LOCAL_VERSIONS_KEY, JSON.stringify(map));
  } catch {
    // Ignora storage indisponível
  }
}

function clearLocalSavedQueriesMirror(): void {
  try {
    localStorage.removeItem(LOCAL_QUERIES_KEY);
    localStorage.removeItem(LOCAL_VERSIONS_KEY);
  } catch {
    // Ignora storage indisponível
  }
}

function getInvoker(invoke?: SavedQueriesInvoker): SavedQueriesInvoker | undefined {
  return invoke ?? window.__TAURI__?.core?.invoke;
}

export async function listSavedQueriesCommand(
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryDto[]> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    clearLocalSavedQueriesMirror();
    const result = await resolved<SavedQueryDto[]>('list_saved_queries');
    return Array.isArray(result) ? result : [];
  }
  return readLocalQueries();
}

export async function saveQueryCommand(
  payload: SaveQueryInput,
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryDto> {
  const name = payload.name.trim();
  const sql = payload.sql.trim();
  if (!name) {
    throw new Error('Informe um nome para a query.');
  }
  if (!sql) {
    throw new Error('O conteúdo SQL não pode estar vazio.');
  }

  const resolved = getInvoker(invoke);
  if (resolved) {
    return resolved<SavedQueryDto>('save_query', {
      payload: {
        description: payload.description?.trim() || null,
        folder: payload.folder?.trim() || null,
        id: payload.id?.trim() || null,
        name,
        sql,
      },
    });
  }

  const now = new Date().toISOString();
  const items = readLocalQueries();
  const versionsMap = readLocalVersions();
  const existingIndex = payload.id ? items.findIndex((item) => item.id === payload.id) : -1;
  const id =
    existingIndex >= 0
      ? items[existingIndex]!.id
      : payload.id?.trim() || `sq-local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const existingVersions = versionsMap[id] ?? [];
  const existingItem = existingIndex >= 0 ? items[existingIndex] : undefined;
  const sqlChanged = !existingItem || existingItem.sql !== sql || existingVersions.length === 0;
  let nextVersions = existingVersions;
  if (sqlChanged) {
    const nextVersionNumber = (existingVersions[0]?.versionNumber ?? 0) + 1;
    const newVersion: SavedQueryVersionDto = {
      createdAt: now,
      id: Date.now() + nextVersionNumber,
      savedQueryId: id,
      sql,
      versionNumber: nextVersionNumber,
    };
    nextVersions = [newVersion, ...existingVersions].slice(0, MAX_SAVED_QUERY_VERSIONS);
    versionsMap[id] = nextVersions;
    writeLocalVersions(versionsMap);
  }

  const saved: SavedQueryDto = {
    createdAt: existingIndex >= 0 ? items[existingIndex]!.createdAt : now,
    description: payload.description?.trim() || null,
    folder: payload.folder?.trim() || null,
    id,
    name,
    sql,
    updatedAt: now,
    versionCount: nextVersions.length,
  };

  const nextItems =
    existingIndex >= 0 ? [saved, ...items.filter((item) => item.id !== id)] : [saved, ...items];
  writeLocalQueries(nextItems);

  return saved;
}

export async function deleteSavedQueryCommand(
  id: string,
  invoke?: SavedQueriesInvoker,
): Promise<void> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    await resolved<void>('delete_saved_query', { id });
    return;
  }

  const items = readLocalQueries().filter((item) => item.id !== id);
  writeLocalQueries(items);
  const versionsMap = readLocalVersions();
  delete versionsMap[id];
  writeLocalVersions(versionsMap);
}

export interface DiffLine {
  newLine?: number;
  oldLine?: number;
  text: string;
  type: 'added' | 'context' | 'removed';
}

export async function listSavedQueryVersionsCommand(
  id: string,
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryVersionDto[]> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    return resolved<SavedQueryVersionDto[]>('list_saved_query_versions', { id });
  }
  return readLocalVersions()[id] ?? [];
}

export async function renameSavedQueryCommand(
  query: SavedQueryDto,
  newName: string,
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryDto> {
  const trimmed = newName.trim();
  if (!trimmed) {
    throw new Error('Informe um novo nome válido para a query.');
  }
  return saveQueryCommand(
    {
      ...(query.description ? { description: query.description } : {}),
      ...(query.folder ? { folder: query.folder } : {}),
      id: query.id,
      name: trimmed,
      sql: query.sql,
    },
    invoke,
  );
}

export async function duplicateSavedQueryCommand(
  query: SavedQueryDto,
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryDto> {
  return saveQueryCommand(
    {
      ...(query.description ? { description: query.description } : {}),
      ...(query.folder ? { folder: query.folder } : {}),
      name: `${query.name} (cópia)`,
      sql: query.sql,
    },
    invoke,
  );
}

export async function moveSavedQueryFolderCommand(
  query: SavedQueryDto,
  newFolder: string | null,
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryDto> {
  const folder = newFolder?.trim();
  return saveQueryCommand(
    {
      ...(query.description ? { description: query.description } : {}),
      ...(folder ? { folder } : {}),
      id: query.id,
      name: query.name,
      sql: query.sql,
    },
    invoke,
  );
}

export async function restoreSavedQueryVersionCommand(
  query: SavedQueryDto,
  version: SavedQueryVersionDto,
  invoke?: SavedQueriesInvoker,
): Promise<SavedQueryDto> {
  return saveQueryCommand(
    {
      ...(query.description ? { description: query.description } : {}),
      ...(query.folder ? { folder: query.folder } : {}),
      id: query.id,
      name: query.name,
      sql: version.sql,
    },
    invoke,
  );
}

export function filterSavedQueries(
  items: readonly SavedQueryDto[],
  search: string,
): SavedQueryDto[] {
  const term = search.trim().toLowerCase();
  if (!term) return [...items];

  return items.filter((query) => {
    return (
      query.name.toLowerCase().includes(term) ||
      query.sql.toLowerCase().includes(term) ||
      (query.folder?.toLowerCase().includes(term) ?? false) ||
      (query.description?.toLowerCase().includes(term) ?? false)
    );
  });
}

/**
 * Calcula diff simples linha a linha (LCS) entre duas versões de SQL.
 */
export function computeSimpleLineDiff(beforeSql: string, afterSql: string): DiffLine[] {
  const beforeLines = beforeSql.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterSql.replace(/\r\n/g, '\n').split('\n');
  const m = beforeLines.length;
  const n = afterLines.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (beforeLines[i] === afterLines[j]) {
        dp[i]![j] = (dp[i + 1]?.[j + 1] ?? 0) + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
      }
    }
  }

  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (beforeLines[i] === afterLines[j]) {
      diff.push({ newLine: j + 1, oldLine: i + 1, text: beforeLines[i]!, type: 'context' });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      diff.push({ oldLine: i + 1, text: beforeLines[i]!, type: 'removed' });
      i += 1;
    } else {
      diff.push({ newLine: j + 1, text: afterLines[j]!, type: 'added' });
      j += 1;
    }
  }

  while (i < m) {
    diff.push({ oldLine: i + 1, text: beforeLines[i]!, type: 'removed' });
    i += 1;
  }
  while (j < n) {
    diff.push({ newLine: j + 1, text: afterLines[j]!, type: 'added' });
    j += 1;
  }

  return diff;
}

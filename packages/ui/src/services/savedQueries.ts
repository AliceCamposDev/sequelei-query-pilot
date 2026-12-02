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
  const nextVersionNumber = (existingVersions[0]?.versionNumber ?? 0) + 1;
  const newVersion: SavedQueryVersionDto = {
    createdAt: now,
    id: Date.now() + nextVersionNumber,
    savedQueryId: id,
    sql,
    versionNumber: nextVersionNumber,
  };
  const nextVersions = [newVersion, ...existingVersions].slice(0, MAX_SAVED_QUERY_VERSIONS);
  versionsMap[id] = nextVersions;
  writeLocalVersions(versionsMap);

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

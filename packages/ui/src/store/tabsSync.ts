import type { QueryTab, TabsState } from './tabsSlice';
import type { Middleware } from '@reduxjs/toolkit';

const LOCAL_APP_STATE_KEY = 'sequelei_app_state';

type TabsRootState = { tabs: TabsState };

export interface PersistedAppState {
  activeTabId: string | null;
  tabs: QueryTab[];
}

export type AppStateInvoker = (command: string, payload?: unknown) => Promise<unknown>;

const PERSISTED_TAB_ACTIONS = new Set([
  'tabs/addTab',
  'tabs/closeTab',
  'tabs/cycleTab',
  'tabs/markTabSaved',
  'tabs/newTab',
  'tabs/setActiveTab',
  'tabs/updateTabCursor',
  'tabs/updateTabScroll',
  'tabs/updateTabSql',
]);

const HIGH_FREQUENCY_TAB_ACTIONS = new Set([
  'tabs/updateTabCursor',
  'tabs/updateTabScroll',
  'tabs/updateTabSql',
]);

const defaultAppStateInvoker: AppStateInvoker = async (command, payload) => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return undefined;
  return invoke(command, payload);
};

export function parsePersistedAppState(raw: unknown): PersistedAppState {
  if (typeof raw !== 'object' || raw === null) {
    return { activeTabId: null, tabs: [] };
  }

  const candidate = raw as { activeTabId?: unknown; tabs?: unknown };
  if (!Array.isArray(candidate.tabs)) {
    return { activeTabId: null, tabs: [] };
  }

  const tabs: QueryTab[] = [];
  for (const item of candidate.tabs) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      typeof record.title !== 'string' ||
      typeof record.sql !== 'string'
    ) {
      continue;
    }

    const tab: QueryTab = {
      dirty: Boolean(record.dirty),
      id: record.id,
      ...(typeof record.savedQueryId === 'string' && record.savedQueryId.trim()
        ? { savedQueryId: record.savedQueryId.trim() }
        : {}),
      sql: record.sql,
      title: record.title,
    };

    if (
      typeof record.cursor === 'object' &&
      record.cursor !== null &&
      typeof (record.cursor as Record<string, unknown>).column === 'number' &&
      typeof (record.cursor as Record<string, unknown>).lineNumber === 'number'
    ) {
      tab.cursor = {
        column: (record.cursor as { column: number }).column,
        lineNumber: (record.cursor as { lineNumber: number }).lineNumber,
      };
    }

    if (
      typeof record.scroll === 'object' &&
      record.scroll !== null &&
      typeof (record.scroll as Record<string, unknown>).scrollLeft === 'number' &&
      typeof (record.scroll as Record<string, unknown>).scrollTop === 'number'
    ) {
      tab.scroll = {
        scrollLeft: (record.scroll as { scrollLeft: number }).scrollLeft,
        scrollTop: (record.scroll as { scrollTop: number }).scrollTop,
      };
    }

    tabs.push(tab);
  }

  const activeTabId = typeof candidate.activeTabId === 'string' ? candidate.activeTabId : null;
  return { activeTabId, tabs };
}

function isTauriEnvironment(invoke: AppStateInvoker): boolean {
  return invoke !== defaultAppStateInvoker || Boolean(window.__TAURI__?.core?.invoke);
}

export async function saveAppState(
  tabsState: TabsState,
  invoke: AppStateInvoker = defaultAppStateInvoker,
): Promise<void> {
  const payload: PersistedAppState = {
    activeTabId: tabsState.activeTabId,
    tabs: tabsState.tabs,
  };

  // Dentro do Tauri, o SQLite já persiste as abas — evita duplicar SQLs sensíveis no localStorage.
  if (isTauriEnvironment(invoke)) {
    try {
      localStorage.removeItem(LOCAL_APP_STATE_KEY);
    } catch {
      // Ignora storage indisponível
    }
    await invoke('save_app_state', { state: payload }).catch(() => undefined);
    return;
  }

  try {
    localStorage.setItem(LOCAL_APP_STATE_KEY, JSON.stringify(payload));
  } catch {
    // Ignora quota/storage indisponível em ambientes restritos
  }
}

export async function loadAppState(
  invoke: AppStateInvoker = defaultAppStateInvoker,
): Promise<PersistedAppState> {
  if (isTauriEnvironment(invoke)) {
    try {
      const fromTauri = await invoke('load_app_state');
      return parsePersistedAppState(fromTauri);
    } catch {
      // Dentro do Tauri nunca faz fallback para localStorage para evitar restaurar estado obsoleto ou vazado
      return { activeTabId: null, tabs: [] };
    }
  }

  try {
    const rawLocal = localStorage.getItem(LOCAL_APP_STATE_KEY);
    if (!rawLocal) {
      return { activeTabId: null, tabs: [] };
    }
    return parsePersistedAppState(JSON.parse(rawLocal));
  } catch {
    return { activeTabId: null, tabs: [] };
  }
}

export function createTabsSync(
  invoke: AppStateInvoker = defaultAppStateInvoker,
  options: { debounceMs?: number } = {},
): Middleware<unknown, TabsRootState> {
  const debounceMs = Math.max(0, options.debounceMs ?? 0);
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;

  return (store) => (next) => (action) => {
    const result = next(action);
    const actionType =
      typeof action === 'object' && action !== null && 'type' in action
        ? String(action.type)
        : undefined;

    if (actionType && PERSISTED_TAB_ACTIONS.has(actionType)) {
      if (debounceMs > 0 && HIGH_FREQUENCY_TAB_ACTIONS.has(actionType)) {
        if (pendingTimer) clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          void saveAppState(store.getState().tabs, invoke);
        }, debounceMs);
      } else {
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
        }
        void saveAppState(store.getState().tabs, invoke);
      }
    }

    return result;
  };
}

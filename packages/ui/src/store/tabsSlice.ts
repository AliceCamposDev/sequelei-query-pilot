import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

export interface TabCursor {
  column: number;
  lineNumber: number;
}

export interface TabScroll {
  scrollLeft: number;
  scrollTop: number;
}

export interface QueryTab {
  cursor?: TabCursor;
  dirty: boolean;
  id: string;
  savedQueryId?: string;
  scroll?: TabScroll;
  sql: string;
  title: string;
}

export interface TabsState {
  activeTabId: string;
  tabs: QueryTab[];
}

const firstTab: QueryTab = {
  dirty: false,
  id: 'query-1',
  sql: 'select top 100 *\nfrom dbo.TBResultados\nwhere ativo = 1;',
  title: 'Consulta 01',
};

const initialState: TabsState = {
  activeTabId: firstTab.id,
  tabs: [firstTab],
};

function createTab(existingTabs: readonly QueryTab[], payload?: Partial<QueryTab>): QueryTab {
  const existingIds = new Set(existingTabs.map((tab) => tab.id));
  let index = existingTabs.length + 1;
  while (existingIds.has(`query-${index}`)) {
    index += 1;
  }
  return {
    dirty: false,
    id: `query-${index}`,
    sql: '',
    title: `Consulta ${String(index).padStart(2, '0')}`,
    ...payload,
  };
}

const tabsSlice = createSlice({
  name: 'tabs',
  initialState,
  reducers: {
    addTab(state, action: PayloadAction<Partial<QueryTab> | undefined>) {
      const tab = createTab(state.tabs, action.payload);
      state.tabs.push(tab);
      state.activeTabId = tab.id;
    },
    newTab(state, action: PayloadAction<Partial<QueryTab> | undefined>) {
      const tab = createTab(state.tabs, action.payload);
      state.tabs.push(tab);
      state.activeTabId = tab.id;
    },
    closeTab(state, action: PayloadAction<string>) {
      if (state.tabs.length === 1) return;

      const closingIndex = state.tabs.findIndex((tab) => tab.id === action.payload);
      if (closingIndex === -1) return;

      state.tabs = state.tabs.filter((tab) => tab.id !== action.payload);

      if (state.activeTabId === action.payload) {
        const fallback = state.tabs[Math.max(0, closingIndex - 1)] ?? state.tabs[0];
        if (fallback) {
          state.activeTabId = fallback.id;
        }
      }
    },
    setActiveTab(state, action: PayloadAction<string>) {
      if (state.tabs.some((tab) => tab.id === action.payload)) {
        state.activeTabId = action.payload;
      }
    },
    updateTabSql(state, action: PayloadAction<{ id: string; sql: string }>) {
      const tab = state.tabs.find((item) => item.id === action.payload.id);

      if (tab) {
        tab.sql = action.payload.sql;
        tab.dirty = true;
      }
    },
    updateTabCursor(state, action: PayloadAction<{ cursor: TabCursor; id: string }>) {
      const tab = state.tabs.find((item) => item.id === action.payload.id);
      if (tab) {
        tab.cursor = action.payload.cursor;
      }
    },
    updateTabScroll(state, action: PayloadAction<{ id: string; scroll: TabScroll }>) {
      const tab = state.tabs.find((item) => item.id === action.payload.id);
      if (tab) {
        tab.scroll = action.payload.scroll;
      }
    },
    markTabSaved(
      state,
      action: PayloadAction<{ id: string; savedQueryId: string; title?: string }>,
    ) {
      const tab = state.tabs.find((item) => item.id === action.payload.id);
      if (tab) {
        tab.dirty = false;
        tab.savedQueryId = action.payload.savedQueryId;
        if (action.payload.title) {
          tab.title = action.payload.title;
        }
      }
    },
    cycleTab(state, action: PayloadAction<'next' | 'prev' | undefined>) {
      if (state.tabs.length <= 1) return;
      const currentIndex = state.tabs.findIndex((tab) => tab.id === state.activeTabId);
      const direction = action.payload === 'prev' ? -1 : 1;
      const nextIndex = (currentIndex + direction + state.tabs.length) % state.tabs.length;
      const target = state.tabs[nextIndex];
      if (target) {
        state.activeTabId = target.id;
      }
    },
    hydrateTabs(state, action: PayloadAction<{ activeTabId: string | null; tabs: QueryTab[] }>) {
      if (action.payload.tabs.length === 0) return;
      state.tabs = action.payload.tabs;
      const matchingActive = action.payload.tabs.find(
        (tab) => tab.id === action.payload.activeTabId,
      );
      state.activeTabId = matchingActive ? matchingActive.id : action.payload.tabs[0]!.id;
    },
  },
});

export const {
  addTab,
  newTab,
  closeTab,
  setActiveTab,
  updateTabSql,
  updateTabCursor,
  updateTabScroll,
  markTabSaved,
  cycleTab,
  hydrateTabs,
} = tabsSlice.actions;
export const tabsReducer = tabsSlice.reducer;
export { initialState as defaultTabs };

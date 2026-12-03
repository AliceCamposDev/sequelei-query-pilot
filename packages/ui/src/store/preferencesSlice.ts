import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

export type Theme = 'dark' | 'light';

export interface PreferencesState {
  applyNolock: boolean;
  chatBackupInterval: number;
  chatBackupMaxSize: number;
  chatBackupPath: string;
  defaultTop: number;
  logRetentionDays: number;
  logRotationSize: number;
  lowercaseKeywords: boolean;
  queryTimeoutMs: number;
  theme: Theme;
}

function detectInitialTheme(): Theme {
  if (typeof window === 'undefined') return 'dark';
  try {
    const saved = window.localStorage?.getItem('theme');
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // Ignora localStorage indisponível
  }
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
  }
  return 'dark';
}

const initialState: PreferencesState = {
  applyNolock: true,
  chatBackupInterval: 60,
  chatBackupMaxSize: 1_048_576,
  chatBackupPath: 'chat-backups',
  defaultTop: 1000,
  logRetentionDays: 30,
  logRotationSize: 10_485_760,
  lowercaseKeywords: true,
  queryTimeoutMs: 30_000,
  theme: detectInitialTheme(),
};

const preferencesSlice = createSlice({
  name: 'preferences',
  initialState,
  reducers: {
    setApplyNolock(state, action: PayloadAction<boolean>) {
      state.applyNolock = action.payload;
    },
    setLowercaseKeywords(state, action: PayloadAction<boolean>) {
      state.lowercaseKeywords = action.payload;
    },
    setDefaultTop(state, action: PayloadAction<number>) {
      state.defaultTop = Math.max(1, Math.floor(action.payload));
    },
    setQueryTimeoutMs(state, action: PayloadAction<number>) {
      state.queryTimeoutMs = Math.max(1000, Math.floor(action.payload));
    },
    setTheme(state, action: PayloadAction<Theme>) {
      state.theme = action.payload;
    },
    setChatBackupInterval(state, action: PayloadAction<number>) {
      state.chatBackupInterval = Math.max(1, Math.floor(action.payload));
    },
    setChatBackupMaxSize(state, action: PayloadAction<number>) {
      state.chatBackupMaxSize = Math.max(512, Math.floor(action.payload));
    },
    setChatBackupPath(state, action: PayloadAction<string>) {
      const trimmed = action.payload.trim();
      if (trimmed) {
        state.chatBackupPath = trimmed;
      }
    },
    setLogRotationSize(state, action: PayloadAction<number>) {
      state.logRotationSize = Math.max(1024, Math.floor(action.payload));
    },
    setLogRetentionDays(state, action: PayloadAction<number>) {
      state.logRetentionDays = Math.max(1, Math.floor(action.payload));
    },
    resetPreferences() {
      return { ...initialState };
    },
    hydratePreferences(state, action: PayloadAction<Partial<PreferencesState>>) {
      Object.assign(state, action.payload);
    },
  },
});

export const {
  hydratePreferences,
  resetPreferences,
  setApplyNolock,
  setChatBackupInterval,
  setChatBackupMaxSize,
  setChatBackupPath,
  setDefaultTop,
  setLogRetentionDays,
  setLogRotationSize,
  setLowercaseKeywords,
  setQueryTimeoutMs,
  setTheme,
} = preferencesSlice.actions;
export const preferencesReducer = preferencesSlice.reducer;
export { initialState as defaultPreferences };

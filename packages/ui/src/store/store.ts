import { configureStore } from '@reduxjs/toolkit';

import { chatReducer } from './chatSlice';
import { executionReducer } from './executionSlice';
import { explorerReducer } from './explorerSlice';
import { preferencesReducer } from './preferencesSlice';
import { createPreferencesSync } from './preferencesSync';
import { savedQueriesReducer } from './savedQueriesSlice';
import { tabsReducer } from './tabsSlice';
import { createTabsSync } from './tabsSync';

export const store = configureStore({
  reducer: {
    chat: chatReducer,
    execution: executionReducer,
    explorer: explorerReducer,
    preferences: preferencesReducer,
    savedQueries: savedQueriesReducer,
    tabs: tabsReducer,
  },
  middleware: (getDefaultMiddleware) =>
    getDefaultMiddleware().concat(
      createPreferencesSync(),
      createTabsSync(undefined, { debounceMs: 250 }),
    ),
});

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;

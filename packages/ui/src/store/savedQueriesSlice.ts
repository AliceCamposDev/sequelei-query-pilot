import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

import type { SavedQueryDto, SavedQueryVersionDto } from '../services/savedQueries';

export interface SavedQueriesState {
  error: string | null;
  items: SavedQueryDto[];
  loading: boolean;
  versionsByQueryId: Record<string, SavedQueryVersionDto[]>;
}

export const defaultSavedQueriesState: SavedQueriesState = {
  error: null,
  items: [],
  loading: false,
  versionsByQueryId: {},
};

const savedQueriesSlice = createSlice({
  name: 'savedQueries',
  initialState: defaultSavedQueriesState,
  reducers: {
    setSavedQueries(state, action: PayloadAction<SavedQueryDto[]>) {
      state.items = Array.isArray(action.payload) ? action.payload : [];
      state.loading = false;
      state.error = null;
    },
    upsertSavedQuery(state, action: PayloadAction<SavedQueryDto>) {
      const rest = state.items.filter((item) => item.id !== action.payload.id);
      state.items = [action.payload, ...rest];
      state.error = null;
    },
    removeSavedQuery(state, action: PayloadAction<string>) {
      state.items = state.items.filter((item) => item.id !== action.payload);
      delete state.versionsByQueryId[action.payload];
    },
    setSavedQueriesLoading(state, action: PayloadAction<boolean>) {
      state.loading = action.payload;
    },
    setSavedQueriesError(state, action: PayloadAction<string | null>) {
      state.error = action.payload;
      state.loading = false;
    },
    setQueryVersions(
      state,
      action: PayloadAction<{ id: string; versions: SavedQueryVersionDto[] }>,
    ) {
      state.versionsByQueryId[action.payload.id] = action.payload.versions;
    },
  },
});

export const {
  removeSavedQuery,
  setQueryVersions,
  setSavedQueries,
  setSavedQueriesError,
  setSavedQueriesLoading,
  upsertSavedQuery,
} = savedQueriesSlice.actions;

export const savedQueriesReducer = savedQueriesSlice.reducer;

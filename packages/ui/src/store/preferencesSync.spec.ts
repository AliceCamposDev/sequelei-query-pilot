import { configureStore } from '@reduxjs/toolkit';
import { describe, expect, it } from 'vitest';

import { hydratePreferences, preferencesReducer, setTheme } from './preferencesSlice';
import { createPreferencesSync, loadPreferences, type PreferenceKey } from './preferencesSync';

describe('preferencesSync', () => {
  it('persiste a preferência alterada usando o invoker fornecido', async () => {
    const calls: Array<{ command: string; key: string; value: string }> = [];
    const invoke = async (command: string, payload?: { key: PreferenceKey; value: string }) => {
      if (payload) calls.push({ command, ...payload });
    };
    const testStore = configureStore({
      reducer: { preferences: preferencesReducer },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().concat(createPreferencesSync(invoke)),
    });

    testStore.dispatch(setTheme('light'));
    await Promise.resolve();

    expect(calls).toEqual([{ command: 'save_preference', key: 'theme', value: 'light' }]);
  });

  it('carrega e converte preferências persistidas (camelCase e snake_case do DRG)', async () => {
    const invoke = async () => ({
      apply_nolock: 'false',
      chat_backup_interval: '30',
      chat_backup_max_size: '2048',
      chat_backup_path: 'backups-chat',
      default_top: '500',
      log_retention_days: '14',
      log_rotation_size: '5242880',
      lowercase_keywords: 'false',
      query_timeout_ms: '15000',
      theme: 'light',
    });
    const preferences = await loadPreferences(invoke);

    expect(preferences).toEqual({
      applyNolock: false,
      chatBackupInterval: 30,
      chatBackupMaxSize: 2048,
      chatBackupPath: 'backups-chat',
      defaultTop: 500,
      logRetentionDays: 14,
      logRotationSize: 5_242_880,
      lowercaseKeywords: false,
      queryTimeoutMs: 15000,
      theme: 'light',
    });
  });

  it('hidrata o slice sem substituir preferências ausentes', () => {
    const state = preferencesReducer(undefined, hydratePreferences({ theme: 'light' }));

    expect(state).toMatchObject({
      theme: 'light',
      applyNolock: true,
      defaultTop: 1000,
    });
  });
});

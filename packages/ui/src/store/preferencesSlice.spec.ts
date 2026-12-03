import { configureStore } from '@reduxjs/toolkit';
import { describe, expect, it } from 'vitest';

import {
  defaultPreferences,
  hydratePreferences,
  preferencesReducer,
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
} from './preferencesSlice';
import { createPreferencesSync, type PreferenceKey } from './preferencesSync';

describe('preferences slice', () => {
  it('começa com os padrões definidos no DRG', () => {
    expect(preferencesReducer(undefined, { type: '@@init' })).toEqual(defaultPreferences);
  });

  it('atualiza todos os 10 campos de preferências com clamping de segurança', () => {
    let state = preferencesReducer(defaultPreferences, setTheme('light'));
    state = preferencesReducer(state, setApplyNolock(false));
    state = preferencesReducer(state, setLowercaseKeywords(false));
    state = preferencesReducer(state, setDefaultTop(0)); // clamped >= 1
    expect(state.defaultTop).toBe(1);
    state = preferencesReducer(state, setDefaultTop(500.9));
    expect(state.defaultTop).toBe(500);

    state = preferencesReducer(state, setQueryTimeoutMs(500)); // clamped >= 1000
    expect(state.queryTimeoutMs).toBe(1000);
    state = preferencesReducer(state, setQueryTimeoutMs(45_000));
    expect(state.queryTimeoutMs).toBe(45_000);

    state = preferencesReducer(state, setChatBackupInterval(0)); // clamped >= 1
    expect(state.chatBackupInterval).toBe(1);
    state = preferencesReducer(state, setChatBackupMaxSize(100)); // clamped >= 512
    expect(state.chatBackupMaxSize).toBe(512);
    state = preferencesReducer(state, setChatBackupPath('   ')); // ignora vazio
    expect(state.chatBackupPath).toBe('chat-backups');
    state = preferencesReducer(state, setChatBackupPath('  equipe/backups  '));
    expect(state.chatBackupPath).toBe('equipe/backups');

    state = preferencesReducer(state, setLogRotationSize(100)); // clamped >= 1024
    expect(state.logRotationSize).toBe(1024);
    state = preferencesReducer(state, setLogRetentionDays(0)); // clamped >= 1
    expect(state.logRetentionDays).toBe(1);

    expect(state.theme).toBe('light');
    expect(state.applyNolock).toBe(false);
    expect(state.lowercaseKeywords).toBe(false);

    // hydratePreferences atualiza parcialmente
    const hydrated = preferencesReducer(state, hydratePreferences({ defaultTop: 250 }));
    expect(hydrated.defaultTop).toBe(250);
    expect(hydrated.theme).toBe('light');

    // resetPreferences restaura tudo ao padrão
    const reset = preferencesReducer(hydrated, resetPreferences());
    expect(reset).toEqual(defaultPreferences);
  });

  it('persiste todas as chaves no backend quando resetPreferences é disparado', async () => {
    const persisted: Array<{ key: PreferenceKey; value: string }> = [];
    const store = configureStore({
      middleware: (getDefault) =>
        getDefault().concat(
          createPreferencesSync(async (_cmd, payload) => {
            if (payload) persisted.push(payload);
          }),
        ),
      reducer: { preferences: preferencesReducer },
    });

    store.dispatch(setTheme('light'));
    persisted.length = 0;

    store.dispatch(resetPreferences());
    await Promise.resolve();

    expect(persisted.length).toBe(Object.keys(defaultPreferences).length);
    expect(persisted.find((item) => item.key === 'theme')?.value).toBe(defaultPreferences.theme);
  });
});

import type { PreferencesState } from './preferencesSlice';
import type { Middleware } from '@reduxjs/toolkit';

type PreferencesRootState = { preferences: PreferencesState };

export type PreferenceKey = keyof PreferencesState;
export type PreferenceInvoker = (
  command: string,
  payload?: { key: PreferenceKey; value: string },
) => Promise<unknown>;

const actionToPreference: Record<string, PreferenceKey> = {
  'preferences/setApplyNolock': 'applyNolock',
  'preferences/setChatBackupInterval': 'chatBackupInterval',
  'preferences/setChatBackupMaxSize': 'chatBackupMaxSize',
  'preferences/setChatBackupPath': 'chatBackupPath',
  'preferences/setDefaultTop': 'defaultTop',
  'preferences/setLogRetentionDays': 'logRetentionDays',
  'preferences/setLogRotationSize': 'logRotationSize',
  'preferences/setLowercaseKeywords': 'lowercaseKeywords',
  'preferences/setQueryTimeoutMs': 'queryTimeoutMs',
  'preferences/setTheme': 'theme',
};

const defaultInvoker: PreferenceInvoker = async (command, payload) => {
  const invoke = window.__TAURI__?.core?.invoke;

  if (!invoke) return undefined;

  return invoke(command, payload);
};

export function createPreferencesSync(
  invoke: PreferenceInvoker = defaultInvoker,
): Middleware<unknown, PreferencesRootState> {
  return (store) => (next) => (action) => {
    const result = next(action);
    const actionType =
      typeof action === 'object' && action !== null && 'type' in action
        ? String(action.type)
        : undefined;

    if (actionType === 'preferences/resetPreferences') {
      const prefs = store.getState().preferences;
      for (const prefKey of Object.keys(prefs) as PreferenceKey[]) {
        void invoke('save_preference', { key: prefKey, value: String(prefs[prefKey]) }).catch(
          () => undefined,
        );
      }
      return result;
    }

    const key = actionType ? actionToPreference[actionType] : undefined;

    if (key) {
      const value = String(store.getState().preferences[key]);
      void invoke('save_preference', { key, value }).catch(() => undefined);
    }

    return result;
  };
}

export function loadPreferences(invoke: PreferenceInvoker = defaultInvoker) {
  return invoke('load_preferences').then(parsePreferences);
}

function readRawValue(raw: Record<string, unknown>, camel: string, snake: string): unknown {
  return raw[camel] !== undefined ? raw[camel] : raw[snake];
}

function parsePositiveInt(value: unknown, min: number): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const num = Number(value);
    return num >= min ? num : undefined;
  }
  return undefined;
}

function parsePreferences(value: unknown): Partial<PreferencesState> {
  if (typeof value !== 'object' || value === null) return {};

  const raw = value as Record<string, unknown>;
  const preferences: Partial<PreferencesState> = {};

  const applyNolock = readRawValue(raw, 'applyNolock', 'apply_nolock');
  if (applyNolock === 'true' || applyNolock === 'false') {
    preferences.applyNolock = applyNolock === 'true';
  }

  const lowercaseKeywords = readRawValue(raw, 'lowercaseKeywords', 'lowercase_keywords');
  if (lowercaseKeywords === 'true' || lowercaseKeywords === 'false') {
    preferences.lowercaseKeywords = lowercaseKeywords === 'true';
  }

  const defaultTop = parsePositiveInt(readRawValue(raw, 'defaultTop', 'default_top'), 1);
  if (defaultTop !== undefined) {
    preferences.defaultTop = defaultTop;
  }

  const queryTimeoutMs = parsePositiveInt(
    readRawValue(raw, 'queryTimeoutMs', 'query_timeout_ms'),
    1000,
  );
  if (queryTimeoutMs !== undefined) {
    preferences.queryTimeoutMs = queryTimeoutMs;
  }

  const theme = raw.theme;
  if (theme === 'dark' || theme === 'light') {
    preferences.theme = theme;
  }

  const chatBackupInterval = parsePositiveInt(
    readRawValue(raw, 'chatBackupInterval', 'chat_backup_interval'),
    1,
  );
  if (chatBackupInterval !== undefined) {
    preferences.chatBackupInterval = chatBackupInterval;
  }

  const chatBackupMaxSize = parsePositiveInt(
    readRawValue(raw, 'chatBackupMaxSize', 'chat_backup_max_size'),
    512,
  );
  if (chatBackupMaxSize !== undefined) {
    preferences.chatBackupMaxSize = chatBackupMaxSize;
  }

  const chatBackupPath = readRawValue(raw, 'chatBackupPath', 'chat_backup_path');
  if (
    typeof chatBackupPath === 'string' &&
    chatBackupPath.trim() &&
    !chatBackupPath.includes('..') &&
    !/^[a-zA-Z]:/.test(chatBackupPath.trim()) &&
    !chatBackupPath.trim().startsWith('/') &&
    !chatBackupPath.trim().startsWith('\\')
  ) {
    preferences.chatBackupPath = chatBackupPath.trim();
  }

  const logRotationSize = parsePositiveInt(
    readRawValue(raw, 'logRotationSize', 'log_rotation_size'),
    1024,
  );
  if (logRotationSize !== undefined) {
    preferences.logRotationSize = logRotationSize;
  }

  const logRetentionDays = parsePositiveInt(
    readRawValue(raw, 'logRetentionDays', 'log_retention_days'),
    1,
  );
  if (logRetentionDays !== undefined) {
    preferences.logRetentionDays = logRetentionDays;
  }

  return preferences;
}

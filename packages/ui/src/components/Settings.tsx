import { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import {
  DEFAULT_CHAT_BACKUP_CONFIG,
  loadChatBackupConfigCommand,
  saveChatBackupConfigCommand,
  type ChatBackupConfig,
} from '../services/chatHistory';
import {
  defaultPreferences,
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
  type Theme,
} from '../store/preferencesSlice';

import type { AppDispatch, RootState } from '../store/store';

export interface SettingsProps {
  isOpen: boolean;
  onClose: () => void;
}

function isSafeRelativeFolder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(trimmed)) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  return true;
}

interface NumericDrafts {
  chatBackupInterval: string;
  chatBackupMaxSize: string;
  defaultTop: string;
  logRetentionDays: string;
  logRotationSize: string;
  queryTimeoutMs: string;
}

export function Settings({ isOpen, onClose }: SettingsProps) {
  const dispatch = useDispatch<AppDispatch>();
  const preferences = useSelector((state: RootState) => state.preferences);
  const [pathDraft, setPathDraft] = useState(preferences.chatBackupPath);
  const [pathError, setPathError] = useState<string | null>(null);
  const [backupMeta, setBackupMeta] = useState<
    Pick<ChatBackupConfig, 'enabled' | 'lastBackupAt' | 'lastBackupEpochSecs'>
  >({
    enabled: DEFAULT_CHAT_BACKUP_CONFIG.enabled,
    lastBackupEpochSecs: 0,
  });
  const [numericDrafts, setNumericDrafts] = useState<NumericDrafts>({
    chatBackupInterval: String(preferences.chatBackupInterval),
    chatBackupMaxSize: String(preferences.chatBackupMaxSize),
    defaultTop: String(preferences.defaultTop),
    logRetentionDays: String(preferences.logRetentionDays),
    logRotationSize: String(preferences.logRotationSize),
    queryTimeoutMs: String(preferences.queryTimeoutMs),
  });

  useEffect(() => {
    setPathDraft(preferences.chatBackupPath);
    setPathError(null);
  }, [preferences.chatBackupPath, isOpen]);

  useEffect(() => {
    setNumericDrafts({
      chatBackupInterval: String(preferences.chatBackupInterval),
      chatBackupMaxSize: String(preferences.chatBackupMaxSize),
      defaultTop: String(preferences.defaultTop),
      logRetentionDays: String(preferences.logRetentionDays),
      logRotationSize: String(preferences.logRotationSize),
      queryTimeoutMs: String(preferences.queryTimeoutMs),
    });
  }, [
    isOpen,
    preferences.chatBackupInterval,
    preferences.chatBackupMaxSize,
    preferences.defaultTop,
    preferences.logRetentionDays,
    preferences.logRotationSize,
    preferences.queryTimeoutMs,
  ]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void loadChatBackupConfigCommand()
      .then((cfg) => {
        if (!active) return;
        setBackupMeta({
          enabled: cfg.enabled,
          ...(cfg.lastBackupAt ? { lastBackupAt: cfg.lastBackupAt } : {}),
          lastBackupEpochSecs: cfg.lastBackupEpochSecs,
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const syncBackupConfig = (overrides: {
    folder?: string;
    intervalMinutes?: number;
    maxBytes?: number;
  }) => {
    void saveChatBackupConfigCommand({
      enabled: backupMeta.enabled,
      folder: overrides.folder ?? preferences.chatBackupPath,
      intervalMinutes: overrides.intervalMinutes ?? preferences.chatBackupInterval,
      ...(backupMeta.lastBackupAt ? { lastBackupAt: backupMeta.lastBackupAt } : {}),
      lastBackupEpochSecs: backupMeta.lastBackupEpochSecs,
      maxBytes: overrides.maxBytes ?? preferences.chatBackupMaxSize,
    }).catch(() => undefined);
  };

  const handleNumericChange = (
    field: keyof NumericDrafts,
    raw: string,
    min: number,
    onValid: (value: number) => void,
  ) => {
    setNumericDrafts((prev) => ({ ...prev, [field]: raw }));
    if (raw.trim() === '') return;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= min) {
      onValid(Math.floor(value));
    }
  };

  const handleNumericBlur = (field: keyof NumericDrafts, currentValue: number) => {
    setNumericDrafts((prev) => ({ ...prev, [field]: String(currentValue) }));
  };

  const handleBackupPathChange = (raw: string) => {
    setPathDraft(raw);
    if (!isSafeRelativeFolder(raw)) {
      setPathError('Use uma subpasta relativa segura (sem "..", "/" inicial ou unidade).');
      return;
    }
    setPathError(null);
    const trimmed = raw.trim();
    dispatch(setChatBackupPath(trimmed));
    syncBackupConfig({ folder: trimmed });
  };

  const handleReset = () => {
    dispatch(resetPreferences());
    syncBackupConfig({
      folder: defaultPreferences.chatBackupPath,
      intervalMinutes: defaultPreferences.chatBackupInterval,
      maxBytes: defaultPreferences.chatBackupMaxSize,
    });
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal-dialog settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        data-testid="settings-dialog"
      >
        <div className="modal-header">
          <div>
            <span className="panel-eyebrow">PREFERÊNCIAS DO USUÁRIO</span>
            <h2 id="settings-dialog-title">Configurações</h2>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            aria-label="Fechar configurações"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="settings-sections">
          <section className="settings-section" aria-labelledby="settings-sec-sql">
            <h3 id="settings-sec-sql">Editor e Execução SQL</h3>

            <label className="settings-checkbox-row" data-preference-key="apply_nolock">
              <input
                type="checkbox"
                checked={preferences.applyNolock}
                onChange={(event) => dispatch(setApplyNolock(event.target.checked))}
              />
              <span>Aplicar WITH (NOLOCK) automaticamente em leituras</span>
            </label>

            <label className="settings-checkbox-row" data-preference-key="lowercase_keywords">
              <input
                type="checkbox"
                checked={preferences.lowercaseKeywords}
                onChange={(event) => dispatch(setLowercaseKeywords(event.target.checked))}
              />
              <span>Formatar palavras-chave SQL em minúsculas</span>
            </label>

            <div className="settings-grid">
              <label className="settings-field" data-preference-key="default_top">
                <span>TOP padrão (linhas)</span>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={numericDrafts.defaultTop}
                  onBlur={() => handleNumericBlur('defaultTop', preferences.defaultTop)}
                  onChange={(event) =>
                    handleNumericChange('defaultTop', event.target.value, 1, (value) =>
                      dispatch(setDefaultTop(value)),
                    )
                  }
                />
              </label>

              <label className="settings-field" data-preference-key="query_timeout_ms">
                <span>Timeout de consulta (ms)</span>
                <input
                  type="number"
                  min={1000}
                  step={1000}
                  value={numericDrafts.queryTimeoutMs}
                  onBlur={() => handleNumericBlur('queryTimeoutMs', preferences.queryTimeoutMs)}
                  onChange={(event) =>
                    handleNumericChange('queryTimeoutMs', event.target.value, 1000, (value) =>
                      dispatch(setQueryTimeoutMs(value)),
                    )
                  }
                />
              </label>
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-sec-appearance">
            <h3 id="settings-sec-appearance">Aparência</h3>
            <label className="settings-field" data-preference-key="theme">
              <span>Tema da interface</span>
              <select
                value={preferences.theme}
                onChange={(event) => dispatch(setTheme(event.target.value as Theme))}
              >
                <option value="dark">Escuro (Dark)</option>
                <option value="light">Claro (Light)</option>
              </select>
            </label>
          </section>

          <section className="settings-section" aria-labelledby="settings-sec-backup">
            <h3 id="settings-sec-backup">Backup do Chat</h3>
            <div className="settings-grid">
              <label className="settings-field" data-preference-key="chat_backup_interval">
                <span>Intervalo de backup (minutos)</span>
                <input
                  type="number"
                  min={1}
                  value={numericDrafts.chatBackupInterval}
                  onBlur={() =>
                    handleNumericBlur('chatBackupInterval', preferences.chatBackupInterval)
                  }
                  onChange={(event) =>
                    handleNumericChange('chatBackupInterval', event.target.value, 1, (value) => {
                      dispatch(setChatBackupInterval(value));
                      syncBackupConfig({ intervalMinutes: value });
                    })
                  }
                />
              </label>

              <label className="settings-field" data-preference-key="chat_backup_max_size">
                <span>Tamanho máximo de backup (bytes)</span>
                <input
                  type="number"
                  min={512}
                  step={512}
                  value={numericDrafts.chatBackupMaxSize}
                  onBlur={() =>
                    handleNumericBlur('chatBackupMaxSize', preferences.chatBackupMaxSize)
                  }
                  onChange={(event) =>
                    handleNumericChange('chatBackupMaxSize', event.target.value, 512, (value) => {
                      dispatch(setChatBackupMaxSize(value));
                      syncBackupConfig({ maxBytes: value });
                    })
                  }
                />
              </label>
            </div>

            <label className="settings-field" data-preference-key="chat_backup_path">
              <span>Pasta de backup do chat</span>
              <input
                type="text"
                value={pathDraft}
                onChange={(event) => handleBackupPathChange(event.target.value)}
              />
            </label>
            {pathError && (
              <p role="alert" className="connection-feedback-error">
                {pathError}
              </p>
            )}
          </section>

          <section className="settings-section" aria-labelledby="settings-sec-logs">
            <h3 id="settings-sec-logs">Logs de Auditoria</h3>
            <div className="settings-grid">
              <label className="settings-field" data-preference-key="log_rotation_size">
                <span>Tamanho de rotação de log (bytes)</span>
                <input
                  type="number"
                  min={1024}
                  step={1024}
                  value={numericDrafts.logRotationSize}
                  onBlur={() => handleNumericBlur('logRotationSize', preferences.logRotationSize)}
                  onChange={(event) =>
                    handleNumericChange('logRotationSize', event.target.value, 1024, (value) =>
                      dispatch(setLogRotationSize(value)),
                    )
                  }
                />
              </label>

              <label className="settings-field" data-preference-key="log_retention_days">
                <span>Retenção de logs (dias)</span>
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={numericDrafts.logRetentionDays}
                  onBlur={() => handleNumericBlur('logRetentionDays', preferences.logRetentionDays)}
                  onChange={(event) =>
                    handleNumericChange('logRetentionDays', event.target.value, 1, (value) =>
                      dispatch(setLogRetentionDays(value)),
                    )
                  }
                />
              </label>
            </div>
          </section>
        </div>

        <div className="settings-footer">
          <button type="button" onClick={handleReset}>
            Restaurar padrões
          </button>
          <button type="button" className="primary-btn" onClick={onClose}>
            Concluir
          </button>
        </div>
      </div>
    </div>
  );
}

import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it } from 'vitest';

import { preferencesReducer } from '../store/preferencesSlice';
import { createPreferencesSync, type PreferenceKey } from '../store/preferencesSync';

import { Settings } from './Settings';

const REQUIRED_PREFERENCE_KEYS = [
  'apply_nolock',
  'lowercase_keywords',
  'default_top',
  'query_timeout_ms',
  'theme',
  'chat_backup_interval',
  'chat_backup_max_size',
  'chat_backup_path',
  'log_rotation_size',
  'log_retention_days',
] as const;

describe('Settings (Dia 89–90)', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('expõe UI para todas as 10 preferências mínimas do DRG seção 8 e reflete alterações imediatamente', () => {
    const persisted: Array<{ key: PreferenceKey; value: string }> = [];
    const store = configureStore({
      reducer: { preferences: preferencesReducer },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().concat(
          createPreferencesSync(async (_cmd, payload) => {
            if (payload) persisted.push(payload);
          }),
        ),
    });

    const { container } = render(
      <Provider store={store}>
        <Settings isOpen onClose={() => undefined} />
      </Provider>,
    );

    // Verifica que todas as 10 preferências possuem controle visível na UI
    for (const key of REQUIRED_PREFERENCE_KEYS) {
      expect(container.querySelector(`[data-preference-key="${key}"]`)).not.toBeNull();
    }

    // Alterar cada preferência reflete imediatamente no estado Redux e dispara persistência
    fireEvent.click(screen.getByLabelText(/Aplicar WITH \(NOLOCK\)/i));
    expect(store.getState().preferences.applyNolock).toBe(false);

    fireEvent.click(screen.getByLabelText(/Formatar palavras-chave SQL em minúsculas/i));
    expect(store.getState().preferences.lowercaseKeywords).toBe(false);

    fireEvent.change(screen.getByLabelText(/TOP padrão/i), { target: { value: '250' } });
    expect(store.getState().preferences.defaultTop).toBe(250);

    fireEvent.change(screen.getByLabelText(/Timeout de consulta/i), { target: { value: '45000' } });
    expect(store.getState().preferences.queryTimeoutMs).toBe(45_000);

    fireEvent.change(screen.getByLabelText(/Tema da interface/i), { target: { value: 'light' } });
    expect(store.getState().preferences.theme).toBe('light');

    fireEvent.change(screen.getByLabelText(/Intervalo de backup/i), { target: { value: '15' } });
    expect(store.getState().preferences.chatBackupInterval).toBe(15);

    fireEvent.change(screen.getByLabelText(/Tamanho máximo de backup/i), {
      target: { value: '2048' },
    });
    expect(store.getState().preferences.chatBackupMaxSize).toBe(2048);

    fireEvent.change(screen.getByLabelText(/Pasta de backup do chat/i), {
      target: { value: 'backups-equipe' },
    });
    expect(store.getState().preferences.chatBackupPath).toBe('backups-equipe');

    fireEvent.change(screen.getByLabelText(/Tamanho de rotação de log/i), {
      target: { value: '2097152' },
    });
    expect(store.getState().preferences.logRotationSize).toBe(2_097_152);

    fireEvent.change(screen.getByLabelText(/Retenção de logs/i), { target: { value: '90' } });
    expect(store.getState().preferences.logRetentionDays).toBe(90);

    expect(persisted.map((p) => p.key)).toEqual([
      'applyNolock',
      'lowercaseKeywords',
      'defaultTop',
      'queryTimeoutMs',
      'theme',
      'chatBackupInterval',
      'chatBackupMaxSize',
      'chatBackupPath',
      'logRotationSize',
      'logRetentionDays',
    ]);

    // Caminho de backup inseguro é rejeitado com alerta e não altera a preferência
    fireEvent.change(screen.getByLabelText(/Pasta de backup do chat/i), {
      target: { value: '../fora' },
    });
    expect(screen.getByRole('alert').textContent).toMatch(/subpasta relativa segura/i);
    expect(store.getState().preferences.chatBackupPath).toBe('backups-equipe');
  });
});

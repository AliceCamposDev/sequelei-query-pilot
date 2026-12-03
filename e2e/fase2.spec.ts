import { expect, test, type Page } from '@playwright/test';

async function installMockTauriBridge(page: Page) {
  await page.addInitScript(() => {
    const savedFiles: Array<{ content: string; path: string }> = [];
    const savedQueriesKey = '__e2e_saved_queries';
    const appStateKey = '__e2e_app_state';

    const readQueries = () => {
      try {
        return JSON.parse(localStorage.getItem(savedQueriesKey) ?? '[]') as Array<{
          createdAt: string;
          description: string | null;
          folder: string | null;
          id: string;
          name: string;
          sql: string;
          updatedAt: string;
          versionCount: number;
        }>;
      } catch {
        return [];
      }
    };

    (window as unknown as { __E2E_SAVED_FILES?: typeof savedFiles }).__E2E_SAVED_FILES = savedFiles;

    (
      window as unknown as {
        __TAURI__?: {
          core: { invoke: (command: string, payload?: unknown) => Promise<unknown> };
        };
      }
    ).__TAURI__ = {
      core: {
        invoke: async (command: string, payload?: unknown) => {
          if (command === 'ping') return 'pong';
          if (command === 'list_connections') return [];
          if (command === 'load_preferences') return {};
          if (command === 'save_preference') return undefined;

          if (command === 'save_app_state') {
            const { state } = payload as { state: unknown };
            localStorage.setItem(appStateKey, JSON.stringify(state));
            return undefined;
          }
          if (command === 'load_app_state') {
            try {
              const raw = localStorage.getItem(appStateKey);
              return raw ? JSON.parse(raw) : { activeTabId: null, tabs: [] };
            } catch {
              return { activeTabId: null, tabs: [] };
            }
          }

          if (command === 'list_saved_queries') {
            return readQueries();
          }
          if (command === 'save_query') {
            const { payload: input } = payload as {
              payload: {
                description?: string | null;
                folder?: string | null;
                id?: string | null;
                name: string;
                sql: string;
              };
            };
            const list = readQueries();
            const now = new Date().toISOString();
            const id = input.id || `sq-e2e-${Date.now()}`;
            const existing = list.find((item) => item.id === id);
            const record = {
              createdAt: existing?.createdAt ?? now,
              description: input.description ?? null,
              folder: input.folder ?? null,
              id,
              name: input.name,
              sql: input.sql,
              updatedAt: now,
              versionCount: (existing?.versionCount ?? 0) + 1,
            };
            const next = [record, ...list.filter((item) => item.id !== id)];
            localStorage.setItem(savedQueriesKey, JSON.stringify(next));
            return record;
          }
          if (command === 'delete_saved_query') {
            const { id } = payload as { id: string };
            const next = readQueries().filter((item) => item.id !== id);
            localStorage.setItem(savedQueriesKey, JSON.stringify(next));
            return undefined;
          }

          if (command === 'execute_query') {
            const args = payload as { options?: { executionId?: string } };
            return {
              columns: ['Id', 'Cliente', 'Total', 'Ativo', 'Obs'],
              durationMs: 12,
              executionId: args.options?.executionId ?? 'exec-e2e-1',
              rows: [
                [
                  { type: 'Int', value: 1 },
                  { type: 'Text', value: 'Alice' },
                  { type: 'Decimal', value: '150.75' },
                  { type: 'Boolean', value: true },
                  { type: 'Null' },
                ],
                [
                  { type: 'Int', value: 2 },
                  { type: 'Text', value: 'Bruno' },
                  { type: 'Decimal', value: '90' },
                  { type: 'Boolean', value: false },
                  { type: 'Text', value: 'VIP' },
                ],
              ],
              rowsAffected: 2,
            };
          }

          if (command === 'save_file') {
            const args = payload as { content: string; path: string };
            savedFiles.push(args);
            return `C:/exports/${args.path}`;
          }

          if (command === 'load_chat_history') return [];
          if (command === 'save_chat_message') return null;
          if (command === 'set_chat_feedback') return undefined;
          if (command === 'clear_chat_history') return undefined;
          if (command === 'load_chat_backup_config') {
            return {
              enabled: true,
              folder: 'chat-backups',
              intervalMinutes: 60,
              lastBackupEpochSecs: 0,
              maxBytes: 1_048_576,
            };
          }
          if (command === 'save_chat_backup_config') {
            const { config } = payload as { config: unknown };
            return config;
          }
          if (command === 'list_saved_query_versions') {
            const { id } = payload as { id: string };
            const match = readQueries().find((q) => q.id === id);
            return match
              ? [
                  {
                    createdAt: match.updatedAt,
                    id: 1,
                    savedQueryId: match.id,
                    sql: match.sql,
                    versionNumber: match.versionCount,
                  },
                ]
              : [];
          }

          return undefined;
        },
      },
    };
  });
}

test.describe('Fase 2 — Fluxos E2E críticos e Demo', () => {
  test('fluxo completo: pergunta -> SQL -> executar -> grid -> exportar CSV e JSON', async ({
    page,
  }) => {
    await installMockTauriBridge(page);
    await page.goto('/');

    // 1. Pergunta no chat da IA
    const chatBox = page.getByRole('textbox', { name: 'Mensagem para a IA' });
    await chatBox.fill('Faturamento por cidade');
    await page.getByRole('button', { name: 'Enviar mensagem' }).click();
    await expect(page.getByText(/Contexto recebido para consulta/)).toBeVisible();

    // 2. Executar SQL e visualizar resultado no grid virtualizado
    await page.getByRole('button', { name: 'Executar consulta' }).click();
    await expect(page.getByTestId('result-grid')).toBeVisible();
    await expect(page.getByText('Alice')).toBeVisible();
    await expect(page.getByText('Bruno')).toBeVisible();
    await expect(page.getByText('NULL')).toBeVisible();

    // 3. Exportar CSV (BOM UTF-8) e JSON (tipos preservados)
    await page.getByRole('button', { name: 'Exportar CSV' }).click();
    await expect(page.getByTestId('export-feedback')).toContainText('.csv');

    await page.getByRole('button', { name: 'Exportar JSON' }).click();
    await expect(page.getByTestId('export-feedback')).toContainText('.json');

    const exported = await page.evaluate(
      () =>
        (
          window as unknown as {
            __E2E_SAVED_FILES?: Array<{ content: string; path: string }>;
          }
        ).__E2E_SAVED_FILES ?? [],
    );

    expect(exported).toHaveLength(2);
    expect(exported[0]?.content.charCodeAt(0)).toBe(0xfeff);
    expect(exported[0]?.content).toContain(
      'Id,Cliente,Total,Ativo,Obs\r\n1,Alice,150.75,true,\r\n',
    );
    expect(JSON.parse(exported[1]!.content)).toEqual([
      { Ativo: true, Cliente: 'Alice', Id: 1, Obs: null, Total: 150.75 },
      { Ativo: false, Cliente: 'Bruno', Id: 2, Obs: 'VIP', Total: 90 },
    ]);
  });

  test('abre tabela pelo explorador via menu de contexto', async ({ page }) => {
    await installMockTauriBridge(page);
    await page.goto('/');

    await page.getByText('TBResultados').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'select top 1000 *' }).click();

    const tablist = page.getByRole('tablist', { name: 'Abas de consulta' });
    await expect(tablist.getByRole('tab', { name: /dbo\.TBResultados/ })).toBeVisible();
  });

  test('salvar query com Ctrl+S, atualizar lista lateral e reabrir em nova aba (Demo Fase 2)', async ({
    page,
  }) => {
    await installMockTauriBridge(page);
    await page.goto('/');

    // Executa consulta e vê resultado
    await page.getByRole('button', { name: 'Executar consulta' }).click();
    await expect(page.getByTestId('result-grid')).toBeVisible();

    // Salva com Ctrl+S
    await page.keyboard.press('Control+s');
    const dialog = page.getByTestId('save-query-dialog');
    await expect(dialog).toBeVisible();

    await dialog.getByLabel('Nome da query').fill('Demo Clientes Ativos');
    await dialog.getByLabel('Pasta (opcional)').fill('Comercial');
    await dialog.getByRole('button', { name: 'Salvar query' }).click();
    await expect(dialog).toBeHidden();

    // Lista lateral atualiza
    const savedList = page.getByTestId('saved-queries-list');
    await expect(savedList).toContainText('Demo Clientes Ativos');

    // Abre nova aba vazia e reabre a query salva pela lista lateral
    await page.getByRole('button', { name: 'Nova query' }).click();
    const tablist = page.getByRole('tablist', { name: 'Abas de consulta' });
    await expect(tablist.getByRole('tab')).toHaveCount(2);

    await savedList.getByRole('button', { name: /^Demo Clientes Ativos/ }).click();
    await expect(tablist.getByRole('tab')).toHaveCount(3);
    await expect(tablist.getByRole('tab', { name: /Demo Clientes Ativos/ })).toBeVisible();
  });

  test('recupera abas abertas após fechamento / reload da aplicação', async ({ page }) => {
    await installMockTauriBridge(page);
    await page.goto('/');

    const tablist = page.getByRole('tablist', { name: 'Abas de consulta' });
    await expect(tablist.getByRole('tab')).toHaveCount(1);

    // Abre tabela pelo explorador (cria aba 2 e persiste em app_state)
    await page.getByText('TBResultados').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'select top 1000 *' }).click();
    await expect(tablist.getByRole('tab')).toHaveCount(2);

    // Simula fechamento e reabertura da janela
    await page.reload();

    const restoredTablist = page.getByRole('tablist', { name: 'Abas de consulta' });
    await expect(restoredTablist.getByRole('tab')).toHaveCount(2);
    await expect(restoredTablist.getByRole('tab', { name: /dbo\.TBResultados/ })).toBeVisible();
  });

  test('abre configurações (Ctrl+,), altera tema para claro e persiste preferência', async ({
    page,
  }) => {
    await installMockTauriBridge(page);
    await page.goto('/');

    await page.keyboard.press('Control+,');
    const settingsDialog = page.getByTestId('settings-dialog');
    await expect(settingsDialog).toBeVisible();

    await settingsDialog.getByLabel('Tema da interface').selectOption('light');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await settingsDialog.getByRole('button', { name: 'Concluir' }).click();
    await expect(settingsDialog).toBeHidden();
  });
});

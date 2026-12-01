import { expect, test, type Page } from '@playwright/test';

interface Fase3BridgeOptions {
  environment?: 'dev' | 'production' | 'staging';
  initialSql?: string;
}

async function installFase3Bridge(page: Page, options: Fase3BridgeOptions = {}) {
  const environment = options.environment ?? 'dev';
  const initialSql = options.initialSql ?? 'select top 100 * from dbo.Clientes with (nolock);';

  await page.addInitScript(
    ({ env, sql }) => {
      const executedSqls: string[] = [];
      const savedFiles: Array<{ content: string; path: string }> = [];

      const globalWin = window as unknown as {
        __E2E_EXECUTED_SQLS?: string[];
        __E2E_SAVED_FILES?: Array<{ content: string; path: string }>;
        __TAURI__?: {
          core: { invoke: (command: string, payload?: unknown) => Promise<unknown> };
        };
      };

      globalWin.__E2E_EXECUTED_SQLS = executedSqls;
      globalWin.__E2E_SAVED_FILES = savedFiles;
      globalWin.__TAURI__ = {
        core: {
          invoke: async (command: string, payload?: unknown) => {
            if (command === 'ping') return 'pong';
            if (command === 'load_preferences') return {};
            if (command === 'save_preference') return undefined;
            if (command === 'save_app_state') return undefined;
            if (command === 'list_saved_queries') return [];
            if (command === 'get_databases') return [{ name: 'SequeleiDB', state: 'ONLINE' }];
            if (command === 'list_connections') {
              return [
                {
                  authType: 'sql',
                  createdAt: '2026-12-01 10:00:00',
                  database: 'SequeleiDB',
                  encrypt: true,
                  environment: env,
                  host: env === 'production' ? 'sql-prod.empresa.local' : 'localhost',
                  id: `conn-${env}`,
                  name: env === 'production' ? 'SQL Produção' : 'SQL Dev',
                  port: 1433,
                  trustServerCertificate: env !== 'production',
                  username: 'sa',
                },
              ];
            }
            if (command === 'load_app_state') {
              return {
                activeTabId: 'tab-fase3',
                tabs: [
                  {
                    dirty: false,
                    id: 'tab-fase3',
                    sql,
                    title: 'Consulta Fase 3',
                  },
                ],
              };
            }
            if (command === 'execute_query') {
              const args = payload as { options?: { executionId?: string }; sql: string };
              executedSqls.push(args.sql);
              return {
                columns: ['Id', 'Nome', 'Valor'],
                durationMs: 14,
                executionId: args.options?.executionId ?? 'exec-f3-1',
                rows: [
                  [
                    { type: 'Int', value: 1 },
                    { type: 'Text', value: 'Carla' },
                    { type: 'Decimal', value: '320.5' },
                  ],
                ],
                rowsAffected: 1,
              };
            }
            if (command === 'save_file') {
              const args = payload as { content: string; path: string };
              savedFiles.push(args);
              return `C:/exports/${args.path}`;
            }
            if (command === 'get_execution_plan') {
              return {
                indexSuggestions: ['Criar índice em [dbo].[Clientes] nas colunas ([Email])'],
                operators: [
                  {
                    costPercent: 79.2,
                    description: 'Clustered Index Scan em [dbo].[Clientes] ([PK_Clientes])',
                    estimateRows: 10000,
                    isExpensive: true,
                    logicalOp: 'Clustered Index Scan',
                    nodeId: 1,
                    physicalOp: 'Clustered Index Scan',
                    selfCost: 0.4,
                    subtreeCost: 0.4,
                  },
                  {
                    costPercent: 20.8,
                    description: 'Index Seek em [dbo].[Pedidos] ([IX_Pedidos_Cliente])',
                    estimateRows: 250,
                    isExpensive: false,
                    logicalOp: 'Index Seek',
                    nodeId: 2,
                    physicalOp: 'Index Seek',
                    selfCost: 0.105,
                    subtreeCost: 0.105,
                  },
                ],
                rawXml: '<ShowPlanXML />',
                totalCost: 0.505,
              };
            }
            return undefined;
          },
        },
      };
    },
    { env: environment, sql: initialSql },
  );
}

test.describe('Fase 3 — E2E expandido (Dia 63)', () => {
  test('update sem where exige confirmação com CONFIRMAR antes de executar', async ({ page }) => {
    await installFase3Bridge(page, {
      environment: 'dev',
      initialSql: 'update dbo.Clientes set Ativo = 0',
    });
    await page.goto('/');
    await expect(page.getByRole('tab', { name: /Consulta Fase 3/ })).toBeVisible();

    await page.getByRole('button', { name: 'Executar consulta' }).click();

    const dialog = page.getByTestId('confirm-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('data-severity', 'high');

    const confirmBtn = dialog.getByRole('button', { name: 'Confirmar e executar' });
    await expect(confirmBtn).toBeDisabled();

    // Digitar incorreto mantém bloqueado
    await dialog.getByTestId('confirm-input').fill('confirmar');
    await expect(confirmBtn).toBeDisabled();

    // Digitar CONFIRMAR libera e executa
    await dialog.getByTestId('confirm-input').fill('CONFIRMAR');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    await expect(dialog).toBeHidden();
    const executed = await page.evaluate(
      () => (window as unknown as { __E2E_EXECUTED_SQLS?: string[] }).__E2E_EXECUTED_SQLS ?? [],
    );
    expect(executed).toEqual(['update dbo.Clientes set Ativo = 0']);
  });

  test('drop table exige digitar o nome da tabela antes de executar', async ({ page }) => {
    await installFase3Bridge(page, {
      environment: 'dev',
      initialSql: 'drop table dbo.Clientes',
    });
    await page.goto('/');
    await expect(page.getByRole('tab', { name: /Consulta Fase 3/ })).toBeVisible();

    await page.getByRole('button', { name: 'Executar consulta' }).click();

    const dialog = page.getByTestId('confirm-dialog');
    await expect(dialog).toBeVisible();

    const confirmBtn = dialog.getByRole('button', { name: 'Confirmar e executar' });
    await expect(confirmBtn).toBeDisabled();

    await dialog.getByTestId('confirm-input').fill('dbo.OutraTabela');
    await expect(confirmBtn).toBeDisabled();

    await dialog.getByTestId('confirm-input').fill('dbo.Clientes');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    await expect(dialog).toBeHidden();
    const executed = await page.evaluate(
      () => (window as unknown as { __E2E_EXECUTED_SQLS?: string[] }).__E2E_EXECUTED_SQLS ?? [],
    );
    expect(executed).toEqual(['drop table dbo.Clientes']);
  });

  test('conexão em produção muda visual da topbar para --cotton-candy com cadeado e exige CONFIRMAR EM PRODUÇÃO', async ({
    page,
  }) => {
    await installFase3Bridge(page, {
      environment: 'production',
      initialSql: 'update dbo.Clientes set Ativo = 0 where ClienteID = 10',
    });
    await page.goto('/');

    const topbar = page.getByTestId('topbar');
    await expect(topbar).toHaveClass(/topbar-production/);
    await expect(page.getByTestId('production-lock')).toBeVisible();

    // --cotton-candy = #fc97b6 = rgb(252, 151, 182)
    const bgColor = await topbar.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bgColor).toBe('rgb(252, 151, 182)');

    // Update em produção exige CONFIRMAR EM PRODUÇÃO
    await page.getByRole('button', { name: 'Executar consulta' }).click();
    const dialog = page.getByTestId('confirm-dialog');
    await expect(dialog).toBeVisible();

    const confirmBtn = dialog.getByRole('button', { name: 'Confirmar e executar' });
    await dialog.getByTestId('confirm-input').fill('CONFIRMAR');
    await expect(confirmBtn).toBeDisabled();

    await dialog.getByTestId('confirm-input').fill('CONFIRMAR EM PRODUÇÃO');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();
    await expect(dialog).toBeHidden();
  });

  test('exportar CSV gera arquivo com BOM UTF-8 e dados da consulta', async ({ page }) => {
    await installFase3Bridge(page);
    await page.goto('/');
    await expect(page.getByRole('tab', { name: /Consulta Fase 3/ })).toBeVisible();

    await page.getByRole('button', { name: 'Executar consulta' }).click();
    await expect(page.getByTestId('result-grid')).toBeVisible();

    await page.getByRole('button', { name: 'Exportar CSV' }).click();
    await expect(page.getByTestId('export-feedback')).toContainText('.csv');

    const saved = await page.evaluate(
      () =>
        (
          window as unknown as {
            __E2E_SAVED_FILES?: Array<{ content: string; path: string }>;
          }
        ).__E2E_SAVED_FILES ?? [],
    );

    expect(saved).toHaveLength(1);
    expect(saved[0]?.content.charCodeAt(0)).toBe(0xfeff);
    expect(saved[0]?.content).toContain('Id,Nome,Valor\r\n1,Carla,320.5\r\n');
  });

  test('plano de execução renderiza operadores, destaque > 30% e sugestões de índice', async ({
    page,
  }) => {
    await installFase3Bridge(page);
    await page.goto('/');
    await expect(page.getByRole('tab', { name: /Consulta Fase 3/ })).toBeVisible();

    await page.getByRole('tab', { name: /Plano de Execução/i }).click();
    await page.getByRole('button', { name: 'Analisar plano' }).click();

    await expect(page.getByTestId('execution-plan-list')).toBeVisible();
    await expect(page.getByTestId('plan-operator')).toHaveCount(2);
    await expect(page.getByTestId('expensive-operator-badge')).toHaveCount(1);
    await expect(page.getByText('79.2%')).toBeVisible();
    await expect(page.getByTestId('index-suggestions')).toContainText('[dbo].[Clientes]');
  });
});

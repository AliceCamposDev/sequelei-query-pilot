import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  deleteSavedQueryCommand,
  listSavedQueriesCommand,
  listSavedQueryVersionsCommand,
  MAX_SAVED_QUERY_VERSIONS,
  saveQueryCommand,
} from './savedQueries';

describe('serviço de savedQueries (CRUD + versionamento leve)', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('salva, lista, atualiza e exclui em modo local mantendo no máximo 10 versões', async () => {
    let saved = await saveQueryCommand({
      folder: 'Financeiro',
      name: 'Receita Mensal',
      sql: 'select 1 as versao;',
    });

    expect(saved.name).toBe('Receita Mensal');
    expect(saved.versionCount).toBe(1);

    for (let version = 2; version <= 13; version += 1) {
      saved = await saveQueryCommand({
        folder: 'Financeiro',
        id: saved.id,
        name: 'Receita Mensal',
        sql: `select ${version} as versao;`,
      });
    }

    const list = await listSavedQueriesCommand();
    expect(list).toHaveLength(1);
    expect(list[0]?.versionCount).toBe(MAX_SAVED_QUERY_VERSIONS);

    const versions = await listSavedQueryVersionsCommand(saved.id);
    expect(versions).toHaveLength(10);
    expect(versions[0]?.versionNumber).toBe(13);
    expect(versions[9]?.versionNumber).toBe(4);

    await deleteSavedQueryCommand(saved.id);
    expect(await listSavedQueriesCommand()).toHaveLength(0);
  });

  it('delega CRUD aos comandos Tauri quando invoker está disponível', async () => {
    const invoke = vi.fn(async (command: string, payload?: unknown) => {
      if (command === 'save_query') {
        const { payload: p } = payload as { payload: { name: string; sql: string } };
        return {
          createdAt: '2026-11-26T00:00:00.000Z',
          description: null,
          folder: null,
          id: 'sq-tauri-1',
          name: p.name,
          sql: p.sql,
          updatedAt: '2026-11-26T00:00:00.000Z',
          versionCount: 1,
        };
      }
      if (command === 'list_saved_queries') return [];
      return undefined;
    });

    const created = await saveQueryCommand(
      { name: 'Pedidos Hoje', sql: 'select * from dbo.Pedidos;' },
      invoke as never,
    );
    expect(created.id).toBe('sq-tauri-1');
    expect(invoke).toHaveBeenCalledWith('save_query', {
      payload: {
        description: null,
        folder: null,
        id: null,
        name: 'Pedidos Hoje',
        sql: 'select * from dbo.Pedidos;',
      },
    });
  });
});

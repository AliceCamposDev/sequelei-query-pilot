import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  computeSimpleLineDiff,
  deleteSavedQueryCommand,
  duplicateSavedQueryCommand,
  filterSavedQueries,
  listSavedQueriesCommand,
  listSavedQueryVersionsCommand,
  MAX_SAVED_QUERY_VERSIONS,
  moveSavedQueryFolderCommand,
  renameSavedQueryCommand,
  restoreSavedQueryVersionCommand,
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

  it('renomeia, duplica, move de pasta, filtra por nome/conteúdo e restaura versão anterior com diff', async () => {
    const original = await saveQueryCommand({
      folder: 'Comercial',
      name: 'Vendas Base',
      sql: 'select Id\nfrom dbo.Pedidos;',
    });

    const updated = await saveQueryCommand({
      folder: 'Comercial',
      id: original.id,
      name: 'Vendas Base',
      sql: 'select Id, Total\nfrom dbo.Pedidos;',
    });
    expect(updated.versionCount).toBe(2);

    const renamed = await renameSavedQueryCommand(updated, 'Vendas 2026');
    expect(renamed.name).toBe('Vendas 2026');

    const moved = await moveSavedQueryFolderCommand(renamed, 'Financeiro');
    expect(moved.folder).toBe('Financeiro');

    const duplicated = await duplicateSavedQueryCommand(moved);
    expect(duplicated.id).not.toBe(moved.id);
    expect(duplicated.name).toBe('Vendas 2026 (cópia)');
    expect(duplicated.folder).toBe('Financeiro');

    const all = await listSavedQueriesCommand();
    expect(all).toHaveLength(2);
    expect(filterSavedQueries(all, 'cópia')).toHaveLength(1);
    expect(filterSavedQueries(all, 'dbo.Pedidos')).toHaveLength(2);

    const versions = await listSavedQueryVersionsCommand(moved.id);
    const v1 = versions.find((v) => v.versionNumber === 1)!;
    const diff = computeSimpleLineDiff(v1.sql, moved.sql);
    expect(diff.some((line) => line.type === 'removed' && line.text === 'select Id')).toBe(true);
    expect(diff.some((line) => line.type === 'added' && line.text === 'select Id, Total')).toBe(
      true,
    );

    const restored = await restoreSavedQueryVersionCommand(moved, v1);
    expect(restored.sql).toBe(v1.sql);
  });
});

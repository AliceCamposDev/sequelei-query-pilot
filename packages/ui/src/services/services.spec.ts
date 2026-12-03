import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createConnection,
  deleteConnection,
  listConnections,
  testConnection,
  type TauriCommandInvoker,
} from './connections';
import {
  cancelQueryCommand,
  DEFAULT_QUERY_TIMEOUT_MS,
  executeQueryCommand,
  type ExecutionInvoker,
} from './execution';
import { getExecutionPlanCommand } from './executionPlan';
import {
  createExplorerDatabase,
  loadExplorerDatabases,
  loadExplorerNodeChildren,
  refreshMetadataCache,
} from './metadata';

import type { MetadataInvoker } from '../../../db/src/metadata';

describe('UI Tauri service adapters (connections, execution, executionPlan, metadata)', () => {
  afterEach(() => {
    delete window.__TAURI__;
  });

  it('connections: encaminha comandos Tauri e lida com ausência de bridge', async () => {
    expect(await listConnections()).toEqual([]);
    await expect(
      createConnection({
        auth: { type: 'windows_sspi' },
        host: 'localhost',
        name: 'Local',
      }),
    ).rejects.toThrow(/Bridge Tauri indisponível/i);

    const invoker = vi.fn(async (cmd: string) => {
      if (cmd === 'list_connections') return [{ id: 'c1', name: 'Dev' }];
      if (cmd === 'test_connection') return { latencyMs: 5, message: 'OK', ok: true };
      return undefined;
    }) as unknown as TauriCommandInvoker;

    expect(await listConnections(invoker)).toHaveLength(1);
    expect(await testConnection('c1', invoker)).toEqual({ latencyMs: 5, message: 'OK', ok: true });
    await deleteConnection('c1', invoker);
    expect(invoker).toHaveBeenCalledWith('delete_connection', { id: 'c1' });
  });

  it('execution & executionPlan: aplica timeout padrão e rejeita fora do Tauri', async () => {
    await expect(executeQueryCommand('select 1')).rejects.toThrow(/Bridge Tauri indisponível/i);
    await expect(getExecutionPlanCommand('select 1')).rejects.toThrow(/Bridge Tauri indisponível/i);

    const invoker = vi.fn(async (cmd: string) => {
      if (cmd === 'execute_query') {
        return { columns: ['a'], durationMs: 4, executionId: 'e1', rows: [], rowsAffected: 0 };
      }
      if (cmd === 'cancel_query') return true;
      if (cmd === 'get_execution_plan') {
        return { indexSuggestions: [], operators: [], rawXml: '<ShowPlanXML/>', totalCost: 0 };
      }
      return undefined;
    }) as unknown as ExecutionInvoker;

    await executeQueryCommand('select 1', { connectionId: 'c1' }, invoker);
    expect(invoker).toHaveBeenCalledWith('execute_query', {
      options: { connectionId: 'c1', timeoutMs: DEFAULT_QUERY_TIMEOUT_MS },
      sql: 'select 1',
    });

    expect(await cancelQueryCommand('e1', invoker)).toBe(true);
    expect(invoker).toHaveBeenCalledWith('cancel_query', { executionId: 'e1' });

    await getExecutionPlanCommand('select 1', 'c1', invoker);
    expect(invoker).toHaveBeenCalledWith('get_execution_plan', {
      connectionId: 'c1',
      sql: 'select 1',
    });
  });

  it('metadata: constrói árvore de bancos, pastas, tabelas, views, procedures e colunas', async () => {
    await expect(loadExplorerDatabases('c1')).rejects.toThrow(/Bridge Tauri indisponível/i);

    const invoker = vi.fn(async (cmd: string) => {
      if (cmd === 'get_databases') return [{ name: 'ERP', state: 'ONLINE' }];
      if (cmd === 'get_tables') return [{ name: 'Clientes', schema: 'dbo' }];
      if (cmd === 'get_views') return [{ name: 'vw_Clientes', schema: 'dbo' }];
      if (cmd === 'get_procedures') return [{ name: 'sp_Sync', schema: 'dbo' }];
      if (cmd === 'get_columns') {
        return [
          {
            dataType: 'int',
            isNullable: false,
            isPrimaryKey: true,
            maxLength: 4,
            name: 'Id',
            precision: 10,
            scale: 0,
          },
        ];
      }
      if (cmd === 'create_database') return { name: 'NovoDB', state: 'ONLINE' };
      return undefined;
    }) as unknown as MetadataInvoker;

    const dbs = await loadExplorerDatabases('c1', invoker);
    expect(dbs).toHaveLength(1);
    expect(dbs[0]?.id).toBe('db:ERP');

    const folders = await loadExplorerNodeChildren(dbs[0]!, 'c1', invoker);
    expect(folders.map((f) => f.folderType)).toEqual(['tables', 'views', 'procedures']);

    const tables = await loadExplorerNodeChildren(folders[0]!, 'c1', invoker);
    expect(tables[0]?.kind).toBe('table');

    const views = await loadExplorerNodeChildren(folders[1]!, 'c1', invoker);
    expect(views[0]?.kind).toBe('view');

    const procs = await loadExplorerNodeChildren(folders[2]!, 'c1', invoker);
    expect(procs[0]?.kind).toBe('procedure');

    const cols = await loadExplorerNodeChildren(tables[0]!, 'c1', invoker);
    expect(cols[0]).toMatchObject({
      dataType: 'int',
      isPrimaryKey: true,
      kind: 'column',
      label: 'Id',
    });

    await createExplorerDatabase('c1', 'NovoDB', true, invoker);
    expect(invoker).toHaveBeenCalledWith('create_database', {
      confirmed: true,
      connectionId: 'c1',
      name: 'NovoDB',
    });

    await refreshMetadataCache('c1', invoker);
    expect(invoker).toHaveBeenCalledWith('invalidate_metadata_cache', { connectionId: 'c1' });
  });
});

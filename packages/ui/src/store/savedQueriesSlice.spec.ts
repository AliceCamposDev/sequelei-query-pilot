import { describe, expect, it } from 'vitest';

import {
  defaultSavedQueriesState,
  removeSavedQuery,
  savedQueriesReducer,
  setQueryVersions,
  setSavedQueries,
  setSavedQueriesError,
  upsertSavedQuery,
} from './savedQueriesSlice';

import type { SavedQueryDto } from '../services/savedQueries';

const SAMPLE_QUERY: SavedQueryDto = {
  createdAt: '2026-11-26T00:00:00.000Z',
  description: 'Clientes ativos',
  folder: 'Comercial',
  id: 'sq-1',
  name: 'Clientes ativos',
  sql: 'select * from dbo.Clientes with (nolock);',
  updatedAt: '2026-11-26T00:00:00.000Z',
  versionCount: 1,
};

describe('savedQueriesSlice', () => {
  it('gerencia lista, upsert, versões e remoção de queries salvas', () => {
    let state = savedQueriesReducer(defaultSavedQueriesState, setSavedQueries([SAMPLE_QUERY]));
    expect(state.items).toHaveLength(1);

    const updated: SavedQueryDto = {
      ...SAMPLE_QUERY,
      name: 'Clientes ativos v2',
      versionCount: 2,
    };
    state = savedQueriesReducer(state, upsertSavedQuery(updated));
    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.name).toBe('Clientes ativos v2');

    state = savedQueriesReducer(
      state,
      setQueryVersions({
        id: 'sq-1',
        versions: [
          {
            createdAt: '2026-11-26T00:01:00.000Z',
            id: 2,
            savedQueryId: 'sq-1',
            sql: updated.sql,
            versionNumber: 2,
          },
        ],
      }),
    );
    expect(state.versionsByQueryId['sq-1']).toHaveLength(1);

    state = savedQueriesReducer(state, removeSavedQuery('sq-1'));
    expect(state.items).toHaveLength(0);
    expect(state.versionsByQueryId['sq-1']).toBeUndefined();

    state = savedQueriesReducer(state, setSavedQueriesError('Falha ao listar'));
    expect(state.error).toBe('Falha ao listar');
  });
});

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { QueryVersionsDialog } from '../components/QueryVersionsDialog';

import { SavedQueriesList } from './SavedQueriesList';

import type { SavedQueryDto, SavedQueryVersionDto } from '../services/savedQueries';

const QUERIES: SavedQueryDto[] = [
  {
    createdAt: '2026-12-01T10:00:00Z',
    description: 'Faturamento mensal',
    folder: 'Financeiro',
    id: 'q-1',
    name: 'Receita por Cidade',
    sql: 'select Cidade, sum(Total) as Faturamento from dbo.Pedidos with (nolock) group by Cidade;',
    updatedAt: '2026-12-01T12:00:00Z',
    versionCount: 3,
  },
  {
    createdAt: '2026-12-01T11:00:00Z',
    description: null,
    folder: 'Operacoes',
    id: 'q-2',
    name: 'Clientes Inativos',
    sql: 'select Id, Email from dbo.Clientes with (nolock) where Ativo = 0;',
    updatedAt: '2026-12-01T11:30:00Z',
    versionCount: 1,
  },
];

describe('SavedQueriesList e QueryVersionsDialog (Dias 86–88)', () => {
  afterEach(() => {
    cleanup();
  });

  it('filtra por nome e por conteúdo SQL na busca (Dia 86–87)', () => {
    render(
      <SavedQueriesList
        items={QUERIES}
        onDeleteQuery={vi.fn()}
        onOpenQuery={vi.fn()}
        onRequestSave={vi.fn()}
      />,
    );

    const search = screen.getByTestId('saved-queries-search');

    // Filtra por nome
    fireEvent.change(search, { target: { value: 'Receita' } });
    expect(screen.getAllByTestId('saved-query-item')).toHaveLength(1);
    expect(screen.getByText('Receita por Cidade')).not.toBeNull();

    // Filtra por conteúdo SQL (coluna Email existe apenas em q-2)
    fireEvent.change(search, { target: { value: 'Email' } });
    expect(screen.getAllByTestId('saved-query-item')).toHaveLength(1);
    expect(screen.getByText('Clientes Inativos')).not.toBeNull();

    // Sem correspondência
    fireEvent.change(search, { target: { value: 'TabelaQueNaoExiste' } });
    expect(screen.getByTestId('saved-queries-no-results')).not.toBeNull();
  });

  it('permite renomear, duplicar, mover entre pastas e exige confirmação para excluir (Dia 86–87)', () => {
    const onRename = vi.fn();
    const onDuplicate = vi.fn();
    const onMove = vi.fn();
    const onDelete = vi.fn();

    render(
      <SavedQueriesList
        items={QUERIES}
        onDeleteQuery={onDelete}
        onDuplicateQuery={onDuplicate}
        onMoveQuery={onMove}
        onOpenQuery={vi.fn()}
        onRenameQuery={onRename}
        onRequestSave={vi.fn()}
      />,
    );

    // 1. Renomear query
    fireEvent.click(screen.getByRole('button', { name: 'Renomear query Receita por Cidade' }));
    const renameInput = screen.getByRole('textbox', { name: 'Novo nome para Receita por Cidade' });
    fireEvent.change(renameInput, { target: { value: 'Receita Consolidada' } });
    fireEvent.submit(screen.getByTestId('saved-query-inline-form'));
    expect(onRename).toHaveBeenCalledWith(QUERIES[0], 'Receita Consolidada');

    // 2. Duplicar query
    fireEvent.click(screen.getByRole('button', { name: 'Duplicar query Receita por Cidade' }));
    expect(onDuplicate).toHaveBeenCalledWith(QUERIES[0]);

    // 3. Mover entre pastas
    fireEvent.click(screen.getByRole('button', { name: 'Mover query Receita por Cidade' }));
    const moveInput = screen.getByRole('combobox', { name: 'Nova pasta para Receita por Cidade' });
    fireEvent.change(moveInput, { target: { value: 'Diretoria' } });
    fireEvent.submit(screen.getByTestId('saved-query-inline-form'));
    expect(onMove).toHaveBeenCalledWith(QUERIES[0], 'Diretoria');

    // 4. Excluir com confirmação (cancelar não exclui; confirmar exclui)
    fireEvent.click(screen.getByRole('button', { name: 'Excluir query Clientes Inativos' }));
    expect(screen.getByTestId('saved-query-delete-confirm')).not.toBeNull();
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Excluir query Clientes Inativos' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar exclusão' }));
    expect(onDelete).toHaveBeenCalledWith('q-2');
  });

  it('exibe histórico de versões, diff linha a linha e restaura versão anterior (Dia 88)', () => {
    const onRestore = vi.fn();
    const onClose = vi.fn();

    const versions: SavedQueryVersionDto[] = [
      {
        createdAt: '2026-12-01T12:00:00Z',
        id: 2,
        savedQueryId: 'q-1',
        sql: 'select Cidade, sum(Total) as Faturamento from dbo.Pedidos with (nolock) group by Cidade;',
        versionNumber: 2,
      },
      {
        createdAt: '2026-12-01T10:00:00Z',
        id: 1,
        savedQueryId: 'q-1',
        sql: 'select Cidade, count(*) as Total from dbo.Pedidos with (nolock) group by Cidade;',
        versionNumber: 1,
      },
    ];

    render(
      <QueryVersionsDialog
        isOpen
        onClose={onClose}
        onRestoreVersion={onRestore}
        query={QUERIES[0]!}
        versions={versions}
      />,
    );

    // Seleciona v1 para ver diff contra versão atual
    fireEvent.click(screen.getByRole('button', { name: /v1/ }));
    const diffView = screen.getByTestId('query-diff-view');
    expect(diffView.textContent).toContain('count(*) as Total');
    expect(diffView.textContent).toContain('sum(Total) as Faturamento');

    fireEvent.click(screen.getByRole('button', { name: 'Restaurar v1' }));
    expect(onRestore).toHaveBeenCalledWith(QUERIES[0], versions[1]);
  });
});

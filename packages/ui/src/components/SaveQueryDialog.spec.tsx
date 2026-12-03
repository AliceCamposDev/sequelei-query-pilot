import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SaveQueryDialog } from './SaveQueryDialog';

describe('SaveQueryDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('não renderiza quando fechado e valida nome/SQL vazios ao submeter', () => {
    const onSave = vi.fn(async () => undefined);
    const { rerender } = render(
      <SaveQueryDialog
        defaultName="Consulta 01"
        isOpen={false}
        onClose={vi.fn()}
        onSave={onSave}
        sql="select 1;"
      />,
    );
    expect(screen.queryByTestId('save-query-dialog')).toBeNull();

    rerender(
      <SaveQueryDialog
        defaultName="   "
        isOpen
        onClose={vi.fn()}
        onSave={onSave}
        sql="select 1;"
      />,
    );
    const form = screen.getByTestId('save-query-dialog').querySelector('form')!;
    fireEvent.submit(form);
    expect(screen.getByRole('alert').textContent).toMatch(/nome/i);
    expect(onSave).not.toHaveBeenCalled();

    rerender(
      <SaveQueryDialog
        defaultName="Query Vazia"
        isOpen
        onClose={vi.fn()}
        onSave={onSave}
        sql="   "
      />,
    );
    fireEvent.submit(screen.getByTestId('save-query-dialog').querySelector('form')!);
    expect(screen.getByRole('alert').textContent).toMatch(/vazia/i);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('cria nova query omitindo id e fecha ao concluir', async () => {
    const onSave = vi.fn(async () => undefined);
    const onClose = vi.fn();

    render(
      <SaveQueryDialog
        defaultName="Relatório Vendas"
        isOpen
        onClose={onClose}
        onSave={onSave}
        sql="select top 10 * from dbo.Vendas with (nolock);"
      />,
    );

    fireEvent.change(screen.getByLabelText('Pasta (opcional)'), {
      target: { value: 'Comercial' },
    });
    fireEvent.change(screen.getByLabelText('Descrição (opcional)'), {
      target: { value: 'Resumo semanal' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar query' }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        description: 'Resumo semanal',
        folder: 'Comercial',
        name: 'Relatório Vendas',
        sql: 'select top 10 * from dbo.Vendas with (nolock);',
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('atualiza query existente enviando savedQueryId e oferece Salvar como cópia sem id', async () => {
    const onSave = vi.fn(async () => undefined);
    const onClose = vi.fn();

    render(
      <SaveQueryDialog
        defaultDescription="Original"
        defaultFolder="Financeiro"
        defaultName="Faturamento"
        isOpen
        onClose={onClose}
        onSave={onSave}
        savedQueryId="sq-existing-1"
        sql="select sum(Total) from dbo.Pedidos with (nolock);"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Atualizar query' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        description: 'Original',
        folder: 'Financeiro',
        id: 'sq-existing-1',
        name: 'Faturamento',
        sql: 'select sum(Total) from dbo.Pedidos with (nolock);',
      });
    });

    onSave.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Salvar como cópia' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({
        description: 'Original',
        folder: 'Financeiro',
        name: 'Faturamento',
        sql: 'select sum(Total) from dbo.Pedidos with (nolock);',
      });
    });
  });

  it('exibe erro quando onSave falha e fecha com tecla Escape', async () => {
    const onSave = vi.fn(async () => {
      throw new Error('SQLite ocupado');
    });
    const onClose = vi.fn();

    render(
      <SaveQueryDialog
        defaultName="Query Erro"
        isOpen
        onClose={onClose}
        onSave={onSave}
        sql="select 1;"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Salvar query' }));
    expect((await screen.findByRole('alert')).textContent).toContain('SQLite ocupado');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

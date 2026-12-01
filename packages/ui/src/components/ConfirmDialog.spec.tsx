import { classifyRisk } from '@sequelei/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from './ConfirmDialog';

describe('ConfirmDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('renderiza variante leve com classe de borda low e confirma diretamente', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const sql = "insert into dbo.Clientes (Nome) values ('Alice')";
    const assessment = classifyRisk(sql);

    render(
      <ConfirmDialog
        assessment={assessment}
        isOpen
        onCancel={onCancel}
        onConfirm={onConfirm}
        sql={sql}
      />,
    );

    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog.getAttribute('data-severity')).toBe('low');
    expect(dialog.className).toContain('confirm-dialog-low');
    expect(screen.getByTestId('confirm-severity-badge').textContent).toBe('Gravidade leve');
    expect(screen.queryByTestId('confirm-input')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Confirmar e executar' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('renderiza variante média para update com where e permite cancelar com Esc', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const sql = 'update dbo.Clientes set Ativo = 0 where ClienteID = 10';
    const assessment = classifyRisk(sql);

    render(
      <ConfirmDialog
        assessment={assessment}
        isOpen
        onCancel={onCancel}
        onConfirm={onConfirm}
        sql={sql}
      />,
    );

    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog.getAttribute('data-severity')).toBe('medium');
    expect(dialog.className).toContain('confirm-dialog-medium');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('exige digitar CONFIRMAR para gravidade alta e aplica foco inicial no input', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const sql = 'update dbo.Clientes set Ativo = 0';
    const assessment = classifyRisk(sql);

    render(
      <ConfirmDialog
        assessment={assessment}
        isOpen
        onCancel={onCancel}
        onConfirm={onConfirm}
        sql={sql}
      />,
    );

    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog.getAttribute('data-severity')).toBe('high');
    expect(dialog.className).toContain('confirm-dialog-high');

    const input = screen.getByTestId('confirm-input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    const confirmBtn = screen.getByRole('button', {
      name: 'Confirmar e executar',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Palavra incorreta mantém bloqueado
    fireEvent.change(input, { target: { value: 'confirmar' } });
    expect(confirmBtn.disabled).toBe(true);

    // Palavra exata CONFIRMAR libera execução
    fireEvent.change(input, { target: { value: 'CONFIRMAR' } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('exige digitar o nome do objeto para comandos DDL (drop table) com foco no input', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const sql = 'drop table dbo.Clientes';
    const assessment = classifyRisk(sql);

    render(
      <ConfirmDialog
        assessment={assessment}
        isOpen
        onCancel={onCancel}
        onConfirm={onConfirm}
        sql={sql}
      />,
    );

    const input = screen.getByTestId('confirm-input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    const confirmBtn = screen.getByRole('button', {
      name: 'Confirmar e executar',
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Nome errado mantém desabilitado
    fireEvent.change(input, { target: { value: 'dbo.Pedidos' } });
    expect(confirmBtn.disabled).toBe(true);

    // Nome do objeto libera execução
    fireEvent.change(input, { target: { value: 'dbo.Clientes' } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

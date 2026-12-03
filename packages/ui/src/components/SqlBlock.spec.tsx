import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SqlBlock } from './SqlBlock';

describe('SqlBlock (Dia 76–77)', () => {
  afterEach(() => {
    cleanup();
  });

  it('renderiza botões Copiar, Aplicar e Executar e aciona os handlers corretamente', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const onApply = vi.fn();
    const onExecute = vi.fn();
    const sql = 'select top 10 Id, Nome from dbo.Clientes with (nolock);';

    render(<SqlBlock onApply={onApply} onExecute={onExecute} sql={sql} />);

    const copyBtn = screen.getByRole('button', { name: 'Copiar' });
    const applyBtn = screen.getByRole('button', { name: 'Aplicar' });
    const executeBtn = screen.getByRole('button', { name: 'Executar' });

    expect(copyBtn).not.toBeNull();
    expect(applyBtn).not.toBeNull();
    expect(executeBtn).not.toBeNull();

    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith(sql);
    expect(screen.getByRole('button', { name: 'Copiado' })).not.toBeNull();

    fireEvent.click(applyBtn);
    expect(onApply).toHaveBeenCalledWith(sql);

    fireEvent.click(executeBtn);
    expect(onExecute).toHaveBeenCalledWith(sql);
  });

  it('destaca risco alto em comandos destrutivos e valida schema', () => {
    render(
      <SqlBlock
        schema={{
          database: 'SequeleiERP',
          tables: [
            {
              columns: [{ isPrimaryKey: true, name: 'Id', type: 'int' }],
              name: 'Clientes',
              schema: 'dbo',
            },
          ],
        }}
        sql="delete from dbo.Clientes;"
      />,
    );

    const block = screen.getByTestId('chat-sql-block');
    expect(block.getAttribute('data-risk-level')).toBe('high');
    expect(screen.getByTestId('chat-sql-risk-badge').textContent).toContain('Risco alto · WRITE');
  });
});

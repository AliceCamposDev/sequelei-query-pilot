import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TreeFilter } from './TreeFilter';

describe('TreeFilter', () => {
  afterEach(() => {
    cleanup();
  });

  it('renderiza campo de busca, propaga digitação e oculta botão limpar quando vazio', () => {
    const onChange = vi.fn();
    render(<TreeFilter onChange={onChange} value="" />);

    const input = screen.getByRole('searchbox', { name: 'Filtrar objetos' });
    expect(screen.queryByRole('button', { name: 'Limpar filtro' })).toBeNull();

    fireEvent.change(input, { target: { value: 'Clientes' } });
    expect(onChange).toHaveBeenCalledWith('Clientes');
  });

  it('exibe botão limpar quando há valor e limpa ao clicar', () => {
    const onChange = vi.fn();
    render(<TreeFilter onChange={onChange} value="Pedidos" />);

    const clearBtn = screen.getByRole('button', { name: 'Limpar filtro' });
    fireEvent.click(clearBtn);
    expect(onChange).toHaveBeenCalledWith('');
  });
});

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExecutionPlan } from './ExecutionPlan';

import type { ExecutionPlanDto } from '../services/executionPlan';

const FAKE_PLAN: ExecutionPlanDto = {
  indexSuggestions: ['Criar índice em [dbo].[Clientes] nas colunas ([Email])'],
  operators: [
    {
      costPercent: 78.5,
      description: 'Clustered Index Scan em [dbo].[Clientes] ([PK_Clientes])',
      estimateRows: 12000,
      isExpensive: true,
      logicalOp: 'Clustered Index Scan',
      nodeId: 1,
      physicalOp: 'Clustered Index Scan',
      selfCost: 0.41,
      subtreeCost: 0.41,
    },
    {
      costPercent: 21.5,
      description: 'Index Seek em [dbo].[Pedidos] ([IX_Pedidos_Cliente])',
      estimateRows: 240,
      isExpensive: false,
      logicalOp: 'Index Seek',
      nodeId: 2,
      physicalOp: 'Index Seek',
      selfCost: 0.11,
      subtreeCost: 0.11,
    },
  ],
  rawXml: '<ShowPlanXML />',
  totalCost: 0.52,
};

describe('ExecutionPlan', () => {
  afterEach(() => {
    cleanup();
  });

  it('renderiza operadores com barras de custo, destaque para custo > 30% e sugestões de índice', () => {
    render(<ExecutionPlan error={null} loading={false} plan={FAKE_PLAN} />);

    const items = screen.getAllByTestId('plan-operator');
    expect(items).toHaveLength(2);

    // Operador custoso (> 30%) recebe destaque visual .plan-op-warning e badge
    expect(items[0]?.className).toContain('plan-op-warning');
    expect(items[0]?.getAttribute('data-expensive')).toBe('true');
    expect(screen.getAllByTestId('expensive-operator-badge')).toHaveLength(1);

    // Operador <= 30% não recebe classe de alerta
    expect(items[1]?.className).not.toContain('plan-op-warning');
    expect(items[1]?.getAttribute('data-expensive')).toBe('false');

    expect(screen.getByText('78.5%')).not.toBeNull();
    expect(screen.getByText('21.5%')).not.toBeNull();
    expect(screen.getByTestId('index-suggestions').textContent).toContain('[dbo].[Clientes]');
  });

  it('exibe estado vazio com ação para analisar plano e propaga clique', () => {
    const onLoadPlan = vi.fn();
    render(<ExecutionPlan error={null} loading={false} onLoadPlan={onLoadPlan} plan={null} />);

    fireEvent.click(screen.getByRole('button', { name: 'Analisar plano' }));
    expect(onLoadPlan).toHaveBeenCalledTimes(1);
  });

  it('exibe estado de erro com alerta acessível', () => {
    render(<ExecutionPlan error="Conexão indisponível" loading={false} plan={null} />);
    expect(screen.getByRole('alert').textContent).toContain('Conexão indisponível');
  });
});

import type { ExecutionPlanDto } from '../services/executionPlan';

export interface ExecutionPlanProps {
  error: string | null;
  loading: boolean;
  onLoadPlan?: () => void;
  plan: ExecutionPlanDto | null;
}

export function ExecutionPlan({ error, loading, onLoadPlan, plan }: ExecutionPlanProps) {
  if (loading) {
    return (
      <div className="plan-panel" data-testid="execution-plan">
        <p className="execution-placeholder">Obtendo plano de execução estimado...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="plan-panel" data-testid="execution-plan">
        <p className="execution-log-error" role="alert">
          Erro ao obter plano de execução: {error}
        </p>
        {onLoadPlan && (
          <button type="button" className="execution-export-btn" onClick={onLoadPlan}>
            Tentar novamente
          </button>
        )}
      </div>
    );
  }

  if (!plan) {
    return (
      <div className="plan-panel" data-testid="execution-plan">
        <p className="execution-placeholder">
          Nenhum plano de execução carregado. Analise o plano estimado para inspecionar operadores e
          custos.
        </p>
        {onLoadPlan && (
          <button type="button" className="execution-export-btn" onClick={onLoadPlan}>
            Analisar plano
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="plan-panel" data-testid="execution-plan">
      <div className="plan-header">
        <span>
          Custo total estimado: <strong>{plan.totalCost.toFixed(4)}</strong> (
          {plan.operators.length} operador(es))
        </span>
        {onLoadPlan && (
          <button type="button" className="execution-export-btn" onClick={onLoadPlan}>
            Atualizar plano
          </button>
        )}
      </div>

      <ul
        className="plan-list"
        aria-label="Operadores do plano de execução"
        data-testid="execution-plan-list"
      >
        {plan.operators.map((op) => {
          const isExpensive = op.isExpensive || op.costPercent > 30;
          const clampedPercent = Math.min(100, Math.max(0, op.costPercent));

          return (
            <li
              key={`${op.nodeId}-${op.physicalOp}`}
              className={`plan-op ${isExpensive ? 'plan-op-warning' : ''}`}
              data-expensive={isExpensive ? 'true' : 'false'}
              data-testid="plan-operator"
            >
              <div className="plan-op-top">
                <span className="plan-op-title">
                  <strong>#{op.nodeId}</strong> {op.physicalOp}
                </span>
                <div className="plan-op-metrics">
                  {isExpensive && (
                    <span className="plan-op-badge" data-testid="expensive-operator-badge">
                      Custo &gt; 30%
                    </span>
                  )}
                  <span className="plan-op-percent">{op.costPercent.toFixed(1)}%</span>
                </div>
              </div>
              <p className="plan-op-desc">{op.description}</p>
              <div className="plan-cost-bar" aria-hidden="true">
                <div
                  className={`plan-cost-fill ${isExpensive ? 'plan-cost-fill-warning' : ''}`}
                  style={{ width: `${clampedPercent}%` }}
                />
              </div>
              <div className="plan-op-meta">
                <span>Linhas est.: {Math.round(op.estimateRows)}</span>
                <span>Subárvore: {op.subtreeCost.toFixed(4)}</span>
              </div>
            </li>
          );
        })}
      </ul>

      {plan.indexSuggestions.length > 0 && (
        <div className="plan-suggestions" data-testid="index-suggestions">
          <strong>Sugestões de índice</strong>
          <ul>
            {plan.indexSuggestions.map((suggestion, index) => (
              <li key={index}>{suggestion}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

import {
  classifyRisk,
  validateGeneratedSql,
  type RiskAssessment,
  type SchemaContext,
  type SqlValidationIssue,
} from '@sequelei/core';
import { useEffect, useMemo, useRef, useState } from 'react';

export interface SqlBlockProps {
  onApply?: (sql: string) => void;
  onExecute?: (sql: string) => void;
  schema?: SchemaContext;
  sql: string;
}

const EMPTY_SCHEMA: SchemaContext = {
  tables: [],
};

interface SqlBlockInspection {
  errors: SqlValidationIssue[];
  risk: RiskAssessment | null;
  warnings: SqlValidationIssue[];
}

function inspectGeneratedSqlBlock(sqlBlock: string, schema: SchemaContext): SqlBlockInspection {
  let risk: RiskAssessment | null = null;
  try {
    risk = classifyRisk(sqlBlock);
  } catch {
    risk = null;
  }

  const validation = validateGeneratedSql(sqlBlock, schema);
  const errors =
    schema.tables.length > 0
      ? validation.errors
      : validation.errors.filter(
          (issue) => issue.code !== 'UNKNOWN_TABLE' && issue.code !== 'UNKNOWN_COLUMN',
        );

  return {
    errors,
    risk,
    warnings: validation.warnings,
  };
}

function formatRiskBadgeLabel(risk: RiskAssessment): string {
  const levelLabel =
    risk.level === 'high' ? 'Risco alto' : risk.level === 'medium' ? 'Risco médio' : 'Atenção';
  return `${levelLabel} · ${risk.commandKind.toUpperCase()}`;
}

export function SqlBlock({ onApply, onExecute, schema = EMPTY_SCHEMA, sql }: SqlBlockProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const inspection = useMemo(() => inspectGeneratedSqlBlock(sql, schema), [schema, sql]);
  const hasRisk = Boolean(
    inspection.risk && (inspection.risk.commandKind !== 'read' || inspection.risk.level !== 'none'),
  );
  const riskSeverityClass =
    inspection.risk?.level === 'high'
      ? 'chat-sql-block-risk-high'
      : inspection.risk?.level === 'medium' || inspection.errors.length > 0
        ? 'chat-sql-block-risk-medium'
        : '';

  const handleCopy = () => {
    void navigator.clipboard?.writeText(sql).catch(() => undefined);
    setCopied(true);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1200);
  };

  return (
    <div
      className={`chat-sql-block ${riskSeverityClass}`.trim()}
      data-risk-level={inspection.risk?.level ?? 'unknown'}
      data-testid="chat-sql-block"
    >
      <div className="chat-sql-block-header">
        <div className="chat-sql-block-title">
          <span>SQL</span>
          {hasRisk && inspection.risk && (
            <span
              className={`chat-sql-risk-badge chat-sql-risk-${inspection.risk.level}`}
              data-testid="chat-sql-risk-badge"
            >
              {formatRiskBadgeLabel(inspection.risk)}
            </span>
          )}
        </div>
        <div className="chat-sql-block-actions">
          <button type="button" onClick={handleCopy}>
            {copied ? 'Copiado' : 'Copiar'}
          </button>
          <button type="button" onClick={() => onApply?.(sql)}>
            Aplicar
          </button>
          <button type="button" className="chat-sql-execute-btn" onClick={() => onExecute?.(sql)}>
            Executar
          </button>
        </div>
      </div>

      {(inspection.errors.length > 0 ||
        inspection.warnings.length > 0 ||
        (inspection.risk && inspection.risk.commandKind !== 'read')) && (
        <ul className="chat-sql-validation-list" data-testid="chat-sql-validation-warnings">
          {inspection.risk && inspection.risk.commandKind !== 'read' && (
            <li className="chat-sql-validation-risk">{inspection.risk.reason}</li>
          )}
          {inspection.errors.map((issue, idx) => (
            <li key={`err-${idx}`} className="chat-sql-validation-error">
              {issue.message}
            </li>
          ))}
          {inspection.warnings.map((issue, idx) => (
            <li key={`warn-${idx}`} className="chat-sql-validation-warning">
              {issue.message}
            </li>
          ))}
        </ul>
      )}

      <pre>
        <code>{sql}</code>
      </pre>
    </div>
  );
}

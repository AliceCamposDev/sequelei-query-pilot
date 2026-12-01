import { useEffect, useRef, useState } from 'react';

import type { RiskAssessment } from '@sequelei/core';

export type ConfirmSeverity = 'high' | 'low' | 'medium';

export interface ConfirmDialogProps {
  assessment: RiskAssessment;
  isOpen: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  requiredTextOverride?: string;
  sql: string;
}

const SEVERITY_META: Record<ConfirmSeverity, { badge: string; eyebrow: string; title: string }> = {
  high: {
    badge: 'Gravidade alta',
    eyebrow: 'AÇÃO DESTRUTIVA',
    title: 'Confirmação de alto risco',
  },
  low: {
    badge: 'Gravidade leve',
    eyebrow: 'AVISO DE EXECUÇÃO',
    title: 'Confirmar execução',
  },
  medium: {
    badge: 'Gravidade média',
    eyebrow: 'ALTERAÇÃO DE DADOS',
    title: 'Confirmar operação de escrita',
  },
};

export function resolveRequiredConfirmationText(
  assessment: RiskAssessment,
  override?: string,
): string | null {
  if (override && override.trim().length > 0) {
    return override.trim();
  }
  if (assessment.confirmationMode === 'keyword') {
    return 'CONFIRMAR';
  }
  if (assessment.confirmationMode === 'object_name') {
    return assessment.targetObject?.trim() || 'CONFIRMAR';
  }
  return null;
}

export function ConfirmDialog({
  assessment,
  isOpen,
  onCancel,
  onConfirm,
  requiredTextOverride,
  sql,
}: ConfirmDialogProps) {
  const [typedValue, setTypedValue] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const severity: ConfirmSeverity = requiredTextOverride
    ? 'high'
    : assessment.level === 'none'
      ? 'low'
      : assessment.level;
  const meta = SEVERITY_META[severity];
  const requiredText = resolveRequiredConfirmationText(assessment, requiredTextOverride);
  const requiresTypedInput = requiredText !== null;

  const isConfirmationValid = !requiresTypedInput
    ? true
    : assessment.confirmationMode === 'object_name' && !requiredTextOverride
      ? typedValue.trim().toLowerCase() === requiredText.toLowerCase()
      : typedValue.trim() === requiredText;

  useEffect(() => {
    if (!isOpen) return;
    setTypedValue('');
    if (requiresTypedInput) {
      inputRef.current?.focus();
    } else {
      cancelButtonRef.current?.focus();
    }
  }, [isOpen, requiresTypedInput, sql]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!isConfirmationValid) return;
    onConfirm();
  };

  const promptLabel =
    assessment.confirmationMode === 'object_name' && !requiredTextOverride
      ? `Digite o nome do objeto (${requiredText}) para confirmar`
      : `Digite ${requiredText} para confirmar`;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <div
        className={`modal-dialog confirm-dialog confirm-dialog-${severity}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-reason"
        data-severity={severity}
        data-testid="confirm-dialog"
      >
        <div className="modal-header">
          <div>
            <span className="panel-eyebrow">{meta.eyebrow}</span>
            <h2 id="confirm-dialog-title">{meta.title}</h2>
          </div>
          <span
            className={`confirm-severity-badge confirm-severity-${severity}`}
            data-testid="confirm-severity-badge"
          >
            {meta.badge}
          </span>
        </div>

        <p id="confirm-dialog-reason" className="confirm-reason">
          {assessment.reason}
        </p>

        <div className="confirm-sql-preview">
          <span>Comando SQL</span>
          <pre data-testid="confirm-sql-preview">{sql.trim()}</pre>
        </div>

        <form className="confirm-form" onSubmit={handleSubmit}>
          {requiresTypedInput && (
            <label className="confirm-input-label">
              {promptLabel}
              <input
                ref={inputRef}
                type="text"
                aria-label="Texto de confirmação"
                autoComplete="off"
                placeholder={requiredText}
                value={typedValue}
                onChange={(event) => setTypedValue(event.target.value)}
                data-testid="confirm-input"
              />
            </label>
          )}

          <div className="confirm-actions">
            <button ref={cancelButtonRef} type="button" onClick={onCancel}>
              Cancelar
            </button>
            <button
              type="submit"
              className={
                severity === 'high'
                  ? 'danger-btn confirm-submit-btn'
                  : 'primary-btn confirm-submit-btn'
              }
              disabled={!isConfirmationValid}
            >
              Confirmar e executar
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

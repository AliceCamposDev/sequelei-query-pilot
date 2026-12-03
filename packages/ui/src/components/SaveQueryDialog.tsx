import { useEffect, useRef, useState } from 'react';

import type { SaveQueryInput } from '../services/savedQueries';

export interface SaveQueryDialogProps {
  defaultDescription?: string | null;
  defaultFolder?: string | null;
  defaultName: string;
  isOpen: boolean;
  onClose: () => void;
  onSave: (payload: SaveQueryInput) => Promise<void>;
  savedQueryId?: string | undefined;
  sql: string;
}

export function SaveQueryDialog({
  defaultDescription,
  defaultFolder,
  defaultName,
  isOpen,
  onClose,
  onSave,
  savedQueryId,
  sql,
}: SaveQueryDialogProps) {
  const [name, setName] = useState(defaultName);
  const [folder, setFolder] = useState(defaultFolder ?? '');
  const [description, setDescription] = useState(defaultDescription ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName(defaultName);
    setFolder(defaultFolder ?? '');
    setDescription(defaultDescription ?? '');
    setError(null);
    setSaving(false);
    nameInputRef.current?.focus();
  }, [defaultDescription, defaultFolder, defaultName, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const persistQuery = async (asCopy: boolean) => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Informe um nome para salvar a query.');
      return;
    }
    if (!sql.trim()) {
      setError('A consulta SQL está vazia.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await onSave({
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(folder.trim() ? { folder: folder.trim() } : {}),
        ...(!asCopy && savedQueryId ? { id: savedQueryId } : {}),
        name: trimmedName,
        sql,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    await persistQuery(false);
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal-dialog save-query-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Salvar query"
        data-testid="save-query-dialog"
      >
        <div className="modal-header">
          <div>
            <span className="panel-eyebrow">BIBLIOTECA SQL</span>
            <h2>Salvar query</h2>
          </div>
          <button type="button" onClick={onClose}>
            Fechar
          </button>
        </div>

        {error && (
          <div className="modal-alert" role="alert">
            {error}
          </div>
        )}

        <form className="connection-form save-query-form" onSubmit={(e) => void handleSubmit(e)}>
          <label>
            Nome da query
            <input
              ref={nameInputRef}
              type="text"
              placeholder="Ex.: Faturamento por cliente"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>

          <label>
            Pasta (opcional)
            <input
              type="text"
              placeholder="Ex.: Financeiro"
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
            />
          </label>

          <label>
            Descrição (opcional)
            <input
              type="text"
              placeholder="Contexto ou uso da consulta"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <div className="save-query-preview">
            <span>Prévia SQL</span>
            <pre>{sql.trim().slice(0, 280) || '(vazio)'}</pre>
          </div>

          <div className="save-query-actions">
            <button type="button" onClick={onClose}>
              Cancelar
            </button>
            {savedQueryId && (
              <button type="button" disabled={saving} onClick={() => void persistQuery(true)}>
                Salvar como cópia
              </button>
            )}
            <button type="submit" className="primary-btn" disabled={saving}>
              {saving ? 'Salvando...' : savedQueryId ? 'Atualizar query' : 'Salvar query'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

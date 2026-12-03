import { useEffect, useMemo, useState } from 'react';

import {
  computeSimpleLineDiff,
  type SavedQueryDto,
  type SavedQueryVersionDto,
} from '../services/savedQueries';

export interface QueryVersionsDialogProps {
  isOpen: boolean;
  loading?: boolean;
  onClose: () => void;
  onRestoreVersion: (query: SavedQueryDto, version: SavedQueryVersionDto) => Promise<void> | void;
  query: SavedQueryDto | null;
  versions: readonly SavedQueryVersionDto[];
}

export function QueryVersionsDialog({
  isOpen,
  loading = false,
  onClose,
  onRestoreVersion,
  query,
  versions,
}: QueryVersionsDialogProps) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedId(versions[0]?.id ?? null);
    setError(null);
  }, [isOpen, versions]);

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

  const selectedVersion = useMemo(
    () => versions.find((v) => v.id === selectedId) ?? versions[0] ?? null,
    [selectedId, versions],
  );

  const diffLines = useMemo(() => {
    if (!query || !selectedVersion) return [];
    return computeSimpleLineDiff(selectedVersion.sql, query.sql);
  }, [query, selectedVersion]);

  if (!isOpen || !query) return null;

  const handleRestore = async () => {
    if (!selectedVersion || restoring) return;
    setRestoring(true);
    setError(null);
    try {
      await onRestoreVersion(query, selectedVersion);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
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
        className="modal-dialog query-versions-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="query-versions-title"
        data-testid="query-versions-dialog"
      >
        <div className="modal-header">
          <div>
            <span className="panel-eyebrow">VERSIONAMENTO LEVE (ATÉ 10 VERSÕES)</span>
            <h2 id="query-versions-title">{query.name}</h2>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            aria-label="Fechar histórico de versões"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {error && (
          <div role="alert" className="modal-alert">
            {error}
          </div>
        )}

        <div className="query-versions-body">
          <aside className="query-versions-sidebar" aria-label="Versões salvas">
            {loading ? (
              <p className="saved-queries-empty">Carregando versões...</p>
            ) : versions.length === 0 ? (
              <p className="saved-queries-empty">Nenhuma versão registrada ainda.</p>
            ) : (
              <ul className="query-versions-list" data-testid="query-versions-list">
                {versions.map((version) => {
                  const isSelected = selectedVersion?.id === version.id;
                  return (
                    <li key={version.id}>
                      <button
                        type="button"
                        className={`query-version-btn ${isSelected ? 'query-version-btn-active' : ''}`}
                        aria-pressed={isSelected}
                        onClick={() => setSelectedId(version.id)}
                      >
                        <strong>v{version.versionNumber}</strong>
                        <span>{version.createdAt.slice(0, 19).replace('T', ' ')}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          <section className="query-versions-diff-pane" aria-label="Diff entre versão e SQL atual">
            <div className="query-versions-diff-header">
              <span>
                {selectedVersion
                  ? `Comparando v${selectedVersion.versionNumber} → versão atual`
                  : 'Selecione uma versão'}
              </span>
              {selectedVersion && (
                <button type="button" disabled={restoring} onClick={() => void handleRestore()}>
                  {restoring ? 'Restaurando...' : `Restaurar v${selectedVersion.versionNumber}`}
                </button>
              )}
            </div>

            {selectedVersion ? (
              <div className="query-diff-view" data-testid="query-diff-view">
                {diffLines.map((line, index) => (
                  <div
                    key={`${line.type}-${index}`}
                    className={`query-diff-line query-diff-line-${line.type}`}
                  >
                    <span className="query-diff-sign" aria-hidden="true">
                      {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                    </span>
                    <code>{line.text}</code>
                  </div>
                ))}
              </div>
            ) : (
              <p className="saved-queries-empty">Selecione uma versão à esquerda para comparar.</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

import type { SavedQueryDto } from '../services/savedQueries';

export interface SavedQueriesListProps {
  items: readonly SavedQueryDto[];
  onDeleteQuery: (id: string) => void;
  onOpenQuery: (query: SavedQueryDto) => void;
  onRequestSave: () => void;
}

export function SavedQueriesList({
  items,
  onDeleteQuery,
  onOpenQuery,
  onRequestSave,
}: SavedQueriesListProps) {
  return (
    <section
      className="saved-queries-section"
      aria-label="Queries salvas"
      data-testid="saved-queries-section"
    >
      <div className="saved-queries-header">
        <span>QUERIES SALVAS ({items.length})</span>
        <button
          type="button"
          className="saved-queries-add-btn"
          title="Salvar query atual (Ctrl+S)"
          onClick={onRequestSave}
        >
          Salvar
        </button>
      </div>

      {items.length === 0 ? (
        <p className="saved-queries-empty">Pressione Ctrl+S para salvar a consulta atual.</p>
      ) : (
        <ul className="saved-queries-list" data-testid="saved-queries-list">
          {items.map((query) => (
            <li key={query.id} className="saved-query-row" data-testid="saved-query-item">
              <button
                type="button"
                className="saved-query-open-btn"
                onClick={() => onOpenQuery(query)}
                title={query.description ?? query.sql}
              >
                <span className="saved-query-name">{query.name}</span>
                <span className="saved-query-meta">
                  {query.folder ? `${query.folder} · ` : ''}v{query.versionCount}
                </span>
              </button>
              <button
                type="button"
                className="saved-query-delete-btn"
                aria-label={`Excluir query ${query.name}`}
                onClick={() => onDeleteQuery(query.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

import { useMemo, useState } from 'react';

import { filterSavedQueries, type SavedQueryDto } from '../services/savedQueries';

export interface SavedQueriesListProps {
  items: readonly SavedQueryDto[];
  onDeleteQuery: (id: string) => void;
  onDuplicateQuery?: (query: SavedQueryDto) => void;
  onMoveQuery?: (query: SavedQueryDto, newFolder: string | null) => void;
  onOpenQuery: (query: SavedQueryDto) => void;
  onOpenVersions?: (query: SavedQueryDto) => void;
  onRenameQuery?: (query: SavedQueryDto, newName: string) => void;
  onRequestSave: () => void;
}

const DEFAULT_FOLDER_LABEL = 'Minhas Queries';

export function SavedQueriesList({
  items,
  onDeleteQuery,
  onDuplicateQuery,
  onMoveQuery,
  onOpenQuery,
  onOpenVersions,
  onRenameQuery,
  onRequestSave,
}: SavedQueriesListProps) {
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingMode, setEditingMode] = useState<'move' | 'rename' | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filteredItems = useMemo(() => filterSavedQueries(items, search), [items, search]);

  const existingFolders = useMemo(() => {
    const folders = new Set<string>();
    for (const item of items) {
      if (item.folder?.trim()) {
        folders.add(item.folder.trim());
      }
    }
    return [...folders].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [items]);

  const groupedByFolder = useMemo(() => {
    const map = new Map<string, SavedQueryDto[]>();
    for (const query of filteredItems) {
      const key = query.folder?.trim() || DEFAULT_FOLDER_LABEL;
      const bucket = map.get(key) ?? [];
      bucket.push(query);
      map.set(key, bucket);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b, 'pt-BR'));
  }, [filteredItems]);

  const startRename = (query: SavedQueryDto) => {
    setConfirmDeleteId(null);
    setEditingId(query.id);
    setEditingMode('rename');
    setEditingValue(query.name);
  };

  const startMove = (query: SavedQueryDto) => {
    setConfirmDeleteId(null);
    setEditingId(query.id);
    setEditingMode('move');
    setEditingValue(query.folder ?? '');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditingMode(null);
    setEditingValue('');
  };

  const commitEdit = (query: SavedQueryDto) => {
    if (editingMode === 'rename') {
      const nextName = editingValue.trim();
      if (nextName && nextName !== query.name) {
        onRenameQuery?.(query, nextName);
      }
    } else if (editingMode === 'move') {
      const nextFolder = editingValue.trim() || null;
      if (nextFolder !== (query.folder ?? null)) {
        onMoveQuery?.(query, nextFolder);
      }
    }
    cancelEdit();
  };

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

      {items.length > 0 && (
        <div className="saved-queries-search">
          <input
            type="search"
            aria-label="Buscar queries salvas"
            data-testid="saved-queries-search"
            placeholder="Buscar por nome ou SQL..."
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      )}

      {items.length === 0 ? (
        <p className="saved-queries-empty">Pressione Ctrl+S para salvar a consulta atual.</p>
      ) : filteredItems.length === 0 ? (
        <p className="saved-queries-empty" data-testid="saved-queries-no-results">
          Nenhuma query encontrada para &ldquo;{search}&rdquo;.
        </p>
      ) : (
        <div className="saved-queries-groups" data-testid="saved-queries-list">
          <datalist id="saved-query-folders-list">
            {existingFolders.map((folder) => (
              <option key={folder} value={folder} />
            ))}
          </datalist>

          {groupedByFolder.map(([folderName, folderQueries]) => (
            <div key={folderName} className="saved-queries-folder" data-testid="saved-query-folder">
              <div className="saved-queries-folder-label">
                <span>📁 {folderName}</span>
                <span>{folderQueries.length}</span>
              </div>

              <ul className="saved-queries-list">
                {folderQueries.map((query) => {
                  const isEditing = editingId === query.id;
                  const isConfirmingDelete = confirmDeleteId === query.id;

                  return (
                    <li key={query.id} className="saved-query-item" data-testid="saved-query-item">
                      <div className="saved-query-row">
                        <button
                          type="button"
                          className="saved-query-open-btn"
                          onClick={() => onOpenQuery(query)}
                          title={query.description ?? query.sql}
                        >
                          <span className="saved-query-name">{query.name}</span>
                          <span className="saved-query-meta">v{query.versionCount}</span>
                        </button>

                        <div className="saved-query-actions">
                          {onRenameQuery && (
                            <button
                              type="button"
                              className="saved-query-action-btn"
                              aria-label={`Renomear query ${query.name}`}
                              title="Renomear"
                              onClick={() => startRename(query)}
                            >
                              ✎
                            </button>
                          )}
                          {onDuplicateQuery && (
                            <button
                              type="button"
                              className="saved-query-action-btn"
                              aria-label={`Duplicar query ${query.name}`}
                              title="Duplicar"
                              onClick={() => onDuplicateQuery(query)}
                            >
                              ⧉
                            </button>
                          )}
                          {onMoveQuery && (
                            <button
                              type="button"
                              className="saved-query-action-btn"
                              aria-label={`Mover query ${query.name}`}
                              title="Mover pasta"
                              onClick={() => startMove(query)}
                            >
                              ↗
                            </button>
                          )}
                          {onOpenVersions && (
                            <button
                              type="button"
                              className="saved-query-action-btn"
                              aria-label={`Versões da query ${query.name}`}
                              title="Histórico de versões e diff"
                              onClick={() => onOpenVersions(query)}
                            >
                              ◷
                            </button>
                          )}
                          <button
                            type="button"
                            className="saved-query-delete-btn"
                            aria-label={`Excluir query ${query.name}`}
                            title="Excluir"
                            onClick={() => {
                              cancelEdit();
                              setConfirmDeleteId(query.id);
                            }}
                          >
                            ×
                          </button>
                        </div>
                      </div>

                      {isEditing && (
                        <form
                          className="saved-query-inline-form"
                          data-testid="saved-query-inline-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            commitEdit(query);
                          }}
                        >
                          <input
                            type="text"
                            aria-label={
                              editingMode === 'rename'
                                ? `Novo nome para ${query.name}`
                                : `Nova pasta para ${query.name}`
                            }
                            list={editingMode === 'move' ? 'saved-query-folders-list' : undefined}
                            placeholder={
                              editingMode === 'rename'
                                ? 'Novo nome da query'
                                : 'Nome da pasta (vazio = Minhas Queries)'
                            }
                            value={editingValue}
                            onChange={(event) => setEditingValue(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Escape') {
                                event.preventDefault();
                                cancelEdit();
                              }
                            }}
                          />
                          <button type="submit">Salvar</button>
                          <button type="button" onClick={cancelEdit}>
                            Cancelar
                          </button>
                        </form>
                      )}

                      {isConfirmingDelete && (
                        <div
                          className="saved-query-delete-confirm"
                          data-testid="saved-query-delete-confirm"
                          role="alertdialog"
                          aria-label={`Confirmar exclusão de ${query.name}`}
                        >
                          <span>Excluir &ldquo;{query.name}&rdquo;?</span>
                          <div className="saved-query-delete-confirm-actions">
                            <button type="button" onClick={() => setConfirmDeleteId(null)}>
                              Cancelar
                            </button>
                            <button
                              type="button"
                              className="saved-query-delete-confirm-danger"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDeleteQuery(query.id);
                              }}
                            >
                              Confirmar exclusão
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

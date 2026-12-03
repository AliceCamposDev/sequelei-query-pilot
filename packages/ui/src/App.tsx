import { formatSQL, type SchemaContext, type SchemaTable } from '@sequelei/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import { ChatPanel } from './components/ChatPanel';
import { ConnectionManagerDialog } from './components/ConnectionManagerDialog';
import { QueryVersionsDialog } from './components/QueryVersionsDialog';
import { SaveQueryDialog } from './components/SaveQueryDialog';
import { Settings } from './components/Settings';
import { ExecutionOutput } from './editor/ExecutionOutput';
import { RunButton, type ExternalRunRequest } from './editor/RunButton';
import { SqlEditor } from './editor/SqlEditor';
import { TabBar } from './editor/TabBar';
import { ObjectTree } from './explorer/ObjectTree';
import { SavedQueriesList } from './explorer/SavedQueriesList';
import { useConnections } from './hooks/useConnections';
import {
  createExplorerDatabase,
  loadExplorerDatabases,
  refreshMetadataCache,
} from './services/metadata';
import {
  deleteSavedQueryCommand,
  duplicateSavedQueryCommand,
  listSavedQueriesCommand,
  listSavedQueryVersionsCommand,
  moveSavedQueryFolderCommand,
  renameSavedQueryCommand,
  restoreSavedQueryVersionCommand,
  saveQueryCommand,
} from './services/savedQueries';
import { resetExplorer, setExplorerError, setNodes } from './store/explorerSlice';
import { hydratePreferences, setTheme } from './store/preferencesSlice';
import { loadPreferences } from './store/preferencesSync';
import {
  removeSavedQuery,
  setQueryVersions,
  setSavedQueries,
  upsertSavedQuery,
} from './store/savedQueriesSlice';
import {
  closeTab,
  hydrateTabs,
  markTabSaved,
  newTab,
  setActiveTab,
  updateTabCursor,
  updateTabScroll,
  updateTabSql,
} from './store/tabsSlice';
import { loadAppState } from './store/tabsSync';
import { usePreference } from './store/usePreference';

import type { ConnectionSummary } from './services/connections';
import type { SavedQueryDto, SavedQueryVersionDto, SaveQueryInput } from './services/savedQueries';
import type { ExplorerNode } from './store/explorerSlice';
import type { AppDispatch, RootState } from './store/store';

function extractSchemaFromExplorerNodes(nodes: readonly ExplorerNode[]): SchemaContext {
  const tables: SchemaTable[] = [];
  let databaseName: string | undefined;

  const visit = (items: readonly ExplorerNode[]) => {
    for (const node of items) {
      if (node.kind === 'database' && !databaseName && node.database) {
        databaseName = node.database;
      }
      if ((node.kind === 'table' || node.kind === 'view') && node.schema) {
        const columns = (node.children ?? [])
          .filter((child) => child.kind === 'column')
          .map((child) => ({
            ...(child.isPrimaryKey ? { isPrimaryKey: true } : {}),
            name: child.label,
            type: child.dataType ?? 'unknown',
          }));
        tables.push({
          columns,
          name: node.label,
          schema: node.schema,
        });
      }
      if (node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };

  visit(nodes);
  return {
    ...(databaseName ? { database: databaseName } : {}),
    tables,
  };
}

function findSelectedTableInExplorer(
  nodes: readonly ExplorerNode[],
  selectedId: string | null,
): string | undefined {
  if (!selectedId) return undefined;

  const search = (items: readonly ExplorerNode[], currentTable?: string): string | undefined => {
    for (const node of items) {
      const nodeTable =
        node.kind === 'table' || node.kind === 'view'
          ? node.schema
            ? `${node.schema}.${node.label}`
            : node.label
          : currentTable;

      if (node.id === selectedId) {
        if (node.kind === 'table' || node.kind === 'view') {
          return nodeTable;
        }
        if (node.kind === 'column') {
          return currentTable;
        }
        return undefined;
      }

      if (node.children && node.children.length > 0) {
        const found = search(node.children, nodeTable);
        if (found) return found;
      }
    }
    return undefined;
  };

  return search(nodes);
}

type TauriInvoke = <T>(command: string, payload?: unknown) => Promise<T>;
const USER_PREFERENCE_KEY = 'user_preference';

type PanelPreferences = {
  chatWidth?: number;
  explorerWidth?: number;
  resultsHeight?: number;
};

function readPanelPreference(name: keyof Required<PanelPreferences>, fallback: number) {
  try {
    const preferences = JSON.parse(
      localStorage.getItem(USER_PREFERENCE_KEY) ?? '{}',
    ) as PanelPreferences;
    const storedValue = preferences[name];

    return typeof storedValue === 'number' ? storedValue : fallback;
  } catch {
    return fallback;
  }
}

declare global {
  interface Window {
    __TAURI__?: {
      core?: {
        invoke?: TauriInvoke;
      };
    };
  }
}

export function App() {
  const [status, setStatus] = useState('Conectando ao shell Tauri...');
  const [selectedSql, setSelectedSql] = useState('');
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [versionsQuery, setVersionsQuery] = useState<SavedQueryDto | null>(null);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(null);
  const [chatMessage, setChatMessage] = useState('');
  const [externalRunRequest, setExternalRunRequest] = useState<ExternalRunRequest | null>(null);
  const externalRunSeqRef = useRef(0);
  const dispatch = useDispatch<AppDispatch>();
  const theme = usePreference('theme');
  const defaultTop = usePreference('defaultTop');
  const lowercaseKeywords = usePreference('lowercaseKeywords');
  const execution = useSelector((state: RootState) => state.execution);
  const explorerNodes = useSelector((state: RootState) => state.explorer.nodes);
  const selectedExplorerId = useSelector((state: RootState) => state.explorer.selectedId);
  const savedQueries = useSelector((state: RootState) => state.savedQueries.items);
  const versionsByQueryId = useSelector((state: RootState) => state.savedQueries.versionsByQueryId);
  const chatSchema = useMemo(() => extractSchemaFromExplorerNodes(explorerNodes), [explorerNodes]);
  const selectedExplorerTable = useMemo(
    () => findSelectedTableInExplorer(explorerNodes, selectedExplorerId),
    [explorerNodes, selectedExplorerId],
  );
  const { activeTabId, tabs } = useSelector((state: RootState) => state.tabs);
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]!;
  const {
    connections,
    create: createConnection,
    error: connectionsError,
    loading: connectionsLoading,
    remove: deleteConnection,
    test: testConnection,
  } = useConnections();

  const activeConnection =
    connections.find((connection) => connection.id === activeConnectionId) ?? null;

  const [leftWidth, setLeftWidth] = useState(() =>
    readPanelPreference('explorerWidth', Number(localStorage.getItem('explorerWidth')) || 248),
  );
  const [rightWidth, setRightWidth] = useState(() =>
    readPanelPreference('chatWidth', Number(localStorage.getItem('chatWidth')) || 320),
  );
  const [resultsHeight, setResultsHeight] = useState(() =>
    readPanelPreference('resultsHeight', Number(localStorage.getItem('resultsHeight')) || 220),
  );
  const dragState = useRef<
    | { side: 'left' | 'right'; startX: number; startWidth: number }
    | { side: 'bottom'; startY: number; startHeight: number }
    | null
  >(null);

  useEffect(() => {
    if (!activeConnectionId && connections.length > 0) {
      setActiveConnectionId(connections[0]!.id);
    } else if (
      activeConnectionId &&
      !connections.some((connection) => connection.id === activeConnectionId)
    ) {
      setActiveConnectionId(connections[0]?.id ?? null);
    }
  }, [activeConnectionId, connections]);

  const loadRealDatabases = useCallback(
    async (connectionId: string, invalidate = false) => {
      dispatch(setExplorerError(null));
      try {
        if (invalidate) {
          await refreshMetadataCache(connectionId);
        }
        const databaseNodes = await loadExplorerDatabases(connectionId);
        dispatch(setNodes(databaseNodes));
      } catch (err) {
        dispatch(setExplorerError(err instanceof Error ? err.message : String(err)));
      }
    },
    [dispatch],
  );

  useEffect(() => {
    if (!activeConnection) {
      return;
    }
    void loadRealDatabases(activeConnection.id);
  }, [activeConnection, loadRealDatabases]);

  useEffect(() => {
    setSelectedSql('');
  }, [activeTabId]);

  useEffect(() => {
    let active = true;
    void loadAppState().then((restored) => {
      if (active && restored.tabs.length > 0) {
        dispatch(hydrateTabs(restored));
      }
    });
    return () => {
      active = false;
    };
  }, [dispatch]);

  useEffect(() => {
    let active = true;
    void listSavedQueriesCommand()
      .then((items) => {
        if (active) {
          dispatch(setSavedQueries(items));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [dispatch]);

  useEffect(() => {
    let active = true;
    void loadPreferences()
      .then((prefs) => {
        if (active && Object.keys(prefs).length > 0) {
          dispatch(hydratePreferences(prefs));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [dispatch]);

  const handleFormatActiveSql = useCallback(() => {
    if (!activeTab.sql.trim()) return;
    const formatted = formatSQL(activeTab.sql, { lowercaseKeywords });
    dispatch(updateTabSql({ id: activeTab.id, sql: formatted }));
  }, [activeTab.id, activeTab.sql, dispatch, lowercaseKeywords]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        setSaveDialogOpen(true);
      } else if ((event.ctrlKey || event.metaKey) && event.key === ',') {
        event.preventDefault();
        setSettingsOpen(true);
      } else if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === 'f'
      ) {
        event.preventDefault();
        handleFormatActiveSql();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleFormatActiveSql]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('theme', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(
      USER_PREFERENCE_KEY,
      JSON.stringify({
        chatWidth: rightWidth,
        explorerWidth: leftWidth,
        resultsHeight,
      }),
    );
  }, [leftWidth, resultsHeight, rightWidth]);

  useEffect(() => {
    const invoke = window.__TAURI__?.core?.invoke;

    if (!invoke) {
      setStatus('Frontend pronto. Execute pelo shell Tauri para testar o ping.');
      return;
    }

    void invoke<string>('ping')
      .then((response) => setStatus(`Shell Tauri respondeu: ${response}`))
      .catch(() => setStatus('Não foi possível chamar o comando ping.'));
  }, []);

  useEffect(() => {
    const getMaxResultsHeight = () => Math.max(200, Math.floor(window.innerHeight * 0.65));

    const handlePointerMove = (event: PointerEvent) => {
      if (!dragState.current) return;

      if (dragState.current.side === 'bottom') {
        const deltaY = dragState.current.startY - event.clientY;
        const nextHeight = Math.max(
          110,
          Math.min(getMaxResultsHeight(), dragState.current.startHeight + deltaY),
        );
        setResultsHeight(nextHeight);
        return;
      }

      const { side, startX, startWidth } = dragState.current;
      const delta = event.clientX - startX;
      const nextWidth = Math.max(
        200,
        Math.min(420, startWidth + (side === 'left' ? delta : -delta)),
      );

      if (side === 'left') {
        setLeftWidth(nextWidth);
      } else {
        setRightWidth(nextWidth);
      }
    };
    const handlePointerUp = () => {
      if (!dragState.current) return;

      dragState.current = null;
      document.body.style.cursor = '';
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, []);

  const startResize = (side: 'left' | 'right', event: React.PointerEvent<HTMLButtonElement>) => {
    dragState.current = {
      side,
      startX: event.clientX,
      startWidth: side === 'left' ? leftWidth : rightWidth,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.style.cursor = 'col-resize';
  };

  const startResultsResize = (event: React.PointerEvent<HTMLButtonElement>) => {
    dragState.current = {
      side: 'bottom',
      startHeight: resultsHeight,
      startY: event.clientY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.style.cursor = 'row-resize';
  };

  const adjustWidth = (side: 'left' | 'right', direction: number) => {
    if (side === 'left') setLeftWidth((value) => Math.max(200, Math.min(420, value + direction)));
    if (side === 'right') setRightWidth((value) => Math.max(240, Math.min(460, value + direction)));
  };

  const adjustResultsHeight = (delta: number) => {
    const maxHeight = Math.max(200, Math.floor(window.innerHeight * 0.65));
    setResultsHeight((value) => Math.max(110, Math.min(maxHeight, value + delta)));
  };

  const formatIdentifier = (identifier: string) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)
      ? identifier
      : `[${identifier.replaceAll(']', ']]')}]`;

  const handleSelectTop1000 = (schema: string, table: string) => {
    const qualified = `${formatIdentifier(schema)}.${formatIdentifier(table)}`;
    dispatch(
      newTab({
        sql: `select top ${defaultTop} *\nfrom ${qualified} with (nolock);`,
        title: `${schema}.${table}`,
      }),
    );
  };

  const handleGenerateScript = (title: string, sql: string) => {
    dispatch(newTab({ sql, title }));
  };

  const handleInsertColumn = (columnExpr: string) => {
    const trimmed = activeTab.sql.trimEnd();
    const nextSql = trimmed ? `${trimmed} ${columnExpr}` : columnExpr;
    dispatch(updateTabSql({ id: activeTab.id, sql: nextSql }));
  };

  const handleAskAi = (prompt: string) => {
    setChatMessage(prompt);
  };

  const handleSelectConnection = (connection: ConnectionSummary) => {
    setActiveConnectionId(connection.id);
  };

  const handleDeleteConnection = async (id: string) => {
    await deleteConnection(id);
    if (activeConnectionId === id) {
      setActiveConnectionId(null);
      dispatch(resetExplorer());
    }
  };

  const handleCreateDatabase = async (
    connectionId: string,
    dbName: string,
    confirmed?: boolean,
  ) => {
    await createExplorerDatabase(connectionId, dbName, confirmed);
    await loadRealDatabases(connectionId, true);
  };

  const handleSaveQuery = async (payload: SaveQueryInput) => {
    const saved = await saveQueryCommand(payload);
    dispatch(upsertSavedQuery(saved));
    dispatch(
      markTabSaved({
        id: activeTab.id,
        savedQueryId: saved.id,
        ...(activeTab.savedQueryId === saved.id ? { title: saved.name } : {}),
      }),
    );
  };

  const handleOpenSavedQuery = (query: SavedQueryDto) => {
    dispatch(
      newTab({
        id: `saved-${query.id}-${Date.now()}`,
        savedQueryId: query.id,
        sql: query.sql,
        title: query.name,
      }),
    );
  };

  const handleDeleteSavedQuery = async (id: string) => {
    try {
      await deleteSavedQueryCommand(id);
      dispatch(removeSavedQuery(id));
    } catch (err) {
      dispatch(setExplorerError(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleRenameSavedQuery = async (query: SavedQueryDto, newName: string) => {
    try {
      const updated = await renameSavedQueryCommand(query, newName);
      dispatch(upsertSavedQuery(updated));
    } catch (err) {
      dispatch(setExplorerError(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleDuplicateSavedQuery = async (query: SavedQueryDto) => {
    try {
      const duplicated = await duplicateSavedQueryCommand(query);
      dispatch(upsertSavedQuery(duplicated));
    } catch (err) {
      dispatch(setExplorerError(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleMoveSavedQuery = async (query: SavedQueryDto, newFolder: string | null) => {
    try {
      const moved = await moveSavedQueryFolderCommand(query, newFolder);
      dispatch(upsertSavedQuery(moved));
    } catch (err) {
      dispatch(setExplorerError(err instanceof Error ? err.message : String(err)));
    }
  };

  const handleOpenQueryVersions = async (query: SavedQueryDto) => {
    setVersionsQuery(query);
    setVersionsLoading(true);
    try {
      const versions = await listSavedQueryVersionsCommand(query.id);
      dispatch(setQueryVersions({ id: query.id, versions }));
    } catch (err) {
      dispatch(setExplorerError(err instanceof Error ? err.message : String(err)));
    } finally {
      setVersionsLoading(false);
    }
  };

  const handleRestoreQueryVersion = async (query: SavedQueryDto, version: SavedQueryVersionDto) => {
    const restored = await restoreSavedQueryVersionCommand(query, version);
    dispatch(upsertSavedQuery(restored));
    const linkedTab = tabs.find((tab) => tab.savedQueryId === restored.id);
    if (linkedTab) {
      dispatch(updateTabSql({ id: linkedTab.id, sql: restored.sql }));
      dispatch(markTabSaved({ id: linkedTab.id, savedQueryId: restored.id, title: restored.name }));
      dispatch(setActiveTab(linkedTab.id));
    } else {
      dispatch(
        newTab({
          savedQueryId: restored.id,
          sql: restored.sql,
          title: restored.name,
        }),
      );
    }
    const versions = await listSavedQueryVersionsCommand(restored.id);
    dispatch(setQueryVersions({ id: restored.id, versions }));
    setVersionsQuery(restored);
  };

  const isProduction = activeConnection?.environment === 'production';

  return (
    <div className="app-shell" data-testid="app-shell">
      <header
        className={`topbar ${isProduction ? 'topbar-production' : ''}`}
        aria-label="Barra superior"
        data-environment={activeConnection?.environment ?? 'dev'}
        data-testid="topbar"
      >
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">
            S
          </span>
          <div>
            <strong>Sequelei</strong>
            <span>QueryPilot</span>
          </div>
        </div>
        <button
          type="button"
          className="connection-status"
          aria-label="Gerenciar conexões"
          data-testid="connection-button"
          onClick={() => setConnectionsOpen(true)}
        >
          <span className="status-dot" aria-hidden="true" />
          <span>
            {isProduction && (
              <span data-testid="production-lock" aria-label="Ambiente de produção">
                🔒{' '}
              </span>
            )}
            SQL Server
          </span>
          <span className="connection-name">
            {activeConnection ? activeConnection.name : 'desenvolvimento'}
          </span>
        </button>
        <div className="topbar-actions">
          <button type="button" onClick={() => setConnectionsOpen(true)}>
            Conexões
          </button>
          <button type="button" onClick={() => setSettingsOpen(true)}>
            Configurações
          </button>
          <button
            type="button"
            onClick={() => dispatch(setTheme(theme === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? 'Tema claro' : 'Tema escuro'}
          </button>
          <button type="button" onClick={() => dispatch(newTab())}>
            Nova query
          </button>
        </div>
      </header>

      <div
        className="workspace"
        style={{ gridTemplateColumns: `${leftWidth}px 6px minmax(360px, 1fr) 6px ${rightWidth}px` }}
      >
        <aside
          className="panel explorer-panel"
          aria-label="Explorador de objetos"
          data-testid="explorer-panel"
        >
          <PanelHeading
            eyebrow="OBJETOS"
            title="Explorador"
            action="Atualizar"
            onAction={() => {
              if (activeConnection) {
                void loadRealDatabases(activeConnection.id, true);
              } else {
                setConnectionsOpen(true);
              }
            }}
          />
          <ObjectTree
            {...(activeConnection ? { connectionId: activeConnection.id } : {})}
            defaultTop={defaultTop}
            onAskAi={handleAskAi}
            onGenerateScript={handleGenerateScript}
            onInsertColumn={handleInsertColumn}
            onSelectTop1000={handleSelectTop1000}
          />
          <SavedQueriesList
            items={savedQueries}
            onDeleteQuery={(id) => {
              void handleDeleteSavedQuery(id);
            }}
            onDuplicateQuery={(query) => {
              void handleDuplicateSavedQuery(query);
            }}
            onMoveQuery={(query, folder) => {
              void handleMoveSavedQuery(query, folder);
            }}
            onOpenQuery={handleOpenSavedQuery}
            onOpenVersions={(query) => {
              void handleOpenQueryVersions(query);
            }}
            onRenameQuery={(query, newName) => {
              void handleRenameSavedQuery(query, newName);
            }}
            onRequestSave={() => setSaveDialogOpen(true)}
          />
        </aside>

        <ResizeHandle
          side="left"
          value={leftWidth}
          onPointerDown={startResize}
          onAdjust={adjustWidth}
        />

        <main
          className="panel editor-panel"
          aria-label="Editor SQL"
          data-testid="editor-panel"
          style={{
            gridTemplateRows: `auto 34px minmax(120px, 1fr) 6px ${resultsHeight}px 25px`,
          }}
        >
          <PanelHeading
            eyebrow={activeTab.title.toUpperCase()}
            title={activeTab.title}
            actionNode={
              <div className="editor-header-actions">
                <button
                  type="button"
                  title="Formatar SQL (Ctrl+Shift+F)"
                  onClick={handleFormatActiveSql}
                >
                  Formatar
                </button>
                <RunButton
                  {...(activeConnection ? { connectionId: activeConnection.id } : {})}
                  environment={activeConnection?.environment ?? 'dev'}
                  externalRunRequest={externalRunRequest}
                  onExternalRunHandled={() => setExternalRunRequest(null)}
                  selectedSql={selectedSql}
                  sql={activeTab.sql}
                />
              </div>
            }
          />
          <TabBar
            activeTabId={activeTabId}
            onAddTab={() => dispatch(newTab())}
            onCloseTab={(id) => dispatch(closeTab(id))}
            onSelectTab={(id) => dispatch(setActiveTab(id))}
            tabs={tabs}
          />
          <div className="editor-container">
            <SqlEditor
              {...(activeTab.cursor ? { cursor: activeTab.cursor } : {})}
              onChange={(sql) => dispatch(updateTabSql({ id: activeTab.id, sql }))}
              onCursorChange={(cursor) => dispatch(updateTabCursor({ cursor, id: activeTab.id }))}
              onFormatRequest={handleFormatActiveSql}
              onScrollChange={(scroll) => dispatch(updateTabScroll({ id: activeTab.id, scroll }))}
              onSelectionChange={setSelectedSql}
              {...(activeTab.scroll ? { scroll: activeTab.scroll } : {})}
              tabId={activeTab.id}
              theme={theme}
              value={activeTab.sql}
            />
          </div>
          <HorizontalResizeHandle
            value={resultsHeight}
            onPointerDown={startResultsResize}
            onAdjust={adjustResultsHeight}
          />
          <ExecutionOutput
            {...(activeConnection ? { connectionId: activeConnection.id } : {})}
            sql={selectedSql.trim() || activeTab.sql}
            tabTitle={activeTab.title}
          />
          <div className="editor-footer">
            <span>
              {activeConnection
                ? `${activeConnection.host}:${activeConnection.port}`
                : 'SQL Server 2016+'}
            </span>
            <span>
              Ln {activeTab.cursor?.lineNumber ?? 1}, Col {activeTab.cursor?.column ?? 1}
            </span>
          </div>
        </main>

        <ResizeHandle
          side="right"
          value={rightWidth}
          onPointerDown={startResize}
          onAdjust={adjustWidth}
        />

        <ChatPanel
          activeSql={activeTab.sql}
          draftMessage={chatMessage}
          onApplySql={(sql) => {
            dispatch(updateTabSql({ id: activeTab.id, sql }));
            setSelectedSql('');
          }}
          onClearDraft={() => setChatMessage('')}
          onExecuteSql={(sql) => {
            dispatch(updateTabSql({ id: activeTab.id, sql }));
            setSelectedSql('');
            externalRunSeqRef.current += 1;
            setExternalRunRequest({ id: externalRunSeqRef.current, sql });
          }}
          schema={chatSchema}
          {...(selectedExplorerTable ? { selectedTable: selectedExplorerTable } : {})}
        />
      </div>

      <footer className="statusbar" aria-label="Barra de status">
        <span>
          <span className="status-dot" aria-hidden="true" />{' '}
          {execution.status === 'running'
            ? 'Executando...'
            : execution.status === 'error'
              ? 'Erro na execução'
              : execution.status === 'cancelled'
                ? 'Cancelada'
                : 'Pronto'}
        </span>
        <span>
          {execution.status === 'error' && execution.error
            ? execution.error
            : execution.status === 'success' && execution.durationMs !== null
              ? `Concluída em ${execution.durationMs}ms (${execution.result?.rows.length ?? 0} linha(s))`
              : status}
        </span>
        <span>UTF-8</span>
        <span>SQL</span>
      </footer>

      <ConnectionManagerDialog
        activeConnectionId={activeConnectionId}
        connections={connections}
        error={connectionsError}
        isOpen={connectionsOpen}
        loading={connectionsLoading}
        onClose={() => setConnectionsOpen(false)}
        onCreateConnection={createConnection}
        onCreateDatabase={handleCreateDatabase}
        onDeleteConnection={handleDeleteConnection}
        onSelectConnection={handleSelectConnection}
        onTestConnection={testConnection}
      />

      <SaveQueryDialog
        defaultDescription={
          activeTab.savedQueryId
            ? (savedQueries.find((q) => q.id === activeTab.savedQueryId)?.description ?? null)
            : null
        }
        defaultFolder={
          activeTab.savedQueryId
            ? (savedQueries.find((q) => q.id === activeTab.savedQueryId)?.folder ?? null)
            : null
        }
        defaultName={activeTab.title}
        isOpen={saveDialogOpen}
        onClose={() => setSaveDialogOpen(false)}
        onSave={handleSaveQuery}
        savedQueryId={activeTab.savedQueryId}
        sql={activeTab.sql}
      />

      <QueryVersionsDialog
        isOpen={Boolean(versionsQuery)}
        loading={versionsLoading}
        onClose={() => setVersionsQuery(null)}
        onRestoreVersion={handleRestoreQueryVersion}
        query={versionsQuery}
        versions={versionsQuery ? (versionsByQueryId[versionsQuery.id] ?? []) : []}
      />

      <Settings isOpen={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}

function PanelHeading({
  action,
  actionNode,
  eyebrow,
  onAction,
  title,
}: {
  action?: string;
  actionNode?: React.ReactNode;
  eyebrow: string;
  onAction?: () => void;
  title: string;
}) {
  return (
    <div className="panel-heading">
      <div>
        <span className="panel-eyebrow">{eyebrow}</span>
        <h2>{title}</h2>
      </div>
      {actionNode ?? (
        <button type="button" onClick={onAction}>
          {action}
        </button>
      )}
    </div>
  );
}

function HorizontalResizeHandle({
  onAdjust,
  onPointerDown,
  value,
}: {
  onAdjust: (delta: number) => void;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  value: number;
}) {
  return (
    <button
      className="resize-handle-horizontal"
      type="button"
      aria-label="Redimensionar painel de resultados"
      aria-orientation="horizontal"
      role="separator"
      aria-valuenow={value}
      aria-valuemin={110}
      aria-valuemax={600}
      onPointerDown={onPointerDown}
      onKeyDown={(event) => {
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          onAdjust(24);
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          onAdjust(-24);
        }
      }}
    />
  );
}

function ResizeHandle({
  onAdjust,
  onPointerDown,
  side,
  value,
}: {
  onAdjust: (side: 'left' | 'right', direction: number) => void;
  onPointerDown: (side: 'left' | 'right', event: React.PointerEvent<HTMLButtonElement>) => void;
  side: 'left' | 'right';
  value: number;
}) {
  return (
    <button
      className="resize-handle"
      type="button"
      aria-label={`Redimensionar painel ${side === 'left' ? 'explorador' : 'chat'}`}
      role="separator"
      aria-valuenow={value}
      aria-valuemin={200}
      aria-valuemax={460}
      onPointerDown={(event) => onPointerDown(side, event)}
      onKeyDown={(event) => {
        const multiplier = side === 'left' ? 1 : -1;
        if (event.key === 'ArrowLeft') onAdjust(side, -16 * multiplier);
        if (event.key === 'ArrowRight') onAdjust(side, 16 * multiplier);
      }}
    />
  );
}

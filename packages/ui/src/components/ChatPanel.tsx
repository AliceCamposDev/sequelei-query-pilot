import { buildPrompt, DEFAULT_MAX_USER_MESSAGE_CHARS, type SchemaContext } from '@sequelei/core';
import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import {
  classifyAgentError,
  sendAgentMessageWithReconnect,
  type AgentStreamTransport,
} from '../services/agentChat';
import {
  clearChatHistoryCommand,
  DEFAULT_CHAT_BACKUP_CONFIG,
  loadChatBackupConfigCommand,
  loadChatHistoryCommand,
  runChatBackupCommand,
  saveChatBackupConfigCommand,
  saveChatMessageCommand,
  setChatFeedbackCommand,
  type ChatBackupConfig,
} from '../services/chatHistory';
import {
  appendAgentDelta,
  clearChatError,
  clearChatMessages,
  completeAgentTurn,
  extractSqlBlocks,
  failAgentTurn,
  hydrateChatHistory,
  setAgentReconnecting,
  setAgentTask,
  setMessageFeedback,
  startAgentTurn,
  type AgentTaskMode,
  type ChatFeedbackRating,
  type ChatMessage,
} from '../store/chatSlice';
import {
  setChatBackupInterval,
  setChatBackupMaxSize,
  setChatBackupPath,
} from '../store/preferencesSlice';

import { SqlBlock } from './SqlBlock';

import type { AppDispatch, RootState } from '../store/store';

let chatSeq = 1;

function nextChatId(prefix: string): string {
  const id = `${prefix}-${Date.now()}-${chatSeq}`;
  chatSeq += 1;
  return id;
}

export interface ChatPanelProps {
  activeSql?: string;
  draftMessage?: string;
  maxInputChars?: number;
  onApplySql?: (sql: string) => void;
  onClearDraft?: () => void;
  onExecuteSql?: (sql: string) => void;
  onInsertSql?: (sql: string) => void;
  persistHistory?: boolean;
  retryDelayMs?: number;
  schema?: SchemaContext;
  selectedTable?: string;
  transport?: AgentStreamTransport;
}

const DEFAULT_SCHEMA: SchemaContext = {
  tables: [],
};

const QUICK_SUGGESTIONS = [
  'Faturamento por cidade',
  'Explique esta query',
  'Corrija esta query',
  'Reescreva como CTE',
  'Detecte anti-patterns',
];

export function ChatPanel({
  activeSql,
  draftMessage,
  maxInputChars = DEFAULT_MAX_USER_MESSAGE_CHARS,
  onApplySql,
  onClearDraft,
  onExecuteSql,
  onInsertSql,
  persistHistory = true,
  retryDelayMs,
  schema = DEFAULT_SCHEMA,
  selectedTable,
  transport,
}: ChatPanelProps) {
  const dispatch = useDispatch<AppDispatch>();
  const { error, errorKind, messages, reconnecting, selectedTask, streaming } = useSelector(
    (state: RootState) => state.chat,
  );
  const preferences = useSelector((state: RootState) => state.preferences);
  const [input, setInput] = useState('');
  const [truncationNotice, setTruncationNotice] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupConfig, setBackupConfig] = useState<ChatBackupConfig>(DEFAULT_CHAT_BACKUP_CONFIG);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  const applyHandler = onApplySql ?? onInsertSql;

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
    };
  }, []);

  // Mantém o painel de backup sincronizado com alterações feitas na tela <Settings>
  useEffect(() => {
    if (!preferences) return;
    setBackupConfig((prev) => ({
      ...prev,
      folder: preferences.chatBackupPath,
      intervalMinutes: preferences.chatBackupInterval,
      maxBytes: preferences.chatBackupMaxSize,
    }));
  }, [preferences]);

  useEffect(() => {
    if (!persistHistory) return;
    let active = true;
    void loadChatHistoryCommand()
      .then((restored) => {
        if (active && restored.length > 0) {
          dispatch(hydrateChatHistory(restored));
        }
      })
      .catch(() => undefined);

    void loadChatBackupConfigCommand()
      .then((cfg) => {
        if (active) {
          setBackupConfig(cfg);
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, [dispatch, persistHistory]);

  useEffect(() => {
    if (draftMessage && draftMessage.trim().length > 0) {
      if (draftMessage.length > maxInputChars) {
        setInput(draftMessage.slice(0, maxInputChars));
        setTruncationNotice(
          `Mensagem truncada no limite de ${maxInputChars.toLocaleString('pt-BR')} caracteres.`,
        );
      } else {
        setInput(draftMessage);
        setTruncationNotice(null);
      }
      onClearDraft?.();
    }
  }, [draftMessage, maxInputChars, onClearDraft]);

  const handleInputChange = (rawValue: string) => {
    if (rawValue.length > maxInputChars) {
      setInput(rawValue.slice(0, maxInputChars));
      setTruncationNotice(
        `Mensagem truncada no limite de ${maxInputChars.toLocaleString('pt-BR')} caracteres.`,
      );
      return;
    }
    setInput(rawValue);
    if (truncationNotice && rawValue.length < maxInputChars) {
      setTruncationNotice(null);
    }
  };

  const handleInputPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (!pasted) return;
    const target = event.currentTarget;
    const selectionLen = Math.max(0, (target.selectionEnd ?? 0) - (target.selectionStart ?? 0));
    if (input.length - selectionLen + pasted.length > maxInputChars) {
      setTruncationNotice(
        `Texto colado excedeu ${maxInputChars.toLocaleString('pt-BR')} caracteres e foi truncado.`,
      );
    }
  };

  const persistMessage = async (message: ChatMessage) => {
    if (!persistHistory) return;
    try {
      const report = await saveChatMessageCommand(message);
      if (report) {
        setBackupNotice(
          `Backup automático criado (${report.messageCount} msgs) em ${report.filePath}.`,
        );
      }
    } catch {
      // Falha silenciosa na persistência auxiliar não deve interromper o chat
    }
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || streaming) return;

    const requestId = nextChatId('agent-req');
    const userMessageId = nextChatId('chat-u');
    const assistantMessageId = nextChatId('chat-a');
    const timestamp = new Date().toTimeString().slice(0, 8);

    const history = messages.map((msg) => ({
      content: msg.text,
      role: msg.role,
    }));

    const built = buildPrompt({
      ...(activeSql?.trim() ? { activeSql } : {}),
      history,
      maxUserMessageChars: maxInputChars,
      mode: selectedTask,
      schema,
      ...(selectedTable?.trim() ? { selectedTable: selectedTable.trim() } : {}),
      userMessage: trimmed,
    });

    if (built.userMessageTruncated) {
      setTruncationNotice(
        `Aviso: sua mensagem foi truncada para respeitar o limite de ${maxInputChars.toLocaleString('pt-BR')} caracteres/tokens.`,
      );
    } else if (built.truncated) {
      setTruncationNotice(
        'Aviso: parte do contexto (schema, histórico ou SQL ativo) foi truncada por limite de tokens.',
      );
    } else {
      setTruncationNotice(null);
    }

    dispatch(
      startAgentTurn({
        assistantMessageId,
        requestId,
        userMessageId,
        userText: trimmed,
      }),
    );
    setInput('');
    setConfirmClearOpen(false);

    void persistMessage({
      id: userMessageId,
      role: 'user',
      sqlBlocks: extractSqlBlocks(trimmed),
      text: trimmed,
      timestamp,
    });

    let hadReconnect = false;
    activeAbortRef.current?.abort();
    const abortController = new AbortController();
    activeAbortRef.current = abortController;

    try {
      const result = await sendAgentMessageWithReconnect(
        {
          messages: built.messages,
          requestId,
          systemInstruction: built.systemInstruction,
          task: selectedTask,
        },
        {
          onDelta: (chunk, replaceText) => {
            if (abortController.signal.aborted) return;
            if (chunk.delta) {
              dispatch(
                appendAgentDelta({
                  delta: chunk.delta,
                  ...(chunk.model ? { model: chunk.model } : {}),
                  ...(chunk.provider ? { provider: chunk.provider } : {}),
                  ...(replaceText ? { replaceText: true } : {}),
                  requestId,
                }),
              );
            }
          },
          onReconnect: () => {
            if (abortController.signal.aborted) return;
            hadReconnect = true;
            dispatch(setAgentReconnecting({ reconnecting: true, requestId }));
          },
        },
        {
          ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          signal: abortController.signal,
          ...(transport ? { transport } : {}),
        },
      );

      if (abortController.signal.aborted) {
        return;
      }

      const malformedWarning = result.malformed
        ? 'A resposta recebida do modelo veio malformada. Aplicamos um fallback seguro.'
        : undefined;

      dispatch(
        completeAgentTurn({
          ...(malformedWarning ? { error: malformedWarning } : {}),
          finalText: result.text,
          ...(result.malformed ? { malformed: true } : {}),
          model: result.model,
          provider: result.provider,
          requestId,
        }),
      );

      void persistMessage({
        ...(malformedWarning ? { error: malformedWarning } : {}),
        id: assistantMessageId,
        model: result.model,
        provider: result.provider,
        ...(hadReconnect ? { reconnected: true } : {}),
        role: 'assistant',
        sqlBlocks: extractSqlBlocks(result.text),
        text: result.text,
        timestamp,
      });
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      const classified = classifyAgentError(err);
      dispatch(
        failAgentTurn({
          error: classified.userMessage,
          errorKind: classified.kind,
          requestId,
        }),
      );

      void persistMessage({
        error: classified.userMessage,
        id: assistantMessageId,
        role: 'assistant',
        sqlBlocks: [],
        text: classified.userMessage,
        timestamp,
      });
    } finally {
      if (activeAbortRef.current === abortController) {
        activeAbortRef.current = null;
      }
    }
  };

  const handleFeedback = (
    messageId: string,
    current: ChatFeedbackRating | undefined,
    next: ChatFeedbackRating,
  ) => {
    const resolved: ChatFeedbackRating | null = current === next ? null : next;
    dispatch(setMessageFeedback({ id: messageId, rating: resolved }));
    if (persistHistory) {
      void setChatFeedbackCommand(messageId, resolved).catch(() => undefined);
    }
  };

  const handleConfirmClear = () => {
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    dispatch(clearChatMessages());
    setConfirmClearOpen(false);
    setBackupNotice(null);
    if (persistHistory) {
      void clearChatHistoryCommand().catch(() => undefined);
    }
  };

  const handleSaveBackupConfig = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      const saved = await saveChatBackupConfigCommand(backupConfig);
      setBackupConfig(saved);
      dispatch(setChatBackupInterval(saved.intervalMinutes));
      dispatch(setChatBackupMaxSize(saved.maxBytes));
      dispatch(setChatBackupPath(saved.folder));
      setBackupNotice('Configuração de backup salva.');
    } catch (err) {
      setBackupNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunBackupNow = async () => {
    try {
      const report = await runChatBackupCommand();
      setBackupNotice(`Backup salvo (${report.messageCount} msgs) em ${report.filePath}.`);
    } catch (err) {
      setBackupNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const hasActiveSql = Boolean(activeSql && activeSql.trim().length > 0);

  return (
    <aside className="panel chat-panel" aria-label="Assistente de IA" data-testid="chat-panel">
      <div className="panel-heading">
        <div>
          <span className="panel-eyebrow">ASSISTENTE</span>
          <h2>Pergunte à IA</h2>
        </div>
        <div className="chat-header-actions">
          <button
            type="button"
            aria-expanded={backupOpen}
            aria-label="Configurar backup do chat"
            onClick={() => setBackupOpen((open) => !open)}
          >
            Backup
          </button>
          <button
            type="button"
            disabled={messages.length === 0}
            onClick={() => setConfirmClearOpen(true)}
          >
            Limpar conversa
          </button>
        </div>
      </div>

      {confirmClearOpen && (
        <div
          className="chat-clear-confirm"
          data-testid="chat-clear-confirm"
          role="alertdialog"
          aria-label="Confirmar limpeza da conversa"
        >
          <span>Deseja limpar todo o histórico desta conversa?</span>
          <div className="chat-clear-confirm-actions">
            <button type="button" onClick={() => setConfirmClearOpen(false)}>
              Cancelar
            </button>
            <button
              type="button"
              className="chat-clear-confirm-danger"
              onClick={handleConfirmClear}
            >
              Confirmar limpeza
            </button>
          </div>
        </div>
      )}

      {backupOpen && (
        <form
          className="chat-backup-panel"
          data-testid="chat-backup-panel"
          onSubmit={(event) => void handleSaveBackupConfig(event)}
        >
          <label className="chat-backup-checkbox">
            <input
              type="checkbox"
              checked={backupConfig.enabled}
              onChange={(event) =>
                setBackupConfig((prev) => ({ ...prev, enabled: event.target.checked }))
              }
            />
            <span>Backup automático ativo</span>
          </label>
          <div className="chat-backup-grid">
            <label>
              <span>Intervalo (min)</span>
              <input
                type="number"
                min={1}
                value={backupConfig.intervalMinutes}
                onChange={(event) =>
                  setBackupConfig((prev) => ({
                    ...prev,
                    intervalMinutes: Number(event.target.value) || 1,
                  }))
                }
              />
            </label>
            <label>
              <span>Tamanho máx. (bytes)</span>
              <input
                type="number"
                min={512}
                value={backupConfig.maxBytes}
                onChange={(event) =>
                  setBackupConfig((prev) => ({
                    ...prev,
                    maxBytes: Number(event.target.value) || 512,
                  }))
                }
              />
            </label>
          </div>
          <label className="chat-backup-folder">
            <span>Pasta relativa</span>
            <input
              type="text"
              value={backupConfig.folder}
              onChange={(event) =>
                setBackupConfig((prev) => ({ ...prev, folder: event.target.value }))
              }
            />
          </label>
          <div className="chat-backup-actions">
            <button type="submit">Salvar backup</button>
            <button type="button" onClick={() => void handleRunBackupNow()}>
              Backup agora
            </button>
          </div>
        </form>
      )}

      <div className="chat-mode-bar">
        <label className="chat-mode-label">
          <span>Modo</span>
          <select
            aria-label="Modo do agente de IA"
            data-testid="chat-task-select"
            value={selectedTask}
            onChange={(event) => dispatch(setAgentTask(event.target.value as AgentTaskMode))}
          >
            <option value="sql_generation">SQL rápido (Gemini Flash)</option>
            <option value="plan_optimization">Otimizar plano (Gemini Pro)</option>
          </select>
        </label>

        <div
          className="chat-context-chips"
          aria-label="Contexto enviado para a IA"
          data-testid="chat-context-chips"
        >
          {schema.database && (
            <span className="chat-context-chip" data-testid="chat-context-chip-database">
              Banco: {schema.database}
            </span>
          )}
          {selectedTable?.trim() && (
            <span
              className="chat-context-chip chat-context-chip-accent"
              data-testid="chat-context-chip-selected-table"
            >
              Tabela: {selectedTable.trim()}
            </span>
          )}
          {schema.tables.length > 0 && (
            <span className="chat-context-chip" data-testid="chat-context-chip-schema">
              {schema.tables.length === 1
                ? '1 tabela no schema'
                : `${schema.tables.length} tabelas no schema`}
            </span>
          )}
          {hasActiveSql && (
            <span className="chat-context-chip" data-testid="chat-context-chip-sql">
              SQL ativo
            </span>
          )}
          {messages.length > 0 && (
            <span className="chat-context-chip" data-testid="chat-context-chip-history">
              {messages.length} msg no histórico
            </span>
          )}
          {!schema.database &&
            !selectedTable?.trim() &&
            schema.tables.length === 0 &&
            !hasActiveSql && (
              <span className="chat-context-chip chat-context-chip-muted">Sem contexto ativo</span>
            )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="chat-error-banner"
          data-error-kind={errorKind ?? 'unknown'}
          data-testid="chat-error-banner"
        >
          <span>{error}</span>
          <button
            type="button"
            aria-label="Fechar aviso de erro"
            onClick={() => dispatch(clearChatError())}
          >
            ✕
          </button>
        </div>
      )}

      {backupNotice && (
        <p role="status" className="chat-backup-notice" data-testid="chat-backup-notice">
          {backupNotice}
        </p>
      )}

      <div className="chat-body">
        {messages.length === 0 ? (
          <div className="chat-intro">
            <span className="chat-orb" aria-hidden="true">
              ✦
            </span>
            <p>Descreva o que você quer consultar. O schema ativo será usado como contexto.</p>
          </div>
        ) : (
          <div className="chat-messages" data-testid="chat-messages">
            {messages.map((item) => (
              <article
                key={item.id}
                className={`chat-message chat-message-${item.role}`}
                data-testid={`chat-message-${item.role}`}
              >
                <header className="chat-message-header">
                  <strong>{item.role === 'user' ? 'Você' : 'IA'}</strong>
                  <span className="chat-message-meta">
                    {item.model ? `${item.model} · ` : ''}
                    {item.timestamp}
                  </span>
                </header>

                <p className="chat-message-text">{item.text}</p>

                {item.streaming && (
                  <span className="chat-streaming-status" data-testid="chat-streaming-indicator">
                    {reconnecting ? 'Reconectando stream...' : 'Gerando resposta...'}
                  </span>
                )}

                {item.reconnected && !item.streaming && (
                  <span className="chat-reconnect-badge" data-testid="chat-reconnected-badge">
                    Stream reconectado
                  </span>
                )}

                {item.sqlBlocks.length > 0 && (
                  <div className="chat-sql-blocks">
                    {item.sqlBlocks.map((sqlBlock, blockIdx) => (
                      <SqlBlock
                        key={`${item.id}-sql-${blockIdx}`}
                        {...(applyHandler ? { onApply: applyHandler } : {})}
                        {...(onExecuteSql ? { onExecute: onExecuteSql } : {})}
                        schema={schema}
                        sql={sqlBlock}
                      />
                    ))}
                  </div>
                )}

                {item.role === 'assistant' && !item.streaming && (
                  <footer className="chat-message-feedback" data-testid="chat-feedback-bar">
                    <button
                      type="button"
                      className={`chat-feedback-btn ${item.feedback === 'up' ? 'chat-feedback-active' : ''}`}
                      aria-label="Gostei da resposta"
                      aria-pressed={item.feedback === 'up'}
                      onClick={() => handleFeedback(item.id, item.feedback, 'up')}
                    >
                      👍
                    </button>
                    <button
                      type="button"
                      className={`chat-feedback-btn ${item.feedback === 'down' ? 'chat-feedback-active' : ''}`}
                      aria-label="Não gostei da resposta"
                      aria-pressed={item.feedback === 'down'}
                      onClick={() => handleFeedback(item.id, item.feedback, 'down')}
                    >
                      👎
                    </button>
                  </footer>
                )}
              </article>
            ))}
          </div>
        )}

        <div className="chat-suggestions">
          {QUICK_SUGGESTIONS.map((suggestion) => (
            <button key={suggestion} type="button" onClick={() => handleInputChange(suggestion)}>
              {suggestion}
            </button>
          ))}
        </div>
      </div>

      <div className="chat-composer">
        {truncationNotice && (
          <p
            role="status"
            className="chat-truncation-warning"
            data-testid="chat-truncation-warning"
          >
            {truncationNotice}
          </p>
        )}
        <textarea
          aria-label="Mensagem para a IA"
          maxLength={maxInputChars}
          placeholder="Pergunte sobre seus dados..."
          rows={3}
          value={input}
          onChange={(event) => handleInputChange(event.target.value)}
          onPaste={handleInputPaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void handleSend();
            }
          }}
        />
        <div className="chat-composer-footer">
          <span className="chat-char-counter">
            {input.length}/{maxInputChars}
          </span>
          <button
            type="button"
            aria-label="Enviar mensagem"
            disabled={streaming}
            onClick={() => void handleSend()}
          >
            {streaming ? 'Enviando...' : 'Enviar'}
          </button>
        </div>
      </div>
    </aside>
  );
}

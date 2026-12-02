import {
  buildPrompt,
  classifyRisk,
  DEFAULT_MAX_USER_MESSAGE_CHARS,
  validateGeneratedSql,
  type RiskAssessment,
  type SchemaContext,
  type SqlValidationIssue,
} from '@sequelei/core';
import { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import { sendAgentMessageWithReconnect, type AgentStreamTransport } from '../services/agentChat';
import {
  appendAgentDelta,
  clearChatMessages,
  completeAgentTurn,
  failAgentTurn,
  setAgentReconnecting,
  setAgentTask,
  startAgentTurn,
  type AgentTaskMode,
} from '../store/chatSlice';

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
  onClearDraft?: () => void;
  onInsertSql?: (sql: string) => void;
  retryDelayMs?: number;
  schema?: SchemaContext;
  transport?: AgentStreamTransport;
}

const DEFAULT_SCHEMA: SchemaContext = {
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

export function ChatPanel({
  activeSql,
  draftMessage,
  maxInputChars = DEFAULT_MAX_USER_MESSAGE_CHARS,
  onClearDraft,
  onInsertSql,
  retryDelayMs,
  schema = DEFAULT_SCHEMA,
  transport,
}: ChatPanelProps) {
  const dispatch = useDispatch<AppDispatch>();
  const { messages, reconnecting, selectedTask, streaming } = useSelector(
    (state: RootState) => state.chat,
  );
  const [input, setInput] = useState('');
  const [truncationNotice, setTruncationNotice] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || streaming) return;

    const requestId = nextChatId('agent-req');
    const userMessageId = nextChatId('chat-u');
    const assistantMessageId = nextChatId('chat-a');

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
            dispatch(setAgentReconnecting({ reconnecting: true, requestId }));
          },
        },
        {
          ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
          ...(transport ? { transport } : {}),
        },
      );

      dispatch(
        completeAgentTurn({
          finalText: result.text,
          model: result.model,
          provider: result.provider,
          requestId,
        }),
      );
    } catch (err) {
      dispatch(
        failAgentTurn({
          error: err instanceof Error ? err.message : String(err),
          requestId,
        }),
      );
    }
  };

  const handleCopySql = (sql: string, key: string) => {
    void navigator.clipboard?.writeText(sql).catch(() => undefined);
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1200);
  };

  return (
    <aside className="panel chat-panel" aria-label="Assistente de IA" data-testid="chat-panel">
      <div className="panel-heading">
        <div>
          <span className="panel-eyebrow">ASSISTENTE</span>
          <h2>Pergunte à IA</h2>
        </div>
        <button type="button" onClick={() => dispatch(clearChatMessages())}>
          Limpar
        </button>
      </div>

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
      </div>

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
                    {item.sqlBlocks.map((sqlBlock, blockIdx) => {
                      const blockKey = `${item.id}-sql-${blockIdx}`;
                      const inspection = inspectGeneratedSqlBlock(sqlBlock, schema);
                      const hasRisk = Boolean(
                        inspection.risk &&
                        (inspection.risk.commandKind !== 'read' ||
                          inspection.risk.level !== 'none'),
                      );
                      const riskSeverityClass =
                        inspection.risk?.level === 'high'
                          ? 'chat-sql-block-risk-high'
                          : inspection.risk?.level === 'medium' || inspection.errors.length > 0
                            ? 'chat-sql-block-risk-medium'
                            : '';

                      return (
                        <div
                          key={blockKey}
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
                              <button
                                type="button"
                                onClick={() => handleCopySql(sqlBlock, blockKey)}
                              >
                                {copiedKey === blockKey ? 'Copiado' : 'Copiar'}
                              </button>
                              {onInsertSql && (
                                <button type="button" onClick={() => onInsertSql(sqlBlock)}>
                                  Abrir no editor
                                </button>
                              )}
                            </div>
                          </div>

                          {(inspection.errors.length > 0 ||
                            inspection.warnings.length > 0 ||
                            (inspection.risk && inspection.risk.commandKind !== 'read')) && (
                            <ul
                              className="chat-sql-validation-list"
                              data-testid="chat-sql-validation-warnings"
                            >
                              {inspection.risk && inspection.risk.commandKind !== 'read' && (
                                <li className="chat-sql-validation-risk">
                                  {inspection.risk.reason}
                                </li>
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
                            <code>{sqlBlock}</code>
                          </pre>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}

        <div className="chat-suggestions">
          <button type="button" onClick={() => handleInputChange('Faturamento por cidade')}>
            Faturamento por cidade
          </button>
          <button type="button" onClick={() => handleInputChange('Explique esta query')}>
            Explique esta query
          </button>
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
            if (event.key === 'Enter' && !event.shiftKey) {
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

import type { ExecutionMessage } from '../store/executionSlice';

export interface MessagesListProps {
  durationMs: number | null;
  messages: readonly ExecutionMessage[];
  rowCount?: number;
  rowsAffected?: number | null;
}

export function MessagesList({
  durationMs,
  messages,
  rowCount = 0,
  rowsAffected = null,
}: MessagesListProps) {
  if (messages.length === 0) {
    return (
      <p className="execution-placeholder">
        Clique em <strong>Executar</strong> ou pressione <code>Ctrl+Enter</code> para rodar a
        consulta e acompanhar os logs aqui.
      </p>
    );
  }

  return (
    <div className="execution-messages-container" data-testid="messages-list">
      {(durationMs !== null || rowsAffected !== null) && (
        <div className="execution-messages-summary" data-testid="messages-summary">
          {durationMs !== null && <span>Duração: {durationMs}ms</span>}
          <span>Linhas: {rowCount}</span>
          {rowsAffected !== null && <span>Afetadas: {rowsAffected}</span>}
        </div>
      )}
      <ul className="execution-log-list" aria-label="Log de execução">
        {messages.map((message) => (
          <li
            key={message.id}
            className={`execution-log-item execution-log-${message.level}`}
            data-level={message.level}
          >
            <span className="execution-log-time">[{message.timestamp}]</span>
            <span>{message.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

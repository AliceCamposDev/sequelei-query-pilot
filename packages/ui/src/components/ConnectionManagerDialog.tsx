import { useEffect, useState } from 'react';

import { ConfirmDialog } from './ConfirmDialog';

import type {
  ConnectionEnvironment,
  ConnectionSummary,
  ConnectionTestResult,
  CreateConnectionPayload,
} from '../services/connections';
import type { RiskAssessment } from '@sequelei/core';

const VALID_DB_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
const RESERVED_SYSTEM_DBS = new Set(['master', 'model', 'msdb', 'tempdb']);

export interface ConnectionManagerDialogProps {
  activeConnectionId: string | null;
  connections: ConnectionSummary[];
  error: string | null;
  isOpen: boolean;
  loading: boolean;
  onClose: () => void;
  onCreateConnection: (payload: CreateConnectionPayload) => Promise<ConnectionSummary>;
  onCreateDatabase: (connectionId: string, dbName: string, confirmed?: boolean) => Promise<void>;
  onDeleteConnection: (id: string) => Promise<void>;
  onSelectConnection: (connection: ConnectionSummary) => void;
  onTestConnection: (id: string) => Promise<ConnectionTestResult>;
}

export function ConnectionManagerDialog({
  activeConnectionId,
  connections,
  error,
  isOpen,
  loading,
  onClose,
  onCreateConnection,
  onCreateDatabase,
  onDeleteConnection,
  onSelectConnection,
  onTestConnection,
}: ConnectionManagerDialogProps) {
  const [name, setName] = useState('');
  const [host, setHost] = useState('localhost');
  const [port, setPort] = useState('1433');
  const [database, setDatabase] = useState('master');
  const [authType, setAuthType] = useState<'sql' | 'windows_sspi'>('sql');
  const [username, setUsername] = useState('sa');
  const [password, setPassword] = useState('');
  const [environment, setEnvironment] = useState<ConnectionEnvironment>('dev');
  const [encrypt, setEncrypt] = useState(true);
  const [trustServerCertificate, setTrustServerCertificate] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [testStatuses, setTestStatuses] = useState<Record<string, string>>({});
  const [newDbName, setNewDbName] = useState('');
  const [dbFeedback, setDbFeedback] = useState<{ kind: 'error' | 'success'; text: string } | null>(
    null,
  );
  const [creatingDb, setCreatingDb] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDbCreate, setPendingDbCreate] = useState<{
    connection: ConnectionSummary;
    dbName: string;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setPassword('');
      setPendingDeleteId(null);
      setFormError(null);
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pendingDbCreate) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, pendingDbCreate]);

  if (!isOpen) return null;

  const activeConnection = connections.find((conn) => conn.id === activeConnectionId) ?? null;

  const handleConfirmDelete = async (id: string) => {
    setDeletingId(id);
    setFormError(null);
    try {
      await onDeleteConnection(id);
      setPendingDeleteId(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setSubmitting(true);

    try {
      const trimmedPort = port.trim();
      const parsedPort = trimmedPort === '' ? 1433 : Number(trimmedPort);
      const validPort =
        Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 1433;
      const payload: CreateConnectionPayload = {
        auth:
          authType === 'sql' ? { password, type: 'sql', user: username } : { type: 'windows_sspi' },
        encrypt,
        environment,
        host,
        name,
        port: validPort,
        trustServerCertificate,
        ...(database.trim() ? { database: database.trim() } : {}),
      };

      const created = await onCreateConnection(payload);
      setName('');
      setPassword('');
      onSelectConnection(created);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestStatuses((prev) => ({ ...prev, [id]: 'Testando...' }));
    try {
      const result = await onTestConnection(id);
      setTestStatuses((prev) => ({
        ...prev,
        [id]: result.ok ? `OK (${result.latencyMs}ms)` : result.message,
      }));
    } catch (err) {
      setTestStatuses((prev) => ({
        ...prev,
        [id]: `Falha: ${err instanceof Error ? err.message : String(err)}`,
      }));
    }
  };

  const handleRequestCreateDb = (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeConnection) return;

    const trimmedName = newDbName.trim();
    if (!trimmedName) return;

    if (
      !VALID_DB_NAME_PATTERN.test(trimmedName) ||
      RESERVED_SYSTEM_DBS.has(trimmedName.toLowerCase())
    ) {
      setDbFeedback({
        kind: 'error',
        text: 'Nome de banco inválido. Use apenas letras ASCII, números, "_" ou "-", iniciando por letra ou "_", sem nomes de sistema.',
      });
      return;
    }

    setDbFeedback(null);
    setPendingDbCreate({ connection: activeConnection, dbName: trimmedName });
  };

  const handleConfirmCreateDb = async () => {
    if (!pendingDbCreate) return;
    const { connection, dbName } = pendingDbCreate;
    setPendingDbCreate(null);
    setCreatingDb(true);
    setDbFeedback(null);

    try {
      await onCreateDatabase(connection.id, dbName, true);
      setNewDbName('');
      setDbFeedback({
        kind: 'success',
        text: `Banco "${dbName}" criado e carregado no explorador.`,
      });
    } catch (err) {
      setDbFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCreatingDb(false);
    }
  };

  const pendingCreateAssessment: RiskAssessment | null = pendingDbCreate
    ? {
        commandKind: 'ddl',
        confirmationMode:
          pendingDbCreate.connection.environment === 'production' ? 'keyword' : 'simple',
        level: pendingDbCreate.connection.environment === 'production' ? 'high' : 'medium',
        reason:
          pendingDbCreate.connection.environment === 'production'
            ? `Você está criando um novo banco de dados (${pendingDbCreate.dbName}) em uma conexão de PRODUÇÃO (${pendingDbCreate.connection.name}).`
            : `Confirme a criação do novo banco de dados "${pendingDbCreate.dbName}" em ${pendingDbCreate.connection.name}.`,
        requiresConfirmation: true,
        targetObject: pendingDbCreate.dbName,
      }
    : null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !pendingDbCreate) onClose();
      }}
    >
      <div
        className="modal-dialog connection-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Gerenciar conexões SQL Server"
        data-testid="connection-dialog"
      >
        <div className="modal-header">
          <div>
            <span className="panel-eyebrow">SQL SERVER</span>
            <h2>Conexões e Bancos de Dados</h2>
          </div>
          <button type="button" aria-label="Fechar conexões" onClick={onClose}>
            Fechar
          </button>
        </div>

        {(error || formError) && (
          <div role="alert" className="modal-alert">
            {formError ?? error}
          </div>
        )}

        <div className="connection-dialog-grid">
          <section className="connection-section" aria-label="Conexões salvas">
            <h3>Conexões salvas</h3>
            {loading ? (
              <p className="tree-empty">Carregando conexões...</p>
            ) : connections.length === 0 ? (
              <p className="tree-empty">
                Nenhuma conexão cadastrada. Crie uma conexão ao lado para listar os bancos reais.
              </p>
            ) : (
              <ul className="connection-list">
                {connections.map((conn) => {
                  const isActive = conn.id === activeConnectionId;
                  const testStatus = testStatuses[conn.id];
                  return (
                    <li
                      key={conn.id}
                      className={`connection-card ${isActive ? 'connection-card-active' : ''}`}
                    >
                      <div className="connection-card-header">
                        <strong>
                          {conn.environment === 'production' ? '🔒 ' : ''}
                          {conn.name}
                        </strong>
                        <span className={`env-badge env-badge-${conn.environment}`}>
                          {conn.environment}
                        </span>
                      </div>
                      <div className="connection-card-meta">
                        <span>
                          {conn.host}:{conn.port}
                          {conn.database ? ` / ${conn.database}` : ''}
                        </span>
                        <span>
                          {conn.authType === 'sql'
                            ? `SQL (${conn.username ?? ''})`
                            : 'Windows SSPI'}
                        </span>
                      </div>
                      {testStatus && <p className="connection-test-status">{testStatus}</p>}
                      <div className="connection-card-actions">
                        <button
                          type="button"
                          onClick={() => onSelectConnection(conn)}
                          disabled={isActive}
                        >
                          {isActive ? 'Conectado' : 'Conectar'}
                        </button>
                        <button type="button" onClick={() => void handleTest(conn.id)}>
                          Testar
                        </button>
                        <button
                          type="button"
                          className="danger-btn"
                          onClick={() => setPendingDeleteId(conn.id)}
                        >
                          Excluir
                        </button>
                      </div>
                      {pendingDeleteId === conn.id && (
                        <div
                          className="saved-query-delete-confirm"
                          role="alertdialog"
                          aria-label={`Confirmar exclusão da conexão ${conn.name}`}
                        >
                          <span>
                            {conn.environment === 'production'
                              ? `Excluir conexão de PRODUÇÃO "${conn.name}"?`
                              : `Deseja excluir a conexão "${conn.name}"?`}
                          </span>
                          <div className="saved-query-delete-confirm-actions">
                            <button type="button" onClick={() => setPendingDeleteId(null)}>
                              Cancelar
                            </button>
                            <button
                              type="button"
                              className="saved-query-delete-confirm-danger"
                              disabled={deletingId === conn.id}
                              onClick={() => void handleConfirmDelete(conn.id)}
                            >
                              {deletingId === conn.id ? 'Excluindo...' : 'Confirmar exclusão'}
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="create-db-box">
              <h3>Criar banco de dados</h3>
              {activeConnection ? (
                <form className="create-db-form" onSubmit={handleRequestCreateDb}>
                  <label htmlFor="new-database-name">
                    Servidor ativo: <strong>{activeConnection.name}</strong>
                  </label>
                  <div className="create-db-row">
                    <input
                      id="new-database-name"
                      type="text"
                      placeholder="Nome do novo banco (ex.: SequeleiApp)"
                      value={newDbName}
                      onChange={(event) => setNewDbName(event.target.value)}
                      required
                    />
                    <button type="submit" disabled={creatingDb || !newDbName.trim()}>
                      {creatingDb ? 'Criando...' : 'Criar banco'}
                    </button>
                  </div>
                  {dbFeedback && (
                    <p
                      role={dbFeedback.kind === 'error' ? 'alert' : 'status'}
                      className={
                        dbFeedback.kind === 'error'
                          ? 'connection-feedback-error'
                          : 'connection-feedback-ok'
                      }
                    >
                      {dbFeedback.text}
                    </p>
                  )}
                </form>
              ) : (
                <p className="tree-empty">
                  Selecione ou crie uma conexão para criar novos bancos de dados.
                </p>
              )}
            </div>
          </section>

          <section className="connection-section" aria-label="Nova conexão">
            <h3>Nova conexão</h3>
            <form className="connection-form" onSubmit={(event) => void handleSubmit(event)}>
              <label>
                Nome da conexão
                <input
                  type="text"
                  placeholder="Ex.: SQL Server Local"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </label>

              <div className="connection-form-row">
                <label>
                  Host
                  <input
                    type="text"
                    placeholder="localhost ou sql.empresa.com"
                    value={host}
                    onChange={(event) => setHost(event.target.value)}
                    required
                  />
                </label>
                <label>
                  Porta
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                    required
                  />
                </label>
              </div>

              <div className="connection-form-row">
                <label>
                  Banco inicial (opcional)
                  <input
                    type="text"
                    placeholder="master"
                    value={database}
                    onChange={(event) => setDatabase(event.target.value)}
                  />
                </label>
                <label>
                  Ambiente
                  <select
                    value={environment}
                    onChange={(event) => {
                      const nextEnv = event.target.value as ConnectionEnvironment;
                      setEnvironment(nextEnv);
                      if (nextEnv === 'production') {
                        setEncrypt(true);
                        setTrustServerCertificate(false);
                      }
                    }}
                  >
                    <option value="dev">dev</option>
                    <option value="staging">staging</option>
                    <option value="production">production</option>
                  </select>
                </label>
              </div>

              <label>
                Autenticação
                <select
                  value={authType}
                  onChange={(event) => setAuthType(event.target.value as 'sql' | 'windows_sspi')}
                >
                  <option value="sql">SQL Server (usuário e senha)</option>
                  <option value="windows_sspi">Windows (SSPI)</option>
                </select>
              </label>

              {authType === 'sql' && (
                <div className="connection-form-row">
                  <label>
                    Usuário
                    <input
                      type="text"
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Senha
                    <input
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                    />
                  </label>
                </div>
              )}

              <div className="connection-checkboxes">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={encrypt}
                    onChange={(event) => setEncrypt(event.target.checked)}
                  />
                  Usar TLS (obrigatório para hosts remotos)
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={trustServerCertificate}
                    onChange={(event) => setTrustServerCertificate(event.target.checked)}
                  />
                  Confiar no certificado do servidor (dev/local)
                </label>
              </div>

              <button type="submit" className="primary-btn" disabled={submitting}>
                {submitting ? 'Salvando...' : 'Salvar e conectar'}
              </button>
            </form>
          </section>
        </div>
      </div>

      {pendingDbCreate && pendingCreateAssessment && (
        <ConfirmDialog
          assessment={pendingCreateAssessment}
          isOpen
          onCancel={() => setPendingDbCreate(null)}
          onConfirm={() => void handleConfirmCreateDb()}
          {...(pendingDbCreate.connection.environment === 'production'
            ? { requiredTextOverride: 'CONFIRMAR EM PRODUÇÃO' }
            : {})}
          sql={`create database [${pendingDbCreate.dbName}]`}
        />
      )}
    </div>
  );
}

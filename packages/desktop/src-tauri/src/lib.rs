use std::fs;

use rusqlite::Connection;
use tauri::{AppHandle, Emitter, Manager, State};

mod agent_chat;
mod app_state;
mod audit_log;
mod connections;
mod credential_store;
mod execution_plan;
mod file_export;
mod metadata;
mod query_execution;
mod saved_queries;
mod sql_connection;

pub use agent_chat::{
    parse_http_host_port, send_agent_message_with_transport, validate_bearer_token_header,
    AgentChatError, AgentChatMessage, AgentStreamChunk, AgentTransport, HttpAgentProxyTransport,
    RawSseChunk, SendAgentMessagePayload, SendAgentMessageResponse, DEFAULT_AGENT_MAX_RETRIES,
    DEFAULT_AGENT_PROXY_URL, DEFAULT_AGENT_TIMEOUT_MS,
};
pub use app_state::{
    init_app_state_schema, load_app_state_from_db, load_app_state_from_path,
    save_app_state_to_db, save_app_state_to_path, AppStateError, PersistedAppState,
    PersistedQueryTab, PersistedTabCursor, PersistedTabScroll,
};
pub use audit_log::{
    format_utc_iso8601, init_audit_log_schema, list_execution_logs as query_execution_logs,
    log_execution, redact_sql_secrets, AuditLogEntry, AuditLogError, AuditStatus,
    LogRotationConfig, NewAuditLogEntry, RotatingAuditLogger, DEFAULT_LOG_MAX_BYTES,
    DEFAULT_LOG_RETENTION_DAYS,
};
pub use execution_plan::{
    get_execution_plan_with_executor, parse_showplan_xml, validate_showplan_sql, ExecutionPlan,
    ExecutionPlanError, PlanOperator, EXPENSIVE_OPERATOR_THRESHOLD_PERCENT,
};
pub use file_export::{resolve_export_path, save_file_to_disk, FileExportError};

pub use connections::{
    ConnectionEnvironment, ConnectionManager, ConnectionManagerError, ConnectionSummary,
    ConnectionTestResult, ConnectionTester, CreateAuthPayload, CreateConnectionPayload,
    MockConnectionTester, TiberiusConnectionTester,
};
pub use credential_store::{
    CredentialBackend, CredentialError, CredentialStore, InMemoryCredentialBackend, KeyringBackend,
    SecretString, UnavailableCredentialBackend, DEFAULT_SERVICE_NAME,
};
pub use metadata::{
    escape_sql_literal, quote_identifier, validate_database_name_for_create, ColumnInfo,
    DatabaseInfo, ForeignKeyInfo, MetadataError, MetadataService, ProcedureInfo, TableInfo,
    ViewInfo, DEFAULT_METADATA_CACHE_TTL,
};
pub use query_execution::{
    is_strictly_read_only_sql, stream_result_chunks, validate_sql_execution_policy,
    ExecuteQueryOptions, ExecuteQueryResponse, ExecutionRegistry, ResultChunk,
    DEFAULT_QUERY_TIMEOUT_MS, DEFAULT_RESULT_CHUNK_SIZE,
};
pub use saved_queries::{
    delete_saved_query, init_saved_queries_schema, list_saved_queries, list_saved_query_versions,
    save_query, SaveQueryPayload, SavedQuery, SavedQueryError, SavedQueryVersion,
    MAX_SAVED_QUERY_VERSIONS,
};
pub use sql_connection::{
    connect_sql_server, connect_with_options, create_sql_server_pool, execute_query,
    execute_query_with_limit, query_scalar_int, AuthMethod, ConnectionOptions, MockSqlExecutor,
    QueryResult, SqlConnectionError, SqlExecutor, SqlServerClient, SqlServerPool, SqlValue,
    DEFAULT_MAX_RESULT_ROWS, MAX_ALLOWED_RESULT_ROWS,
};

pub fn ping() -> &'static str {
    "pong"
}

#[tauri::command]
fn save_preference(key: String, value: String, app: AppHandle) -> Result<(), String> {
    let connection = open_app_database(&app)?;
    connection
        .execute(
            "INSERT INTO user_preference (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (&key, &value),
        )
        .map_err(|error| error.to_string())?;

    Ok(())
}

#[tauri::command]
fn load_preferences(app: AppHandle) -> Result<std::collections::HashMap<String, String>, String> {
    let connection = open_app_database(&app)?;
    let mut statement = connection
        .prepare("SELECT key, value FROM user_preference")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|error| error.to_string())?;
    let mut preferences = std::collections::HashMap::new();

    for row in rows {
        let (key, value) = row.map_err(|error| error.to_string())?;
        preferences.insert(key, value);
    }

    Ok(preferences)
}

#[tauri::command]
fn list_connections(app: AppHandle) -> Result<Vec<ConnectionSummary>, String> {
    let db = open_app_database(&app)?;
    ConnectionManager::system()
        .list_connections(&db)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn create_connection(
    payload: CreateConnectionPayload,
    app: AppHandle,
) -> Result<ConnectionSummary, String> {
    let db = open_app_database(&app)?;
    ConnectionManager::system()
        .create_connection(&db, payload)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn test_connection(id: String, app: AppHandle) -> Result<ConnectionTestResult, String> {
    let options = resolve_options_for_app(&app, &id)?;

    TiberiusConnectionTester
        .test(&options)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn delete_connection(
    id: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<(), String> {
    let db = open_app_database(&app)?;
    ConnectionManager::system()
        .delete_connection(&db, &id)
        .map_err(|error| error.to_string())?;
    metadata.invalidate_cache(Some(&id));
    Ok(())
}

#[tauri::command]
async fn get_databases(
    connection_id: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<Vec<DatabaseInfo>, String> {
    if let Some(cached) = metadata.get_cached_databases(&connection_id) {
        return Ok(cached);
    }

    let options = resolve_options_for_app(&app, &connection_id)?;
    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .get_databases(&mut client, &connection_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn create_database(
    connection_id: String,
    name: String,
    confirmed: Option<bool>,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<DatabaseInfo, String> {
    let (summary, options) = resolve_summary_and_options_for_app(&app, &connection_id)?;
    if summary.environment == ConnectionEnvironment::Production && !confirmed.unwrap_or(false) {
        return Err(
            "Conexão de produção exige confirmação explícita (confirmed=true) para criar banco de dados."
                .to_string(),
        );
    }

    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .create_database(&mut client, &connection_id, &name)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_tables(
    connection_id: String,
    db: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<Vec<TableInfo>, String> {
    if let Some(cached) = metadata.get_cached_tables(&connection_id, &db) {
        return Ok(cached);
    }

    let options = resolve_options_for_app(&app, &connection_id)?;
    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .get_tables(&mut client, &connection_id, &db)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_views(
    connection_id: String,
    db: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<Vec<ViewInfo>, String> {
    if let Some(cached) = metadata.get_cached_views(&connection_id, &db) {
        return Ok(cached);
    }

    let options = resolve_options_for_app(&app, &connection_id)?;
    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .get_views(&mut client, &connection_id, &db)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_procedures(
    connection_id: String,
    db: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<Vec<ProcedureInfo>, String> {
    if let Some(cached) = metadata.get_cached_procedures(&connection_id, &db) {
        return Ok(cached);
    }

    let options = resolve_options_for_app(&app, &connection_id)?;
    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .get_procedures(&mut client, &connection_id, &db)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_columns(
    connection_id: String,
    db: String,
    schema: String,
    table: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<Vec<ColumnInfo>, String> {
    if let Some(cached) = metadata.get_cached_columns(&connection_id, &db, &schema, &table) {
        return Ok(cached);
    }

    let options = resolve_options_for_app(&app, &connection_id)?;
    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .get_columns(&mut client, &connection_id, &db, &schema, &table)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_foreign_keys(
    connection_id: String,
    db: String,
    app: AppHandle,
    metadata: State<'_, MetadataService>,
) -> Result<Vec<ForeignKeyInfo>, String> {
    if let Some(cached) = metadata.get_cached_foreign_keys(&connection_id, &db) {
        return Ok(cached);
    }

    let options = resolve_options_for_app(&app, &connection_id)?;
    let mut client = connect_with_options(&options)
        .await
        .map_err(|error| error.to_string())?;

    metadata
        .get_foreign_keys(&mut client, &connection_id, &db)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn invalidate_metadata_cache(
    connection_id: Option<String>,
    metadata: State<'_, MetadataService>,
) {
    metadata.invalidate_cache(connection_id.as_deref());
}

#[tauri::command(rename = "execute_query")]
async fn execute_query_command(
    sql: String,
    options: Option<ExecuteQueryOptions>,
    app: AppHandle,
    registry: State<'_, ExecutionRegistry>,
) -> Result<ExecuteQueryResponse, String> {
    let opts = options.unwrap_or_default();
    let requested_exec_id = opts.execution_id.clone();
    let (summary, connection_options) =
        resolve_execution_summary_and_options_for_app(&app, opts.connection_id.as_deref())?;
    let database_name = connection_options.database.clone();

    validate_sql_execution_policy(&sql, &summary.environment, opts.read_only, opts.confirmed)
        .map_err(|error| error.to_string())?;

    let mut client = connect_with_options(&connection_options)
        .await
        .map_err(|error| error.to_string())?;

    let started = std::time::Instant::now();
    let exec_result = registry
        .execute_with_policy(&mut client, &sql, opts, &summary.environment)
        .await;

    match exec_result {
        Ok(response) => {
            record_audit_log(
                &app,
                NewAuditLogEntry {
                    correlation_id: response.execution_id.clone(),
                    query_text: sql,
                    database: database_name,
                    status: AuditStatus::Success,
                    duration_ms: response.duration_ms,
                    rows_affected: Some(response.rows_affected),
                    error_message: None,
                },
            );

            if response.rows.len() > DEFAULT_RESULT_CHUNK_SIZE {
                stream_result_chunks(&response, DEFAULT_RESULT_CHUNK_SIZE, |chunk| {
                    let _ = app.emit("query-result-chunk", &chunk);
                });
            }

            Ok(response)
        }
        Err(error) => {
            let status = if matches!(error, SqlConnectionError::Cancelled) {
                AuditStatus::Cancelled
            } else {
                AuditStatus::Error
            };
            let error_msg = error.to_string();
            record_audit_log(
                &app,
                NewAuditLogEntry {
                    correlation_id: requested_exec_id
                        .unwrap_or_else(|| "exec-error".to_string()),
                    query_text: sql,
                    database: database_name,
                    status,
                    duration_ms: started.elapsed().as_millis() as u64,
                    rows_affected: None,
                    error_message: Some(error_msg.clone()),
                },
            );
            Err(error_msg)
        }
    }
}

#[tauri::command]
async fn get_execution_plan(
    sql: String,
    connection_id: Option<String>,
    app: AppHandle,
) -> Result<ExecutionPlan, String> {
    let connection_options = resolve_execution_options_for_app(&app, connection_id.as_deref())?;
    let mut client = connect_with_options(&connection_options)
        .await
        .map_err(|error| error.to_string())?;

    get_execution_plan_with_executor(&mut client, &sql)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn save_file(path: String, content: String, app: AppHandle) -> Result<String, String> {
    let base_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let resolved = resolve_export_path(&base_dir, &path).map_err(|error| error.to_string())?;
    let saved = save_file_to_disk(&resolved, &content).map_err(|error| error.to_string())?;
    Ok(saved.to_string_lossy().to_string())
}

#[tauri::command]
fn list_execution_logs(
    limit: Option<usize>,
    app: AppHandle,
) -> Result<Vec<AuditLogEntry>, String> {
    let db = open_app_database(&app)?;
    query_execution_logs(&db, limit.unwrap_or(100)).map_err(|error| error.to_string())
}

#[tauri::command(rename = "list_saved_queries")]
fn list_saved_queries_command(app: AppHandle) -> Result<Vec<SavedQuery>, String> {
    let db = open_app_database(&app)?;
    list_saved_queries(&db).map_err(|error| error.to_string())
}

#[tauri::command(rename = "save_query")]
fn save_query_command(
    payload: SaveQueryPayload,
    app: AppHandle,
) -> Result<SavedQuery, String> {
    let db = open_app_database(&app)?;
    save_query(&db, payload).map_err(|error| error.to_string())
}

#[tauri::command(rename = "delete_saved_query")]
fn delete_saved_query_command(id: String, app: AppHandle) -> Result<(), String> {
    let db = open_app_database(&app)?;
    delete_saved_query(&db, &id).map_err(|error| error.to_string())
}

#[tauri::command(rename = "list_saved_query_versions")]
fn list_saved_query_versions_command(
    id: String,
    app: AppHandle,
) -> Result<Vec<SavedQueryVersion>, String> {
    let db = open_app_database(&app)?;
    list_saved_query_versions(&db, &id).map_err(|error| error.to_string())
}

#[tauri::command]
async fn send_agent_message(
    payload: SendAgentMessagePayload,
    app: AppHandle,
) -> Result<SendAgentMessageResponse, String> {
    let transport = HttpAgentProxyTransport::default();
    let app_handle = app.clone();

    send_agent_message_with_transport(
        &transport,
        &payload,
        DEFAULT_AGENT_MAX_RETRIES,
        std::time::Duration::from_millis(200),
        move |chunk| {
            let _ = app_handle.emit("agent-chat-chunk", &chunk);
        },
    )
    .await
    .map_err(|error| error.to_string())
}

fn record_audit_log(app: &AppHandle, entry: NewAuditLogEntry) {
    if let Ok(db) = open_app_database(app) {
        if let Ok(saved) = log_execution(&db, &entry) {
            if let Ok(app_dir) = app.path().app_data_dir() {
                let logger = RotatingAuditLogger::new(LogRotationConfig::new(app_dir.join("logs")));
                let _ = logger.append(&saved);
            }
        }
    }
}

#[tauri::command]
fn cancel_query(
    execution_id: Option<String>,
    registry: State<'_, ExecutionRegistry>,
) -> bool {
    match execution_id {
        Some(id) if !id.trim().is_empty() => registry.cancel(id.trim()),
        _ => registry.cancel_all() > 0,
    }
}

fn resolve_execution_summary_and_options_for_app(
    app: &AppHandle,
    requested_id: Option<&str>,
) -> Result<(ConnectionSummary, ConnectionOptions), String> {
    let db = open_app_database(app)?;
    let manager = ConnectionManager::system();

    let target_id = match requested_id {
        Some(id) if !id.trim().is_empty() => id.trim().to_string(),
        _ => {
            let connections = manager
                .list_connections(&db)
                .map_err(|error| error.to_string())?;
            connections
                .into_iter()
                .next()
                .map(|conn| conn.id)
                .ok_or_else(|| "nenhuma conexão SQL Server configurada".to_string())?
        }
    };

    manager
        .resolve_connection_with_summary(&db, &target_id)
        .map_err(|error| error.to_string())
}

fn resolve_execution_options_for_app(
    app: &AppHandle,
    requested_id: Option<&str>,
) -> Result<ConnectionOptions, String> {
    let (_, options) = resolve_execution_summary_and_options_for_app(app, requested_id)?;
    Ok(options)
}

fn resolve_summary_and_options_for_app(
    app: &AppHandle,
    id: &str,
) -> Result<(ConnectionSummary, ConnectionOptions), String> {
    let db = open_app_database(app)?;
    ConnectionManager::system()
        .resolve_connection_with_summary(&db, id)
        .map_err(|error| error.to_string())
}

fn resolve_options_for_app(app: &AppHandle, id: &str) -> Result<ConnectionOptions, String> {
    let (_, options) = resolve_summary_and_options_for_app(app, id)?;
    Ok(options)
}

#[tauri::command]
fn save_app_state(state: PersistedAppState, app: AppHandle) -> Result<(), String> {
    let db_path = app_database_path(&app)?;
    save_app_state_to_path(&db_path, &state).map_err(|error| error.to_string())
}

#[tauri::command]
fn load_app_state(app: AppHandle) -> PersistedAppState {
    match app_database_path(&app) {
        Ok(db_path) => load_app_state_from_path(&db_path),
        Err(_) => PersistedAppState::default(),
    }
}

fn app_database_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join("sequelei.db"))
}

fn open_app_database(app: &AppHandle) -> Result<Connection, String> {
    let db_path = app_database_path(app)?;
    let connection = Connection::open(db_path).map_err(|error| error.to_string())?;

    connection
        .execute(
            "CREATE TABLE IF NOT EXISTS user_preference (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        )
        .map_err(|error| error.to_string())?;

    ConnectionManager::<KeyringBackend>::init_schema(&connection)
        .map_err(|error| error.to_string())?;

    init_app_state_schema(&connection).map_err(|error| error.to_string())?;
    init_audit_log_schema(&connection).map_err(|error| error.to_string())?;
    init_saved_queries_schema(&connection).map_err(|error| error.to_string())?;

    Ok(connection)
}

#[tauri::command(rename = "ping")]
fn ping_command() -> &'static str {
    ping()
}

pub fn run() {
    tauri::Builder::default()
        .manage(MetadataService::new())
        .manage(ExecutionRegistry::new())
        .invoke_handler(tauri::generate_handler![
            cancel_query,
            create_connection,
            create_database,
            delete_connection,
            delete_saved_query_command,
            execute_query_command,
            get_columns,
            get_databases,
            get_execution_plan,
            get_foreign_keys,
            get_procedures,
            get_tables,
            get_views,
            invalidate_metadata_cache,
            list_connections,
            list_execution_logs,
            list_saved_queries_command,
            list_saved_query_versions_command,
            load_app_state,
            load_preferences,
            ping_command,
            save_app_state,
            save_file,
            save_preference,
            save_query_command,
            send_agent_message,
            test_connection
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sequelei");
}

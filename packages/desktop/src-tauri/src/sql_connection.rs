use std::fmt;
use std::io;
use std::time::Duration;

use async_trait::async_trait;
use deadpool::managed::{Manager, Metrics, Pool, RecycleResult};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use tiberius::{Client, ColumnData, Config, QueryItem};
use thiserror::Error;
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;

use crate::credential_store::SecretString;

pub type SqlServerClient = Client<Compat<TcpStream>>;

/// Limite padrão de linhas carregadas em memória por execução para evitar OOM no app e carga no SQL Server.
pub const DEFAULT_MAX_RESULT_ROWS: usize = 10_000;
/// Limite máximo configurável permitido para uma consulta.
pub const MAX_ALLOWED_RESULT_ROWS: usize = 100_000;

#[derive(Debug, Error)]
pub enum SqlConnectionError {
    #[error("invalid SQL Server connection string: {0}")]
    InvalidConnectionString(#[source] tiberius::error::Error),

    #[error("could not connect to SQL Server: {0}")]
    Network(#[source] io::Error),

    #[error("SQL Server handshake failed: {0}")]
    Handshake(#[source] tiberius::error::Error),

    #[error("SQL Server query execution failed: {0}")]
    Query(#[source] tiberius::error::Error),

    #[error("TLS is mandatory for remote host '{0}', but connection options have encryption disabled")]
    TlsRequiredForRemote(String),

    #[error("unsupported SQL authentication method on this platform: {0}")]
    UnsupportedAuth(String),

    #[error("SQL query execution blocked by safety policy: {0}")]
    PolicyViolation(String),

    #[error("SQL query execution timed out after {0:?}")]
    Timeout(Duration),

    #[error("SQL query execution was cancelled by caller")]
    Cancelled,

    #[error("connection pool error: {0}")]
    Pool(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value")]
pub enum SqlValue {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
    Decimal(String),
    DateTime(String),
    Boolean(bool),
    Binary(Vec<u8>),
}

impl SqlValue {
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Int(v) => Some(*v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Text(v) => Some(v.as_str()),
            _ => None,
        }
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
}

impl<'a> From<ColumnData<'a>> for SqlValue {
    fn from(data: ColumnData<'a>) -> Self {
        match data {
            ColumnData::U8(Some(v)) => SqlValue::Int(v as i64),
            ColumnData::I16(Some(v)) => SqlValue::Int(v as i64),
            ColumnData::I32(Some(v)) => SqlValue::Int(v as i64),
            ColumnData::I64(Some(v)) => SqlValue::Int(v),
            ColumnData::F32(Some(v)) => SqlValue::Float(v as f64),
            ColumnData::F64(Some(v)) => SqlValue::Float(v),
            ColumnData::Bit(Some(v)) => SqlValue::Boolean(v),
            ColumnData::String(Some(v)) => SqlValue::Text(v.to_string()),
            ColumnData::Guid(Some(v)) => SqlValue::Text(v.to_string()),
            ColumnData::Binary(Some(v)) => SqlValue::Binary(v.to_vec()),
            ColumnData::Numeric(Some(v)) => SqlValue::Decimal(format_tiberius_numeric(v)),
            ColumnData::DateTime(Some(v)) => SqlValue::DateTime(format!("{:?}", v)),
            ColumnData::SmallDateTime(Some(v)) => SqlValue::DateTime(format!("{:?}", v)),
            ColumnData::Time(Some(v)) => SqlValue::DateTime(format!("{:?}", v)),
            ColumnData::Date(Some(v)) => SqlValue::DateTime(format!("{:?}", v)),
            ColumnData::DateTime2(Some(v)) => SqlValue::DateTime(format!("{:?}", v)),
            ColumnData::DateTimeOffset(Some(v)) => SqlValue::DateTime(format!("{:?}", v)),
            ColumnData::Xml(Some(v)) => SqlValue::Text(v.to_string()),
            _ => SqlValue::Null,
        }
    }
}

fn format_tiberius_numeric(v: tiberius::numeric::Numeric) -> String {
    let value = v.value();
    let scale = v.scale() as usize;
    if scale == 0 {
        return value.to_string();
    }
    let negative = value < 0;
    let abs_digits = value.unsigned_abs().to_string();
    let formatted = if abs_digits.len() <= scale {
        let zeros = "0".repeat(scale - abs_digits.len());
        format!("0.{zeros}{abs_digits}")
    } else {
        let split = abs_digits.len() - scale;
        format!("{}.{}", &abs_digits[..split], &abs_digits[split..])
    };
    if negative {
        format!("-{formatted}")
    } else {
        formatted
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SqlValue>>,
    pub rows_affected: u64,
    #[serde(default)]
    pub truncated: bool,
}

/// Método de autenticação SQL Server.
/// Não deriva `Serialize` e redige `password` no `Debug`; a senha é zerada no `Drop` via `SecretString`.
#[derive(Clone, PartialEq, Eq)]
pub enum AuthMethod {
    Sql { user: String, password: SecretString },
    WindowsSspi,
}

impl fmt::Debug for AuthMethod {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sql { user, .. } => f
                .debug_struct("Sql")
                .field("user", user)
                .field("password", &"[REDACTED]")
                .finish(),
            Self::WindowsSspi => f.write_str("WindowsSspi"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ConnectionOptions {
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub auth: AuthMethod,
    pub encrypt: bool,
    pub trust_server_certificate: bool,
    pub connection_timeout: Option<Duration>,
}

impl ConnectionOptions {
    pub fn is_remote(&self) -> bool {
        let h = self.host.trim().to_ascii_lowercase();
        if h == "localhost" || h == "." || h == "(local)" {
            return false;
        }
        let unbracketed = h.trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = unbracketed.parse::<std::net::IpAddr>() {
            return !ip.is_loopback();
        }
        true
    }

    pub fn validate_tls_policy(&self) -> Result<(), SqlConnectionError> {
        if self.is_remote() && !self.encrypt {
            return Err(SqlConnectionError::TlsRequiredForRemote(self.host.clone()));
        }
        Ok(())
    }

    pub fn to_tiberius_config(&self) -> Result<Config, SqlConnectionError> {
        self.validate_tls_policy()?;

        let mut config = Config::new();
        config.host(&self.host);
        config.port(self.port);

        if let Some(ref db) = self.database {
            config.database(db);
        }

        match &self.auth {
            AuthMethod::Sql { user, password } => {
                config.authentication(tiberius::AuthMethod::sql_server(
                    user,
                    password.expose_secret(),
                ));
            }
            #[cfg(windows)]
            AuthMethod::WindowsSspi => {
                config.authentication(tiberius::AuthMethod::Integrated);
            }
            #[cfg(not(windows))]
            AuthMethod::WindowsSspi => {
                return Err(SqlConnectionError::UnsupportedAuth(
                    "Windows SSPI authentication is only available on Windows".to_string(),
                ));
            }
        }

        if self.encrypt {
            config.encryption(tiberius::EncryptionLevel::Required);
        } else {
            config.encryption(tiberius::EncryptionLevel::Off);
        }

        if self.trust_server_certificate {
            config.trust_cert();
        }

        Ok(config)
    }
}

pub struct SqlServerConnectionManager {
    config: Config,
}

impl SqlServerConnectionManager {
    pub fn new(config: Config) -> Self {
        Self { config }
    }
}

impl Manager for SqlServerConnectionManager {
    type Type = SqlServerClient;
    type Error = SqlConnectionError;

    async fn create(&self) -> Result<SqlServerClient, SqlConnectionError> {
        let tcp = TcpStream::connect(self.config.get_addr())
            .await
            .map_err(SqlConnectionError::Network)?;
        tcp.set_nodelay(true).map_err(SqlConnectionError::Network)?;

        Client::connect(self.config.clone(), tcp.compat_write())
            .await
            .map_err(SqlConnectionError::Handshake)
    }

    async fn recycle(
        &self,
        _client: &mut SqlServerClient,
        _metrics: &Metrics,
    ) -> RecycleResult<SqlConnectionError> {
        Ok(())
    }
}

pub type SqlServerPool = Pool<SqlServerConnectionManager>;

pub fn create_sql_server_pool(
    options: &ConnectionOptions,
    max_size: usize,
) -> Result<SqlServerPool, SqlConnectionError> {
    let config = options.to_tiberius_config()?;
    let manager = SqlServerConnectionManager::new(config);
    SqlServerPool::builder(manager)
        .max_size(max_size)
        .build()
        .map_err(|error| SqlConnectionError::Pool(error.to_string()))
}

pub async fn connect_with_options(
    options: &ConnectionOptions,
) -> Result<SqlServerClient, SqlConnectionError> {
    let config = options.to_tiberius_config()?;
    let connect_fut = async move {
        let tcp = TcpStream::connect(config.get_addr())
            .await
            .map_err(SqlConnectionError::Network)?;

        tcp.set_nodelay(true).map_err(SqlConnectionError::Network)?;

        Client::connect(config, tcp.compat_write())
            .await
            .map_err(SqlConnectionError::Handshake)
    };

    if let Some(timeout) = options.connection_timeout {
        match tokio::time::timeout(timeout, connect_fut).await {
            Ok(result) => result,
            Err(_) => Err(SqlConnectionError::Timeout(timeout)),
        }
    } else {
        connect_fut.await
    }
}

pub async fn connect_sql_server(
    connection_string: &str,
) -> Result<SqlServerClient, SqlConnectionError> {
    let config = Config::from_ado_string(connection_string)
        .map_err(SqlConnectionError::InvalidConnectionString)?;
    let tcp = TcpStream::connect(config.get_addr())
        .await
        .map_err(SqlConnectionError::Network)?;

    tcp.set_nodelay(true).map_err(SqlConnectionError::Network)?;

    Client::connect(config, tcp.compat_write())
        .await
        .map_err(SqlConnectionError::Handshake)
}

#[async_trait]
pub trait SqlExecutor: Send + Sync {
    async fn execute(&mut self, sql: &str) -> Result<QueryResult, SqlConnectionError>;

    async fn execute_with_row_limit(
        &mut self,
        sql: &str,
        max_rows: usize,
    ) -> Result<QueryResult, SqlConnectionError> {
        let mut result = self.execute(sql).await?;
        let limit = max_rows.clamp(1, MAX_ALLOWED_RESULT_ROWS);
        if result.rows.len() > limit {
            result.rows.truncate(limit);
            result.rows_affected = result.rows.len() as u64;
            result.truncated = true;
        }
        Ok(result)
    }
}

#[async_trait]
impl SqlExecutor for SqlServerClient {
    async fn execute(&mut self, sql: &str) -> Result<QueryResult, SqlConnectionError> {
        self.execute_with_row_limit(sql, DEFAULT_MAX_RESULT_ROWS)
            .await
    }

    async fn execute_with_row_limit(
        &mut self,
        sql: &str,
        max_rows: usize,
    ) -> Result<QueryResult, SqlConnectionError> {
        let limit = max_rows.clamp(1, MAX_ALLOWED_RESULT_ROWS);
        let mut stream = self
            .simple_query(sql)
            .await
            .map_err(SqlConnectionError::Query)?;

        let mut columns = Vec::new();
        let mut rows = Vec::new();
        let mut truncated = false;

        let mut current_columns = Vec::new();
        let mut current_rows = Vec::new();
        let mut current_truncated = false;

        while let Some(item) = stream
            .try_next()
            .await
            .map_err(SqlConnectionError::Query)?
        {
            match item {
                QueryItem::Metadata(meta) => {
                    if !current_rows.is_empty() {
                        columns = std::mem::take(&mut current_columns);
                        rows = std::mem::take(&mut current_rows);
                        truncated = current_truncated;
                    }
                    current_columns = meta
                        .columns()
                        .iter()
                        .map(|c| c.name().to_string())
                        .collect();
                    current_rows = Vec::new();
                    current_truncated = false;
                    if columns.is_empty() && !current_columns.is_empty() {
                        columns = current_columns.clone();
                    }
                }
                QueryItem::Row(row) => {
                    if current_rows.len() >= limit {
                        current_truncated = true;
                        columns = std::mem::take(&mut current_columns);
                        rows = std::mem::take(&mut current_rows);
                        truncated = true;
                        break;
                    }
                    if current_columns.is_empty() {
                        current_columns = row
                            .columns()
                            .iter()
                            .map(|c| c.name().to_string())
                            .collect();
                    }
                    let row_values: Vec<SqlValue> = row.into_iter().map(SqlValue::from).collect();
                    current_rows.push(row_values);
                }
            }
        }

        if !current_rows.is_empty() {
            columns = current_columns;
            rows = current_rows;
            truncated = current_truncated;
        }

        let rows_affected = rows.len() as u64;

        Ok(QueryResult {
            columns,
            rows,
            rows_affected,
            truncated,
        })
    }
}

pub async fn execute_query<E: SqlExecutor>(
    executor: &mut E,
    sql: &str,
    timeout: Option<Duration>,
    cancellation: Option<&CancellationToken>,
) -> Result<QueryResult, SqlConnectionError> {
    execute_query_with_limit(executor, sql, timeout, cancellation, DEFAULT_MAX_RESULT_ROWS).await
}

pub async fn execute_query_with_limit<E: SqlExecutor>(
    executor: &mut E,
    sql: &str,
    timeout: Option<Duration>,
    cancellation: Option<&CancellationToken>,
    max_rows: usize,
) -> Result<QueryResult, SqlConnectionError> {
    let query_future = executor.execute_with_row_limit(sql, max_rows);

    let cancellable = async {
        if let Some(token) = cancellation {
            tokio::select! {
                _ = token.cancelled() => Err(SqlConnectionError::Cancelled),
                res = query_future => res,
            }
        } else {
            query_future.await
        }
    };

    if let Some(duration) = timeout {
        match tokio::time::timeout(duration, cancellable).await {
            Ok(result) => result,
            Err(_) => Err(SqlConnectionError::Timeout(duration)),
        }
    } else {
        cancellable.await
    }
}

pub async fn query_scalar_int<E: SqlExecutor>(
    executor: &mut E,
    sql: &str,
) -> Result<Option<i64>, SqlConnectionError> {
    let result = execute_query(executor, sql, None, None).await?;
    let val = result
        .rows
        .first()
        .and_then(|row| row.first())
        .and_then(|v| v.as_i64());
    Ok(val)
}

#[derive(Default, Clone)]
pub struct MockSqlExecutor {
    delay: Option<Duration>,
    responses: std::collections::HashMap<String, QueryResult>,
    default_response: Option<QueryResult>,
}

impl MockSqlExecutor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_response(mut self, sql: impl Into<String>, result: QueryResult) -> Self {
        self.responses.insert(sql.into(), result);
        self
    }

    pub fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = Some(delay);
        self
    }

    pub fn with_default_response(mut self, result: QueryResult) -> Self {
        self.default_response = Some(result);
        self
    }
}

#[async_trait]
impl SqlExecutor for MockSqlExecutor {
    async fn execute(&mut self, sql: &str) -> Result<QueryResult, SqlConnectionError> {
        if let Some(delay) = self.delay {
            tokio::time::sleep(delay).await;
        }

        if let Some(res) = self.responses.get(sql) {
            return Ok(res.clone());
        }

        if let Some(ref res) = self.default_response {
            return Ok(res.clone());
        }

        if sql.trim().to_lowercase() == "select 1" {
            return Ok(QueryResult {
                columns: vec!["".to_string()],
                rows: vec![vec![SqlValue::Int(1)]],
                rows_affected: 1,
                truncated: false,
            });
        }

        Ok(QueryResult {
            columns: vec![],
            rows: vec![],
            rows_affected: 0,
            truncated: false,
        })
    }
}

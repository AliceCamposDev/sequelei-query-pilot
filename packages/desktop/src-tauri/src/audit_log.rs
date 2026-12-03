use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Tamanho máximo padrão de cada arquivo de log antes da rotação (5 MiB).
pub const DEFAULT_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
/// Retenção padrão em dias para arquivos rotacionados.
pub const DEFAULT_LOG_RETENTION_DAYS: u64 = 30;

static ROTATION_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Error)]
pub enum AuditLogError {
    #[error("erro SQLite na auditoria de execução: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("erro de I/O no arquivo de log rotativo: {0}")]
    Io(#[from] std::io::Error),

    #[error("erro ao serializar registro de auditoria: {0}")]
    Serialization(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuditStatus {
    Success,
    Error,
    Cancelled,
}

impl AuditStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone)]
pub struct NewAuditLogEntry {
    pub correlation_id: String,
    pub query_text: String,
    pub database: Option<String>,
    pub status: AuditStatus,
    pub duration_ms: u64,
    pub rows_affected: Option<u64>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogEntry {
    pub id: i64,
    pub correlation_id: String,
    pub query_text: String,
    pub database: Option<String>,
    pub status: String,
    pub duration_ms: u64,
    pub rows_affected: Option<u64>,
    pub error_message: Option<String>,
    pub created_at: String,
}

/// Inicializa o schema append-only da tabela `execution_log` (DRG seção 8 / SEC-04).
pub fn init_audit_log_schema(db: &Connection) -> Result<(), AuditLogError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS execution_log (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            correlation_id TEXT NOT NULL,
            query_text     TEXT NOT NULL,
            database       TEXT,
            status         TEXT NOT NULL CHECK (status IN ('success', 'error', 'cancelled')),
            duration_ms    INTEGER NOT NULL,
            rows_affected  INTEGER,
            error_message  TEXT,
            created_at     TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_execution_log_created_at
            ON execution_log (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_execution_log_correlation_id
            ON execution_log (correlation_id);",
    )?;
    Ok(())
}

fn is_sensitive_identifier(ident_lower: &str) -> bool {
    const SENSITIVE_MARKERS: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "api_key",
        "apikey",
        "private_key",
        "access_key",
        "credential",
    ];
    SENSITIVE_MARKERS
        .iter()
        .any(|marker| ident_lower.contains(marker))
}

fn skip_ws_and_sql_comments(bytes: &[u8], mut pos: usize) -> usize {
    loop {
        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if pos + 1 < bytes.len() && bytes[pos] == b'-' && bytes[pos + 1] == b'-' {
            pos += 2;
            while pos < bytes.len() && bytes[pos] != b'\n' {
                pos += 1;
            }
            continue;
        }
        if pos + 1 < bytes.len() && bytes[pos] == b'/' && bytes[pos + 1] == b'*' {
            let mut depth = 1usize;
            pos += 2;
            while pos < bytes.len() && depth > 0 {
                if pos + 1 < bytes.len() && bytes[pos] == b'/' && bytes[pos + 1] == b'*' {
                    depth += 1;
                    pos += 2;
                } else if pos + 1 < bytes.len() && bytes[pos] == b'*' && bytes[pos + 1] == b'/' {
                    depth -= 1;
                    pos += 2;
                } else {
                    pos += 1;
                }
            }
            continue;
        }
        break;
    }
    pos
}

/// Redige literais sensíveis de senha/segredo/token em comandos SQL ou mensagens de erro
/// antes de persistir em logs de auditoria.
pub fn redact_sql_secrets(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let mut result = String::with_capacity(sql.len());
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        // Preserva literais string intactos ao avançar normalmente (evita falsos positivos dentro de texto comum)
        let b = bytes[cursor];
        let is_ident_start = b.is_ascii_alphabetic() || matches!(b, b'_' | b'@');
        if is_ident_start {
            let start = cursor;
            let mut end = cursor + 1;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                end += 1;
            }
            let ident_lower = sql[start..end].to_ascii_lowercase();
            if is_sensitive_identifier(&ident_lower) {
                let probe = skip_ws_and_sql_comments(bytes, end);
                if probe < bytes.len() && bytes[probe] == b'=' {
                    let prefix_start = skip_ws_and_sql_comments(bytes, probe + 1);
                    let mut quote_pos = prefix_start;
                    // Opcional prefixo Unicode `N'...'`
                    if quote_pos < bytes.len()
                        && (bytes[quote_pos] == b'N' || bytes[quote_pos] == b'n')
                        && quote_pos + 1 < bytes.len()
                        && bytes[quote_pos + 1] == b'\''
                    {
                        quote_pos += 1;
                    }
                    if quote_pos < bytes.len() && bytes[quote_pos] == b'\'' {
                        // Avança até fechar a string SQL (tratando `''`)
                        let mut str_end = quote_pos + 1;
                        while str_end < bytes.len() {
                            if bytes[str_end] == b'\'' {
                                if str_end + 1 < bytes.len() && bytes[str_end + 1] == b'\'' {
                                    str_end += 2;
                                    continue;
                                }
                                str_end += 1;
                                break;
                            }
                            str_end += 1;
                        }
                        result.push_str(&sql[start..prefix_start]);
                        result.push_str("'[REDACTED]'");
                        cursor = str_end;
                        continue;
                    }
                }
            }
            result.push_str(&sql[start..end]);
            cursor = end;
            continue;
        }

        let ch = sql[cursor..].chars().next().unwrap();
        result.push(ch);
        cursor += ch.len_utf8();
    }

    result
}

/// Registra uma execução na tabela append-only `execution_log` do SQLite.
pub fn log_execution(
    db: &Connection,
    entry: &NewAuditLogEntry,
) -> Result<AuditLogEntry, AuditLogError> {
    init_audit_log_schema(db)?;
    let created_at = format_utc_iso8601(SystemTime::now());
    let status = entry.status.as_str().to_string();
    let redacted_query = redact_sql_secrets(&entry.query_text);
    let redacted_error = entry.error_message.as_deref().map(redact_sql_secrets);
    let duration_i64 = i64::try_from(entry.duration_ms).unwrap_or(i64::MAX);
    let rows_i64 = entry
        .rows_affected
        .map(|value| i64::try_from(value).unwrap_or(i64::MAX));

    db.execute(
        "INSERT INTO execution_log (
            correlation_id,
            query_text,
            database,
            status,
            duration_ms,
            rows_affected,
            error_message,
            created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            entry.correlation_id,
            redacted_query,
            entry.database,
            status,
            duration_i64,
            rows_i64,
            redacted_error,
            created_at
        ],
    )?;

    let id = db.last_insert_rowid();

    Ok(AuditLogEntry {
        id,
        correlation_id: entry.correlation_id.clone(),
        query_text: redacted_query,
        database: entry.database.clone(),
        status,
        duration_ms: entry.duration_ms,
        rows_affected: entry.rows_affected,
        error_message: redacted_error,
        created_at,
    })
}

/// Lista os registros mais recentes de `execution_log` (ordem decrescente por `id`).
pub fn list_execution_logs(
    db: &Connection,
    limit: usize,
) -> Result<Vec<AuditLogEntry>, AuditLogError> {
    init_audit_log_schema(db)?;
    let effective_limit = i64::try_from(limit.max(1)).unwrap_or(100);
    let mut stmt = db.prepare(
        "SELECT id, correlation_id, query_text, database, status, duration_ms, rows_affected, error_message, created_at
         FROM execution_log
         ORDER BY id DESC
         LIMIT ?1",
    )?;

    let rows = stmt.query_map([effective_limit], |row| {
        let duration_i64: i64 = row.get(5)?;
        let rows_i64: Option<i64> = row.get(6)?;
        Ok(AuditLogEntry {
            id: row.get(0)?,
            correlation_id: row.get(1)?,
            query_text: row.get(2)?,
            database: row.get(3)?,
            status: row.get(4)?,
            duration_ms: u64::try_from(duration_i64).unwrap_or(0),
            rows_affected: rows_i64.map(|v| u64::try_from(v).unwrap_or(0)),
            error_message: row.get(7)?,
            created_at: row.get(8)?,
        })
    })?;

    let mut entries = Vec::new();
    for item in rows {
        entries.push(item?);
    }
    Ok(entries)
}

#[derive(Debug, Clone)]
pub struct LogRotationConfig {
    pub dir: PathBuf,
    pub max_file_bytes: u64,
    pub retention_days: u64,
}

impl LogRotationConfig {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            max_file_bytes: DEFAULT_LOG_MAX_BYTES,
            retention_days: DEFAULT_LOG_RETENTION_DAYS,
        }
    }
}

/// Logger estruturado em JSONL (`audit.jsonl`) com rotação por tamanho e retenção por idade.
pub struct RotatingAuditLogger {
    config: LogRotationConfig,
    guard: Mutex<()>,
}

impl RotatingAuditLogger {
    pub fn new(config: LogRotationConfig) -> Self {
        Self {
            config,
            guard: Mutex::new(()),
        }
    }

    pub fn active_log_path(&self) -> PathBuf {
        self.config.dir.join("audit.jsonl")
    }

    pub fn append(&self, entry: &AuditLogEntry) -> Result<PathBuf, AuditLogError> {
        let _lock = self.guard.lock().unwrap_or_else(|e| e.into_inner());
        fs::create_dir_all(&self.config.dir)?;

        let mut line = serde_json::to_string(entry)?;
        line.push('\n');
        let line_bytes = line.as_bytes();

        let active_path = self.active_log_path();
        let max_bytes = self.config.max_file_bytes.max(1);

        if active_path.exists() {
            let current_size = fs::metadata(&active_path)?.len();
            if current_size > 0 && current_size.saturating_add(line_bytes.len() as u64) > max_bytes {
                self.rotate_active_file(&active_path)?;
                let _ = self.prune_expired_locked();
            }
        }

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&active_path)?;
        file.write_all(line_bytes)?;
        file.flush()?;

        Ok(active_path)
    }

    pub fn prune_expired(&self) -> Result<usize, AuditLogError> {
        let _lock = self.guard.lock().unwrap_or_else(|e| e.into_inner());
        self.prune_expired_locked()
    }

    fn rotate_active_file(&self, active_path: &Path) -> Result<PathBuf, AuditLogError> {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = ROTATION_SEQ.fetch_add(1, Ordering::Relaxed);
        let rotated = self
            .config
            .dir
            .join(format!("audit-{millis}-{seq}.jsonl"));
        fs::rename(active_path, &rotated)?;
        Ok(rotated)
    }

    fn prune_expired_locked(&self) -> Result<usize, AuditLogError> {
        if !self.config.dir.exists() {
            return Ok(0);
        }

        let retention = Duration::from_secs(self.config.retention_days.saturating_mul(86_400));
        let now = SystemTime::now();
        let mut removed = 0usize;

        for entry in fs::read_dir(&self.config.dir)? {
            let entry = entry?;
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            if !name.starts_with("audit-") || !name.ends_with(".jsonl") {
                continue;
            }
            let metadata = entry.metadata()?;
            if let Ok(modified) = metadata.modified() {
                if let Ok(age) = now.duration_since(modified) {
                    if age > retention && fs::remove_file(entry.path()).is_ok() {
                        removed += 1;
                    }
                }
            }
        }

        Ok(removed)
    }
}

/// Formata `SystemTime` como ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`) sem dependências externas.
pub fn format_utc_iso8601(time: SystemTime) -> String {
    let duration = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = duration.as_secs();
    let millis = duration.subsec_millis();

    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Algoritmo de Howard Hinnant para converter dias desde 1970-01-01 em (ano, mês, dia).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

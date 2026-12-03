use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::audit_log::format_utc_iso8601;
use crate::file_export::is_windows_reserved_name;

pub const CHAT_BACKUP_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_BACKUP_INTERVAL_MINUTES: u64 = 60;
pub const DEFAULT_BACKUP_MAX_BYTES: u64 = 1_048_576; // 1 MiB
pub const DEFAULT_BACKUP_FOLDER: &str = "chat-backups";

static BACKUP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Error)]
pub enum ChatHistoryError {
    #[error("erro SQLite ao persistir histórico do chat: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("erro de I/O ao gravar backup do chat: {0}")]
    Io(#[from] std::io::Error),

    #[error("erro de serialização JSON no chat: {0}")]
    Serialization(#[from] serde_json::Error),

    #[error("configuração ou pasta de backup inválida: {0}")]
    InvalidConfig(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatFeedbackRating {
    Up,
    Down,
}

impl ChatFeedbackRating {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Up => "up",
            Self::Down => "down",
        }
    }

    pub fn from_db_str(value: &str) -> Option<Self> {
        match value {
            "up" => Some(Self::Up),
            "down" => Some(Self::Down),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedChatMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub sql_blocks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default)]
    pub reconnected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<ChatFeedbackRating>,
    pub timestamp: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBackupConfig {
    pub enabled: bool,
    pub interval_minutes: u64,
    pub max_bytes: u64,
    pub folder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup_at: Option<String>,
    #[serde(default)]
    pub last_backup_epoch_secs: u64,
}

impl Default for ChatBackupConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_minutes: DEFAULT_BACKUP_INTERVAL_MINUTES,
            max_bytes: DEFAULT_BACKUP_MAX_BYTES,
            folder: DEFAULT_BACKUP_FOLDER.to_string(),
            last_backup_at: None,
            last_backup_epoch_secs: 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBackupDocument {
    pub schema_version: u32,
    pub exported_at: String,
    pub trigger_reason: String,
    pub message_count: usize,
    pub total_bytes: u64,
    pub messages: Vec<PersistedChatMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBackupReport {
    pub file_path: String,
    pub trigger_reason: String,
    pub message_count: usize,
    pub bytes_written: u64,
    pub created_at: String,
}

/// Inicializa tabelas `chat_history`, `chat_feedback` e `chat_backup_config` no SQLite.
pub fn init_chat_history_schema(db: &Connection) -> Result<(), ChatHistoryError> {
    db.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS chat_history (
             id          TEXT PRIMARY KEY,
             seq         INTEGER NOT NULL,
             role        TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
             content     TEXT NOT NULL,
             sql_blocks  TEXT NOT NULL DEFAULT '[]',
             model       TEXT,
             provider    TEXT,
             reconnected INTEGER NOT NULL DEFAULT 0,
             error       TEXT,
             timestamp   TEXT NOT NULL,
             created_at  TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_chat_history_seq ON chat_history (seq ASC);

         CREATE TABLE IF NOT EXISTS chat_feedback (
             message_id TEXT PRIMARY KEY REFERENCES chat_history(id) ON DELETE CASCADE,
             rating     TEXT NOT NULL CHECK (rating IN ('up', 'down')),
             updated_at TEXT NOT NULL
         );

         CREATE TABLE IF NOT EXISTS chat_backup_config (
             id                        INTEGER PRIMARY KEY CHECK (id = 1),
             enabled                   INTEGER NOT NULL DEFAULT 1,
             interval_minutes          INTEGER NOT NULL DEFAULT 60,
             max_bytes                 INTEGER NOT NULL DEFAULT 1048576,
             folder                    TEXT NOT NULL DEFAULT 'chat-backups',
             last_backup_at            TEXT,
             last_backup_epoch_secs    INTEGER NOT NULL DEFAULT 0,
             last_backup_payload_bytes INTEGER NOT NULL DEFAULT 0
         );",
    )?;
    // Migração idempotente para bases criadas antes da coluna `last_backup_payload_bytes`
    let has_payload_col: bool = db
        .prepare("PRAGMA table_info(chat_backup_config)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|col| col == "last_backup_payload_bytes");
    if !has_payload_col {
        db.execute(
            "ALTER TABLE chat_backup_config ADD COLUMN last_backup_payload_bytes INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

/// Insere ou atualiza uma mensagem no `chat_history` (e seu feedback opcional em `chat_feedback`).
pub fn save_chat_message(
    db: &Connection,
    message: &PersistedChatMessage,
) -> Result<(), ChatHistoryError> {
    init_chat_history_schema(db)?;
    let id = message.id.trim();
    if id.is_empty() {
        return Err(ChatHistoryError::InvalidConfig(
            "id da mensagem não pode estar vazio".to_string(),
        ));
    }

    let role = if message.role == "assistant" {
        "assistant"
    } else {
        "user"
    };
    let sql_blocks_json = serde_json::to_string(&message.sql_blocks)?;
    let now_iso = format_utc_iso8601(SystemTime::now());

    let tx = db.unchecked_transaction()?;

    let existing_seq: Option<i64> = tx
        .query_row(
            "SELECT seq FROM chat_history WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;

    let seq = match existing_seq {
        Some(value) => value,
        None => {
            let max_seq: i64 = tx.query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM chat_history",
                [],
                |row| row.get(0),
            )?;
            max_seq.saturating_add(1)
        }
    };

    tx.execute(
        "INSERT INTO chat_history (
            id, seq, role, content, sql_blocks, model, provider, reconnected, error, timestamp, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
            role = excluded.role,
            content = excluded.content,
            sql_blocks = excluded.sql_blocks,
            model = excluded.model,
            provider = excluded.provider,
            reconnected = excluded.reconnected,
            error = excluded.error,
            timestamp = excluded.timestamp",
        params![
            id,
            seq,
            role,
            message.text,
            sql_blocks_json,
            message.model,
            message.provider,
            i32::from(message.reconnected),
            message.error,
            message.timestamp,
            now_iso
        ],
    )?;

    if let Some(rating) = message.feedback {
        tx.execute(
            "INSERT INTO chat_feedback (message_id, rating, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(message_id) DO UPDATE SET
                rating = excluded.rating,
                updated_at = excluded.updated_at",
            params![id, rating.as_str(), now_iso],
        )?;
    }

    tx.commit()?;

    Ok(())
}

/// Carrega todo o histórico de mensagens do chat com seus feedbacks persistidos.
pub fn load_chat_history(db: &Connection) -> Result<Vec<PersistedChatMessage>, ChatHistoryError> {
    init_chat_history_schema(db)?;
    let mut stmt = db.prepare(
        "SELECT
            h.id,
            h.role,
            h.content,
            h.sql_blocks,
            h.model,
            h.provider,
            h.reconnected,
            h.error,
            h.timestamp,
            f.rating
         FROM chat_history h
         LEFT JOIN chat_feedback f ON f.message_id = h.id
         ORDER BY h.seq ASC, h.created_at ASC",
    )?;

    let rows = stmt.query_map([], |row| {
        let sql_blocks_raw: String = row.get(3)?;
        let sql_blocks: Vec<String> = serde_json::from_str(&sql_blocks_raw).unwrap_or_default();
        let reconnected_int: i32 = row.get(6)?;
        let rating_opt: Option<String> = row.get(9)?;
        let feedback = rating_opt
            .as_deref()
            .and_then(ChatFeedbackRating::from_db_str);

        Ok(PersistedChatMessage {
            id: row.get(0)?,
            role: row.get(1)?,
            text: row.get(2)?,
            sql_blocks,
            model: row.get(4)?,
            provider: row.get(5)?,
            reconnected: reconnected_int != 0,
            error: row.get(7)?,
            feedback,
            timestamp: row.get(8)?,
        })
    })?;

    let mut items = Vec::new();
    for item in rows {
        items.push(item?);
    }
    Ok(items)
}

/// Persiste ou remove o feedback 👍 (`up`) / 👎 (`down`) de uma mensagem no `chat_feedback`.
pub fn set_chat_feedback(
    db: &Connection,
    message_id: &str,
    rating: Option<ChatFeedbackRating>,
) -> Result<(), ChatHistoryError> {
    init_chat_history_schema(db)?;
    let trimmed = message_id.trim();
    if trimmed.is_empty() {
        return Err(ChatHistoryError::InvalidConfig(
            "message_id não pode estar vazio".to_string(),
        ));
    }

    match rating {
        Some(value) => {
            let now_iso = format_utc_iso8601(SystemTime::now());
            db.execute(
                "INSERT INTO chat_feedback (message_id, rating, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(message_id) DO UPDATE SET
                    rating = excluded.rating,
                    updated_at = excluded.updated_at",
                params![trimmed, value.as_str(), now_iso],
            )?;
        }
        None => {
            db.execute(
                "DELETE FROM chat_feedback WHERE message_id = ?1",
                params![trimmed],
            )?;
        }
    }

    Ok(())
}

/// Remove todas as mensagens e feedbacks do histórico de conversa.
pub fn clear_chat_history(db: &Connection) -> Result<(), ChatHistoryError> {
    init_chat_history_schema(db)?;
    let tx = db.unchecked_transaction()?;
    tx.execute("DELETE FROM chat_feedback", [])?;
    tx.execute("DELETE FROM chat_history", [])?;
    tx.execute(
        "UPDATE chat_backup_config SET last_backup_payload_bytes = 0 WHERE id = 1",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

/// Valida e resolve o diretório de backup estritamente dentro de `<app_data_dir>/<pasta_sanitizada>`.
pub fn resolve_chat_backup_dir(
    app_data_dir: &Path,
    folder: &str,
) -> Result<PathBuf, ChatHistoryError> {
    let trimmed = folder.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(ChatHistoryError::InvalidConfig(
            "pasta de backup vazia ou com caracteres de controle".to_string(),
        ));
    }

    if trimmed.contains(':')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || Path::new(trimmed).is_absolute()
    {
        return Err(ChatHistoryError::InvalidConfig(
            "pasta de backup deve ser um caminho relativo dentro do diretório de dados do app"
                .to_string(),
        ));
    }

    let mut clean = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                if s.is_empty()
                    || s.len() > 80
                    || s.ends_with('.')
                    || s.ends_with(' ')
                    || is_windows_reserved_name(&s)
                    || !s
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                {
                    return Err(ChatHistoryError::InvalidConfig(
                        "pasta de backup contém caracteres ou nomes reservados inválidos"
                            .to_string(),
                    ));
                }
                clean.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ChatHistoryError::InvalidConfig(
                    "pasta de backup não pode escapar do diretório de dados do app".to_string(),
                ));
            }
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(ChatHistoryError::InvalidConfig(
            "pasta de backup inválida".to_string(),
        ));
    }

    Ok(app_data_dir.join(clean))
}

pub fn load_chat_backup_config(db: &Connection) -> Result<ChatBackupConfig, ChatHistoryError> {
    init_chat_history_schema(db)?;
    let row = db
        .query_row(
            "SELECT enabled, interval_minutes, max_bytes, folder, last_backup_at, last_backup_epoch_secs
             FROM chat_backup_config
             WHERE id = 1",
            [],
            |r| {
                let enabled_i: i32 = r.get(0)?;
                let interval_i: i64 = r.get(1)?;
                let max_bytes_i: i64 = r.get(2)?;
                let last_epoch_i: i64 = r.get(5)?;
                Ok(ChatBackupConfig {
                    enabled: enabled_i != 0,
                    interval_minutes: u64::try_from(interval_i).unwrap_or(DEFAULT_BACKUP_INTERVAL_MINUTES),
                    max_bytes: u64::try_from(max_bytes_i).unwrap_or(DEFAULT_BACKUP_MAX_BYTES),
                    folder: r.get(3)?,
                    last_backup_at: r.get(4)?,
                    last_backup_epoch_secs: u64::try_from(last_epoch_i).unwrap_or(0),
                })
            },
        )
        .optional()?;

    Ok(row.unwrap_or_default())
}

fn load_last_backup_payload_bytes(db: &Connection) -> Result<u64, ChatHistoryError> {
    let raw: Option<i64> = db
        .query_row(
            "SELECT last_backup_payload_bytes FROM chat_backup_config WHERE id = 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw.and_then(|v| u64::try_from(v).ok()).unwrap_or(0))
}

pub fn save_chat_backup_config(
    db: &Connection,
    config: &ChatBackupConfig,
) -> Result<ChatBackupConfig, ChatHistoryError> {
    init_chat_history_schema(db)?;
    if config.interval_minutes == 0 {
        return Err(ChatHistoryError::InvalidConfig(
            "intervalo de backup deve ser maior que zero minutos".to_string(),
        ));
    }
    if config.max_bytes < 128 {
        return Err(ChatHistoryError::InvalidConfig(
            "peso máximo de backup deve ser de pelo menos 128 bytes".to_string(),
        ));
    }
    // Valida a pasta relativa antes de salvar
    let _ = resolve_chat_backup_dir(Path::new("."), &config.folder)?;

    // Preserva metadados do último backup quando o chamador (ex.: tela Settings)
    // envia apenas configurações sem conhecer o timestamp do último backup.
    let existing = load_chat_backup_config(db)?;
    let (effective_last_at, effective_last_epoch) =
        if config.last_backup_epoch_secs == 0 && config.last_backup_at.is_none() {
            (existing.last_backup_at, existing.last_backup_epoch_secs)
        } else {
            (config.last_backup_at.clone(), config.last_backup_epoch_secs)
        };

    db.execute(
        "INSERT INTO chat_backup_config (
            id, enabled, interval_minutes, max_bytes, folder, last_backup_at, last_backup_epoch_secs
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            interval_minutes = excluded.interval_minutes,
            max_bytes = excluded.max_bytes,
            folder = excluded.folder,
            last_backup_at = excluded.last_backup_at,
            last_backup_epoch_secs = excluded.last_backup_epoch_secs",
        params![
            i32::from(config.enabled),
            i64::try_from(config.interval_minutes).unwrap_or(i64::MAX),
            i64::try_from(config.max_bytes).unwrap_or(i64::MAX),
            config.folder.trim(),
            effective_last_at,
            i64::try_from(effective_last_epoch).unwrap_or(i64::MAX),
        ],
    )?;

    load_chat_backup_config(db)
}

/// Avalia se o backup automático deve ser disparado por limite de tamanho (`max_bytes`)
/// ou por tempo decorrido (`interval_minutes`). Se atingido, grava o arquivo JSON de backup.
pub fn maybe_run_chat_backup(
    db: &Connection,
    app_data_dir: &Path,
    now_epoch_secs: u64,
) -> Result<Option<ChatBackupReport>, ChatHistoryError> {
    let config = load_chat_backup_config(db)?;
    if !config.enabled {
        return Ok(None);
    }

    let messages = load_chat_history(db)?;
    if messages.is_empty() {
        return Ok(None);
    }

    let payload_bytes = serde_json::to_vec(&messages)?.len() as u64;
    let last_backup_bytes = load_last_backup_payload_bytes(db)?;
    let interval_secs = config.interval_minutes.saturating_mul(60);
    let elapsed_secs = now_epoch_secs.saturating_sub(config.last_backup_epoch_secs);

    let size_threshold_crossed = if config.last_backup_epoch_secs == 0 {
        payload_bytes >= config.max_bytes
    } else {
        payload_bytes >= config.max_bytes
            && payload_bytes.saturating_sub(last_backup_bytes) >= config.max_bytes
    };

    let trigger_reason = if size_threshold_crossed {
        Some("size_limit")
    } else if config.last_backup_epoch_secs > 0 && elapsed_secs >= interval_secs {
        Some("interval")
    } else {
        None
    };

    let Some(reason) = trigger_reason else {
        return Ok(None);
    };

    let report = write_chat_backup_file(db, app_data_dir, &config, messages, reason, now_epoch_secs)?;
    Ok(Some(report))
}

/// Executa backup imediato do histórico de chat no formato JSON documentado (`docs/chat-backup-format.md`).
pub fn run_chat_backup_now(
    db: &Connection,
    app_data_dir: &Path,
    reason: &str,
) -> Result<ChatBackupReport, ChatHistoryError> {
    let config = load_chat_backup_config(db)?;
    let messages = load_chat_history(db)?;
    let now_epoch_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    write_chat_backup_file(db, app_data_dir, &config, messages, reason, now_epoch_secs)
}

fn write_chat_backup_file(
    db: &Connection,
    app_data_dir: &Path,
    config: &ChatBackupConfig,
    messages: Vec<PersistedChatMessage>,
    trigger_reason: &str,
    now_epoch_secs: u64,
) -> Result<ChatBackupReport, ChatHistoryError> {
    let target_dir = resolve_chat_backup_dir(app_data_dir, &config.folder)?;
    if let Ok(meta) = fs::symlink_metadata(&target_dir) {
        if meta.file_type().is_symlink() {
            return Err(ChatHistoryError::InvalidConfig(
                "pasta de backup não pode ser um link simbólico".to_string(),
            ));
        }
    }
    fs::create_dir_all(&target_dir)?;
    if fs::symlink_metadata(&target_dir)?.file_type().is_symlink() {
        return Err(ChatHistoryError::InvalidConfig(
            "pasta de backup não pode ser um link simbólico".to_string(),
        ));
    }

    let backup_time = UNIX_EPOCH
        .checked_add(std::time::Duration::from_secs(now_epoch_secs))
        .unwrap_or(UNIX_EPOCH);
    let created_at = format_utc_iso8601(backup_time);
    let message_count = messages.len();
    let approx_bytes = serde_json::to_vec(&messages)?.len() as u64;

    let doc = ChatBackupDocument {
        schema_version: CHAT_BACKUP_SCHEMA_VERSION,
        exported_at: created_at.clone(),
        trigger_reason: trigger_reason.to_string(),
        message_count,
        total_bytes: approx_bytes,
        messages,
    };

    let json_bytes = serde_json::to_vec_pretty(&doc)?;
    let seq = BACKUP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = format!("chat-backup-{now_epoch_secs}-{seq}.json");
    let full_path = target_dir.join(file_name);
    if let Ok(meta) = fs::symlink_metadata(&full_path) {
        if meta.file_type().is_symlink() {
            return Err(ChatHistoryError::InvalidConfig(
                "arquivo de backup não pode ser um link simbólico".to_string(),
            ));
        }
    }
    fs::write(&full_path, &json_bytes)?;

    let mut updated_config = config.clone();
    updated_config.last_backup_at = Some(created_at.clone());
    updated_config.last_backup_epoch_secs = now_epoch_secs;
    let _ = save_chat_backup_config(db, &updated_config)?;
    db.execute(
        "UPDATE chat_backup_config SET last_backup_payload_bytes = ?1 WHERE id = 1",
        params![i64::try_from(approx_bytes).unwrap_or(i64::MAX)],
    )?;

    Ok(ChatBackupReport {
        file_path: full_path.to_string_lossy().to_string(),
        trigger_reason: trigger_reason.to_string(),
        message_count,
        bytes_written: json_bytes.len() as u64,
        created_at,
    })
}

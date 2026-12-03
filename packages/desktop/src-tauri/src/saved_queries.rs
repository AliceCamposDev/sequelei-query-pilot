use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::audit_log::format_utc_iso8601;

/// Limite máximo de versões mantidas por query salva (versionamento leve — Dia 43).
pub const MAX_SAVED_QUERY_VERSIONS: usize = 10;

static SAVED_QUERY_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Error)]
pub enum SavedQueryError {
    #[error("nome da query salva não pode estar vazio")]
    EmptyName,

    #[error("SQL da query salva não pode estar vazio")]
    EmptySql,

    #[error("query salva '{0}' não encontrada")]
    NotFound(String),

    #[error("erro SQLite em saved_query: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveQueryPayload {
    pub id: Option<String>,
    pub name: String,
    pub description: Option<String>,
    pub folder: Option<String>,
    pub sql: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQuery {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub folder: Option<String>,
    pub sql: String,
    pub created_at: String,
    pub updated_at: String,
    pub version_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQueryVersion {
    pub id: i64,
    pub saved_query_id: String,
    pub version_number: u32,
    pub sql: String,
    pub created_at: String,
}

/// Inicializa o schema SQLite de `saved_query` e `saved_query_version`.
pub fn init_saved_queries_schema(db: &Connection) -> Result<(), SavedQueryError> {
    db.execute_batch(
        "PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS saved_query (
            id          TEXT PRIMARY KEY,
            name        TEXT NOT NULL,
            description TEXT,
            folder      TEXT,
            sql_text    TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            updated_at  TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS saved_query_version (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            saved_query_id  TEXT NOT NULL REFERENCES saved_query(id) ON DELETE CASCADE,
            version_number  INTEGER NOT NULL,
            sql_text        TEXT NOT NULL,
            created_at      TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_saved_query_updated_at
            ON saved_query (updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_saved_query_version_lookup
            ON saved_query_version (saved_query_id, version_number DESC);",
    )?;
    Ok(())
}

/// Cria ou atualiza um registro em `saved_query`, registra nova versão e mantém apenas as últimas 10 versões.
pub fn save_query(
    db: &Connection,
    payload: SaveQueryPayload,
) -> Result<SavedQuery, SavedQueryError> {
    init_saved_queries_schema(db)?;

    let name = payload.name.trim().to_string();
    if name.is_empty() {
        return Err(SavedQueryError::EmptyName);
    }

    let sql = payload.sql.trim().to_string();
    if sql.is_empty() {
        return Err(SavedQueryError::EmptySql);
    }

    let description = payload
        .description
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let folder = payload
        .folder
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let now = format_utc_iso8601(SystemTime::now());
    let id = payload
        .id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(generate_saved_query_id);

    let tx = db.unchecked_transaction()?;

    let existing_row: Option<(String, String)> = tx
        .query_row(
            "SELECT created_at, sql_text FROM saved_query WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;

    let (created_at, sql_changed) = match existing_row {
        Some((existing_created, existing_sql)) => {
            tx.execute(
                "UPDATE saved_query
                 SET name = ?2, description = ?3, folder = ?4, sql_text = ?5, updated_at = ?6
                 WHERE id = ?1",
                params![&id, &name, &description, &folder, &sql, &now],
            )?;
            (existing_created, existing_sql != sql)
        }
        None => {
            tx.execute(
                "INSERT INTO saved_query (id, name, description, folder, sql_text, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![&id, &name, &description, &folder, &sql, &now, &now],
            )?;
            (now.clone(), true)
        }
    };

    let last_version: u32 = tx.query_row(
        "SELECT COALESCE(MAX(version_number), 0) FROM saved_query_version WHERE saved_query_id = ?1",
        [&id],
        |row| row.get(0),
    )?;

    // Só grava nova versão se for criação inicial, se o SQL mudou ou se não houver nenhuma versão registrada.
    if sql_changed || last_version == 0 {
        let next_version = last_version.saturating_add(1);
        tx.execute(
            "INSERT INTO saved_query_version (saved_query_id, version_number, sql_text, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![&id, next_version, &sql, &now],
        )?;

        // Retenção de versionamento leve: mantém no máximo MAX_SAVED_QUERY_VERSIONS (10) versões mais recentes.
        tx.execute(
            "DELETE FROM saved_query_version
             WHERE saved_query_id = ?1
               AND id NOT IN (
                   SELECT id FROM saved_query_version
                   WHERE saved_query_id = ?1
                   ORDER BY version_number DESC
                   LIMIT ?2
               )",
            params![&id, MAX_SAVED_QUERY_VERSIONS as i64],
        )?;
    }

    let version_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM saved_query_version WHERE saved_query_id = ?1",
        [&id],
        |row| row.get(0),
    )?;

    tx.commit()?;

    Ok(SavedQuery {
        id,
        name,
        description,
        folder,
        sql,
        created_at,
        updated_at: now,
        version_count: usize::try_from(version_count).unwrap_or(0),
    })
}

/// Lista todas as queries salvas ordenadas pela atualização mais recente.
pub fn list_saved_queries(db: &Connection) -> Result<Vec<SavedQuery>, SavedQueryError> {
    init_saved_queries_schema(db)?;
    let mut stmt = db.prepare(
        "SELECT q.id, q.name, q.description, q.folder, q.sql_text, q.created_at, q.updated_at,
                (SELECT COUNT(*) FROM saved_query_version v WHERE v.saved_query_id = q.id) AS version_count
         FROM saved_query q
         ORDER BY q.updated_at DESC, q.name ASC",
    )?;

    let rows = stmt.query_map([], |row| {
        let count: i64 = row.get(7)?;
        Ok(SavedQuery {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            folder: row.get(3)?,
            sql: row.get(4)?,
            created_at: row.get(5)?,
            updated_at: row.get(6)?,
            version_count: usize::try_from(count).unwrap_or(0),
        })
    })?;

    let mut result = Vec::new();
    for item in rows {
        result.push(item?);
    }
    Ok(result)
}

/// Lista o histórico de versões (até 10 mais recentes) de uma query salva.
pub fn list_saved_query_versions(
    db: &Connection,
    saved_query_id: &str,
) -> Result<Vec<SavedQueryVersion>, SavedQueryError> {
    init_saved_queries_schema(db)?;
    let mut stmt = db.prepare(
        "SELECT id, saved_query_id, version_number, sql_text, created_at
         FROM saved_query_version
         WHERE saved_query_id = ?1
         ORDER BY version_number DESC
         LIMIT ?2",
    )?;

    let rows = stmt.query_map(
        params![saved_query_id, MAX_SAVED_QUERY_VERSIONS as i64],
        |row| {
            Ok(SavedQueryVersion {
                id: row.get(0)?,
                saved_query_id: row.get(1)?,
                version_number: row.get(2)?,
                sql: row.get(3)?,
                created_at: row.get(4)?,
            })
        },
    )?;

    let mut versions = Vec::new();
    for item in rows {
        versions.push(item?);
    }
    Ok(versions)
}

/// Remove uma query salva e seu histórico de versões.
pub fn delete_saved_query(db: &Connection, id: &str) -> Result<(), SavedQueryError> {
    init_saved_queries_schema(db)?;
    db.execute(
        "DELETE FROM saved_query_version WHERE saved_query_id = ?1",
        [id],
    )?;
    let affected = db.execute("DELETE FROM saved_query WHERE id = ?1", [id])?;
    if affected == 0 {
        return Err(SavedQueryError::NotFound(id.to_string()));
    }
    Ok(())
}

fn generate_saved_query_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = SAVED_QUERY_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("sq-{nanos:x}-{seq}")
}

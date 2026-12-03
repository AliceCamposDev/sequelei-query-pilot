use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::ser::{SerializeSeq, SerializeStruct};
use serde::{Deserialize, Serialize, Serializer};
use tokio_util::sync::CancellationToken;

use crate::connections::ConnectionEnvironment;
use crate::sql_connection::{
    execute_query_with_limit, SqlConnectionError, SqlExecutor, SqlValue, DEFAULT_MAX_RESULT_ROWS,
    MAX_ALLOWED_RESULT_ROWS,
};

/// Timeout padrão obrigatório para execução de queries (30 segundos — RF-ED-05).
pub const DEFAULT_QUERY_TIMEOUT_MS: u64 = 30_000;

/// Tamanho padrão de lote para streaming de resultados grandes (1.000 linhas — Fase 3 Dia 46–47).
pub const DEFAULT_RESULT_CHUNK_SIZE: usize = 1_000;

static EXECUTION_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteQueryOptions {
    pub connection_id: Option<String>,
    pub execution_id: Option<String>,
    pub timeout_ms: Option<u64>,
    pub max_rows: Option<usize>,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub read_only: bool,
}

impl ExecuteQueryOptions {
    pub fn resolved_timeout(&self) -> Duration {
        let ms = self
            .timeout_ms
            .filter(|value| *value > 0)
            .unwrap_or(DEFAULT_QUERY_TIMEOUT_MS);
        Duration::from_millis(ms)
    }

    pub fn resolved_max_rows(&self) -> usize {
        self.max_rows
            .filter(|value| *value > 0)
            .unwrap_or(DEFAULT_MAX_RESULT_ROWS)
            .clamp(1, MAX_ALLOWED_RESULT_ROWS)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteQueryResponse {
    pub execution_id: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SqlValue>>,
    pub rows_affected: u64,
    pub duration_ms: u64,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub max_rows: Option<usize>,
}

impl ExecuteQueryResponse {
    /// Infere o tipo lógico de cada coluna a partir do primeiro valor não nulo.
    pub fn inferred_column_types(&self) -> Vec<&'static str> {
        (0..self.columns.len())
            .map(|col_idx| {
                self.rows
                    .iter()
                    .filter_map(|row| row.get(col_idx))
                    .find(|value| !value.is_null())
                    .map(sql_value_type_name)
                    .unwrap_or("null")
            })
            .collect()
    }

    /// Serializa o resultado em JSON compacto (sem tags por célula, com metadados de tipo por coluna).
    pub fn to_compact_json_bytes(&self) -> Result<Vec<u8>, serde_json::Error> {
        let estimated_capacity = 256 + self.rows.len().saturating_mul(64);
        let mut buffer = Vec::with_capacity(estimated_capacity);
        let view = CompactQueryResultView {
            response: self,
            column_types: self.inferred_column_types(),
        };
        serde_json::to_writer(&mut buffer, &view)?;
        Ok(buffer)
    }

    /// Serializa o resultado em JSON compacto UTF-8.
    pub fn to_compact_json(&self) -> Result<String, serde_json::Error> {
        let bytes = self.to_compact_json_bytes()?;
        Ok(String::from_utf8(bytes).unwrap_or_default())
    }
}

/// Chunk de streaming de resultado (lotes padrão de 1.000 linhas).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultChunk {
    pub execution_id: String,
    pub chunk_index: usize,
    pub columns: Vec<String>,
    pub column_types: Vec<String>,
    pub rows: Vec<Vec<SqlValue>>,
    pub rows_in_chunk: usize,
    pub total_rows_so_far: usize,
    pub is_last: bool,
}

/// Divide um `ExecuteQueryResponse` em chunks de tamanho fixo (padrão 1.000 linhas)
/// invocando `on_chunk` incrementalmente para reduzir pressão de memória/IPC.
pub fn stream_result_chunks<F>(
    response: &ExecuteQueryResponse,
    chunk_size: usize,
    mut on_chunk: F,
) -> usize
where
    F: FnMut(ResultChunk),
{
    let effective_size = chunk_size.max(1);
    let column_types: Vec<String> = response
        .inferred_column_types()
        .into_iter()
        .map(String::from)
        .collect();

    if response.rows.is_empty() {
        on_chunk(ResultChunk {
            execution_id: response.execution_id.clone(),
            chunk_index: 0,
            columns: response.columns.clone(),
            column_types,
            rows: Vec::new(),
            rows_in_chunk: 0,
            total_rows_so_far: 0,
            is_last: true,
        });
        return 1;
    }

    let total_chunks = response.rows.len().div_ceil(effective_size);
    let mut total_rows_so_far = 0usize;

    for (chunk_index, slice) in response.rows.chunks(effective_size).enumerate() {
        let rows_in_chunk = slice.len();
        total_rows_so_far += rows_in_chunk;
        on_chunk(ResultChunk {
            execution_id: response.execution_id.clone(),
            chunk_index,
            columns: response.columns.clone(),
            column_types: column_types.clone(),
            rows: slice.to_vec(),
            rows_in_chunk,
            total_rows_so_far,
            is_last: chunk_index + 1 == total_chunks,
        });
    }

    total_chunks
}

/// Validação defensiva no backend Rust contra bypass de confirmação em produção ou modo somente leitura.
/// Inspeciona todas as instruções do batch (incluindo CTEs, `SELECT ... INTO`, `EXECUTE`, `IF`/`BEGIN` e DDL).
pub fn validate_sql_execution_policy(
    sql: &str,
    environment: &ConnectionEnvironment,
    read_only: bool,
    confirmed: bool,
) -> Result<(), SqlConnectionError> {
    if sql.trim().is_empty() {
        return Err(SqlConnectionError::Pool(
            "SQL não pode estar vazio para execução".to_string(),
        ));
    }

    let strictly_read_only = is_strictly_read_only_sql(sql);

    if read_only && !strictly_read_only {
        return Err(SqlConnectionError::PolicyViolation(
            "Modo somente leitura ativo: apenas consultas de leitura (SELECT) são permitidas."
                .to_string(),
        ));
    }

    if *environment == ConnectionEnvironment::Production && !strictly_read_only && !confirmed {
        return Err(SqlConnectionError::PolicyViolation(
            "Conexão de produção exige confirmação explícita (confirmed=true) para comandos de escrita, DDL ou batches não-somente-leitura.".to_string(),
        ));
    }

    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlToken {
    text: String,
    quoted: bool,
}

/// Retorna `true` somente quando TODAS as instruções do batch são estritamente de leitura segura
/// (`SELECT` sem `INTO`, `WITH ... SELECT` sem `INTO`, `USE`, `DECLARE`), operando em modo fail-closed.
pub fn is_strictly_read_only_sql(sql: &str) -> bool {
    let tokens = tokenize_sql_words(sql);
    if tokens.is_empty() {
        return false;
    }

    const MUTATING_VERBS: &[&str] = &[
        "insert",
        "update",
        "delete",
        "merge",
        "truncate",
        "create",
        "alter",
        "drop",
        "exec",
        "execute",
        "grant",
        "revoke",
        "deny",
        "backup",
        "restore",
        "shutdown",
        "dbcc",
        "bulk",
        "reconfigure",
        "kill",
        "openrowset",
        "opendatasource",
        "openquery",
        "sp_executesql",
        "xp_cmdshell",
        "set",
        "disable",
        "enable",
        "writetext",
        "updatetext",
        "receive",
        "send",
        "waitfor",
        "checkpoint",
        "raiserror",
        "commit",
        "rollback",
        "revert",
    ];

    // Qualquer verbo mutante/DDL/administrativo em nível 0 bloqueia imediatamente (fail-closed)
    let mut depth = 0usize;
    for tok in &tokens {
        if !tok.quoted && tok.text == "(" {
            depth += 1;
            continue;
        }
        if !tok.quoted && tok.text == ")" {
            depth = depth.saturating_sub(1);
            continue;
        }
        if depth == 0 && !tok.quoted && MUTATING_VERBS.contains(&tok.text.as_str()) {
            return false;
        }
    }

    // Divide em segmentos por `;` ou `go` no nível 0 e valida cada segmento individualmente
    let mut segments: Vec<&[SqlToken]> = Vec::new();
    let mut seg_start = 0usize;
    depth = 0;
    for (idx, tok) in tokens.iter().enumerate() {
        if !tok.quoted && tok.text == "(" {
            depth += 1;
        } else if !tok.quoted && tok.text == ")" {
            depth = depth.saturating_sub(1);
        } else if depth == 0 && !tok.quoted && (tok.text == ";" || tok.text == "go") {
            if idx > seg_start {
                segments.push(&tokens[seg_start..idx]);
            }
            seg_start = idx + 1;
        }
    }
    if seg_start < tokens.len() {
        segments.push(&tokens[seg_start..]);
    }

    if segments.is_empty() {
        return false;
    }

    for seg in segments {
        if !segment_is_read_only(seg) {
            return false;
        }
    }

    true
}

fn segment_is_read_only(seg: &[SqlToken]) -> bool {
    let mut idx = 0usize;
    let mut saw_read_or_setup = false;

    while idx < seg.len() {
        if seg[idx].quoted {
            return false;
        }
        let tok = seg[idx].text.as_str();
        match tok {
            "use" => {
                saw_read_or_setup = true;
                idx += 2;
            }
            "begin" | "end" | "else" => {
                idx += 1;
            }
            "declare" => {
                saw_read_or_setup = true;
                idx += 1;
                let mut depth = 0usize;
                while idx < seg.len() {
                    if !seg[idx].quoted && seg[idx].text == "(" {
                        depth += 1;
                    } else if !seg[idx].quoted && seg[idx].text == ")" {
                        depth = depth.saturating_sub(1);
                    } else if depth == 0
                        && !seg[idx].quoted
                        && matches!(
                            seg[idx].text.as_str(),
                            "select" | "with" | "use" | "declare" | "if" | "begin"
                        )
                    {
                        break;
                    }
                    idx += 1;
                }
            }
            "if" => {
                idx += 1;
                let mut depth = 0usize;
                while idx < seg.len() {
                    if !seg[idx].quoted && seg[idx].text == "(" {
                        depth += 1;
                    } else if !seg[idx].quoted && seg[idx].text == ")" {
                        depth = depth.saturating_sub(1);
                    } else if depth == 0
                        && !seg[idx].quoted
                        && matches!(
                            seg[idx].text.as_str(),
                            "select" | "with" | "begin" | "declare" | "use" | "if"
                        )
                    {
                        break;
                    }
                    idx += 1;
                }
            }
            "with" => {
                let Some(after_cte) = skip_cte_tokens(seg, idx) else {
                    return false;
                };
                if seg.get(after_cte).map(|t| (!t.quoted, t.text.as_str())) != Some((true, "select"))
                {
                    return false;
                }
                if select_has_into(seg, after_cte) {
                    return false;
                }
                saw_read_or_setup = true;
                idx = after_cte + 1;
                break;
            }
            "select" => {
                if select_has_into(seg, idx) {
                    return false;
                }
                saw_read_or_setup = true;
                idx += 1;
                break;
            }
            _ => return false,
        }
    }

    // Verifica que nenhum `SELECT ... INTO` ou CTE malformada apareça no restante do segmento
    let mut depth = 0usize;
    while idx < seg.len() {
        let tok = &seg[idx];
        if !tok.quoted && tok.text == "(" {
            depth += 1;
        } else if !tok.quoted && tok.text == ")" {
            depth = depth.saturating_sub(1);
        } else if depth == 0 && !tok.quoted && tok.text == "select" && select_has_into(seg, idx) {
            return false;
        }
        idx += 1;
    }

    saw_read_or_setup
}

fn skip_cte_tokens(tokens: &[SqlToken], with_idx: usize) -> Option<usize> {
    let mut cursor = with_idx + 1;
    while cursor < tokens.len() {
        // Nome da CTE
        cursor += 1;
        // Lista opcional de colunas `(...)`
        if tokens.get(cursor).map(|t| (!t.quoted, t.text.as_str())) == Some((true, "(")) {
            cursor = find_matching_paren(tokens, cursor)? + 1;
        }
        if tokens.get(cursor).map(|t| (!t.quoted, t.text.as_str())) != Some((true, "as")) {
            return None;
        }
        cursor += 1;
        if tokens.get(cursor).map(|t| (!t.quoted, t.text.as_str())) != Some((true, "(")) {
            return None;
        }
        cursor = find_matching_paren(tokens, cursor)? + 1;
        if tokens.get(cursor).map(|t| (!t.quoted, t.text.as_str())) == Some((true, ",")) {
            cursor += 1;
            continue;
        }
        return Some(cursor);
    }
    None
}

fn find_matching_paren(tokens: &[SqlToken], open_idx: usize) -> Option<usize> {
    if tokens.get(open_idx).map(|t| (!t.quoted, t.text.as_str())) != Some((true, "(")) {
        return None;
    }
    let mut depth = 0usize;
    for (idx, tok) in tokens.iter().enumerate().skip(open_idx) {
        if !tok.quoted && tok.text == "(" {
            depth += 1;
        } else if !tok.quoted && tok.text == ")" {
            depth -= 1;
            if depth == 0 {
                return Some(idx);
            }
        }
    }
    None
}

fn select_has_into(tokens: &[SqlToken], select_idx: usize) -> bool {
    let mut depth = 0usize;
    for tok in tokens.iter().skip(select_idx + 1) {
        if !tok.quoted && tok.text == "(" {
            depth += 1;
            continue;
        }
        if !tok.quoted && tok.text == ")" {
            depth = depth.saturating_sub(1);
            continue;
        }
        if depth > 0 || tok.quoted {
            continue;
        }
        match tok.text.as_str() {
            "from" | "union" | "except" | "intersect" | ";" => return false,
            "into" => return true,
            _ => {}
        }
    }
    false
}

fn tokenize_sql_words(sql: &str) -> Vec<SqlToken> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Comentário de linha `--`
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Comentário de bloco aninhado T-SQL `/* /* ... */ */`
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            let mut comment_depth = 1usize;
            while i < bytes.len() && comment_depth > 0 {
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    comment_depth += 1;
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    comment_depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        // Literal string `'...'` (e Unicode `N'...'`)
        if b == b'\''
            || ((b == b'N' || b == b'n') && i + 1 < bytes.len() && bytes[i + 1] == b'\'')
        {
            i += if b == b'\'' { 1 } else { 2 };
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push(SqlToken {
                text: "'str'".to_string(),
                quoted: true,
            });
            continue;
        }
        // Identificador entre aspas duplas `"..."` (escape `""`)
        if b == b'"' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'"' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push(SqlToken {
                text: sql[start..i].to_ascii_lowercase(),
                quoted: true,
            });
            continue;
        }
        // Identificador entre colchetes `[...]` (escape `]]`)
        if b == b'[' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b']' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b']' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push(SqlToken {
                text: sql[start..i].to_ascii_lowercase(),
                quoted: true,
            });
            continue;
        }
        if matches!(b, b'(' | b')' | b';' | b',') {
            tokens.push(SqlToken {
                text: (b as char).to_string(),
                quoted: false,
            });
            i += 1;
            continue;
        }
        let ch = sql[i..].chars().next().unwrap();
        if ch.is_alphabetic() || matches!(ch, '_' | '@' | '#') {
            let start = i;
            i += ch.len_utf8();
            while i < bytes.len() {
                let next_ch = sql[i..].chars().next().unwrap();
                if next_ch.is_alphanumeric() || matches!(next_ch, '_' | '$') {
                    i += next_ch.len_utf8();
                } else {
                    break;
                }
            }
            tokens.push(SqlToken {
                text: sql[start..i].to_lowercase(),
                quoted: false,
            });
            continue;
        }

        i += ch.len_utf8();
    }

    tokens
}

struct CompactQueryResultView<'a> {
    response: &'a ExecuteQueryResponse,
    column_types: Vec<&'static str>,
}

impl Serialize for CompactQueryResultView<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("CompactQueryResult", 7)?;
        state.serialize_field("executionId", &self.response.execution_id)?;
        state.serialize_field("columns", &self.response.columns)?;
        state.serialize_field("columnTypes", &self.column_types)?;
        state.serialize_field("rows", &CompactRowsView(&self.response.rows))?;
        state.serialize_field("rowsAffected", &self.response.rows_affected)?;
        state.serialize_field("durationMs", &self.response.duration_ms)?;
        state.serialize_field("truncated", &self.response.truncated)?;
        state.end()
    }
}

struct CompactRowsView<'a>(&'a [Vec<SqlValue>]);

impl Serialize for CompactRowsView<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for row in self.0 {
            seq.serialize_element(&CompactRowView(row))?;
        }
        seq.end()
    }
}

struct CompactRowView<'a>(&'a [SqlValue]);

impl Serialize for CompactRowView<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for cell in self.0 {
            seq.serialize_element(&CompactCellView(cell))?;
        }
        seq.end()
    }
}

struct CompactCellView<'a>(&'a SqlValue);

impl Serialize for CompactCellView<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            SqlValue::Null => serializer.serialize_none(),
            SqlValue::Int(v) => serializer.serialize_i64(*v),
            SqlValue::Float(v) => serializer.serialize_f64(*v),
            SqlValue::Boolean(v) => serializer.serialize_bool(*v),
            SqlValue::Text(s) | SqlValue::Decimal(s) | SqlValue::DateTime(s) => {
                serializer.serialize_str(s)
            }
            SqlValue::Binary(bytes) => {
                let mut hex = String::with_capacity(2 + bytes.len() * 2);
                hex.push_str("0x");
                for byte in bytes {
                    let _ = write!(&mut hex, "{byte:02x}");
                }
                serializer.serialize_str(&hex)
            }
        }
    }
}

fn sql_value_type_name(value: &SqlValue) -> &'static str {
    match value {
        SqlValue::Null => "null",
        SqlValue::Int(_) => "int",
        SqlValue::Float(_) => "float",
        SqlValue::Text(_) => "string",
        SqlValue::Decimal(_) => "decimal",
        SqlValue::DateTime(_) => "date",
        SqlValue::Boolean(_) => "boolean",
        SqlValue::Binary(_) => "binary",
    }
}

/// Registro concorrente de execuções em andamento para cancelamento cooperativo real.
#[derive(Default)]
pub struct ExecutionRegistry {
    active: Mutex<HashMap<String, (u64, CancellationToken)>>,
}

impl ExecutionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn register_with_gen(&self, requested_id: Option<String>) -> (String, u64, CancellationToken) {
        let id = requested_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(generate_execution_id);
        let gen_id = EXECUTION_SEQ.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();

        if let Ok(mut guard) = self.active.lock() {
            guard.insert(id.clone(), (gen_id, token.clone()));
        }

        (id, gen_id, token)
    }

    pub fn register(&self, requested_id: Option<String>) -> (String, CancellationToken) {
        let (id, _, token) = self.register_with_gen(requested_id);
        (id, token)
    }

    pub fn cancel(&self, execution_id: &str) -> bool {
        if let Ok(guard) = self.active.lock() {
            if let Some((_, token)) = guard.get(execution_id) {
                token.cancel();
                return true;
            }
        }
        false
    }

    pub fn cancel_all(&self) -> usize {
        if let Ok(guard) = self.active.lock() {
            let count = guard.len();
            for (_, token) in guard.values() {
                token.cancel();
            }
            return count;
        }
        0
    }

    pub fn active_count(&self) -> usize {
        self.active.lock().map(|guard| guard.len()).unwrap_or(0)
    }

    fn remove_if_gen(&self, execution_id: &str, gen_id: u64) {
        if let Ok(mut guard) = self.active.lock() {
            if matches!(guard.get(execution_id), Some((stored_gen, _)) if *stored_gen == gen_id) {
                guard.remove(execution_id);
            }
        }
    }

    pub async fn execute_with_registry<E: SqlExecutor>(
        &self,
        executor: &mut E,
        sql: &str,
        options: ExecuteQueryOptions,
    ) -> Result<ExecuteQueryResponse, SqlConnectionError> {
        self.execute_with_policy(executor, sql, options, &ConnectionEnvironment::Dev)
            .await
    }

    pub async fn execute_with_policy<E: SqlExecutor>(
        &self,
        executor: &mut E,
        sql: &str,
        options: ExecuteQueryOptions,
        environment: &ConnectionEnvironment,
    ) -> Result<ExecuteQueryResponse, SqlConnectionError> {
        validate_sql_execution_policy(sql, environment, options.read_only, options.confirmed)?;

        let timeout = options.resolved_timeout();
        let max_rows = options.resolved_max_rows();
        let (execution_id, gen_id, token) = self.register_with_gen(options.execution_id);
        let _cleanup = ExecutionCleanupGuard {
            registry: self,
            execution_id: execution_id.clone(),
            gen_id,
        };

        let started_at = Instant::now();
        let result =
            execute_query_with_limit(executor, sql, Some(timeout), Some(&token), max_rows).await?;

        Ok(ExecuteQueryResponse {
            execution_id,
            columns: result.columns,
            rows: result.rows,
            rows_affected: result.rows_affected,
            duration_ms: started_at.elapsed().as_millis() as u64,
            truncated: result.truncated,
            max_rows: Some(max_rows),
        })
    }

    pub async fn execute_streamed_with_registry<E, F>(
        &self,
        executor: &mut E,
        sql: &str,
        options: ExecuteQueryOptions,
        chunk_size: usize,
        on_chunk: F,
    ) -> Result<(ExecuteQueryResponse, usize), SqlConnectionError>
    where
        E: SqlExecutor,
        F: FnMut(ResultChunk),
    {
        let response = self.execute_with_registry(executor, sql, options).await?;
        let chunk_count = stream_result_chunks(&response, chunk_size, on_chunk);
        Ok((response, chunk_count))
    }
}

struct ExecutionCleanupGuard<'a> {
    registry: &'a ExecutionRegistry,
    execution_id: String,
    gen_id: u64,
}

impl Drop for ExecutionCleanupGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove_if_gen(&self.execution_id, self.gen_id);
    }
}

fn generate_execution_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = EXECUTION_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("exec-{nanos:x}-{seq}")
}

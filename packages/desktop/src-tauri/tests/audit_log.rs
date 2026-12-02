use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sequelei_desktop::{
    init_audit_log_schema, log_execution, query_execution_logs, AuditStatus, LogRotationConfig,
    NewAuditLogEntry, RotatingAuditLogger,
};

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    std::env::temp_dir().join(format!("sequelei-{prefix}-{nanos}"))
}

#[test]
fn log_execution_persists_every_execution_in_sqlite_execution_log() {
    let db = Connection::open_in_memory().expect("SQLite em memória");
    init_audit_log_schema(&db).expect("schema de auditoria");

    let ok_entry = log_execution(
        &db,
        &NewAuditLogEntry {
            correlation_id: "exec-corr-1".to_string(),
            query_text: "select * from dbo.Clientes with (nolock)".to_string(),
            database: Some("SequeleiDev".to_string()),
            status: AuditStatus::Success,
            duration_ms: 18,
            rows_affected: Some(42),
            error_message: None,
        },
    )
    .expect("grava execução com sucesso");

    let err_entry = log_execution(
        &db,
        &NewAuditLogEntry {
            correlation_id: "exec-corr-2".to_string(),
            query_text: "select * from dbo.TabelaInexistente".to_string(),
            database: Some("SequeleiDev".to_string()),
            status: AuditStatus::Error,
            duration_ms: 5,
            rows_affected: None,
            error_message: Some("Invalid object name 'dbo.TabelaInexistente'".to_string()),
        },
    )
    .expect("grava execução com erro");

    let cancelled_entry = log_execution(
        &db,
        &NewAuditLogEntry {
            correlation_id: "exec-corr-3".to_string(),
            query_text: "waitfor delay '00:01:00'".to_string(),
            database: None,
            status: AuditStatus::Cancelled,
            duration_ms: 120,
            rows_affected: None,
            error_message: Some("SQL query execution was cancelled by caller".to_string()),
        },
    )
    .expect("grava execução cancelada");

    assert!(ok_entry.id < err_entry.id && err_entry.id < cancelled_entry.id);
    assert!(ok_entry.created_at.ends_with('Z'));

    let logs = query_execution_logs(&db, 10).expect("deve listar logs");
    assert_eq!(logs.len(), 3);
    // Ordenação mais recente primeiro
    assert_eq!(logs[0].correlation_id, "exec-corr-3");
    assert_eq!(logs[0].status, "cancelled");
    assert_eq!(logs[1].correlation_id, "exec-corr-2");
    assert_eq!(logs[1].status, "error");
    assert_eq!(logs[2].correlation_id, "exec-corr-1");
    assert_eq!(logs[2].status, "success");
    assert_eq!(logs[2].rows_affected, Some(42));
}

#[test]
fn rotating_audit_logger_creates_new_file_when_size_limit_is_reached_and_writes_structured_json() {
    let dir = unique_temp_dir("audit-rotation");
    let logger = RotatingAuditLogger::new(LogRotationConfig {
        dir: dir.clone(),
        max_file_bytes: 280,
        retention_days: 30,
    });

    let db = Connection::open_in_memory().unwrap();
    for i in 1..=4 {
        let entry = log_execution(
            &db,
            &NewAuditLogEntry {
                correlation_id: format!("corr-{i}"),
                query_text: format!("select {i} as valor from dbo.Clientes with (nolock)"),
                database: Some("SequeleiDev".to_string()),
                status: AuditStatus::Success,
                duration_ms: i * 10,
                rows_affected: Some(i),
                error_message: None,
            },
        )
        .unwrap();

        logger.append(&entry).expect("deve gravar linha JSONL");
    }

    let files: Vec<_> = fs::read_dir(&dir)
        .expect("ler diretório de logs")
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();

    assert!(
        files.iter().any(|name| name == "audit.jsonl"),
        "arquivo ativo audit.jsonl deve existir"
    );
    let rotated_count = files
        .iter()
        .filter(|name| name.starts_with("audit-") && name.ends_with(".jsonl"))
        .count();
    assert!(
        rotated_count >= 1,
        "rotação deve criar pelo menos um arquivo audit-*.jsonl (encontrados: {files:?})"
    );

    // Valida formato JSON estruturado com correlationId
    let active_content = fs::read_to_string(logger.active_log_path()).unwrap();
    for line in active_content.lines() {
        let parsed: serde_json::Value = serde_json::from_str(line).expect("linha JSON válida");
        assert!(parsed.get("correlationId").and_then(|v| v.as_str()).is_some());
        assert!(parsed.get("status").and_then(|v| v.as_str()).is_some());
        assert!(parsed.get("createdAt").and_then(|v| v.as_str()).is_some());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn log_execution_redacts_password_and_secret_literals_before_persisting() {
    let db = Connection::open_in_memory().expect("SQLite em memória");
    init_audit_log_schema(&db).expect("schema de auditoria");

    let saved = log_execution(
        &db,
        &NewAuditLogEntry {
            correlation_id: "exec-secret-1".to_string(),
            query_text: "CREATE LOGIN app_user WITH PASSWORD = N'Super''Secret#99', CHECK_POLICY = ON; CREATE CREDENTIAL c WITH SECRET = 'Tok123';"
                .to_string(),
            database: Some("master".to_string()),
            status: AuditStatus::Success,
            duration_ms: 10,
            rows_affected: Some(0),
            error_message: None,
        },
    )
    .expect("deve persistir log redigido");

    assert!(!saved.query_text.contains("Super''Secret#99"));
    assert!(!saved.query_text.contains("Tok123"));
    assert!(saved.query_text.contains("PASSWORD = '[REDACTED]'"));
    assert!(saved.query_text.contains("SECRET = '[REDACTED]'"));

    let logs = query_execution_logs(&db, 5).unwrap();
    assert!(!logs[0].query_text.contains("Super''Secret#99"));
}

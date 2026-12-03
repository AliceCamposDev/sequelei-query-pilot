use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use rusqlite::Connection;
use sequelei_desktop::{
    init_audit_log_schema, init_chat_history_schema, init_saved_queries_schema,
    is_strictly_read_only_sql, list_saved_query_versions, load_chat_backup_config, log_execution,
    maybe_run_chat_backup, parse_showplan_xml, redact_sql_secrets, resolve_chat_backup_dir,
    resolve_export_path, save_chat_backup_config, save_chat_message, save_query,
    send_agent_message_with_transport, stream_http_sse_over_io, validate_showplan_sql,
    AgentChatError, AgentChatMessage, AgentTransport, AuditStatus, AuthMethod, ChatBackupConfig,
    ChatHistoryError, ConnectionEnvironment, ConnectionManager, ConnectionManagerError,
    ConnectionOptions, CreateAuthPayload, CreateConnectionPayload, CredentialStore,
    ExecutionRegistry, FileExportError, InMemoryCredentialBackend, NewAuditLogEntry,
    PersistedChatMessage, RawSseChunk, SaveQueryPayload, SendAgentMessagePayload, SqlValue,
};
use tiberius::numeric::Numeric;
use tiberius::ColumnData;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    std::env::temp_dir().join(format!("sequelei-sec-{prefix}-{nanos}"))
}

#[test]
fn read_only_sql_blocks_quoted_identifier_nested_comment_and_verb_bypasses() {
    assert!(!is_strictly_read_only_sql(
        r#"SELECT 1 AS "("; DROP TABLE dbo.Clientes;"#
    ));
    assert!(!is_strictly_read_only_sql(
        "SELECT /* outer /* inner */ ( */ 1; DELETE FROM dbo.Clientes"
    ));
    assert!(!is_strictly_read_only_sql(
        r#"SELECT 1 AS "from" INTO dbo.Copia FROM dbo.Clientes"#
    ));
    assert!(!is_strictly_read_only_sql("WAITFOR DELAY '00:00:05'"));
    assert!(!is_strictly_read_only_sql(
        "DISABLE TRIGGER ALL ON dbo.Clientes"
    ));
    assert!(!is_strictly_read_only_sql("COMMIT TRANSACTION"));
    assert!(!is_strictly_read_only_sql("ROLLBACK"));
    assert!(!is_strictly_read_only_sql(
        "SELECT * FROM OPENQUERY(LINKED_SRV, 'DELETE FROM T')"
    ));

    // Consultas legítimas com acentos e identificadores cotados continuam permitidas
    assert!(is_strictly_read_only_sql(
        r#"SELECT Id, Nome AS "Descrição" FROM dbo.[Clientes Ativos] WITH (NOLOCK)"#
    ));
}

#[test]
fn showplan_validation_and_xml_parsing_handle_utf8_bypasses_and_nan() {
    // Não deve entrar em pânico com UTF-8 multibyte (bug de slice por byte `[..2]`)
    assert!(validate_showplan_sql("-- título\nSELECT 'ção' FROM dbo.Clientes").is_ok());
    assert!(validate_showplan_sql("SELECT 'á'").is_ok());

    // Bypasses com identificador entre aspas duplas e comentário aninhado são bloqueados
    assert!(validate_showplan_sql(r#"SELECT 1 AS "'"; DROP TABLE dbo.Clientes"#).is_err());
    assert!(
        validate_showplan_sql("SELECT /* /* */ */ 1; DELETE FROM dbo.Clientes").is_err()
    );

    // Valores NaN/Infinity no XML não produzem NaN no plano retornado
    let xml = r#"<ShowPlanXML><RelOp NodeId='0' PhysicalOp='Table Scan' LogicalOp='Table Scan' EstimateRows='NaN' EstimatedTotalSubtreeCost='Infinity' EstimatedCPU='NaN' EstimatedIO='0.5'></RelOp></ShowPlanXML>"#;
    let plan = parse_showplan_xml(xml).expect("deve parsear XML com atributos em aspas simples");
    assert!(plan.total_cost.is_finite());
    assert!(plan.operators[0].cost_percent.is_finite());
    assert_eq!(plan.operators[0].estimate_rows, 0.0);
    assert_eq!(plan.operators[0].subtree_cost, 0.0);
}

#[test]
fn connection_security_hardening_remote_host_debug_redaction_and_prod_cert() {
    let spoofed = ConnectionOptions {
        host: "127.evil.com".to_string(),
        port: 1433,
        database: None,
        auth: AuthMethod::WindowsSspi,
        encrypt: false,
        trust_server_certificate: false,
        connection_timeout: None,
    };
    assert!(spoofed.is_remote(), "127.evil.com deve ser tratado como host remoto");
    assert!(spoofed.validate_tls_policy().is_err());

    let ipv6_local = ConnectionOptions {
        host: "[::1]".to_string(),
        port: 1433,
        database: None,
        auth: AuthMethod::WindowsSspi,
        encrypt: false,
        trust_server_certificate: false,
        connection_timeout: None,
    };
    assert!(!ipv6_local.is_remote());

    let payload = CreateConnectionPayload {
        name: "Prod".to_string(),
        host: "sql.prod.empresa.com".to_string(),
        port: Some(1433),
        database: Some("ERP".to_string()),
        auth: CreateAuthPayload::Sql {
            user: "sa".to_string(),
            password: "TopSecretPassword!99".to_string(),
        },
        encrypt: Some(true),
        trust_server_certificate: Some(true),
        environment: Some(ConnectionEnvironment::Production),
    };

    let debug_text = format!("{payload:?}");
    assert!(
        !debug_text.contains("TopSecretPassword!99"),
        "Debug de CreateConnectionPayload nunca deve expor a senha"
    );
    assert!(debug_text.contains("[REDACTED]"));

    // TrustServerCertificate em produção remota deve ser bloqueado
    let db = Connection::open_in_memory().unwrap();
    ConnectionManager::<InMemoryCredentialBackend>::init_schema(&db).unwrap();
    let manager = ConnectionManager::new(CredentialStore::new(
        "com.sequelei.test",
        InMemoryCredentialBackend::new(),
    ));
    let err = manager
        .create_connection(&db, payload)
        .expect_err("TrustServerCertificate em produção remota deve falhar");
    assert!(matches!(err, ConnectionManagerError::Validation(_)));

    // Ambiente desconhecido/corrompido em base legada faz fail-safe para Production
    let legacy_db = Connection::open_in_memory().unwrap();
    legacy_db
        .execute(
            "CREATE TABLE connection (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
                port INTEGER NOT NULL, database TEXT, auth_type TEXT NOT NULL,
                username TEXT, encrypt INTEGER NOT NULL, trust_server_certificate INTEGER NOT NULL,
                environment TEXT NOT NULL, created_at TEXT NOT NULL
            )",
            [],
        )
        .unwrap();
    legacy_db
        .execute(
            "INSERT INTO connection VALUES ('c1', 'Legada', 'sql.corp', 1433, NULL, 'windows_sspi', NULL, 1, 0, 'corrupted_env', '2026-01-01')",
            [],
        )
        .unwrap();
    let list = manager.list_connections(&legacy_db).unwrap();
    assert_eq!(list[0].environment, ConnectionEnvironment::Production);
}

#[test]
fn negative_tiberius_numeric_formats_cleanly() {
    let neg = SqlValue::from(ColumnData::Numeric(Some(Numeric::new_with_scale(-1234, 2))));
    assert_eq!(neg, SqlValue::Decimal("-12.34".to_string()));

    let small_neg = SqlValue::from(ColumnData::Numeric(Some(Numeric::new_with_scale(-5, 2))));
    assert_eq!(small_neg, SqlValue::Decimal("-0.05".to_string()));

    let pos = SqlValue::from(ColumnData::Numeric(Some(Numeric::new_with_scale(4200, 2))));
    assert_eq!(pos, SqlValue::Decimal("42.00".to_string()));
}

#[test]
fn file_export_blocks_windows_reserved_names_executables_and_trailing_dots() {
    let base = unique_temp_dir("export-sec");
    for bad in [
        "CON.csv",
        "nul.json",
        "COM1.txt",
        "LPT9",
        "payload.exe",
        "script.ps1",
        "runner.bat",
        "relatorio.csv.",
        "relatorio.csv ",
    ] {
        assert!(
            matches!(
                resolve_export_path(&base, bad),
                Err(FileExportError::InvalidPath(_))
            ),
            "deveria rejeitar nome inseguro '{bad}'"
        );
    }

    // Nomes com acentos em português são permitidos
    let ok = resolve_export_path(&base, "relatório_vendas_2026.csv")
        .expect("nome UTF-8 seguro deve ser aceito");
    assert!(ok.ends_with("relatório_vendas_2026.csv"));
}

#[test]
fn audit_log_redacts_compound_secret_identifiers_comments_and_error_messages() {
    let redacted = redact_sql_secrets(
        "ALTER LOGIN app WITH PASSWORD /* c */ = 'Nova#1', OLD_PASSWORD = N'Antiga#0'; EXEC sp_addlinkedsrvlogin @rmtpassword = 'Linked#2', @api_key = 'Key#3';",
    );
    assert!(!redacted.contains("Nova#1"));
    assert!(!redacted.contains("Antiga#0"));
    assert!(!redacted.contains("Linked#2"));
    assert!(!redacted.contains("Key#3"));

    let db = Connection::open_in_memory().unwrap();
    init_audit_log_schema(&db).unwrap();
    let saved = log_execution(
        &db,
        &NewAuditLogEntry {
            correlation_id: "corr-err-secret".to_string(),
            query_text: "SELECT 1".to_string(),
            database: Some("master".to_string()),
            status: AuditStatus::Error,
            duration_ms: 4,
            rows_affected: None,
            error_message: Some("Falha perto de PASSWORD = 'LeakInError#99'".to_string()),
        },
    )
    .unwrap();
    assert!(!saved.error_message.as_deref().unwrap_or("").contains("LeakInError#99"));
    assert!(saved
        .error_message
        .as_deref()
        .unwrap_or("")
        .contains("'[REDACTED]'"));
}

#[test]
fn saved_queries_metadata_only_update_does_not_create_duplicate_version() {
    let db = Connection::open_in_memory().unwrap();
    init_saved_queries_schema(&db).unwrap();

    let created = save_query(
        &db,
        SaveQueryPayload {
            id: None,
            name: "Original".to_string(),
            description: None,
            folder: Some("A".to_string()),
            sql: "select top 10 * from dbo.Clientes with (nolock);".to_string(),
        },
    )
    .unwrap();
    assert_eq!(created.version_count, 1);

    // Renomear e mover pasta sem alterar SQL não cria versão redundante
    let renamed = save_query(
        &db,
        SaveQueryPayload {
            id: Some(created.id.clone()),
            name: "Renomeada".to_string(),
            description: Some("Nova descrição".to_string()),
            folder: Some("B".to_string()),
            sql: "select top 10 * from dbo.Clientes with (nolock);".to_string(),
        },
    )
    .unwrap();
    assert_eq!(renamed.version_count, 1);
    assert_eq!(list_saved_query_versions(&db, &created.id).unwrap().len(), 1);
}

#[test]
fn chat_backup_preserves_metadata_prevents_storm_and_blocks_reserved_dirs() {
    let dir = unique_temp_dir("chat-sec");
    fs::create_dir_all(&dir).unwrap();
    let db = Connection::open_in_memory().unwrap();
    init_chat_history_schema(&db).unwrap();

    assert!(matches!(
        resolve_chat_backup_dir(&dir, "CON"),
        Err(ChatHistoryError::InvalidConfig(_))
    ));
    assert!(matches!(
        resolve_chat_backup_dir(&dir, r"\windows\temp"),
        Err(ChatHistoryError::InvalidConfig(_))
    ));

    save_chat_backup_config(
        &db,
        &ChatBackupConfig {
            enabled: true,
            interval_minutes: 60,
            max_bytes: 180,
            folder: "backups".to_string(),
            last_backup_at: None,
            last_backup_epoch_secs: 0,
        },
    )
    .unwrap();

    save_chat_message(
        &db,
        &PersistedChatMessage {
            id: "m1".to_string(),
            role: "user".to_string(),
            text: "Mensagem suficientemente longa para ultrapassar com segurança o limite de 180 bytes configurado para disparo de backup automático por tamanho do histórico.".to_string(),
            sql_blocks: vec![],
            model: None,
            provider: None,
            reconnected: false,
            error: None,
            feedback: None,
            timestamp: "10:00:00".to_string(),
        },
    )
    .unwrap();

    // Primeiro disparo por size_limit
    let first = maybe_run_chat_backup(&db, &dir, 1_764_800_000)
        .unwrap()
        .expect("primeiro backup deve disparar");
    assert_eq!(first.trigger_reason, "size_limit");

    // Salvar config a partir da tela Settings (epoch=0, last_at=None) preserva timestamp do último backup
    let preserved = save_chat_backup_config(
        &db,
        &ChatBackupConfig {
            enabled: true,
            interval_minutes: 60,
            max_bytes: 180,
            folder: "backups".to_string(),
            last_backup_at: None,
            last_backup_epoch_secs: 0,
        },
    )
    .unwrap();
    assert_eq!(preserved.last_backup_epoch_secs, 1_764_800_000);
    assert!(preserved.last_backup_at.is_some());

    // Segunda chamada imediata sem crescimento de +max_bytes NÃO dispara tempestade de backups
    assert!(maybe_run_chat_backup(&db, &dir, 1_764_800_005)
        .unwrap()
        .is_none());

    // Timestamp absurdo não causa panic em UNIX_EPOCH + Duration
    let _ = maybe_run_chat_backup(&db, &dir, u64::MAX).unwrap();
    assert!(load_chat_backup_config(&db).unwrap().last_backup_at.is_some());

    let _ = fs::remove_dir_all(&dir);
}

struct DuplexWireTransport {
    attempts: Arc<AtomicUsize>,
    mode: &'static str,
}

#[async_trait]
impl AgentTransport for DuplexWireTransport {
    async fn stream_chat(
        &self,
        _payload: &SendAgentMessagePayload,
        on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
    ) -> Result<(), AgentChatError> {
        let hit = self.attempts.fetch_add(1, Ordering::SeqCst);
        let (client, mut server) = tokio::io::duplex(4096);
        let mode = self.mode;

        let server_task = tokio::spawn(async move {
            let mut req_buf = [0u8; 1024];
            let _ = server.read(&mut req_buf).await;

            if mode == "429" {
                let resp = "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: 22\r\n\r\n{\"error\":\"rate limit\"}";
                server.write_all(resp.as_bytes()).await.unwrap();
                return;
            }

            if hit == 0 {
                // Primeira tentativa fecha imediatamente (EOF) -> erro retryável de transporte
                drop(server);
                return;
            }

            // Segunda tentativa envia 'ç' (0xC3 0xA7) dividido entre dois chunks HTTP
            let payload_line = "data: {\"text\":\"ação\",\"done\":true,\"model\":\"gemini-3.8-flash\",\"provider\":\"gemini\"}\n\n";
            let raw_bytes = payload_line.as_bytes();
            let c3_pos = raw_bytes.iter().position(|&b| b == 0xC3).unwrap();
            let part1 = &raw_bytes[..=c3_pos];
            let part2 = &raw_bytes[c3_pos + 1..];

            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
            server.write_all(header.as_bytes()).await.unwrap();
            server
                .write_all(format!("{:x}\r\n", part1.len()).as_bytes())
                .await
                .unwrap();
            server.write_all(part1).await.unwrap();
            server.write_all(b"\r\n").await.unwrap();
            server
                .write_all(format!("{:x}\r\n", part2.len()).as_bytes())
                .await
                .unwrap();
            server.write_all(part2).await.unwrap();
            server.write_all(b"\r\n0\r\n\r\n").await.unwrap();
        });

        let req = "POST /v1/chat/stream HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nContent-Length: 2\r\n\r\n{}";
        let res = stream_http_sse_over_io(client, req, Duration::from_secs(5), on_chunk).await;
        let _ = server_task.await;
        res
    }
}

#[tokio::test]
async fn http_agent_transport_decodes_split_utf8_chunks_and_retries_premature_eof() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let transport = DuplexWireTransport {
        attempts: Arc::clone(&attempts),
        mode: "eof-then-split-utf8",
    };

    let payload = SendAgentMessagePayload {
        request_id: Some("utf8-split".to_string()),
        messages: vec![AgentChatMessage {
            role: "user".to_string(),
            content: "teste".to_string(),
        }],
        system_instruction: None,
        task: None,
        model: None,
    };

    let response = send_agent_message_with_transport(
        &transport,
        &payload,
        1,
        Duration::from_millis(5),
        |_| {},
    )
    .await
    .expect("deve reconectar após EOF e decodificar UTF-8 fatiado");

    assert_eq!(response.attempts, 2);
    assert_eq!(response.text, "ação");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn http_agent_transport_does_not_retry_http_429() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let transport = DuplexWireTransport {
        attempts: Arc::clone(&attempts),
        mode: "429",
    };

    let payload = SendAgentMessagePayload {
        request_id: Some("rate-limit-req".to_string()),
        messages: vec![AgentChatMessage {
            role: "user".to_string(),
            content: "teste".to_string(),
        }],
        system_instruction: None,
        task: None,
        model: None,
    };

    let err = send_agent_message_with_transport(
        &transport,
        &payload,
        1,
        Duration::from_millis(5),
        |_| {},
    )
    .await
    .expect_err("429 deve retornar erro imediatamente");

    assert!(matches!(err, AgentChatError::HttpStatus { status: 429, .. }));
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

#[test]
fn execution_registry_tracks_active_tokens_cleanly() {
    let registry = ExecutionRegistry::new();
    let (id1, tok1) = registry.register(Some("dup-id".to_string()));
    let (id2, tok2) = registry.register(Some("dup-id".to_string()));
    assert_eq!(id1, "dup-id");
    assert_eq!(id2, "dup-id");
    assert!(registry.cancel("dup-id"));
    assert!(tok2.is_cancelled());
    assert!(!tok1.is_cancelled());
}

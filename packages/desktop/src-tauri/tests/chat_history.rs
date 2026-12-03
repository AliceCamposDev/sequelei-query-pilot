use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sequelei_desktop::{
    clear_chat_history, init_chat_history_schema, load_chat_backup_config, load_chat_history,
    maybe_run_chat_backup, resolve_chat_backup_dir, save_chat_backup_config, save_chat_message,
    set_chat_feedback, ChatBackupConfig, ChatBackupDocument, ChatFeedbackRating, ChatHistoryError,
    PersistedChatMessage, CHAT_BACKUP_SCHEMA_VERSION,
};

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    std::env::temp_dir().join(format!("sequelei-{prefix}-{nanos}"))
}

#[test]
fn persists_chat_history_and_feedback_across_reopen_and_clears_cleanly() {
    let dir = unique_temp_dir("chat-db");
    fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("sequelei.db");

    {
        let db = Connection::open(&db_path).unwrap();
        init_chat_history_schema(&db).unwrap();

        save_chat_message(
            &db,
            &PersistedChatMessage {
                id: "u-1".to_string(),
                role: "user".to_string(),
                text: "Faturamento por cidade".to_string(),
                sql_blocks: vec![],
                model: None,
                provider: None,
                reconnected: false,
                error: None,
                feedback: None,
                timestamp: "14:00:01".to_string(),
            },
        )
        .unwrap();

        save_chat_message(
            &db,
            &PersistedChatMessage {
                id: "a-1".to_string(),
                role: "assistant".to_string(),
                text: "```sql\nselect Cidade, sum(Total) from dbo.Pedidos with (nolock) group by Cidade;\n```"
                    .to_string(),
                sql_blocks: vec![
                    "select Cidade, sum(Total) from dbo.Pedidos with (nolock) group by Cidade;"
                        .to_string(),
                ],
                model: Some("gemini-3.8-flash".to_string()),
                provider: Some("gemini".to_string()),
                reconnected: false,
                error: None,
                feedback: None,
                timestamp: "14:00:02".to_string(),
            },
        )
        .unwrap();

        set_chat_feedback(&db, "a-1", Some(ChatFeedbackRating::Up)).unwrap();
    }

    // Reabre o banco simulando reload do app
    let db = Connection::open(&db_path).unwrap();
    let restored = load_chat_history(&db).unwrap();
    assert_eq!(restored.len(), 2);
    assert_eq!(restored[0].id, "u-1");
    assert_eq!(restored[1].id, "a-1");
    assert_eq!(restored[1].feedback, Some(ChatFeedbackRating::Up));
    assert_eq!(restored[1].sql_blocks.len(), 1);

    // Atualiza feedback para Down e depois limpa conversa
    set_chat_feedback(&db, "a-1", Some(ChatFeedbackRating::Down)).unwrap();
    assert_eq!(
        load_chat_history(&db).unwrap()[1].feedback,
        Some(ChatFeedbackRating::Down)
    );

    clear_chat_history(&db).unwrap();
    assert!(load_chat_history(&db).unwrap().is_empty());

    drop(db);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn auto_backup_generates_json_file_when_size_limit_or_interval_is_reached() {
    let dir = unique_temp_dir("chat-backup");
    fs::create_dir_all(&dir).unwrap();
    let db = Connection::open_in_memory().unwrap();
    init_chat_history_schema(&db).unwrap();

    // Configura limite baixo (256 bytes) e intervalo de 30 minutos
    let saved_cfg = save_chat_backup_config(
        &db,
        &ChatBackupConfig {
            enabled: true,
            interval_minutes: 30,
            max_bytes: 256,
            folder: "backups/chat".to_string(),
            last_backup_at: None,
            last_backup_epoch_secs: 0,
        },
    )
    .unwrap();
    assert_eq!(saved_cfg.max_bytes, 256);
    assert_eq!(saved_cfg.interval_minutes, 30);

    // Adiciona mensagens suficientes para ultrapassar 256 bytes
    for idx in 1..=3 {
        save_chat_message(
            &db,
            &PersistedChatMessage {
                id: format!("msg-{idx}"),
                role: if idx % 2 == 1 { "user" } else { "assistant" }.to_string(),
                text: format!("Consulta de análise financeira número {idx} com texto suficiente para atingir o teto de bytes."),
                sql_blocks: vec!["select top 10 * from dbo.Pedidos with (nolock);".to_string()],
                model: Some("gemini-3.8-flash".to_string()),
                provider: Some("gemini".to_string()),
                reconnected: false,
                error: None,
                feedback: if idx == 2 { Some(ChatFeedbackRating::Up) } else { None },
                timestamp: "15:10:00".to_string(),
            },
        )
        .unwrap();
    }

    let report = maybe_run_chat_backup(&db, &dir, 1_764_700_000)
        .unwrap()
        .expect("backup deve ser gerado ao atingir max_bytes");

    assert_eq!(report.trigger_reason, "size_limit");
    assert_eq!(report.message_count, 3);
    assert!(report.bytes_written > 0);

    let backup_content = fs::read_to_string(&report.file_path).expect("arquivo de backup deve existir");
    let parsed: ChatBackupDocument = serde_json::from_str(&backup_content).unwrap();
    assert_eq!(parsed.schema_version, CHAT_BACKUP_SCHEMA_VERSION);
    assert_eq!(parsed.message_count, 3);
    assert_eq!(parsed.messages[1].feedback, Some(ChatFeedbackRating::Up));

    // Aumenta limite de tamanho para testar disparo por tempo (interval_minutes)
    let mut cfg = load_chat_backup_config(&db).unwrap();
    cfg.max_bytes = 10_000_000;
    save_chat_backup_config(&db, &cfg).unwrap();

    // Antes dos 30 minutos: não gera backup
    assert!(maybe_run_chat_backup(&db, &dir, 1_764_700_600)
        .unwrap()
        .is_none());

    // Após 30 minutos (1800s): gera backup por intervalo
    let interval_report = maybe_run_chat_backup(&db, &dir, 1_764_702_000)
        .unwrap()
        .expect("backup deve disparar após intervalo configurado");
    assert_eq!(interval_report.trigger_reason, "interval");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn backup_folder_rejects_traversal_and_absolute_paths() {
    let base = unique_temp_dir("chat-backup-bad");
    assert!(matches!(
        resolve_chat_backup_dir(&base, "../fora"),
        Err(ChatHistoryError::InvalidConfig(_))
    ));
    assert!(matches!(
        resolve_chat_backup_dir(&base, r"C:\Windows\Temp"),
        Err(ChatHistoryError::InvalidConfig(_))
    ));
    assert!(matches!(
        resolve_chat_backup_dir(&base, "/etc/backups"),
        Err(ChatHistoryError::InvalidConfig(_))
    ));
}

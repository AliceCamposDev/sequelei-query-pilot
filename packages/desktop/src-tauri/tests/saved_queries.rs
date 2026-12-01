use rusqlite::Connection;
use sequelei_desktop::{
    delete_saved_query, init_saved_queries_schema, list_saved_queries, list_saved_query_versions,
    save_query, SaveQueryPayload, SavedQueryError, MAX_SAVED_QUERY_VERSIONS,
};

#[test]
fn save_query_creates_record_lists_updates_and_deletes_in_saved_query() {
    let db = Connection::open_in_memory().expect("SQLite em memória");
    init_saved_queries_schema(&db).expect("schema saved_query");

    let created = save_query(
        &db,
        SaveQueryPayload {
            id: None,
            name: "Clientes ativos".to_string(),
            description: Some("Lista clientes ativos do mês".to_string()),
            folder: Some("Comercial".to_string()),
            sql: "select * from dbo.Clientes with (nolock) where Ativo = 1;".to_string(),
        },
    )
    .expect("deve criar registro em saved_query");

    assert_eq!(created.name, "Clientes ativos");
    assert_eq!(created.folder.as_deref(), Some("Comercial"));
    assert_eq!(created.version_count, 1);

    let list = list_saved_queries(&db).expect("deve listar queries salvas");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, created.id);
    assert_eq!(list[0].sql, created.sql);

    // Atualiza a mesma query
    let updated = save_query(
        &db,
        SaveQueryPayload {
            id: Some(created.id.clone()),
            name: "Clientes ativos v2".to_string(),
            description: None,
            folder: Some("Comercial".to_string()),
            sql: "select top 100 * from dbo.Clientes with (nolock) where Ativo = 1;".to_string(),
        },
    )
    .expect("deve atualizar query existente");

    assert_eq!(updated.id, created.id);
    assert_eq!(updated.version_count, 2);
    assert_eq!(list_saved_queries(&db).unwrap().len(), 1);

    // Remove e valida exclusão
    delete_saved_query(&db, &created.id).expect("deve excluir query salva");
    assert!(list_saved_queries(&db).unwrap().is_empty());
    assert!(list_saved_query_versions(&db, &created.id)
        .unwrap()
        .is_empty());

    let err = delete_saved_query(&db, &created.id).expect_err("segunda exclusão deve dar NotFound");
    assert!(matches!(err, SavedQueryError::NotFound(_)));
}

#[test]
fn save_query_lightweight_versioning_keeps_only_last_10_versions() {
    let db = Connection::open_in_memory().expect("SQLite em memória");
    init_saved_queries_schema(&db).expect("schema saved_query");

    let mut current_id: Option<String> = None;
    for version in 1..=14 {
        let saved = save_query(
            &db,
            SaveQueryPayload {
                id: current_id.clone(),
                name: "Relatório diário".to_string(),
                description: None,
                folder: None,
                sql: format!("select {version} as versao;"),
            },
        )
        .expect("deve salvar versão");
        current_id = Some(saved.id);
    }

    let query_id = current_id.unwrap();
    let versions = list_saved_query_versions(&db, &query_id).expect("deve listar versões");

    assert_eq!(versions.len(), MAX_SAVED_QUERY_VERSIONS);
    assert_eq!(versions.len(), 10);
    // Mais recente primeiro: versões 14 até 5
    assert_eq!(versions[0].version_number, 14);
    assert_eq!(versions[0].sql, "select 14 as versao;");
    assert_eq!(versions[9].version_number, 5);
    assert_eq!(versions[9].sql, "select 5 as versao;");
}

#[test]
fn save_query_rejects_empty_name_or_sql() {
    let db = Connection::open_in_memory().unwrap();

    let empty_name = save_query(
        &db,
        SaveQueryPayload {
            id: None,
            name: "   ".to_string(),
            description: None,
            folder: None,
            sql: "select 1".to_string(),
        },
    )
    .expect_err("nome vazio deve falhar");
    assert!(matches!(empty_name, SavedQueryError::EmptyName));

    let empty_sql = save_query(
        &db,
        SaveQueryPayload {
            id: None,
            name: "Vazia".to_string(),
            description: None,
            folder: None,
            sql: "   ".to_string(),
        },
    )
    .expect_err("sql vazio deve falhar");
    assert!(matches!(empty_sql, SavedQueryError::EmptySql));
}

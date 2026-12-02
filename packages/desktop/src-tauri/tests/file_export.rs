use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use sequelei_desktop::{resolve_export_path, save_file_to_disk, FileExportError};

fn unique_temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    std::env::temp_dir().join(format!("sequelei-{prefix}-{nanos}"))
}

#[test]
fn save_file_preserves_utf8_bom_for_csv_and_types_for_json() {
    let base = unique_temp_dir("export-ok");
    let csv_path = resolve_export_path(&base, "query_1_20261125-235900.csv")
        .expect("caminho relativo válido");

    let csv_content = "\u{FEFF}id,nome\r\n1,João\r\n";
    let written_csv = save_file_to_disk(&csv_path, csv_content).expect("deve gravar CSV");

    let raw_bytes = fs::read(&written_csv).expect("deve ler CSV gravado");
    assert_eq!(&raw_bytes[..3], &[0xEF, 0xBB, 0xBF], "BOM UTF-8 preservado");
    assert_eq!(String::from_utf8(raw_bytes).unwrap(), csv_content);

    let json_path = resolve_export_path(&base, "query_1_20261125-235900.json")
        .expect("caminho JSON válido");
    let json_content = r#"[{"id":1,"ativo":true,"saldo":null}]"#;
    let written_json = save_file_to_disk(&json_path, json_content).expect("deve gravar JSON");
    assert_eq!(fs::read_to_string(written_json).unwrap(), json_content);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn resolve_export_path_rejects_empty_traversal_and_absolute_paths() {
    let base = unique_temp_dir("export-bad");

    let empty_err = resolve_export_path(&base, "   ").expect_err("deve rejeitar caminho vazio");
    assert!(matches!(empty_err, FileExportError::InvalidPath(_)));

    let traversal_err = resolve_export_path(&base, "../fora.csv")
        .expect_err("deve rejeitar path traversal relativo");
    assert!(matches!(traversal_err, FileExportError::InvalidPath(_)));

    let win_abs = resolve_export_path(&base, r"C:\Windows\Temp\evil.csv")
        .expect_err("deve rejeitar caminho absoluto Windows");
    assert!(matches!(win_abs, FileExportError::InvalidPath(_)));

    let unix_abs = resolve_export_path(&base, "/etc/passwd")
        .expect_err("deve rejeitar caminho absoluto POSIX");
    assert!(matches!(unix_abs, FileExportError::InvalidPath(_)));

    let nested = resolve_export_path(&base, "sub/dir.csv")
        .expect_err("deve rejeitar subdiretórios em save_file");
    assert!(matches!(nested, FileExportError::InvalidPath(_)));
}

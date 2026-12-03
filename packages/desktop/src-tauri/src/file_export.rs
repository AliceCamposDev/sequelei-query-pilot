use std::fs;
use std::path::{Component, Path, PathBuf};

use thiserror::Error;

#[derive(Debug, Error)]
pub enum FileExportError {
    #[error("caminho de exportação inválido: {0}")]
    InvalidPath(String),

    #[error("erro de I/O ao salvar arquivo: {0}")]
    Io(#[from] std::io::Error),
}

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

const BLOCKED_EXECUTABLE_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "com", "ps1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "lnk", "scr",
    "msi", "msp", "dll", "cpl", "hta", "pif", "reg",
];

pub(crate) fn is_windows_reserved_name(segment: &str) -> bool {
    let base = segment
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    WINDOWS_RESERVED_NAMES.contains(&base.as_str())
}

/// Resolve um caminho de exportação estritamente dentro de `<base_dir>/exports/<arquivo>`,
/// rejeitando caminhos absolutos, separadores de diretório, nomes reservados Windows,
/// extensões executáveis, caracteres de controle e traversal (`..`).
pub fn resolve_export_path(base_dir: &Path, requested: &str) -> Result<PathBuf, FileExportError> {
    if requested.ends_with(' ') || requested.ends_with('.') {
        return Err(FileExportError::InvalidPath(
            "nome de arquivo não pode terminar com espaço ou ponto".to_string(),
        ));
    }
    let trimmed = requested.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(FileExportError::InvalidPath(
            "nome de arquivo vazio ou com caractere de controle".to_string(),
        ));
    }

    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':') {
        return Err(FileExportError::InvalidPath(
            "caminhos absolutos ou subdiretórios não são permitidos em save_file; informe apenas o nome do arquivo".to_string(),
        ));
    }

    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return Err(FileExportError::InvalidPath(
            "caminhos absolutos não são permitidos em save_file".to_string(),
        ));
    }

    let mut components = candidate.components();
    let file_name = match (components.next(), components.next()) {
        (Some(Component::Normal(part)), None) => part,
        _ => {
            return Err(FileExportError::InvalidPath(
                "caminho inválido: informe apenas um nome de arquivo sanitizado".to_string(),
            ));
        }
    };

    let name_str = file_name.to_string_lossy();
    if name_str == "."
        || name_str == ".."
        || name_str.ends_with('.')
        || name_str.ends_with(' ')
        || name_str.len() > 180
        || !name_str
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' '))
    {
        return Err(FileExportError::InvalidPath(
            "nome de arquivo contém caracteres não permitidos".to_string(),
        ));
    }

    if is_windows_reserved_name(&name_str) {
        return Err(FileExportError::InvalidPath(
            "nome de arquivo reservado pelo sistema operacional não é permitido".to_string(),
        ));
    }

    if let Some(ext) = Path::new(name_str.as_ref())
        .extension()
        .and_then(|e| e.to_str())
    {
        if BLOCKED_EXECUTABLE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()) {
            return Err(FileExportError::InvalidPath(format!(
                "extensão executável '.{ext}' não é permitida em exportações"
            )));
        }
    }

    Ok(base_dir.join("exports").join(file_name))
}

/// Grava conteúdo UTF-8 (preservando BOM quando presente) em disco, criando diretórios pais se necessário
/// e rejeitando links simbólicos no diretório ou destino.
pub fn save_file_to_disk(path: &Path, content: &str) -> Result<PathBuf, FileExportError> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(FileExportError::InvalidPath(
            "caminho vazio ou inválido".to_string(),
        ));
    }

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            if let Ok(meta) = fs::symlink_metadata(parent) {
                if meta.file_type().is_symlink() {
                    return Err(FileExportError::InvalidPath(
                        "diretório de exportação não pode ser um link simbólico".to_string(),
                    ));
                }
            }
            fs::create_dir_all(parent)?;
            if fs::symlink_metadata(parent)?.file_type().is_symlink() {
                return Err(FileExportError::InvalidPath(
                    "diretório de exportação não pode ser um link simbólico".to_string(),
                ));
            }
        }
    }

    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(FileExportError::InvalidPath(
                "arquivo de destino não pode ser um link simbólico".to_string(),
            ));
        }
    }

    fs::write(path, content.as_bytes())?;
    Ok(path.to_path_buf())
}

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

/// Resolve um caminho de exportação estritamente dentro de `<base_dir>/exports/<arquivo>`,
/// rejeitando caminhos absolutos, separadores de diretório, caracteres de controle e traversal (`..`).
pub fn resolve_export_path(base_dir: &Path, requested: &str) -> Result<PathBuf, FileExportError> {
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
        || name_str.len() > 180
        || !name_str
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' '))
    {
        return Err(FileExportError::InvalidPath(
            "nome de arquivo contém caracteres não permitidos".to_string(),
        ));
    }

    Ok(base_dir.join("exports").join(file_name))
}

/// Grava conteúdo UTF-8 (preservando BOM quando presente) em disco, criando diretórios pais se necessário.
pub fn save_file_to_disk(path: &Path, content: &str) -> Result<PathBuf, FileExportError> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(FileExportError::InvalidPath(
            "caminho vazio ou inválido".to_string(),
        ));
    }

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    fs::write(path, content.as_bytes())?;
    Ok(path.to_path_buf())
}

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

/// Resolve um caminho de exportação: caminhos absolutos são respeitados; nomes relativos
/// são gravados dentro de `<base_dir>/exports/` sem permitir traversal (`..`).
pub fn resolve_export_path(base_dir: &Path, requested: &str) -> Result<PathBuf, FileExportError> {
    let trimmed = requested.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(FileExportError::InvalidPath(
            "caminho vazio ou com caractere nulo".to_string(),
        ));
    }

    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return Ok(candidate.to_path_buf());
    }

    let mut clean_relative = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => clean_relative.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(FileExportError::InvalidPath(
                    "caminho relativo não pode escapar do diretório de exportação".to_string(),
                ));
            }
        }
    }

    if clean_relative.as_os_str().is_empty() {
        return Err(FileExportError::InvalidPath(
            "nome de arquivo ausente".to_string(),
        ));
    }

    Ok(base_dir.join("exports").join(clean_relative))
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

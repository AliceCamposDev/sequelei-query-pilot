use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::sql_connection::{SqlConnectionError, SqlExecutor};

/// Limiar percentual acima do qual um operador é destacado como custoso (Dia 51–52).
pub const EXPENSIVE_OPERATOR_THRESHOLD_PERCENT: f64 = 30.0;

#[derive(Debug, Error)]
pub enum ExecutionPlanError {
    #[error("SQL não pode estar vazio para obter o plano de execução")]
    EmptySql,

    #[error("SQL rejeitado para plano de execução estimado: {0}")]
    UnsafeSql(String),

    #[error(transparent)]
    Sql(#[from] SqlConnectionError),

    #[error("SQL Server não retornou XML de plano de execução")]
    MissingXml,

    #[error("XML de plano de execução inválido: {0}")]
    InvalidXml(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOperator {
    pub node_id: u32,
    pub physical_op: String,
    pub logical_op: String,
    pub description: String,
    pub estimate_rows: f64,
    pub subtree_cost: f64,
    pub self_cost: f64,
    pub cost_percent: f64,
    pub is_expensive: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlan {
    pub raw_xml: String,
    pub total_cost: f64,
    pub operators: Vec<PlanOperator>,
    pub index_suggestions: Vec<String>,
}

/// Valida que o SQL enviado ao plano de execução estimado não contém diretivas `SHOWPLAN*`,
/// separadores de lote `GO` nem múltiplos comandos separados por `;`.
pub fn validate_showplan_sql(sql: &str) -> Result<(), ExecutionPlanError> {
    if sql.trim().is_empty() {
        return Err(ExecutionPlanError::EmptySql);
    }

    let stripped = strip_sql_comments_and_strings(sql);

    // Rejeita separador de batch `GO` em linha própria (sem fatiamento inseguro em UTF-8 multi-byte)
    for line in stripped.lines() {
        let trimmed = line.trim();
        let bytes = trimmed.as_bytes();
        let is_go_with_count = bytes.len() > 2
            && bytes[..2].eq_ignore_ascii_case(b"go")
            && bytes[2].is_ascii_whitespace()
            && trimmed[3..].trim_start().chars().all(|c| c.is_ascii_digit());
        if trimmed.eq_ignore_ascii_case("go") || is_go_with_count {
            return Err(ExecutionPlanError::UnsafeSql(
                "múltiplos batches (GO) não são permitidos no plano de execução".to_string(),
            ));
        }
    }

    // Rejeita qualquer diretiva SHOWPLAN (ex.: SET SHOWPLAN_XML OFF, SHOWPLAN_ALL, SHOWPLAN_TEXT)
    let lower = stripped.to_ascii_lowercase();
    for word in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
        if word.starts_with("showplan") {
            return Err(ExecutionPlanError::UnsafeSql(
                "diretivas SET SHOWPLAN_* não são permitidas no plano de execução".to_string(),
            ));
        }
    }

    // Rejeita múltiplos comandos separados por `;` (permite apenas `;` final opcional)
    let non_empty_statements = stripped
        .split(';')
        .filter(|part| !part.trim().is_empty())
        .count();
    if non_empty_statements > 1 {
        return Err(ExecutionPlanError::UnsafeSql(
            "apenas uma instrução SQL por vez é permitida no plano de execução".to_string(),
        ));
    }

    Ok(())
}

fn strip_sql_comments_and_strings(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Comentário de bloco aninhado T-SQL `/* /* ... */ */`
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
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
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            out.push(' ');
            continue;
        }
        // Identificador entre aspas duplas `"..."` (evita confundir `'`/`--`/`/*` dentro de alias)
        if bytes[i] == b'"' {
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
            out.push(' ');
            continue;
        }
        // Identificador entre colchetes `[...]`
        if bytes[i] == b'[' {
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
            out.push(' ');
            continue;
        }
        if bytes[i] == b'\'' {
            i += 1;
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
            out.push(' ');
            continue;
        }

        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Obtém o plano de execução estimado executando `set showplan_xml on`,
/// rodando a query e garantindo `set showplan_xml off` ao final.
pub async fn get_execution_plan_with_executor<E: SqlExecutor>(
    executor: &mut E,
    sql: &str,
) -> Result<ExecutionPlan, ExecutionPlanError> {
    validate_showplan_sql(sql)?;

    executor.execute("set showplan_xml on").await?;
    let plan_query_result = executor.execute(sql).await;
    let disable_result = executor.execute("set showplan_xml off").await;

    let query_result = plan_query_result?;
    disable_result?;

    let xml = query_result
        .rows
        .iter()
        .flat_map(|row| row.iter())
        .find_map(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(ExecutionPlanError::MissingXml)?;

    parse_showplan_xml(xml)
}

struct RawRelOp {
    node_id: u32,
    physical_op: String,
    logical_op: String,
    description: String,
    estimate_rows: f64,
    subtree_cost: f64,
    estimated_cpu: Option<f64>,
    estimated_io: Option<f64>,
}

/// Extrai operadores, custos percentuais, descrições e sugestões de índice do XML Showplan do SQL Server.
pub fn parse_showplan_xml(xml: &str) -> Result<ExecutionPlan, ExecutionPlanError> {
    let trimmed = xml.trim();
    if trimmed.is_empty() || !trimmed.starts_with('<') {
        return Err(ExecutionPlanError::InvalidXml(
            "conteúdo não é XML bem-formado".to_string(),
        ));
    }

    let relop_positions: Vec<usize> = trimmed.match_indices("<RelOp").map(|(idx, _)| idx).collect();
    if relop_positions.is_empty() {
        return Err(ExecutionPlanError::InvalidXml(
            "nenhum operador <RelOp> encontrado no plano XML".to_string(),
        ));
    }

    let mut raw_ops = Vec::with_capacity(relop_positions.len());

    for (idx, &start) in relop_positions.iter().enumerate() {
        let rest = &trimmed[start..];
        let tag_end = rest.find('>').ok_or_else(|| {
            ExecutionPlanError::InvalidXml("tag <RelOp> sem fechamento '>'".to_string())
        })?;
        let tag_header = &rest[..=tag_end];

        let section_end = relop_positions
            .get(idx + 1)
            .copied()
            .unwrap_or(trimmed.len());
        let section = &trimmed[start..section_end];

        let node_id = extract_attr(tag_header, "NodeId")
            .and_then(|value| value.parse::<u32>().ok())
            .unwrap_or(idx as u32);
        let physical_op = extract_attr(tag_header, "PhysicalOp")
            .unwrap_or_else(|| "Unknown Operator".to_string());
        let logical_op =
            extract_attr(tag_header, "LogicalOp").unwrap_or_else(|| physical_op.clone());
        let estimate_rows = extract_attr(tag_header, "EstimateRows")
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        let subtree_cost = extract_attr(tag_header, "EstimatedTotalSubtreeCost")
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        let estimated_cpu = extract_attr(tag_header, "EstimatedCPU")
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0);
        let estimated_io = extract_attr(tag_header, "EstimatedIO")
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0);

        let description = build_operator_description(&physical_op, &logical_op, section);

        raw_ops.push(RawRelOp {
            node_id,
            physical_op,
            logical_op,
            description,
            estimate_rows,
            subtree_cost,
            estimated_cpu,
            estimated_io,
        });
    }

    let has_explicit_self_costs = raw_ops
        .iter()
        .any(|op| op.estimated_cpu.is_some() || op.estimated_io.is_some());

    let total_subtree_cost = raw_ops
        .iter()
        .map(|op| op.subtree_cost)
        .fold(0.0_f64, f64::max);

    let total_self_cost: f64 = if has_explicit_self_costs {
        raw_ops
            .iter()
            .map(|op| op.estimated_cpu.unwrap_or(0.0) + op.estimated_io.unwrap_or(0.0))
            .sum()
    } else {
        raw_ops.iter().map(|op| op.subtree_cost).sum()
    };

    let total_cost = if total_subtree_cost > 0.0 {
        total_subtree_cost
    } else {
        total_self_cost
    };

    let operators: Vec<PlanOperator> = raw_ops
        .into_iter()
        .map(|op| {
            let self_cost = if has_explicit_self_costs {
                op.estimated_cpu.unwrap_or(0.0) + op.estimated_io.unwrap_or(0.0)
            } else {
                op.subtree_cost
            };

            let raw_percent = if has_explicit_self_costs {
                if total_self_cost > 0.0 {
                    (self_cost / total_self_cost) * 100.0
                } else {
                    0.0
                }
            } else if total_cost > 0.0 {
                (op.subtree_cost / total_cost) * 100.0
            } else {
                0.0
            };

            let cost_percent = (raw_percent.clamp(0.0, 100.0) * 10.0).round() / 10.0;
            let is_expensive = cost_percent > EXPENSIVE_OPERATOR_THRESHOLD_PERCENT;

            PlanOperator {
                node_id: op.node_id,
                physical_op: op.physical_op,
                logical_op: op.logical_op,
                description: op.description,
                estimate_rows: op.estimate_rows,
                subtree_cost: op.subtree_cost,
                self_cost,
                cost_percent,
                is_expensive,
            }
        })
        .collect();

    let mut index_suggestions = extract_missing_index_suggestions(trimmed);
    if index_suggestions.is_empty() {
        for op in &operators {
            let lower = op.physical_op.to_lowercase();
            if op.is_expensive && (lower.contains("table scan") || lower.contains("index scan")) {
                index_suggestions.push(format!(
                    "Operador custoso ({}, {:.1}%): avalie criar ou ajustar índice para reduzir varredura.",
                    op.description, op.cost_percent
                ));
            }
        }
    }

    Ok(ExecutionPlan {
        raw_xml: trimmed.to_string(),
        total_cost,
        operators,
        index_suggestions,
    })
}

fn build_operator_description(physical_op: &str, logical_op: &str, section: &str) -> String {
    if let Some(obj_start) = section.find("<Object") {
        let obj_slice = &section[obj_start..];
        if let Some(obj_end) = obj_slice.find('>') {
            let obj_tag = &obj_slice[..=obj_end];
            let schema = extract_attr(obj_tag, "Schema");
            let table = extract_attr(obj_tag, "Table");
            let index = extract_attr(obj_tag, "Index");

            if let Some(table_name) = table {
                let qualified = match schema {
                    Some(s) if !s.is_empty() => format!("{s}.{table_name}"),
                    _ => table_name,
                };
                return match index {
                    Some(idx) if !idx.is_empty() => {
                        format!("{physical_op} em {qualified} ({idx})")
                    }
                    _ => format!("{physical_op} em {qualified}"),
                };
            }
        }
    }

    if physical_op.eq_ignore_ascii_case(logical_op) {
        physical_op.to_string()
    } else {
        format!("{physical_op} ({logical_op})")
    }
}

fn extract_missing_index_suggestions(xml: &str) -> Vec<String> {
    let mut suggestions = Vec::new();
    let mut cursor = 0usize;

    while let Some(rel_idx) = xml[cursor..].find("<MissingIndex ") {
        let start = cursor + rel_idx;
        let rest = &xml[start..];
        let Some(end_rel) = rest.find("</MissingIndex>") else {
            break;
        };
        let block = &rest[..end_rel];

        if let Some(header_end) = block.find('>') {
            let header = &block[..=header_end];
            let schema = extract_attr(header, "Schema").unwrap_or_default();
            let table = extract_attr(header, "Table").unwrap_or_default();
            let target = if schema.is_empty() {
                table
            } else {
                format!("{schema}.{table}")
            };

            let mut columns = Vec::new();
            let mut col_cursor = header_end;
            while let Some(col_rel) = block[col_cursor..].find("<Column ") {
                let col_start = col_cursor + col_rel;
                if let Some(col_end) = block[col_start..].find('>') {
                    let col_tag = &block[col_start..=col_start + col_end];
                    if let Some(col_name) = extract_attr(col_tag, "Name") {
                        columns.push(col_name);
                    }
                    col_cursor = col_start + col_end + 1;
                } else {
                    break;
                }
            }

            if !target.is_empty() {
                if columns.is_empty() {
                    suggestions.push(format!("Sugestão de índice em {target}"));
                } else {
                    suggestions.push(format!(
                        "Criar índice em {target} nas colunas ({})",
                        columns.join(", ")
                    ));
                }
            }
        }

        cursor = start + end_rel + "</MissingIndex>".len();
    }

    suggestions
}

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let name_bytes = name.as_bytes();
    let mut cursor = 0usize;

    while let Some(pos) = tag[cursor..].find(name) {
        let abs = cursor + pos;
        let preceded_by_ws = abs > 0 && bytes[abs - 1].is_ascii_whitespace();
        let eq_pos = abs + name_bytes.len();
        if preceded_by_ws && eq_pos + 1 < bytes.len() && bytes[eq_pos] == b'=' {
            let quote = bytes[eq_pos + 1];
            if quote == b'"' || quote == b'\'' {
                let val_start = eq_pos + 2;
                let rest = &tag[val_start..];
                if let Some(end) = rest.find(quote as char) {
                    return Some(unescape_xml(&rest[..end]));
                }
            }
        }
        cursor = abs + name_bytes.len();
    }
    None
}

fn unescape_xml(value: &str) -> String {
    value
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

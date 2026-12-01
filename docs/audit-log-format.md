# Formato de Auditoria e Logs Estruturados — Sequelei

Este documento define o formato oficial de auditoria de execuções SQL do **Sequelei** (`SEC-04`, DRG seção 8 e Roadmap Fase 3 — Dia 55).

## 1. Persistência Append-Only em SQLite (`execution_log`)

Toda execução de query disparada pelo comando Tauri `execute_query` é registrada de forma **append-only** na tabela `execution_log` em `<app_data_dir>/sequelei.db`, independentemente do desfecho (`success`, `error` ou `cancelled`).

```sql
CREATE TABLE IF NOT EXISTS execution_log (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    correlation_id TEXT NOT NULL,
    query_text     TEXT NOT NULL,
    database       TEXT,
    status         TEXT NOT NULL CHECK (status IN ('success', 'error', 'cancelled')),
    duration_ms    INTEGER NOT NULL,
    rows_affected  INTEGER,
    error_message  TEXT,
    created_at     TEXT NOT NULL
);
```

### Política de segurança (`SEC-04`)

- A tabela nunca recebe comandos `UPDATE` ou `DELETE` pelo código da aplicação.
- Nenhuma credencial, senha ou string de conexão sensível é persistida em `execution_log` ou nos arquivos rotativos.
- `correlation_id` corresponde ao `executionId` da consulta, permitindo correlacionar eventos de UI, chunks de streaming (`query-result-chunk`), SQLite e arquivos JSONL.

## 2. Arquivo Rotativo JSONL (`logs/audit.jsonl`)

Além do SQLite, cada execução é gravada como uma linha JSON estruturada (**JSON Lines**) em `<app_data_dir>/logs/audit.jsonl`.

### Campos do registro JSON

| Campo           | Tipo            | Obrigatório | Descrição                                                     |
| --------------- | --------------- | ----------- | ------------------------------------------------------------- |
| `id`            | `number`        | Sim         | Identificador sequencial gerado pelo SQLite (`execution_log`) |
| `correlationId` | `string`        | Sim         | ID de correlação único da execução (`executionId`)            |
| `queryText`     | `string`        | Sim         | Texto T-SQL submetido para execução                           |
| `database`      | `string \| null`| Não         | Nome do banco de dados ativo na conexão                       |
| `status`        | `string`        | Sim         | `"success"`, `"error"` ou `"cancelled"`                       |
| `durationMs`    | `number`        | Sim         | Duração total da execução em milissegundos                    |
| `rowsAffected`  | `number \| null`| Não         | Quantidade de linhas retornadas/afetadas                      |
| `errorMessage`  | `string \| null`| Não         | Mensagem de erro em caso de falha                             |
| `createdAt`     | `string`        | Sim         | Timestamp UTC em ISO-8601 (`YYYY-MM-DDTHH:MM:SS.mmmZ`)        |

### Exemplo de linha JSONL

```json
{"id":42,"correlationId":"exec-18f4b2-7","queryText":"select top 100 * from dbo.Clientes with (nolock)","database":"SequeleiDev","status":"success","durationMs":14,"rowsAffected":100,"errorMessage":null,"createdAt":"2026-11-25T23:58:12.401Z"}
```

## 3. Configuração de Rotação e Retenção

O componente `RotatingAuditLogger` (`packages/desktop/src-tauri/src/audit_log.rs`) aceita `LogRotationConfig`:

- `dir`: diretório onde `audit.jsonl` e arquivos rotacionados são gravados (padrão: `<app_data_dir>/logs`).
- `max_file_bytes`: tamanho máximo do arquivo ativo antes da rotação (padrão: `5 MiB` / `5_242_880` bytes).
- `retention_days`: dias de retenção para arquivos rotacionados (padrão: `30` dias).

Quando a gravação da próxima linha exceder `max_file_bytes`:

1. O arquivo ativo `audit.jsonl` é renomeado atomicamente para `audit-<epoch_ms>-<seq>.jsonl`.
2. Arquivos `audit-*.jsonl` mais antigos que `retention_days` são removidos automaticamente.
3. Um novo `audit.jsonl` é criado para receber o novo registro.

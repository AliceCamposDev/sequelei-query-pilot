# Formato de Backup do Histórico do Chat (`chat_history`)

Este documento descreve o formato JSON, os gatilhos automáticos e as regras de segurança do backup do histórico de conversas do assistente de IA no **Sequelei QueryPilot** (Dia 78–79).

---

## 1. Localização e segurança de diretórios

Todos os backups são gravados exclusivamente dentro do diretório de dados da aplicação (`<app_data_dir>`), sob uma subpasta **relativa** configurável (padrão: `chat-backups/`).

- Caminhos absolutos (`/etc`, `C:\...`), prefixos de unidade, segmentos de traversal (`..`) e caracteres de controle são rejeitados tanto no backend Rust (`resolve_chat_backup_dir` em `packages/desktop/src-tauri/src/chat_history.rs`) quanto na camada de serviço UI (`packages/ui/src/services/chatHistory.ts`).
- Nome padrão do arquivo gerado:

```text
<app_data_dir>/<folder>/chat-backup-<YYYY-MM-DDTHH-MM-SSZ>-<seq>.json
```

---

## 2. Gatilhos configuráveis (`chat_backup_config`)

A configuração é persistida na tabela SQLite `chat_backup_config` e ajustável pela UI do painel de chat (**Backup**):

| Campo | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | Ativa ou desativa o backup automático ao salvar mensagens. |
| `intervalMinutes` | `number` (`u64`) | `60` | Intervalo mínimo (em minutos, mínimo `1`) desde o último backup para disparar um backup por tempo (`triggerReason: "interval"`). |
| `maxBytes` | `number` (`u64`) | `1048576` (1 MiB) | Limite máximo de tamanho acumulado das mensagens persistidas (em bytes, mínimo `512`) para disparar backup imediato (`triggerReason: "size_limit"`). |
| `folder` | `string` | `"chat-backups"` | Subpasta relativa dentro de `<app_data_dir>`. |
| `lastBackupAt` | `string \| null` | `null` | Timestamp UTC ISO-8601 do último backup gerado. |
| `lastBackupEpochSecs` | `number` (`u64`) | `0` | Epoch em segundos do último backup (usado para cálculo de intervalo). |

Além dos gatilhos automáticos (`size_limit` e `interval`), o usuário pode acionar um backup sob demanda (**Backup agora**), registrado com `triggerReason: "manual"`.

---

## 3. Esquema JSON (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "exportedAt": "2026-12-02T19:45:00Z",
  "triggerReason": "size_limit",
  "messageCount": 2,
  "totalBytes": 412,
  "messages": [
    {
      "id": "chat-u-1764704690000-1",
      "role": "user",
      "text": "Liste os 10 últimos pedidos por cidade",
      "sqlBlocks": [],
      "reconnected": false,
      "timestamp": "16:44:50"
    },
    {
      "id": "chat-a-1764704690000-2",
      "role": "assistant",
      "text": "```sql\nselect top 10 Cidade, Total\nfrom dbo.Pedidos with (nolock)\norder by CriadoEm desc;\n```",
      "sqlBlocks": [
        "select top 10 Cidade, Total\nfrom dbo.Pedidos with (nolock)\norder by CriadoEm desc;"
      ],
      "model": "gemini-3.8-flash",
      "provider": "gemini",
      "reconnected": false,
      "feedback": "up",
      "timestamp": "16:44:52"
    }
  ]
}
```

### Campos do documento raiz

- `schemaVersion` (`number`): versão do formato (atualmente `1`).
- `exportedAt` (`string`): data/hora UTC ISO-8601 da exportação.
- `triggerReason` (`"size_limit" | "interval" | "manual"`): motivo que originou o arquivo.
- `messageCount` (`number`): total de mensagens contidas no array `messages`.
- `totalBytes` (`number`): tamanho em bytes do histórico serializado em banco no momento do backup.
- `messages` (`PersistedChatMessage[]`): mensagens ordenadas cronologicamente (`seq ASC`), incluindo avaliações de feedback (`chat_feedback`) associadas.

### Campos de cada mensagem (`messages[]`)

- `id` (`string`): identificador único da mensagem.
- `role` (`"user" | "assistant"`): autor da mensagem.
- `text` (`string`): texto completo em Markdown.
- `sqlBlocks` (`string[]`): blocos SQL extraídos da mensagem.
- `model` (`string`, opcional): modelo LLM utilizado.
- `provider` (`string`, opcional): provedor (`gemini`, `local-fallback`, etc.).
- `reconnected` (`boolean`): indica se houve reconexão automática durante o streaming.
- `error` (`string`, opcional): mensagem amigável de erro ou aviso de fallback malformado.
- `feedback` (`"up" | "down"`, opcional): avaliação 👍/👎 persistida em `chat_feedback`.
- `timestamp` (`string`): horário exibido na UI (`HH:MM:SS`).

---

## 4. Persistência SQLite subjacente

No aplicativo desktop Tauri, as mensagens e avaliações são armazenadas em `<app_data_dir>/sequelei.db` nas tabelas:

- `chat_history` (`id`, `seq`, `role`, `content`, `sql_blocks`, `model`, `provider`, `reconnected`, `error`, `timestamp`, `created_at`)
- `chat_feedback` (`message_id` FK `ON DELETE CASCADE`, `rating IN ('up','down')`, `updated_at`)
- `chat_backup_config` (registro singleton `id = 1`)

Ao confirmar **Limpar conversa**, os registros de `chat_history` e `chat_feedback` são removidos em cascata, mantendo intactos os arquivos de backup já exportados em disco.

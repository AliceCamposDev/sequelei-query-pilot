# Manual do Usuário — Sequelei QueryPilot

Bem-vindo ao **Sequelei QueryPilot**, cliente desktop para **SQL Server** construído com foco em segurança em produção, produtividade no editor T-SQL e assistência inteligente por IA.

---

## 1. Visão Geral da Interface

A tela principal é dividida em cinco áreas redimensionáveis (por mouse ou teclas de seta nos separadores):

1. **Barra superior (Topbar):** exibe o ambiente da conexão ativa (com cadeado 🔒 e destaque visual em **Produção**), além dos botões **Conexões**, **Configurações**, alternância de **Tema claro/escuro** e **Nova query**.
2. **Explorador (esquerda):** árvore de objetos do SQL Server (*Databases → Tables, Views, Programmability → Colunas*) com busca instantânea e seção **Queries Salvas** abaixo.
3. **Editor SQL (centro superior):** múltiplas abas independentes com Monaco Editor, syntax highlight T-SQL e botão **Executar / Cancelar**.
4. **Painel de Saída (centro inferior):** abas **Resultados** (grid virtualizado), **Mensagens** (logs, duração e avisos) e **Plano de Execução** (`SHOWPLAN_XML`).
5. **Assistente de IA (direita):** chat com contexto do schema ativo, blocos SQL interativos, feedback 👍/👎 e backup automático do histórico.

---

## 2. Conexões SQL Server e Proteção de Produção

Clique em **Conexões** (ou no indicador de status na barra superior) para gerenciar conexões:

- **Autenticação:** suporta **SQL Auth** (usuário/senha armazenados de forma segura no cofre do sistema operacional via *keyring*) e **Windows Integrated (SSPI)** no Windows.
- **TLS:** conexões remotas exigem criptografia TLS por padrão.
- **Ambiente (`dev` / `staging` / `production`):**
  - Conexões marcadas como **production** exibem o ícone 🔒 e destaque visual na barra superior.
  - Operações de escrita (`UPDATE`, `DELETE`, `INSERT`, `MERGE`, `TRUNCATE`, `DDL`) e criação de banco em produção exigem confirmação explícita digitando **`CONFIRMAR EM PRODUÇÃO`**, tanto na UI quanto no backend Rust.

---

## 3. Editor SQL e Segurança na Execução

- **Injeção automática de `WITH (NOLOCK)`:** ativada por padrão em consultas de leitura (`SELECT` / `WITH ... SELECT`), sem sobrescrever hints existentes e sem alterar silenciosamente o texto no editor — um selo **NOLOCK aplicado** indica quando o hint foi injetado na cópia enviada ao banco.
- **Classificação de risco:** toda query é classificada antes da execução:
  - **Leitura:** executa diretamente.
  - **Escrita com filtro (`WHERE`) / DDL:** abre diálogo de confirmação exibindo o SQL exato.
  - **Escrita destrutiva (`DELETE`/`UPDATE` sem `WHERE`, `DROP`, `TRUNCATE`):** exige digitação de frase de confirmação (`CONFIRMAR` ou `CONFIRMAR EM PRODUÇÃO`).
- **Teto de linhas e cancelamento:** resultados grandes respeitam teto configurável no backend (com aviso de truncamento na UI) e podem ser cancelados a qualquer momento pelo botão **Cancelar**.

### Atalhos de Teclado

| Atalho | Ação |
| --- | --- |
| `Ctrl+Enter` | Executar consulta (ou seleção ativa) |
| `Ctrl+S` | Salvar query atual |
| `Ctrl+,` | Abrir Configurações |
| `Ctrl+T` | Nova aba |
| `Ctrl+W` | Fechar aba ativa (pede confirmação se houver alterações) |
| `Ctrl+Tab` | Alternar entre abas |
| `←` / `→` / `Home` / `End` | Navegar abas na barra de abas |
| `Esc` | Fechar modais e menus de contexto |

---

## 4. Resultados, Plano de Execução e Exportação

- **Grid virtualizado:** suporta **100.000+ linhas** mantendo fluidez de rolagem, alinhamento numérico à direita, células `NULL` destacadas e cópia via `Ctrl+C`.
- **Exportação segura:** exporte resultados em **CSV (com BOM UTF-8 e proteção contra CSV Formula Injection)** ou **JSON (preservando tipos nativos)**. Os arquivos são salvos exclusivamente dentro do diretório de exportação seguro da aplicação.
- **Plano de Execução:** solicita o plano estimado via `SET SHOWPLAN_XML ON` (rejeitando múltiplos batches ou diretivas `SHOWPLAN`), destacando operadores com custo acima de 30% e sugerindo índices quando detecta *Table Scan*.

---

## 5. Queries Salvas e Versionamento Leve

Na seção **Queries Salvas** do explorador:

- **Salvar (`Ctrl+S`):** informe nome, pasta opcional e descrição. Cada salvamento registra uma nova versão.
- **Busca:** filtre instantaneamente por **nome**, **pasta**, **descrição** ou **trecho do SQL**.
- **Organização completa:** use os botões inline de cada item para **Renomear (`✎`)**, **Duplicar (`⧉`)**, **Mover entre pastas (`↗`)** e **Excluir (`×`)** (sempre com confirmação).
- **Histórico de versões e Diff (`◷`):** mantém automaticamente as **10 últimas versões** de cada query, permite visualizar o **diff linha a linha** (`+` / `-`) contra a versão atual e restaurar qualquer versão anterior com um clique.

---

## 6. Assistente de IA

- **Context Chips:** o topo do chat exibe exatamente o que está sendo enviado (banco ativo, tabela selecionada no explorador, número de tabelas no schema, SQL ativo e histórico).
- **Blocos SQL (`<SqlBlock>`):** cada consulta gerada exibe validação contra o schema ativo, selo de risco e três ações:
  - **Copiar:** copia o SQL para a área de transferência.
  - **Aplicar:** substitui o conteúdo da aba ativa no editor.
  - **Executar:** aplica na aba ativa e executa respeitando a classificação de risco e confirmações.
- **Capacidades rápidas:** use os botões de sugestão ou digite:
  - *"Explique esta query"* — explicação passo a passo.
  - *"Corrija esta query"* — correção de sintaxe/boas práticas T-SQL.
  - *"Reescreva como CTE"* — conversão em CTE legível.
  - *"Detecte anti-patterns"* — identifica `SELECT *`, funções em `WHERE`, `LIKE '%...'`, ausência de `NOLOCK` e escritas sem `WHERE`.
- **Feedback, histórico e backup:** avalie respostas com 👍/👎, limpe a conversa com confirmação explícita e configure backups automáticos em JSON (detalhes em [`docs/chat-backup-format.md`](./chat-backup-format.md)).

---

## 7. Configurações (`<Settings>`)

Abra pelo botão **Configurações** ou `Ctrl+,`. Todas as alterações têm efeito imediato e são persistidas localmente:

- **Editor e Execução SQL:** `apply_nolock`, `lowercase_keywords`, `default_top`, `query_timeout_ms`.
- **Aparência:** `theme` (*Escuro* ou *Claro*).
- **Backup do Chat:** `chat_backup_interval` (minutos), `chat_backup_max_size` (bytes) e `chat_backup_path` (subpasta relativa segura).
- **Logs de Auditoria:** `log_rotation_size` (bytes) e `log_retention_days` (dias).

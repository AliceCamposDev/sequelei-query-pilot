# Customização do Monaco Editor (`monacoSetup.ts` e `SqlEditor.tsx`)

Este documento descreve como o **Sequelei QueryPilot** integra e customiza o **Monaco Editor** em `packages/ui/src/editor/`.

---

## 1. Arquivos Principais

- [`packages/ui/src/editor/monacoSetup.ts`](../packages/ui/src/editor/monacoSetup.ts): registra temas dark/light alinhados aos tokens de `tokens.css` e o `TokensProvider` SQL baseado no tokenizer de `@sequelei/core`.
- [`packages/ui/src/editor/SqlEditor.tsx`](../packages/ui/src/editor/SqlEditor.tsx): componente React que encapsula `@monaco-editor/react`, sincroniza seleção/cursor/scroll por aba, registra atalho de formatação (`Ctrl+Shift+F`) e faz `dispose()` de todos os listeners ao desmontar.

---

## 2. Temas Registrados

| Identificador | Base | Uso |
| --- | --- | --- |
| `sequelei-dark` (`SQL_THEME_DARK`) | `vs-dark` | Tema escuro padrão (fundo `#0b0814`, texto `#e9e3f0`, cursor `#a994f2`) |
| `sequelei-light` (`SQL_THEME_LIGHT`) | `vs` | Tema claro AA (fundo `#ffffff`, texto `#171128`, cursor `#5b3ec4`) |
| `sequelei-sql` | `vs-dark` | Alias retrocompatível para o tema escuro |

### Mapeamento de Tokens de Sintaxe

| Token (`@sequelei/core`) | Dark (`sequelei-dark`) | Light (`sequelei-light`) |
| --- | --- | --- |
| `keyword` | `#a994f2` (`--syn-keyword`) | `#5b3ec4` (`--syn-keyword`) |
| `string` | `#fc97b6` (`--syn-string`) | `#a82055` (`--syn-string`) |
| `number` | `#acaad1` (`--syn-number`) | `#4a3b9c` (`--syn-number`) |
| `comment` | `#9f93ae` (`--syn-comment`) | `#5c507a` (`--syn-comment`) |
| `function` | `#e9e3f0` (`--syn-function`) | `#171128` (`--syn-function`) |
| `operator` | `#9f93ae` (`--syn-operator`) | `#5c507a` (`--syn-operator`) |
| `nolock` | `#fc97b6` (`--syn-nolock`) | `#a82055` (`--syn-nolock`) |

---

## 3. TokensProvider Customizado

`createSqlTokensProvider()` delega a tokenização linha a linha para `tokenize()` de `@sequelei/core`, garantindo que o hint `nolock` receba escopo próprio (`nolock`) e destaque visual consistente com o pipeline SQL do aplicativo.

---

## 4. Ciclo de Vida, Estado por Aba e Atalhos

- **Seleção parcial:** `onDidChangeCursorSelection` e `onDidChangeModelContent` sincronizam o trecho selecionado para o `<RunButton>` (`Executar seleção`).
- **Cursor e scroll por aba:** `onCursorChange` e `onScrollChange` atualizam o slice `tabs` (exibido no rodapé `Ln X, Col Y` e restaurado via `setPosition`/`setScrollPosition` ao alternar `tabId`).
- **Formatação SQL:** `Ctrl+Shift+F` (e o botão **Formatar** no cabeçalho do editor) executa `formatSQL(sql, { lowercaseKeywords })` respeitando a preferência do usuário.
- **Prevenção de vazamento de memória:** todos os `IDisposable` retornados pelos eventos do Monaco são liberados no cleanup de `useEffect` ao desmontar.

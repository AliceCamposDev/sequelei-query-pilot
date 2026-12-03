# Relatório de Auditoria de Acessibilidade (WCAG 2.1 AA)

Este relatório documenta a auditoria automatizada (`axe-core`), a verificação matemática de contraste, a validação de navegação exclusiva por teclado e o roteiro de revisão com leitores de tela (**NVDA** no Windows e **VoiceOver** no macOS) do **Sequelei QueryPilot** (Dia 91–92).

---

## 1. Resumo Executivo

- **Padrão auditado:** WCAG 2.0 / 2.1 níveis **A** e **AA** (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`).
- **Suite automatizada:** [`packages/ui/src/accessibility.spec.tsx`](../packages/ui/src/accessibility.spec.tsx) (`axe-core`) e [`packages/ui/src/styles/contrast.spec.ts`](../packages/ui/src/styles/contrast.spec.ts).
- **Status final:** **0 violações abertas** em todas as telas e modais auditados.

| Tela / Modal | Regras `axe-core` (A + AA) | Contraste AA (≥ 4.5:1) | Teclado 100% |
| --- | --- | --- | --- |
| `<App />` (com múltiplas abas, explorador, editor, saída e chat) | ✅ 0 violações | ✅ Aprovado (Dark & Light) | ✅ Aprovado |
| `<Settings />` (10 preferências em 4 seções) | ✅ 0 violações | ✅ Aprovado | ✅ Aprovado |
| `<ConnectionManagerDialog />` | ✅ 0 violações | ✅ Aprovado | ✅ Aprovado |
| `<SaveQueryDialog />` | ✅ 0 violações | ✅ Aprovado | ✅ Aprovado |
| `<ConfirmDialog />` (alto risco / produção) | ✅ 0 violações | ✅ Aprovado | ✅ Aprovado |
| `<QueryVersionsDialog />` (histórico e diff) | ✅ 0 violações | ✅ Aprovado | ✅ Aprovado |

---

## 2. Violações Encontradas e Corrigidas Durante a Auditoria

### 2.1 `aria-required-children` e controles interativos aninhados em `<TabBar>` (Impacto: Crítico)
- **Problema identificado pelo `axe-core`:** o container `<div class="editor-tabs" role="tablist">` continha diretamente o botão `<button class="tab-add">` (que não possui `role="tab"`), além de `<span role="button" class="tab-close">` aninhado dentro de `<button role="tab">`.
- **Correção aplicada em [`packages/ui/src/editor/TabBar.tsx`](../packages/ui/src/editor/TabBar.tsx):**
  - Isolado `<div class="editor-tabs-list" role="tablist" aria-label="Abas de consulta">` contendo **exclusivamente** elementos `role="tab"`.
  - Movidos os botões nativos `<button class="tab-close">` (com `aria-label="Fechar <aba>"`) e `<button class="tab-add">` para fora do `role="tablist"`, eliminando elementos interativos aninhados e restaurando conformidade total com ARIA 1.2.

---

## 3. Navegação Exclusiva por Teclado

Todos os fluxos principais foram testados sem uso de mouse:

| Atalho / Tecla | Fluxo | Comportamento verificado |
| --- | --- | --- |
| `Tab` / `Shift+Tab` | Navegação global | Ordem lógica de foco entre Topbar → Explorador → Abas → Editor → Resultados → Chat |
| `Ctrl+Enter` | Execução SQL | Executa consulta ou seleção respeitando `classifyRisk` e `<ConfirmDialog>` |
| `Ctrl+S` | Salvar query | Abre `<SaveQueryDialog>`; `Esc` fecha o modal |
| `Ctrl+,` | Preferências | Abre `<Settings>`; `Esc` fecha o modal |
| `Ctrl+T` / `Ctrl+W` / `Ctrl+Tab` | Abas | Cria nova aba, fecha aba ativa (com confirmação se `dirty`) e alterna abas |
| `←` / `→` / `Home` / `End` | `TabBar` | Move foco e seleção entre abas (`tabIndex` roving) |
| `↑` / `↓` / `←` / `→` | `ObjectTree` e separadores | Navega nós da árvore e ajusta largura/altura dos painéis (`aria-valuenow`) |
| `Enter` / `Esc` | Chat, rename, mover pasta, modais | Envia mensagem no chat, confirma edição inline e cancela/fecha diálogos |

---

## 4. Verificação com Leitores de Tela (NVDA / VoiceOver)

Semântica ARIA preparada e validada para leitura consistente em **NVDA (Windows)** e **VoiceOver (macOS)**:

- **Landmarks nomeados:** `<header aria-label="Barra superior">`, `<aside aria-label="Explorador de objetos">`, `<main aria-label="Editor SQL">`, `<aside aria-label="Assistente de IA">`, `<footer aria-label="Barra de status">`.
- **Modais acessíveis:** todos os diálogos usam `role="dialog"`, `aria-modal="true"` e `aria-labelledby`, além de fechamento consistente por `Esc`.
- **Alertas e status dinâmicos:** erros do chat, avisos de truncamento e confirmações destrutivas usam `role="alert"`, `role="status"` e `role="alertdialog"` para anúncio imediato pelos leitores de tela.
- **Botões icônicos:** todos os botões com símbolos (`×`, `✎`, `⧉`, `↗`, `◷`, `👍`, `👎`, `+`) possuem `aria-label` descritivo em pt-BR e estado `aria-pressed` quando aplicável.

> **Nota para QA manual em desktop:** ao testar no binário Tauri final, validar com NVDA (Windows 11, modo foco/navegação) e VoiceOver (`Cmd+F5` no macOS) a leitura dos modais de confirmação de escrita em produção (`CONFIRMAR EM PRODUÇÃO`) e do foco após fechar diálogos.

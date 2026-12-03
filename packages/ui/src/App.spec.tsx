import { configureStore } from '@reduxjs/toolkit';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import { chatReducer } from './store/chatSlice';
import { executionReducer } from './store/executionSlice';
import { explorerReducer } from './store/explorerSlice';
import { preferencesReducer } from './store/preferencesSlice';
import { savedQueriesReducer } from './store/savedQueriesSlice';
import { tabsReducer } from './store/tabsSlice';

vi.mock('@monaco-editor/react', () => ({
  default: ({ onChange, value }: { onChange: (value: string) => void; value: string }) => (
    <textarea
      aria-label="Monaco SQL editor"
      onChange={(e) => onChange(e.target.value)}
      value={value}
    />
  ),
}));

function renderApp() {
  const store = configureStore({
    reducer: {
      chat: chatReducer,
      execution: executionReducer,
      explorer: explorerReducer,
      preferences: preferencesReducer,
      savedQueries: savedQueriesReducer,
      tabs: tabsReducer,
    },
  });

  return render(
    <Provider store={store}>
      <App />
    </Provider>,
  );
}

describe('App integration', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete window.__TAURI__;
  });

  it('renderiza os painéis principais com tabs e editor integrados', () => {
    renderApp();

    expect(screen.getByTestId('app-shell')).not.toBeNull();
    expect(screen.getByTestId('explorer-panel')).not.toBeNull();
    expect(screen.getByTestId('editor-panel')).not.toBeNull();
    expect(screen.getByTestId('chat-panel')).not.toBeNull();
    expect(screen.getByRole('tablist', { name: 'Abas de consulta' })).not.toBeNull();
  });

  it('permite criar nova aba através do botão Nova query na topbar', () => {
    renderApp();

    fireEvent.click(screen.getByRole('button', { name: 'Nova query' }));
    const tabs = screen.getAllByRole('tab');
    expect(tabs.length).toBeGreaterThan(1);
  });

  it('cria aba com select top 1000 e nolock através do menu de contexto do explorador', () => {
    renderApp();

    const tableNode = screen.getByText('TBResultados');
    fireEvent.contextMenu(tableNode, { clientX: 100, clientY: 100 });

    const selectItem = screen.getByRole('menuitem', { name: 'select top 1000 *' });
    fireEvent.click(selectItem);

    const editor = screen.getByRole('textbox', {
      name: 'Monaco SQL editor',
    }) as HTMLTextAreaElement;
    expect(editor.value).toBe('select top 1000 *\nfrom dbo.TBResultados with (nolock);');
  });

  it('preenche mensagem no chat ao clicar em Perguntar à IA no menu de contexto', () => {
    renderApp();

    const tableNode = screen.getByText('TBResultados');
    fireEvent.contextMenu(tableNode, { clientX: 100, clientY: 100 });

    const askAiItem = screen.getByRole('menuitem', { name: 'Perguntar à IA' });
    fireEvent.click(askAiItem);

    const chatComposer = screen.getByRole('textbox', {
      name: 'Mensagem para a IA',
    }) as HTMLTextAreaElement;
    expect(chatComposer.value).toBe('Descreva a tabela dbo.TBResultados e sugira consultas úteis.');
  });

  it('preserva conteúdo ao alternar entre abas', () => {
    renderApp();

    const editor = screen.getByRole('textbox', {
      name: 'Monaco SQL editor',
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'select 111' } });

    fireEvent.click(screen.getByRole('button', { name: 'Nova query' }));
    const tabs = screen.getAllByRole('tab');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

    fireEvent.change(editor, { target: { value: 'select 222' } });

    fireEvent.click(tabs[0]!);
    expect(
      (screen.getByRole('textbox', { name: 'Monaco SQL editor' }) as HTMLTextAreaElement).value,
    ).toBe('select 111');

    fireEvent.click(tabs[1]!);
    expect(
      (screen.getByRole('textbox', { name: 'Monaco SQL editor' }) as HTMLTextAreaElement).value,
    ).toBe('select 222');
  });

  it('exibe logs visíveis no painel de saída ao clicar em Executar', async () => {
    renderApp();

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));

    expect(await screen.findByTestId('nolock-badge')).not.toBeNull();
    expect(await screen.findByText(/Erro na execução:/i)).not.toBeNull();
  });

  it('abre modal de conexões, cria conexão real, lista bancos reais e cria novo banco', async () => {
    const databases = [{ name: 'Vendas', state: 'ONLINE' }];
    const invoke = vi.fn(async (command: string, payload?: unknown) => {
      if (command === 'ping') return 'pong';
      if (command === 'list_connections') return [];
      if (command === 'create_connection') {
        return {
          authType: 'sql',
          createdAt: '2026-11-25 22:40:00',
          database: 'master',
          encrypt: true,
          environment: 'dev',
          host: 'localhost',
          id: 'conn-real-1',
          name: 'SQL Local Real',
          port: 1433,
          trustServerCertificate: true,
          username: 'sa',
        };
      }
      if (command === 'get_databases') return [...databases];
      if (command === 'create_database') {
        const { name } = payload as { name: string };
        databases.push({ name, state: 'ONLINE' });
        return { name, state: 'ONLINE' };
      }
      if (command === 'invalidate_metadata_cache') return undefined;
      return undefined;
    });

    window.__TAURI__ = {
      core: {
        invoke: invoke as unknown as <T>(command: string, payload?: unknown) => Promise<T>,
      },
    };

    renderApp();

    fireEvent.click(screen.getByRole('button', { name: 'Conexões' }));
    expect(screen.getByTestId('connection-dialog')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('Nome da conexão'), {
      target: { value: 'SQL Local Real' },
    });
    fireEvent.change(screen.getByLabelText('Senha'), {
      target: { value: 'Senha#2026' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar e conectar' }));

    // Explorador passa a listar os bancos reais vindos de get_databases
    expect(await screen.findByRole('treeitem', { name: /Vendas/ })).not.toBeNull();

    // Cria novo banco pela aba de conexões e recarrega o explorador
    fireEvent.change(screen.getByPlaceholderText(/Nome do novo banco/i), {
      target: { value: 'SequeleiLab' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Criar banco' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar e executar' }));

    expect(await screen.findByRole('treeitem', { name: /SequeleiLab/ })).not.toBeNull();
    expect(invoke).toHaveBeenCalledWith('create_database', {
      confirmed: true,
      connectionId: 'conn-real-1',
      name: 'SequeleiLab',
    });
  });

  it('permite redimensionar o painel de resultados verticalmente e persiste a altura', () => {
    localStorage.clear();
    renderApp();

    const resizer = screen.getByRole('separator', {
      name: 'Redimensionar painel de resultados',
    });
    expect(resizer.getAttribute('aria-valuenow')).toBe('220');

    fireEvent.keyDown(resizer, { key: 'ArrowUp' });
    expect(resizer.getAttribute('aria-valuenow')).toBe('244');

    fireEvent.keyDown(resizer, { key: 'ArrowDown' });
    expect(resizer.getAttribute('aria-valuenow')).toBe('220');

    const saved = JSON.parse(localStorage.getItem('user_preference') ?? '{}') as {
      resultsHeight?: number;
    };
    expect(saved.resultsHeight).toBe(220);
  });

  it('restaura abas e conteúdo salvos via load_app_state ao reabrir o app', async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === 'ping') return 'pong';
      if (command === 'list_connections') return [];
      if (command === 'load_app_state') {
        return {
          activeTabId: 'restored-2',
          tabs: [
            {
              dirty: false,
              id: 'restored-1',
              sql: 'select 1;',
              title: 'Aba 1',
            },
            {
              dirty: true,
              id: 'restored-2',
              sql: 'select * from dbo.Recuperada;',
              title: 'Recuperada',
            },
          ],
        };
      }
      return undefined;
    });

    window.__TAURI__ = {
      core: {
        invoke: invoke as unknown as <T>(command: string, payload?: unknown) => Promise<T>,
      },
    };

    renderApp();

    expect(await screen.findByRole('tab', { name: /Recuperada/ })).not.toBeNull();
    const editor = screen.getByRole('textbox', {
      name: 'Monaco SQL editor',
    }) as HTMLTextAreaElement;
    expect(editor.value).toBe('select * from dbo.Recuperada;');
  });

  it('Ctrl+S abre modal, salva em saved_query, atualiza lista lateral e abre em nova aba ao clicar', async () => {
    const stored: Array<{
      createdAt: string;
      description: string | null;
      folder: string | null;
      id: string;
      name: string;
      sql: string;
      updatedAt: string;
      versionCount: number;
    }> = [];

    const invoke = vi.fn(async (command: string, payload?: unknown) => {
      if (command === 'ping') return 'pong';
      if (command === 'list_connections') return [];
      if (command === 'load_app_state') return { activeTabId: null, tabs: [] };
      if (command === 'list_saved_queries') return [...stored];
      if (command === 'save_query') {
        const { payload: input } = payload as {
          payload: { description: string | null; folder: string | null; name: string; sql: string };
        };
        const created = {
          createdAt: '2026-11-26T00:40:00.000Z',
          description: input.description,
          folder: input.folder,
          id: 'sq-ui-1',
          name: input.name,
          sql: input.sql,
          updatedAt: '2026-11-26T00:40:00.000Z',
          versionCount: 1,
        };
        stored.push(created);
        return created;
      }
      return undefined;
    });

    window.__TAURI__ = {
      core: {
        invoke: invoke as unknown as <T>(command: string, payload?: unknown) => Promise<T>,
      },
    };

    renderApp();

    // Edita SQL na aba atual
    const editor = screen.getByRole('textbox', {
      name: 'Monaco SQL editor',
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'select top 50 * from dbo.Pedidos;' } });

    // Pressiona Ctrl+S -> abre modal de salvar query
    fireEvent.keyDown(window, { ctrlKey: true, key: 's' });
    const dialog = screen.getByTestId('save-query-dialog');
    expect(dialog).not.toBeNull();

    // Preenche nome e pasta e salva
    fireEvent.change(screen.getByLabelText('Nome da query'), {
      target: { value: 'Pedidos Recentes' },
    });
    fireEvent.change(screen.getByLabelText('Pasta (opcional)'), {
      target: { value: 'Comercial' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar query' }));

    // Comando Tauri save_query foi chamado e lista lateral atualizou
    expect(await screen.findByText('Pedidos Recentes')).not.toBeNull();
    expect(invoke).toHaveBeenCalledWith('save_query', {
      payload: {
        description: null,
        folder: 'Comercial',
        id: null,
        name: 'Pedidos Recentes',
        sql: 'select top 50 * from dbo.Pedidos;',
      },
    });

    // Abre nova aba vazia para diferenciar e clica na query salva na lista lateral
    fireEvent.click(screen.getByRole('button', { name: 'Nova query' }));
    expect(
      (screen.getByRole('textbox', { name: 'Monaco SQL editor' }) as HTMLTextAreaElement).value,
    ).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /^Pedidos Recentes/ }));

    expect(screen.getByRole('tab', { name: /Pedidos Recentes/ })).not.toBeNull();
    expect(
      (screen.getByRole('textbox', { name: 'Monaco SQL editor' }) as HTMLTextAreaElement).value,
    ).toBe('select top 50 * from dbo.Pedidos;');
  });

  it('conexão marcada como production exibe cadeado e classe topbar-production (--cotton-candy) e exige CONFIRMAR EM PRODUÇÃO no update', async () => {
    const invoke = vi.fn(async (command: string, payload?: unknown) => {
      if (command === 'ping') return 'pong';
      if (command === 'load_app_state') return { activeTabId: null, tabs: [] };
      if (command === 'list_saved_queries') return [];
      if (command === 'get_databases') return [{ name: 'ProdDB', state: 'ONLINE' }];
      if (command === 'list_connections') {
        return [
          {
            authType: 'sql',
            createdAt: '2026-12-01 10:00:00',
            database: 'ProdDB',
            encrypt: true,
            environment: 'production',
            host: 'sql-prod.empresa.local',
            id: 'conn-prod-1',
            name: 'ERP Produção',
            port: 1433,
            trustServerCertificate: false,
            username: 'svc_ro',
          },
        ];
      }
      if (command === 'execute_query') {
        const { options } = payload as { options: { executionId: string } };
        return {
          columns: [],
          durationMs: 12,
          executionId: options.executionId,
          rows: [],
          rowsAffected: 1,
        };
      }
      return undefined;
    });

    window.__TAURI__ = {
      core: {
        invoke: invoke as unknown as <T>(command: string, payload?: unknown) => Promise<T>,
      },
    };

    renderApp();

    // Cadeado visível e topbar com classe de produção (--cotton-candy no CSS)
    expect(await screen.findByTestId('production-lock')).not.toBeNull();
    const topbar = screen.getByTestId('topbar');
    expect(topbar.className).toContain('topbar-production');
    expect(topbar.getAttribute('data-environment')).toBe('production');

    // Execução de update exige digitar CONFIRMAR EM PRODUÇÃO
    const editor = screen.getByRole('textbox', {
      name: 'Monaco SQL editor',
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, {
      target: { value: 'update dbo.Clientes set Ativo = 0 where Id = 1' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Executar consulta' }));
    const confirmInput = screen.getByTestId('confirm-input') as HTMLInputElement;
    expect(confirmInput.placeholder).toBe('CONFIRMAR EM PRODUÇÃO');
  });

  it('selecionar tabela no explorador enriquece context chips e SqlBlock Aplicar/Executar respeita classificação de risco (Dias 75–77)', async () => {
    const invoke = vi.fn<(command: string, payload?: unknown) => Promise<unknown>>(
      async (command) => {
        if (command === 'ping') return 'pong';
        if (command === 'list_connections') return [];
        if (command === 'load_app_state') return { activeTabId: null, tabs: [] };
        if (command === 'list_saved_queries') return [];
        if (command === 'load_chat_history') return [];
        if (command === 'load_chat_backup_config') {
          return {
            enabled: true,
            folder: 'chat-backups',
            intervalMinutes: 60,
            lastBackupEpochSecs: 0,
            maxBytes: 1_048_576,
          };
        }
        if (command === 'save_chat_message') return null;
        if (command === 'send_agent_message') {
          return {
            attempts: 1,
            model: 'gemini-3.8-flash',
            provider: 'gemini',
            text: [
              'Sugestão de leitura e escrita:',
              '```sql',
              'select top 5 * from dbo.TBResultados with (nolock);',
              '```',
              '```sql',
              'delete from dbo.TBResultados;',
              '```',
            ].join('\n'),
          };
        }
        return undefined;
      },
    );

    window.__TAURI__ = {
      core: {
        invoke: invoke as unknown as <T>(command: string, payload?: unknown) => Promise<T>,
      },
    };

    renderApp();

    // Seleciona a tabela TBResultados no explorador -> chip de tabela selecionada aparece no chat
    fireEvent.click(screen.getByText('TBResultados'));
    const selectedChip = await screen.findByTestId('chat-context-chip-selected-table');
    expect(selectedChip.textContent).toContain('dbo.TBResultados');

    // Envia pergunta para a IA
    fireEvent.change(screen.getByRole('textbox', { name: 'Mensagem para a IA' }), {
      target: { value: 'Sugira consultas para TBResultados' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));

    const blocks = await screen.findAllByTestId('chat-sql-block');
    expect(blocks).toHaveLength(2);

    // Verifica que o payload enviado à IA incluiu a tabela selecionada
    const sendCall = invoke.mock.calls.find(([cmd]) => cmd === 'send_agent_message');
    const sentPayload = sendCall?.[1] as {
      payload: { messages: Array<{ content: string }> };
    };
    expect(sentPayload.payload.messages[0]?.content).toContain(
      'Tabela selecionada no explorador: dbo.TBResultados',
    );

    // Clicar em Aplicar no 1º bloco substitui o conteúdo da aba ativa (sem criar nova aba)
    const tabsBefore = screen.getAllByRole('tab').length;
    const applyButtons = screen.getAllByRole('button', { name: 'Aplicar' });
    fireEvent.click(applyButtons[0]!);
    expect(screen.getAllByRole('tab')).toHaveLength(tabsBefore);
    expect(
      (screen.getByRole('textbox', { name: 'Monaco SQL editor' }) as HTMLTextAreaElement).value,
    ).toBe('select top 5 * from dbo.TBResultados with (nolock);');

    // Clicar em Executar no 2º bloco (DELETE sem WHERE) aplica na aba ativa E abre ConfirmDialog de risco alto
    const executeButtons = screen.getAllByRole('button', { name: 'Executar' });
    fireEvent.click(executeButtons[1]!);

    expect(
      (screen.getByRole('textbox', { name: 'Monaco SQL editor' }) as HTMLTextAreaElement).value,
    ).toBe('delete from dbo.TBResultados;');
    expect(await screen.findByTestId('confirm-dialog')).not.toBeNull();
  });

  it('botão Formatar e atalho Ctrl+Shift+F formatam SQL respeitando preferência lowercaseKeywords', () => {
    renderApp();

    const editor = screen.getByRole('textbox', {
      name: 'Monaco SQL editor',
    }) as HTMLTextAreaElement;
    fireEvent.change(editor, {
      target: { value: 'SELECT Id, Nome FROM dbo.Clientes WHERE Ativo = 1' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Formatar' }));
    expect(editor.value).toContain('select');
    expect(editor.value).toContain('from dbo.Clientes');
    expect(editor.value).toContain('where Ativo = 1');

    // Abre Configurações e desativa lowercaseKeywords -> Ctrl+Shift+F preserva palavras-chave em MAIÚSCULAS
    fireEvent.click(screen.getByRole('button', { name: 'Configurações' }));
    fireEvent.click(screen.getByLabelText(/Formatar palavras-chave SQL em minúsculas/i));
    fireEvent.click(screen.getByRole('button', { name: 'Concluir' }));

    fireEvent.change(editor, {
      target: { value: 'SELECT Id, Nome FROM dbo.Clientes WHERE Ativo = 1' },
    });
    fireEvent.keyDown(window, { ctrlKey: true, key: 'F', shiftKey: true });
    expect(editor.value).toContain('SELECT');
    expect(editor.value).toContain('FROM dbo.Clientes');
  });
});

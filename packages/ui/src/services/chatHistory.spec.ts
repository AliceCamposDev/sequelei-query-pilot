import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearChatHistoryCommand,
  DEFAULT_CHAT_BACKUP_CONFIG,
  loadChatBackupConfigCommand,
  loadChatHistoryCommand,
  runChatBackupCommand,
  saveChatBackupConfigCommand,
  saveChatMessageCommand,
  setChatFeedbackCommand,
} from './chatHistory';

import type { ChatMessage } from '../store/chatSlice';

const SAMPLE_MSG: ChatMessage = {
  id: 'msg-1',
  model: 'gemini-3.8-flash',
  provider: 'gemini',
  role: 'assistant',
  sqlBlocks: ['select top 10 * from dbo.Clientes with (nolock);'],
  text: 'Consulta sugerida:\n```sql\nselect top 10 * from dbo.Clientes with (nolock);\n```',
  timestamp: '10:00:00',
};

describe('chatHistory service (Dia 78–79)', () => {
  afterEach(() => {
    localStorage.clear();
    delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
  });

  it('persiste histórico e feedback no modo local e sobrevive a reload simulado', async () => {
    await saveChatMessageCommand(SAMPLE_MSG);
    await setChatFeedbackCommand('msg-1', 'up');

    const loaded = await loadChatHistoryCommand();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.id).toBe('msg-1');
    expect(loaded[0]?.feedback).toBe('up');

    await setChatFeedbackCommand('msg-1', 'down');
    expect((await loadChatHistoryCommand())[0]?.feedback).toBe('down');

    await clearChatHistoryCommand();
    expect(await loadChatHistoryCommand()).toHaveLength(0);
  });

  it('gera backup automático quando histórico atinge maxBytes configurável', async () => {
    await saveChatBackupConfigCommand({
      ...DEFAULT_CHAT_BACKUP_CONFIG,
      enabled: true,
      folder: 'meus-backups',
      intervalMinutes: 120,
      maxBytes: 512,
    });

    const loadedCfg = await loadChatBackupConfigCommand();
    expect(loadedCfg.maxBytes).toBe(512);
    expect(loadedCfg.folder).toBe('meus-backups');

    const largeMessage: ChatMessage = {
      ...SAMPLE_MSG,
      id: 'msg-large',
      text: 'x'.repeat(600),
    };

    const report = await saveChatMessageCommand(largeMessage);
    expect(report).not.toBeNull();
    expect(report?.triggerReason).toBe('size_limit');
    expect(report?.filePath).toContain('meus-backups/chat-backup-');
    expect(report?.messageCount).toBe(1);

    const manual = await runChatBackupCommand();
    expect(manual.triggerReason).toBe('manual');
  });

  it('rejeita pastas de backup inseguras (path traversal ou caminho absoluto)', async () => {
    await expect(
      saveChatBackupConfigCommand({
        ...DEFAULT_CHAT_BACKUP_CONFIG,
        folder: '../fora-do-sandbox',
      }),
    ).rejects.toThrow(/inválida/i);

    await expect(
      saveChatBackupConfigCommand({
        ...DEFAULT_CHAT_BACKUP_CONFIG,
        folder: 'C:\\Windows\\Temp',
      }),
    ).rejects.toThrow(/inválida/i);
  });

  it('encaminha comandos para IPC Tauri e limpa espelho local ao carregar via SQLite', async () => {
    localStorage.setItem('sequelei_chat_history_v1', JSON.stringify([SAMPLE_MSG]));

    const invoke = vi.fn(async (command: string, payload?: unknown) => {
      if (command === 'load_chat_history') return [SAMPLE_MSG];
      if (command === 'save_chat_message') return null;
      if (command === 'load_chat_backup_config') return DEFAULT_CHAT_BACKUP_CONFIG;
      if (command === 'save_chat_backup_config') return (payload as { config: unknown }).config;
      if (command === 'run_chat_backup') {
        return {
          bytesWritten: 200,
          createdAt: '2026-12-02T12:00:00Z',
          filePath: 'chat-backups/backup.json',
          messageCount: 1,
          triggerReason: 'manual',
        };
      }
      return undefined;
    });
    const invoker = invoke as unknown as <T>(command: string, payload?: unknown) => Promise<T>;

    const loaded = await loadChatHistoryCommand(invoker);
    expect(loaded).toHaveLength(1);
    expect(localStorage.getItem('sequelei_chat_history_v1')).toBeNull();

    await saveChatMessageCommand(SAMPLE_MSG, invoker);
    expect(invoke).toHaveBeenCalledWith('save_chat_message', {
      message: expect.objectContaining({ id: 'msg-1', role: 'assistant' }),
    });

    await setChatFeedbackCommand('msg-1', 'up', invoker);
    expect(invoke).toHaveBeenCalledWith('set_chat_feedback', { messageId: 'msg-1', rating: 'up' });

    await clearChatHistoryCommand(invoker);
    expect(invoke).toHaveBeenCalledWith('clear_chat_history');
  });
});

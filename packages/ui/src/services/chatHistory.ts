import type { ChatFeedbackRating, ChatMessage } from '../store/chatSlice';

export interface ChatBackupConfig {
  enabled: boolean;
  folder: string;
  intervalMinutes: number;
  lastBackupAt?: string;
  lastBackupEpochSecs: number;
  maxBytes: number;
}

export interface ChatBackupReport {
  bytesWritten: number;
  createdAt: string;
  filePath: string;
  messageCount: number;
  triggerReason: string;
}

export type ChatHistoryInvoker = <T>(command: string, payload?: unknown) => Promise<T>;

export const DEFAULT_CHAT_BACKUP_CONFIG: ChatBackupConfig = {
  enabled: true,
  folder: 'chat-backups',
  intervalMinutes: 60,
  lastBackupEpochSecs: 0,
  maxBytes: 1_048_576,
};

const LOCAL_CHAT_HISTORY_KEY = 'sequelei_chat_history_v1';
const LOCAL_CHAT_BACKUP_CONFIG_KEY = 'sequelei_chat_backup_config_v1';
const LOCAL_CHAT_BACKUPS_KEY = 'sequelei_chat_backups_v1';

interface PersistedChatMessageDto {
  error?: string | null;
  feedback?: ChatFeedbackRating | null;
  id: string;
  model?: string | null;
  provider?: string | null;
  reconnected?: boolean;
  role: 'assistant' | 'user';
  sqlBlocks?: string[];
  text: string;
  timestamp: string;
}

function getInvoker(invoke?: ChatHistoryInvoker): ChatHistoryInvoker | undefined {
  return invoke ?? window.__TAURI__?.core?.invoke;
}

function clearLocalChatMirror(): void {
  try {
    localStorage.removeItem(LOCAL_CHAT_HISTORY_KEY);
    localStorage.removeItem(LOCAL_CHAT_BACKUP_CONFIG_KEY);
    localStorage.removeItem(LOCAL_CHAT_BACKUPS_KEY);
  } catch {
    // Ignora storage indisponível
  }
}

function toChatMessage(dto: PersistedChatMessageDto): ChatMessage {
  return {
    ...(dto.error ? { error: dto.error } : {}),
    ...(dto.feedback === 'up' || dto.feedback === 'down' ? { feedback: dto.feedback } : {}),
    id: dto.id,
    ...(dto.model ? { model: dto.model } : {}),
    ...(dto.provider ? { provider: dto.provider } : {}),
    ...(dto.reconnected ? { reconnected: true } : {}),
    role: dto.role === 'assistant' ? 'assistant' : 'user',
    sqlBlocks: Array.isArray(dto.sqlBlocks) ? dto.sqlBlocks : [],
    text: dto.text,
    timestamp: dto.timestamp,
  };
}

function toPersistedDto(message: ChatMessage): PersistedChatMessageDto {
  return {
    ...(message.error ? { error: message.error } : {}),
    ...(message.feedback ? { feedback: message.feedback } : {}),
    id: message.id,
    ...(message.model ? { model: message.model } : {}),
    ...(message.provider ? { provider: message.provider } : {}),
    reconnected: Boolean(message.reconnected),
    role: message.role,
    sqlBlocks: message.sqlBlocks,
    text: message.text,
    timestamp: message.timestamp,
  };
}

function readLocalHistory(): ChatMessage[] {
  try {
    const raw = localStorage.getItem(LOCAL_CHAT_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? (parsed as PersistedChatMessageDto[]).map((item) => toChatMessage(item))
      : [];
  } catch {
    return [];
  }
}

function writeLocalHistory(messages: ChatMessage[]): void {
  try {
    localStorage.setItem(LOCAL_CHAT_HISTORY_KEY, JSON.stringify(messages));
  } catch {
    // Ignora storage indisponível
  }
}

function isSafeBackupFolder(folder: string): boolean {
  const trimmed = folder.trim();
  if (!trimmed) return false;
  if (trimmed.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(trimmed)) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  return true;
}

function readLocalBackupConfig(): ChatBackupConfig {
  try {
    const raw = localStorage.getItem(LOCAL_CHAT_BACKUP_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CHAT_BACKUP_CONFIG };
    const parsed = JSON.parse(raw) as Partial<ChatBackupConfig>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      folder:
        typeof parsed.folder === 'string' && isSafeBackupFolder(parsed.folder)
          ? parsed.folder.trim()
          : DEFAULT_CHAT_BACKUP_CONFIG.folder,
      intervalMinutes:
        typeof parsed.intervalMinutes === 'number' && parsed.intervalMinutes >= 1
          ? Math.floor(parsed.intervalMinutes)
          : DEFAULT_CHAT_BACKUP_CONFIG.intervalMinutes,
      ...(typeof parsed.lastBackupAt === 'string' ? { lastBackupAt: parsed.lastBackupAt } : {}),
      lastBackupEpochSecs:
        typeof parsed.lastBackupEpochSecs === 'number' && parsed.lastBackupEpochSecs >= 0
          ? Math.floor(parsed.lastBackupEpochSecs)
          : 0,
      maxBytes:
        typeof parsed.maxBytes === 'number' && parsed.maxBytes >= 512
          ? Math.floor(parsed.maxBytes)
          : DEFAULT_CHAT_BACKUP_CONFIG.maxBytes,
    };
  } catch {
    return { ...DEFAULT_CHAT_BACKUP_CONFIG };
  }
}

function writeLocalBackupConfig(config: ChatBackupConfig): void {
  try {
    localStorage.setItem(LOCAL_CHAT_BACKUP_CONFIG_KEY, JSON.stringify(config));
  } catch {
    // Ignora storage indisponível
  }
}

function createLocalBackupSnapshot(
  messages: ChatMessage[],
  config: ChatBackupConfig,
  triggerReason: string,
): ChatBackupReport {
  const createdAt = new Date().toISOString();
  const payload = JSON.stringify(
    {
      exportedAt: createdAt,
      messageCount: messages.length,
      messages,
      schemaVersion: 1,
      totalBytes: new TextEncoder().encode(JSON.stringify(messages)).length,
      triggerReason,
    },
    null,
    2,
  );
  const bytesWritten = new TextEncoder().encode(payload).length;
  const safeTs = createdAt.replaceAll(':', '-');
  const filePath = `${config.folder}/chat-backup-${safeTs}.json`;

  try {
    const raw = localStorage.getItem(LOCAL_CHAT_BACKUPS_KEY);
    const existing = raw ? (JSON.parse(raw) as Array<{ filePath: string; payload: string }>) : [];
    const next = [...existing.slice(-4), { filePath, payload }];
    localStorage.setItem(LOCAL_CHAT_BACKUPS_KEY, JSON.stringify(next));
  } catch {
    // Ignora storage indisponível
  }

  const nextConfig: ChatBackupConfig = {
    ...config,
    lastBackupAt: createdAt,
    lastBackupEpochSecs: Math.floor(Date.now() / 1000),
  };
  writeLocalBackupConfig(nextConfig);

  return {
    bytesWritten,
    createdAt,
    filePath,
    messageCount: messages.length,
    triggerReason,
  };
}

export async function loadChatHistoryCommand(invoke?: ChatHistoryInvoker): Promise<ChatMessage[]> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    clearLocalChatMirror();
    const result = await resolved<PersistedChatMessageDto[]>('load_chat_history');
    return Array.isArray(result) ? result.map((item) => toChatMessage(item)) : [];
  }
  return readLocalHistory();
}

export async function saveChatMessageCommand(
  message: ChatMessage,
  invoke?: ChatHistoryInvoker,
): Promise<ChatBackupReport | null> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    const report = await resolved<ChatBackupReport | null>('save_chat_message', {
      message: toPersistedDto(message),
    });
    return report ?? null;
  }

  const existing = readLocalHistory();
  const idx = existing.findIndex((item) => item.id === message.id);
  const next =
    idx >= 0
      ? existing.map((item) => (item.id === message.id ? message : item))
      : [...existing, message];
  writeLocalHistory(next);

  const config = readLocalBackupConfig();
  if (!config.enabled) return null;

  const totalBytes = new TextEncoder().encode(JSON.stringify(next)).length;
  const nowSecs = Math.floor(Date.now() / 1000);
  const intervalReached =
    config.intervalMinutes > 0 &&
    config.lastBackupEpochSecs > 0 &&
    nowSecs - config.lastBackupEpochSecs >= config.intervalMinutes * 60;

  if (totalBytes >= config.maxBytes) {
    return createLocalBackupSnapshot(next, config, 'size_limit');
  }
  if (intervalReached) {
    return createLocalBackupSnapshot(next, config, 'interval');
  }
  return null;
}

export async function setChatFeedbackCommand(
  messageId: string,
  rating: ChatFeedbackRating | null,
  invoke?: ChatHistoryInvoker,
): Promise<void> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    await resolved<void>('set_chat_feedback', { messageId, rating });
    return;
  }

  const next = readLocalHistory().map((msg) => {
    if (msg.id !== messageId) return msg;
    if (rating === null) {
      const updated: ChatMessage = { ...msg };
      delete updated.feedback;
      return updated;
    }
    return { ...msg, feedback: rating };
  });
  writeLocalHistory(next);
}

export async function clearChatHistoryCommand(invoke?: ChatHistoryInvoker): Promise<void> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    await resolved<void>('clear_chat_history');
    return;
  }
  writeLocalHistory([]);
}

export async function loadChatBackupConfigCommand(
  invoke?: ChatHistoryInvoker,
): Promise<ChatBackupConfig> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    return resolved<ChatBackupConfig>('load_chat_backup_config');
  }
  return readLocalBackupConfig();
}

export async function saveChatBackupConfigCommand(
  config: ChatBackupConfig,
  invoke?: ChatHistoryInvoker,
): Promise<ChatBackupConfig> {
  const trimmedFolder = config.folder.trim();
  if (!isSafeBackupFolder(trimmedFolder)) {
    throw new Error('Pasta de backup inválida: informe um caminho relativo seguro.');
  }
  const normalized: ChatBackupConfig = {
    ...config,
    folder: trimmedFolder,
    intervalMinutes: Math.max(1, Math.floor(config.intervalMinutes)),
    maxBytes: Math.max(512, Math.floor(config.maxBytes)),
  };

  const resolved = getInvoker(invoke);
  if (resolved) {
    return resolved<ChatBackupConfig>('save_chat_backup_config', { config: normalized });
  }
  writeLocalBackupConfig(normalized);
  return normalized;
}

export async function runChatBackupCommand(invoke?: ChatHistoryInvoker): Promise<ChatBackupReport> {
  const resolved = getInvoker(invoke);
  if (resolved) {
    return resolved<ChatBackupReport>('run_chat_backup');
  }
  const history = readLocalHistory();
  const config = readLocalBackupConfig();
  return createLocalBackupSnapshot(history, config, 'manual');
}

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

export type AgentTaskMode = 'plan_optimization' | 'sql_generation';

export interface ChatMessage {
  error?: string;
  id: string;
  model?: string;
  provider?: string;
  reconnected?: boolean;
  role: 'assistant' | 'user';
  sqlBlocks: string[];
  streaming?: boolean;
  text: string;
  timestamp: string;
}

export interface ChatState {
  activeRequestId: string | null;
  error: string | null;
  messages: ChatMessage[];
  reconnecting: boolean;
  selectedTask: AgentTaskMode;
  streaming: boolean;
}

export const defaultChatState: ChatState = {
  activeRequestId: null,
  error: null,
  messages: [],
  reconnecting: false,
  selectedTask: 'sql_generation',
  streaming: false,
};

/**
 * Extrai blocos de código SQL (` ```sql ... ``` ` ou ` ```tsql ... ``` `) de uma resposta Markdown.
 */
export function extractSqlBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const regex = /```(?:t?sql)\s*\r?\n([\s\S]*?)```/gi;
  let match: RegExpExecArray | null = regex.exec(markdown);

  while (match !== null) {
    const content = match[1]?.trim();
    if (content) {
      blocks.push(content);
    }
    match = regex.exec(markdown);
  }

  return blocks;
}

function nowTimeString(): string {
  return new Date().toTimeString().slice(0, 8);
}

const chatSlice = createSlice({
  name: 'chat',
  initialState: defaultChatState,
  reducers: {
    startAgentTurn(
      state,
      action: PayloadAction<{
        assistantMessageId: string;
        requestId: string;
        userMessageId: string;
        userText: string;
      }>,
    ) {
      const timestamp = nowTimeString();
      state.streaming = true;
      state.reconnecting = false;
      state.activeRequestId = action.payload.requestId;
      state.error = null;

      state.messages.push({
        id: action.payload.userMessageId,
        role: 'user',
        sqlBlocks: extractSqlBlocks(action.payload.userText),
        text: action.payload.userText,
        timestamp,
      });

      state.messages.push({
        id: action.payload.assistantMessageId,
        role: 'assistant',
        sqlBlocks: [],
        streaming: true,
        text: '',
        timestamp,
      });
    },
    appendAgentDelta(
      state,
      action: PayloadAction<{
        delta: string;
        model?: string;
        provider?: string;
        replaceText?: boolean;
        requestId: string;
      }>,
    ) {
      if (state.activeRequestId !== action.payload.requestId) return;
      const target = state.messages[state.messages.length - 1];
      if (!target || target.role !== 'assistant') return;

      target.text = action.payload.replaceText
        ? action.payload.delta
        : `${target.text}${action.payload.delta}`;
      target.sqlBlocks = extractSqlBlocks(target.text);
      if (action.payload.model) target.model = action.payload.model;
      if (action.payload.provider) target.provider = action.payload.provider;
      state.reconnecting = false;
    },
    setAgentReconnecting(
      state,
      action: PayloadAction<{ reconnecting: boolean; requestId: string }>,
    ) {
      if (state.activeRequestId !== action.payload.requestId) return;
      state.reconnecting = action.payload.reconnecting;
      const target = state.messages[state.messages.length - 1];
      if (target && target.role === 'assistant' && action.payload.reconnecting) {
        target.reconnected = true;
      }
    },
    completeAgentTurn(
      state,
      action: PayloadAction<{
        finalText?: string;
        model?: string;
        provider?: string;
        requestId: string;
      }>,
    ) {
      if (state.activeRequestId !== action.payload.requestId) return;
      const target = state.messages[state.messages.length - 1];
      if (target && target.role === 'assistant') {
        if (action.payload.finalText !== undefined && action.payload.finalText.length > 0) {
          target.text = action.payload.finalText;
        }
        target.sqlBlocks = extractSqlBlocks(target.text);
        target.streaming = false;
        if (action.payload.model) target.model = action.payload.model;
        if (action.payload.provider) target.provider = action.payload.provider;
      }
      state.streaming = false;
      state.reconnecting = false;
      state.activeRequestId = null;
    },
    failAgentTurn(state, action: PayloadAction<{ error: string; requestId: string }>) {
      if (state.activeRequestId !== action.payload.requestId) return;
      const target = state.messages[state.messages.length - 1];
      if (target && target.role === 'assistant') {
        target.streaming = false;
        target.error = action.payload.error;
        if (!target.text) {
          target.text = `Erro ao consultar o agente: ${action.payload.error}`;
        }
      }
      state.streaming = false;
      state.reconnecting = false;
      state.activeRequestId = null;
      state.error = action.payload.error;
    },
    setAgentTask(state, action: PayloadAction<AgentTaskMode>) {
      state.selectedTask = action.payload;
    },
    clearChatMessages(state) {
      state.messages = [];
      state.error = null;
      state.streaming = false;
      state.reconnecting = false;
      state.activeRequestId = null;
    },
  },
});

export const {
  appendAgentDelta,
  clearChatMessages,
  completeAgentTurn,
  failAgentTurn,
  setAgentReconnecting,
  setAgentTask,
  startAgentTurn,
} = chatSlice.actions;

export const chatReducer = chatSlice.reducer;

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

export type AgentTaskMode = 'plan_optimization' | 'sql_generation';
export type ChatFeedbackRating = 'down' | 'up';
export type ChatErrorKind = 'malformed' | 'offline' | 'rate_limit' | 'unknown';

export interface ChatMessage {
  error?: string;
  feedback?: ChatFeedbackRating;
  id: string;
  malformedFallback?: boolean;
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
  errorKind: ChatErrorKind | null;
  messages: ChatMessage[];
  reconnecting: boolean;
  selectedTask: AgentTaskMode;
  streaming: boolean;
}

export const defaultChatState: ChatState = {
  activeRequestId: null,
  error: null,
  errorKind: null,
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
      state.errorKind = null;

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
        error?: string;
        finalText?: string;
        malformed?: boolean;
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
        if (action.payload.malformed) {
          target.malformedFallback = true;
          if (action.payload.error) {
            target.error = action.payload.error;
          }
        }
      }
      state.streaming = false;
      state.reconnecting = false;
      state.activeRequestId = null;
      if (action.payload.malformed) {
        state.error =
          action.payload.error ??
          'A resposta do agente veio malformada. Aplicamos um fallback seguro.';
        state.errorKind = 'malformed';
      } else {
        state.error = null;
        state.errorKind = null;
      }
    },
    failAgentTurn(
      state,
      action: PayloadAction<{ error: string; errorKind?: ChatErrorKind; requestId: string }>,
    ) {
      if (state.activeRequestId !== action.payload.requestId) return;
      const target = state.messages[state.messages.length - 1];
      if (target && target.role === 'assistant') {
        target.streaming = false;
        target.error = action.payload.error;
        if (!target.text) {
          target.text = action.payload.error;
        }
      }
      state.streaming = false;
      state.reconnecting = false;
      state.activeRequestId = null;
      state.error = action.payload.error;
      state.errorKind = action.payload.errorKind ?? 'unknown';
    },
    hydrateChatHistory(state, action: PayloadAction<ChatMessage[]>) {
      if (state.streaming) return;
      state.messages = action.payload.map((msg) => ({
        ...msg,
        sqlBlocks: msg.sqlBlocks.length > 0 ? msg.sqlBlocks : extractSqlBlocks(msg.text),
        streaming: false,
      }));
    },
    setMessageFeedback(
      state,
      action: PayloadAction<{ id: string; rating: ChatFeedbackRating | null }>,
    ) {
      const target = state.messages.find((msg) => msg.id === action.payload.id);
      if (!target) return;
      if (action.payload.rating === null) {
        delete target.feedback;
      } else {
        target.feedback = action.payload.rating;
      }
    },
    clearChatError(state) {
      state.error = null;
      state.errorKind = null;
    },
    setAgentTask(state, action: PayloadAction<AgentTaskMode>) {
      state.selectedTask = action.payload;
    },
    clearChatMessages(state) {
      state.messages = [];
      state.error = null;
      state.errorKind = null;
      state.streaming = false;
      state.reconnecting = false;
      state.activeRequestId = null;
    },
  },
});

export const {
  appendAgentDelta,
  clearChatError,
  clearChatMessages,
  completeAgentTurn,
  failAgentTurn,
  hydrateChatHistory,
  setAgentReconnecting,
  setAgentTask,
  setMessageFeedback,
  startAgentTurn,
} = chatSlice.actions;

export const chatReducer = chatSlice.reducer;

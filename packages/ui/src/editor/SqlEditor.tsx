import Editor, { type OnMount } from '@monaco-editor/react';
import { useEffect, useRef } from 'react';

import { configureMonaco, SQL_THEME_DARK, SQL_THEME_LIGHT } from './monacoSetup';

import type { TabCursor, TabScroll } from '../store/tabsSlice';
import type * as Monaco from 'monaco-editor';

export interface SqlEditorProps {
  cursor?: TabCursor;
  onChange: (sql: string) => void;
  onCursorChange?: (cursor: TabCursor) => void;
  onFormatRequest?: () => void;
  onScrollChange?: (scroll: TabScroll) => void;
  onSelectionChange?: (selectedSql: string) => void;
  scroll?: TabScroll;
  tabId?: string;
  theme?: 'dark' | 'light';
  value: string;
}

export function SqlEditor({
  cursor,
  onChange,
  onCursorChange,
  onFormatRequest,
  onScrollChange,
  onSelectionChange,
  scroll,
  tabId,
  theme = 'dark',
  value,
}: SqlEditorProps) {
  const monacoTheme = theme === 'light' ? SQL_THEME_LIGHT : SQL_THEME_DARK;
  const selectionCallbackRef = useRef(onSelectionChange);
  const cursorCallbackRef = useRef(onCursorChange);
  const scrollCallbackRef = useRef(onScrollChange);
  const formatCallbackRef = useRef(onFormatRequest);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const disposablesRef = useRef<Monaco.IDisposable[]>([]);

  useEffect(() => {
    selectionCallbackRef.current = onSelectionChange;
  }, [onSelectionChange]);

  useEffect(() => {
    cursorCallbackRef.current = onCursorChange;
  }, [onCursorChange]);

  useEffect(() => {
    scrollCallbackRef.current = onScrollChange;
  }, [onScrollChange]);

  useEffect(() => {
    formatCallbackRef.current = onFormatRequest;
  }, [onFormatRequest]);

  // Limpa listeners do Monaco ao desmontar para evitar memory leaks
  useEffect(() => {
    return () => {
      for (const disposable of disposablesRef.current) {
        disposable.dispose();
      }
      disposablesRef.current = [];
      editorRef.current = null;
    };
  }, []);

  // Restaura posição do cursor e scroll ao trocar de aba
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (cursor && typeof editor.setPosition === 'function') {
      editor.setPosition({ column: cursor.column, lineNumber: cursor.lineNumber });
    }
    if (scroll && typeof editor.setScrollPosition === 'function') {
      editor.setScrollPosition({ scrollLeft: scroll.scrollLeft, scrollTop: scroll.scrollTop });
    }
    // Intencionalmente dispara apenas quando a aba ativa muda
  }, [tabId]);

  const handleMount: OnMount = (editor, monaco) => {
    for (const disposable of disposablesRef.current) {
      disposable.dispose();
    }
    disposablesRef.current = [];
    editorRef.current = editor;

    const syncSelection = () => {
      const callback = selectionCallbackRef.current;
      if (!callback) return;
      const model = editor.getModel();
      const selection = editor.getSelection();
      if (!model || !selection || selection.isEmpty()) {
        callback('');
        return;
      }
      callback(model.getValueInRange(selection));
    };

    const syncCursor = () => {
      const callback = cursorCallbackRef.current;
      if (!callback) return;
      const pos = editor.getPosition?.();
      if (pos) {
        callback({ column: pos.column, lineNumber: pos.lineNumber });
      }
    };

    const d1 = editor.onDidChangeCursorSelection(() => {
      syncSelection();
      syncCursor();
    });
    const d2 = editor.onDidChangeModelContent(syncSelection);
    if (d1) disposablesRef.current.push(d1);
    if (d2) disposablesRef.current.push(d2);

    if (typeof editor.onDidScrollChange === 'function') {
      const d3 = editor.onDidScrollChange((event) => {
        scrollCallbackRef.current?.({
          scrollLeft: event.scrollLeft,
          scrollTop: event.scrollTop,
        });
      });
      if (d3) disposablesRef.current.push(d3);
    }

    if (typeof editor.addCommand === 'function' && monaco?.KeyMod && monaco?.KeyCode) {
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF, () => {
        formatCallbackRef.current?.();
      });
    }
  };

  return (
    <Editor
      beforeMount={configureMonaco}
      height="100%"
      language="sql"
      onChange={(nextValue) => onChange(nextValue ?? '')}
      onMount={handleMount}
      options={{
        automaticLayout: true,
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 13,
        minimap: { enabled: false },
        padding: { top: 16 },
        scrollBeyondLastLine: false,
      }}
      theme={monacoTheme}
      value={value}
    />
  );
}

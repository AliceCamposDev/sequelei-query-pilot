import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SqlEditor } from './SqlEditor';

interface MockMonacoEditor {
  addCommand: ReturnType<typeof vi.fn>;
  getModel: () => { getValueInRange: () => string };
  getPosition: () => { column: number; lineNumber: number };
  getSelection: () => { isEmpty: () => boolean };
  onDidChangeCursorSelection: ReturnType<typeof vi.fn>;
  onDidChangeModelContent: ReturnType<typeof vi.fn>;
  onDidScrollChange: ReturnType<typeof vi.fn>;
  setPosition: ReturnType<typeof vi.fn>;
  setScrollPosition: ReturnType<typeof vi.fn>;
}

let lastBeforeMount: ((monaco: unknown) => void) | undefined;
let lastOnMount: ((editor: MockMonacoEditor, monaco: unknown) => void) | undefined;

vi.mock('@monaco-editor/react', () => ({
  default: ({
    beforeMount,
    onChange,
    onMount,
    theme,
    value,
  }: {
    beforeMount?: (monaco: unknown) => void;
    onChange: (value: string) => void;
    onMount?: (editor: MockMonacoEditor, monaco: unknown) => void;
    theme: string;
    value: string;
  }) => {
    lastBeforeMount = beforeMount;
    lastOnMount = onMount;
    return (
      <div data-testid="monaco-wrapper" data-theme={theme}>
        <textarea
          aria-label="Monaco SQL editor"
          onChange={(event) => onChange(event.target.value)}
          value={value}
        />
      </div>
    );
  },
}));

describe('SqlEditor', () => {
  afterEach(() => {
    cleanup();
    lastBeforeMount = undefined;
    lastOnMount = undefined;
  });

  it('renderiza Monaco e propaga alterações SQL', () => {
    const onChange = vi.fn();

    render(<SqlEditor onChange={onChange} value="select 1" />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Monaco SQL editor' }), {
      target: { value: 'select 2' },
    });

    expect(onChange).toHaveBeenCalledWith('select 2');
  });

  it('aplica tema dark por padrão e alterna para light quando especificado', () => {
    const { rerender } = render(<SqlEditor onChange={vi.fn()} value="select 1" />);
    expect(screen.getByTestId('monaco-wrapper').getAttribute('data-theme')).toBe('sequelei-dark');

    rerender(<SqlEditor onChange={vi.fn()} theme="light" value="select 1" />);
    expect(screen.getByTestId('monaco-wrapper').getAttribute('data-theme')).toBe('sequelei-light');
  });

  it('sincroniza seleção, cursor, scroll, atalho de formatação e faz dispose dos listeners ao desmontar', () => {
    const onSelectionChange = vi.fn();
    const onCursorChange = vi.fn();
    const onScrollChange = vi.fn();
    const onFormatRequest = vi.fn();

    const disposeSelection = vi.fn();
    const disposeContent = vi.fn();
    const disposeScroll = vi.fn();

    let selectionHandler: (() => void) | undefined;
    let scrollHandler: ((event: { scrollLeft: number; scrollTop: number }) => void) | undefined;
    let formatHandler: (() => void) | undefined;

    const mockEditor: MockMonacoEditor = {
      addCommand: vi.fn((_keybinding: number, handler: () => void) => {
        formatHandler = handler;
      }),
      getModel: () => ({ getValueInRange: () => 'select 1' }),
      getPosition: () => ({ column: 9, lineNumber: 3 }),
      getSelection: () => ({ isEmpty: () => false }),
      onDidChangeCursorSelection: vi.fn((handler: () => void) => {
        selectionHandler = handler;
        return { dispose: disposeSelection };
      }),
      onDidChangeModelContent: vi.fn(() => ({ dispose: disposeContent })),
      onDidScrollChange: vi.fn(
        (handler: (event: { scrollLeft: number; scrollTop: number }) => void) => {
          scrollHandler = handler;
          return { dispose: disposeScroll };
        },
      ),
      setPosition: vi.fn(),
      setScrollPosition: vi.fn(),
    };

    const mockMonaco = {
      KeyCode: { KeyF: 36 },
      KeyMod: { CtrlCmd: 2048, Shift: 1024 },
      editor: { defineTheme: vi.fn() },
      languages: { setTokensProvider: vi.fn() },
    };

    const { rerender, unmount } = render(
      <SqlEditor
        cursor={{ column: 4, lineNumber: 2 }}
        onChange={vi.fn()}
        onCursorChange={onCursorChange}
        onFormatRequest={onFormatRequest}
        onScrollChange={onScrollChange}
        onSelectionChange={onSelectionChange}
        scroll={{ scrollLeft: 0, scrollTop: 40 }}
        tabId="tab-1"
        value="select 1"
      />,
    );

    lastBeforeMount?.(mockMonaco);
    expect(mockMonaco.editor.defineTheme).toHaveBeenCalled();

    lastOnMount?.(mockEditor, mockMonaco);
    selectionHandler?.();
    expect(onSelectionChange).toHaveBeenCalledWith('select 1');
    expect(onCursorChange).toHaveBeenCalledWith({ column: 9, lineNumber: 3 });

    scrollHandler?.({ scrollLeft: 12, scrollTop: 120 });
    expect(onScrollChange).toHaveBeenCalledWith({ scrollLeft: 12, scrollTop: 120 });

    formatHandler?.();
    expect(onFormatRequest).toHaveBeenCalledTimes(1);

    // Trocar de aba restaura cursor e scroll
    rerender(
      <SqlEditor
        cursor={{ column: 5, lineNumber: 7 }}
        onChange={vi.fn()}
        onCursorChange={onCursorChange}
        onFormatRequest={onFormatRequest}
        onScrollChange={onScrollChange}
        onSelectionChange={onSelectionChange}
        scroll={{ scrollLeft: 2, scrollTop: 80 }}
        tabId="tab-2"
        value="select 2"
      />,
    );
    expect(mockEditor.setPosition).toHaveBeenCalledWith({ column: 5, lineNumber: 7 });
    expect(mockEditor.setScrollPosition).toHaveBeenCalledWith({ scrollLeft: 2, scrollTop: 80 });

    // Desmontar faz dispose de todos os listeners (evita memory leak)
    unmount();
    expect(disposeSelection).toHaveBeenCalledTimes(1);
    expect(disposeContent).toHaveBeenCalledTimes(1);
    expect(disposeScroll).toHaveBeenCalledTimes(1);
  });
});

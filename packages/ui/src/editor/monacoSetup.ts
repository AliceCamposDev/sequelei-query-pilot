import { tokenize } from '@sequelei/core';

import type * as Monaco from 'monaco-editor';

export const SQL_THEME_DARK = 'sequelei-dark';
export const SQL_THEME_LIGHT = 'sequelei-light';
export const SQL_THEME = SQL_THEME_DARK;

class SqlLineState implements Monaco.languages.IState {
  clone(): Monaco.languages.IState {
    return new SqlLineState();
  }

  equals(other: Monaco.languages.IState): boolean {
    return other instanceof SqlLineState;
  }
}

export function createSqlTokensProvider(): Monaco.languages.TokensProvider {
  return {
    getInitialState: () => new SqlLineState(),
    tokenize: (line: string, state: Monaco.languages.IState) => {
      const tokens = tokenize(line);
      return {
        endState: state.clone(),
        tokens: tokens.map((token) => ({
          scopes: token.kind,
          startIndex: token.start,
        })),
      };
    },
  };
}

export function configureMonaco(monaco: typeof Monaco) {
  monaco.editor.defineTheme(SQL_THEME_DARK, {
    base: 'vs-dark',
    colors: {
      'editor.background': '#0b0814',
      'editor.foreground': '#e9e3f0',
      'editorCursor.foreground': '#a994f2',
      'editorLineNumber.foreground': '#9f93ae',
    },
    inherit: true,
    rules: [
      { foreground: 'a994f2', token: 'keyword' },
      { foreground: 'fc97b6', token: 'string' },
      { foreground: 'acaad1', token: 'number' },
      { foreground: '9f93ae', token: 'comment' },
      { foreground: 'e9e3f0', token: 'function' },
      { foreground: '9f93ae', token: 'operator' },
      { foreground: 'fc97b6', token: 'nolock' },
    ],
  });

  monaco.editor.defineTheme(SQL_THEME_LIGHT, {
    base: 'vs',
    colors: {
      'editor.background': '#ffffff',
      'editor.foreground': '#171128',
      'editorCursor.foreground': '#5b3ec4',
      'editorLineNumber.foreground': '#5c507a',
    },
    inherit: true,
    rules: [
      { foreground: '5b3ec4', token: 'keyword' },
      { foreground: 'a82055', token: 'string' },
      { foreground: '4a3b9c', token: 'number' },
      { foreground: '5c507a', token: 'comment' },
      { foreground: '171128', token: 'function' },
      { foreground: '5c507a', token: 'operator' },
      { foreground: 'a82055', token: 'nolock' },
    ],
  });

  // Alias retrocompatível com testes e referências antigas
  monaco.editor.defineTheme('sequelei-sql', {
    base: 'vs-dark',
    colors: {
      'editor.background': '#0b0814',
      'editor.foreground': '#e9e3f0',
      'editorCursor.foreground': '#a994f2',
      'editorLineNumber.foreground': '#9f93ae',
    },
    inherit: true,
    rules: [
      { foreground: 'a994f2', token: 'keyword' },
      { foreground: 'fc97b6', token: 'string' },
      { foreground: 'acaad1', token: 'number' },
      { foreground: '9f93ae', token: 'comment' },
      { foreground: 'e9e3f0', token: 'function' },
      { foreground: '9f93ae', token: 'operator' },
      { foreground: 'fc97b6', token: 'nolock' },
    ],
  });

  if (monaco.languages?.setTokensProvider) {
    monaco.languages.setTokensProvider('sql', createSqlTokensProvider());
  }
}

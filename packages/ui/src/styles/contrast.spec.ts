import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function channel(value: number) {
  const normalized = value / 255;

  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(foreground: string, background: string) {
  const parse = (color: string) => {
    const values = color.match(/[a-f\d]{2}/gi)?.map((value) => Number.parseInt(value, 16));

    if (!values || values.length !== 3) {
      throw new Error(`Cor inválida: ${color}`);
    }

    const [red, green, blue] = values as [number, number, number];
    return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
  };

  const foregroundLuminance = parse(foreground);
  const backgroundLuminance = parse(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);

  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssVars(blockBody: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const regex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match = regex.exec(blockBody);
  while (match) {
    vars[match[1]!] = match[2]!.trim();
    match = regex.exec(blockBody);
  }
  return vars;
}

function resolveColorToken(name: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 8) {
    throw new Error(`Referência circular em token CSS: ${name}`);
  }
  const value = vars[name];
  if (!value) {
    throw new Error(`Token CSS ausente: ${name}`);
  }
  const ref = /^var\((--[a-z0-9-]+)\)$/i.exec(value);
  if (ref) {
    return resolveColorToken(ref[1]!, vars, depth + 1);
  }
  return value;
}

function loadThemeTokens() {
  const css = readFileSync(resolve(__dirname, './tokens.css'), 'utf8');
  const rootMatch = /:root\s*\{([^}]+)\}/.exec(css);
  const lightMatch = /:root\[data-theme='light'\]\s*\{([^}]+)\}/.exec(css);

  if (!rootMatch?.[1] || !lightMatch?.[1]) {
    throw new Error('Blocos :root ou :root[data-theme="light"] não encontrados em tokens.css');
  }

  const darkVars = parseCssVars(rootMatch[1]);
  const lightVars = { ...darkVars, ...parseCssVars(lightMatch[1]) };
  return { darkVars, lightVars };
}

describe('contraste dos temas (WCAG 2.1 AA a partir de tokens.css)', () => {
  const { darkVars, lightVars } = loadThemeTokens();

  const foregroundTokens = [
    '--text',
    '--text-dim',
    '--text-faint',
    '--accent',
    '--success',
    '--warning',
    '--danger',
    '--info',
    '--syn-keyword',
    '--syn-string',
    '--syn-number',
    '--syn-function',
    '--syn-comment',
    '--syn-operator',
    '--syn-nolock',
  ] as const;

  const surfaceTokens = ['--bg-0', '--bg-1', '--bg-2'] as const;

  it('mantém contraste AA (>= 4.5:1) para todos os tokens semânticos no tema escuro', () => {
    for (const bgToken of surfaceTokens) {
      const bg = resolveColorToken(bgToken, darkVars);
      for (const fgToken of foregroundTokens) {
        const fg = resolveColorToken(fgToken, darkVars);
        expect(
          contrastRatio(fg, bg),
          `dark: ${fgToken} (${fg}) sobre ${bgToken} (${bg})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    expect(
      contrastRatio(
        resolveColorToken('--on-accent', darkVars),
        resolveColorToken('--accent', darkVars),
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('mantém contraste AA (>= 4.5:1) para todos os tokens semânticos no tema claro', () => {
    for (const bgToken of surfaceTokens) {
      const bg = resolveColorToken(bgToken, lightVars);
      for (const fgToken of foregroundTokens) {
        const fg = resolveColorToken(fgToken, lightVars);
        expect(
          contrastRatio(fg, bg),
          `light: ${fgToken} (${fg}) sobre ${bgToken} (${bg})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    expect(
      contrastRatio(
        resolveColorToken('--on-accent', lightVars),
        resolveColorToken('--accent', lightVars),
      ),
    ).toBeGreaterThanOrEqual(4.5);

    // Topbar de produção: texto --ink-black sobre --cotton-candy e badge --lavender sobre --ink-black
    expect(
      contrastRatio(
        resolveColorToken('--ink-black', lightVars),
        resolveColorToken('--cotton-candy', lightVars),
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(
        resolveColorToken('--lavender', lightVars),
        resolveColorToken('--ink-black', lightVars),
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });
});

import { describe, expect, it } from 'vitest';

import {
  buildPrompt,
  classifyCommand,
  classifyRisk,
  detectSqlAntiPatterns,
  formatSQL,
  injectNolock,
  prepareSql,
  tokenize,
  validateGeneratedSql,
} from './index';

describe('smoke — integração da API pública de @sequelei/core', () => {
  it('executa o pipeline completo de leitura, risco, validação e prompt sem erros', () => {
    const raw = 'SELECT TOP 5 Id, Nome FROM dbo.Clientes WHERE Ativo = 1';
    const tokens = tokenize(raw);
    expect(tokens.length).toBeGreaterThan(5);
    expect(classifyCommand(raw)).toBe('read');

    const prepared = prepareSql(raw, { applyNolock: true });
    expect(prepared.nolockApplied).toBe(true);
    expect(prepared.executableSql).toContain('with (nolock)');
    expect(formatSQL(prepared.executableSql)).toContain('select top 5');

    const risk = classifyRisk(prepared.executableSql);
    expect(risk.level).toBe('none');
    expect(risk.requiresConfirmation).toBe(false);

    const validation = validateGeneratedSql(raw, {
      database: 'SequeleiDev',
      tables: [
        {
          columns: [
            { isPrimaryKey: true, name: 'Id', type: 'int' },
            { name: 'Nome', type: 'nvarchar(100)' },
            { name: 'Ativo', type: 'bit' },
          ],
          name: 'Clientes',
          schema: 'dbo',
        },
      ],
    });
    expect(validation.valid).toBe(true);
    expect(detectSqlAntiPatterns(prepared.executableSql)).toHaveLength(0);
    expect(injectNolock(raw)).toContain('with (nolock)');

    const built = buildPrompt({
      schema: { database: 'SequeleiDev', tables: [] },
      userMessage: 'Listar clientes ativos',
    });
    expect(built.messages.length).toBeGreaterThan(0);
  });
});

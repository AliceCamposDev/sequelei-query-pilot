import { describe, expect, it } from 'vitest';

import { classifyCommand, parseSqlStatements } from './command-classifier';
import { formatSQL } from './formatter';
import { tokenize } from './highlighter';
import { injectNolock } from './nolock-injector';
import { buildPrompt, estimateTokens } from './prompt-builder';
import { classifyRisk } from './risk-classifier';
import {
  detectAgentCapability,
  detectSqlAntiPatterns,
  fixCommonSqlIssues,
  rewriteSqlAsCte,
} from './sql-capabilities';
import { prepareSql } from './sql-pipeline';
import { validateGeneratedSql } from './sql-validator';

describe('Auditoria de segurança e regressão de parser em @sequelei/core', () => {
  it('bloqueia bypass de SELECT ... INTO após WITH (NOLOCK) sem ponto e vírgula e CTE com lista de colunas', () => {
    const batch1 = [
      'SELECT * FROM dbo.Clientes WITH (NOLOCK)',
      'SELECT * INTO dbo.BackupClientes FROM dbo.Clientes WITH (NOLOCK)',
    ].join('\n');
    expect(classifyCommand(batch1)).toBe('write');
    expect(classifyRisk(batch1).requiresConfirmation).toBe(true);

    const batch2 = [
      'SELECT * FROM dbo.Clientes WITH (NOLOCK)',
      'WITH cte (Id) AS (SELECT Id FROM dbo.Clientes)',
      'SELECT * INTO dbo.BackupClientes FROM cte',
    ].join('\n');
    expect(classifyCommand(batch2)).toBe('write');
    expect(classifyRisk(batch2).requiresConfirmation).toBe(true);
  });

  it('detecta bypasses de tautologia em WHERE (OPTION, aritmética, NOT <>, [Id]=Id, IN, IS NOT NULL, EXISTS, BETWEEN)', () => {
    const highRiskQueries = [
      'DELETE FROM dbo.Clientes WHERE 1 = 1 OPTION (RECOMPILE)',
      'DELETE FROM dbo.Clientes WHERE 1 + 1 = 2',
      'DELETE FROM dbo.Clientes WHERE +1 = +1',
      'UPDATE dbo.Clientes SET Ativo = 0 WHERE NOT (1 <> 1)',
      'UPDATE dbo.Clientes SET Ativo = 0 WHERE NOT FALSE',
      "DELETE FROM dbo.Clientes WHERE N'a' = N'a'",
      "DELETE FROM dbo.Clientes WHERE 'a' = 'A'",
      'DELETE FROM dbo.Clientes WHERE [Id] = Id',
      'DELETE FROM dbo.Clientes WHERE 1 IS NOT NULL',
      'DELETE FROM dbo.Clientes WHERE 1 IN (1, 2)',
      'DELETE FROM dbo.Clientes WHERE EXISTS (SELECT 1)',
      'DELETE FROM dbo.Clientes WHERE 1 BETWEEN 0 AND 2',
    ];

    for (const sql of highRiskQueries) {
      const risk = classifyRisk(sql);
      expect(risk.level, `esperava risco high para: ${sql}`).toBe('high');
      expect(risk.confirmationMode, `esperava keyword para: ${sql}`).toBe('keyword');
    }

    // BETWEEN com coluna real não é sempre verdadeiro
    const safeBetween = classifyRisk('DELETE FROM dbo.Clientes WHERE Id BETWEEN 10 AND 20');
    expect(safeBetween.level).toBe('medium');
  });

  it('extrai targetObject corretamente em DROP FUNCTION/TRIGGER, CREATE OR ALTER, UNIQUE INDEX e EXEC @ret =', () => {
    expect(classifyRisk('DROP FUNCTION dbo.fn_Calc').targetObject).toBe('dbo.fn_Calc');
    expect(classifyRisk('DROP TRIGGER dbo.tr_Audit').targetObject).toBe('dbo.tr_Audit');
    expect(classifyRisk('CREATE OR ALTER VIEW dbo.vw_Clientes AS SELECT 1 AS A').targetObject).toBe(
      'dbo.vw_Clientes',
    );
    expect(
      classifyRisk('CREATE UNIQUE NONCLUSTERED INDEX IX_Cli ON dbo.Clientes(Id)').targetObject,
    ).toBe('IX_Cli');
    expect(classifyRisk('EXEC @ret = dbo.sp_Atualizar').targetObject).toBe('dbo.sp_Atualizar');
  });

  it('suporta SET NOCOUNT ON; SELECT 1;, comentários de bloco aninhados, GO com comentário de bloco e (SELECT 1) UNION (SELECT 2)', () => {
    expect(classifyCommand('SET NOCOUNT ON; SELECT 1;')).toBe('read');
    expect(classifyCommand('/* outer /* inner */ still comment */ SELECT 1')).toBe('read');
    expect(classifyCommand('SELECT 1\nGO /* fim */\nSELECT 2')).toBe('read');
    expect(classifyCommand('(SELECT 1) UNION (SELECT 2)')).toBe('read');
    expect(classifyCommand('COMMIT WORK; SELECT 1;')).toBe('read');
    expect(parseSqlStatements('SET NOCOUNT ON; SELECT 1;')).toHaveLength(1);
  });

  it('tokeniza corretamente N\'...\', "quoted", [a]]b], 0x1A, a-1, &|^~, += e LEFT(col, 5)', () => {
    const nStr = tokenize("SELECT N'olá' FROM dbo.Clientes");
    expect(nStr.find((t) => t.kind === 'string')?.text).toBe("N'olá'");

    const sub = tokenize('SELECT a-1, 10-5, -3 FROM dbo.T');
    expect(sub.map((t) => t.text)).toEqual([
      'SELECT',
      'a',
      '-',
      '1',
      ',',
      '10',
      '-',
      '5',
      ',',
      '-3',
      'FROM',
      'dbo.T',
    ]);

    const extras = tokenize('SELECT "First Name", [col]]x], a | b, 0x1A, LEFT(Nome, 3) FROM dbo.T');
    expect(extras.some((t) => t.kind === 'identifier' && t.text === '"First Name"')).toBe(true);
    expect(extras.some((t) => t.kind === 'identifier' && t.text === '[col]]x]')).toBe(true);
    expect(extras.some((t) => t.kind === 'operator' && t.text === '|')).toBe(true);
    expect(extras.some((t) => t.kind === 'number' && t.text === '0x1A')).toBe(true);
    expect(extras.some((t) => t.kind === 'function' && t.text === 'LEFT')).toBe(true);
  });

  it('não injeta NOLOCK em variável de tabela @tbl nem dentro de TRIM(... FROM col) e suporta CTE após USE e hints legados', () => {
    expect(injectNolock('SELECT * FROM @Clientes')).toBe('SELECT * FROM @Clientes');
    expect(injectNolock("SELECT TRIM(' ' FROM c.Nome) FROM dbo.Clientes c")).toBe(
      "SELECT TRIM(' ' FROM c.Nome) FROM dbo.Clientes c with (nolock)",
    );

    const cteAfterUse =
      'USE SequeleiDev\nWITH cte AS (SELECT Id FROM dbo.Clientes)\nSELECT * FROM cte';
    const injectedCte = injectNolock(cteAfterUse);
    expect(injectedCte).toContain('dbo.Clientes with (nolock)');
    expect(injectedCte).not.toContain('from cte with (nolock)');
    expect(injectedCte).not.toContain('FROM cte with (nolock)');

    const legacyUpdlock = injectNolock('SELECT * FROM dbo.Clientes c (updlock)', { verbose: true });
    expect(legacyUpdlock.sql).toBe('SELECT * FROM dbo.Clientes c (updlock)');
    expect(legacyUpdlock.warnings[0]).toMatch(/Hint existente preservado/i);

    expect(injectNolock('SELECT * FROM dbo.Clientes day')).toBe(
      'SELECT * FROM dbo.Clientes day with (nolock)',
    );
  });

  it('formatSQL suporta lowercaseKeywords: false, TOP (10), TOP 10 PERCENT e preserva ON fora de JOIN', () => {
    expect(formatSQL('SELECT Id FROM dbo.Clientes', { lowercaseKeywords: false })).toBe(
      'SELECT Id\nFROM dbo.Clientes',
    );
    expect(
      prepareSql('SELECT Id FROM dbo.Clientes', { applyNolock: false, lowercaseKeywords: false })
        .formattedSql,
    ).toBe('SELECT Id\nFROM dbo.Clientes');
    expect(formatSQL('SELECT TOP (10) a, b FROM dbo.T')).toBe(
      'select top (10)\n    a,\n    b\nfrom dbo.T',
    );
    expect(formatSQL('SELECT TOP 10 PERCENT a, b FROM dbo.T')).toBe(
      'select top 10 percent\n    a,\n    b\nfrom dbo.T',
    );
    expect(formatSQL('SET NOCOUNT ON;')).toBe('set NOCOUNT on;');
  });

  it('evita falsos positivos/corrupções em sql-capabilities e valida DML target/EXEC em sql-validator', () => {
    // Multiplicação não é SELECT *
    const multPatterns = detectSqlAntiPatterns(
      'select Preco * Quantidade as Total from dbo.Itens with (nolock) where Data >= dateadd(dd, -30, getdate()) and Status = lower(@status)',
    );
    expect(multPatterns).toHaveLength(0);

    // LEFT(col, 1) em WHERE é detectado; TRUNCATE não sugere WHERE
    const leftPatterns = detectSqlAntiPatterns(
      "select Id from dbo.Clientes with (nolock) where left(Nome, 1) = 'A'",
    );
    expect(leftPatterns.some((p) => p.code === 'FUNCTION_IN_WHERE')).toBe(true);
    const truncPatterns = detectSqlAntiPatterns('truncate table dbo.Clientes');
    expect(truncPatterns[0]?.suggestion).toMatch(/TRUNCATE TABLE/i);

    // fixCommonSqlIssues não corrompe dbo.Form nem strings literais
    const fixed = fixCommonSqlIssues("SELECT Nome, 'a,,b', 'contact form' FROM dbo.Form");
    expect(fixed.fixedSql).toContain('dbo.Form');
    expect(fixed.fixedSql).toContain("'a,,b'");
    expect(fixed.fixedSql).toContain("'contact form'");

    // rewriteSqlAsCte não envolve DELETE em CTE
    expect(rewriteSqlAsCte('delete from dbo.Clientes where Id = 1')).not.toMatch(/^with /i);

    // "prefix" não aciona capacidade fix
    expect(detectAgentCapability('Liste códigos com prefixo SP')).toBe('generate_sql');

    // sql-validator valida tabela alvo de UPDATE/DROP e EXEC em qualquer posição
    const schema = {
      database: 'SequeleiDev',
      tables: [{ columns: [{ name: 'Id', type: 'int' }], name: 'Clientes', schema: 'dbo' }],
    };
    const badUpdate = validateGeneratedSql('UPDATE dbo.Fantasma SET Id = 1 WHERE Id = 1', schema);
    expect(badUpdate.valid).toBe(false);
    expect(badUpdate.errors[0]?.code).toBe('UNKNOWN_TABLE');

    const lateExec = validateGeneratedSql(
      "DECLARE @s nvarchar(max) = 'SELECT 1'; EXEC(@s);",
      schema,
    );
    expect(lateExec.canValidate).toBe(false);
    expect(lateExec.warnings[0]?.code).toBe('DYNAMIC_SQL');

    // buildPrompt respeita orçamento e não produz fence quebrado ao truncar SQL ativo
    const built = buildPrompt({
      activeSql: `SELECT * FROM dbo.Clientes WHERE ${'A = 1 AND '.repeat(200)}B = 1`,
      maxTokens: 320,
      schema,
      userMessage: 'Detecte anti-patterns',
    });
    expect(built.truncated).toBe(true);
    const fenceCount = (built.messages[0]?.content.match(/```/g) ?? []).length;
    expect(fenceCount % 2).toBe(0);
    expect(estimateTokens('select 1')).toBe(2);
  });

  it('cobre ramos adicionais de lexer, risk-classifier, nolock-injector e sql-validator', () => {
    // Lexer: escapes "" / ]], operadores compostos, @@var, #tmp, @ isolado
    const tok = tokenize('SELECT "a""b", @@ROWCOUNT, #Temp, @ + 1, x += 2 FROM dbo.T');
    expect(tok.some((t) => t.text === '"a""b"')).toBe(true);
    expect(tok.some((t) => t.text === '@@ROWCOUNT')).toBe(true);
    expect(tok.some((t) => t.text === '#Temp')).toBe(true);
    expect(tok.some((t) => t.text === '+=')).toBe(true);

    // Risk classifier: comparações constantes diversas e negações
    expect(classifyRisk("DELETE FROM dbo.T WHERE 'a' < 'b'").level).toBe('high');
    expect(classifyRisk("DELETE FROM dbo.T WHERE 'b' > 'a'").level).toBe('high');
    expect(classifyRisk("DELETE FROM dbo.T WHERE 'a' >= 'a'").level).toBe('high');
    expect(classifyRisk("DELETE FROM dbo.T WHERE 'a' <= 'b'").level).toBe('high');
    expect(classifyRisk("DELETE FROM dbo.T WHERE 'a' <> 'b'").level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 2 - 1 = 1').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 2 > 1').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 < 2').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 2 >= 2').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 <= 2').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 <> 2').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE -1 = -1').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE NOT (1 = 1)').level).toBe('medium');
    expect(classifyRisk('DELETE FROM dbo.T WHERE NOT (Id = 1)').level).toBe('medium');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 = 2 OR 2 = 2').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 IN (2, 3)').level).toBe('medium');
    expect(
      classifyRisk(
        'DELETE FROM dbo.T WHERE EXISTS (SELECT 1 FROM dbo.Outros o WHERE o.Id = dbo.T.Id)',
      ).level,
    ).toBe('medium');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 BETWEEN 5 AND 10').level).toBe('medium');
    expect(classifyRisk('DELETE FROM dbo.T WHERE (1 + 2) = 3').level).toBe('high');
    expect(classifyRisk('DELETE FROM dbo.T WHERE Id + 1 = 2').level).toBe('medium');
    expect(classifyRisk('DELETE FROM dbo.T WHERE (Id = 1)').level).toBe('medium');
    expect(classifyRisk('UPDATE dbo.T SET A = 1 WHERE Id = 1 OUTPUT INSERTED.Id').level).toBe(
      'medium',
    );
    expect(classifyRisk("DELETE FROM dbo.T WHERE 'a' = 'b'").level).toBe('medium');
    expect(classifyRisk('DELETE FROM dbo.T WHERE 1 != 1').level).toBe('medium');

    // Capabilities: fixCommonSqlIssues typos/vírgulas + anti-patterns com TOP * e LIKE N'%...'
    const fixedTypos = fixCommonSqlIssues('SELET Id,, Nome, FORM dbo.Clientes');
    expect(fixedTypos.fixedSql).toContain('select');
    expect(fixedTypos.fixedSql).toContain('from dbo.Clientes with (nolock)');
    expect(fixedTypos.fixes.length).toBeGreaterThanOrEqual(4);

    const nLikePatterns = detectSqlAntiPatterns(
      "SELECT TOP 10 * FROM dbo.Clientes WHERE Nome LIKE N'%abc' GROUP BY Nome",
    );
    expect(nLikePatterns.some((p) => p.code === 'SELECT_STAR')).toBe(true);
    expect(nLikePatterns.some((p) => p.code === 'LEADING_WILDCARD_LIKE')).toBe(true);
    expect(
      rewriteSqlAsCte('-- comentário inicial\nWITH c AS (SELECT 1 AS a) SELECT * FROM c'),
    ).toContain('with c as');
    expect(injectNolock('SELECT * FROM dbo.fn_Lista() f')).toBe('SELECT * FROM dbo.fn_Lista() f');
    expect(
      injectNolock('SELECT * FROM dbo.Clientes c (index(IX_A))', { verbose: true }).warnings,
    ).toHaveLength(1);

    // Nolock: alias com nome de tipo, hint legado composto e CTE com coluna
    expect(injectNolock('SELECT * FROM dbo.Clientes AS date')).toBe(
      'SELECT * FROM dbo.Clientes AS date with (nolock)',
    );
    expect(injectNolock('SELECT * FROM dbo.Clientes c (nolock, index(IX_C))')).toBe(
      'SELECT * FROM dbo.Clientes c (nolock, index(IX_C))',
    );
    expect(
      injectNolock('SELECT * FROM dbo.Clientes (updlock)', { verbose: true }).warnings.length,
    ).toBe(0);
    expect(injectNolock('WITH c (Id) AS (SELECT Id FROM dbo.Clientes) SELECT * FROM c')).toContain(
      'dbo.Clientes with (nolock)',
    );

    // Sql validator: INSERT/TRUNCATE/DROP/DELETE targets e qualificador entre colchetes
    const schema = {
      database: 'SequeleiDev',
      tables: [
        {
          columns: [
            { name: 'Id', type: 'int' },
            { name: 'Date', type: 'date' },
          ],
          name: 'Clientes',
          schema: 'dbo',
        },
        { columns: [{ name: 'Id', type: 'int' }], name: 'Pedidos', schema: 'vendas' },
      ],
    };
    expect(validateGeneratedSql('INSERT INTO dbo.Fantasma VALUES (1)', schema).valid).toBe(false);
    expect(validateGeneratedSql('TRUNCATE TABLE dbo.Fantasma', schema).valid).toBe(false);
    expect(validateGeneratedSql('DROP TABLE IF EXISTS dbo.Fantasma', schema).valid).toBe(false);
    expect(validateGeneratedSql('DELETE dbo.Fantasma WHERE Id = 1', schema).valid).toBe(false);
    expect(validateGeneratedSql('UPDATE dbo.Clientes SET Id = 2 WHERE Id = 1', schema).valid).toBe(
      true,
    );
    expect(
      validateGeneratedSql('SELECT [c].Date, [c].Inexistente FROM dbo.Clientes c', schema).valid,
    ).toBe(false);
    expect(validateGeneratedSql('SELECT TOP 10 PERCENT Id FROM dbo.Clientes', schema).valid).toBe(
      true,
    );
  });
});

import { describe, expect, it } from 'vitest';

import { InvalidSqlError, classifyCommand, stripLeadingComments } from './command-classifier';

describe('stripLeadingComments', () => {
  it('remove comentários de linha no início', () => {
    expect(stripLeadingComments('-- explicação\nselect 1')).toBe('select 1');
  });

  it('remove comentários de bloco no início', () => {
    expect(stripLeadingComments('/* explicação */ select 1')).toBe('select 1');
  });

  it('trata comentário de bloco sem fechamento como entrada vazia', () => {
    expect(stripLeadingComments('/* explicação')).toBe('');
  });

  it('remove múltiplos comentários e espaços iniciais', () => {
    expect(stripLeadingComments(' /* um */\n-- dois\n  select 1')).toBe('select 1');
  });
});

describe('classifyCommand', () => {
  it.each([
    ['select * from users', 'read'],
    ['WITH active AS (SELECT 1) SELECT * FROM active', 'read'],
  ])('classifica leitura: %s', (sql, expected) => {
    expect(classifyCommand(sql)).toBe(expected);
  });

  it.each(['insert into users values (1)', 'update users set active = 1', 'delete from users'])(
    'classifica escrita: %s',
    (sql) => {
      expect(classifyCommand(sql)).toBe('write');
    },
  );

  it.each(['merge users as target using source on 1 = 1', 'truncate table users'])(
    'classifica escrita avançada: %s',
    (sql) => {
      expect(classifyCommand(sql)).toBe('write');
    },
  );

  it.each([
    'create table users (id int)',
    'alter table users add name varchar(100)',
    'drop table users',
    'exec refresh_users',
  ])('classifica DDL: %s', (sql) => {
    expect(classifyCommand(sql)).toBe('ddl');
  });

  it('ignora comentários e diferencia maiúsculas de minúsculas', () => {
    expect(classifyCommand('-- comentário\n SeLeCt 1')).toBe('read');
  });

  it.each(['', '   ', '-- apenas comentário'])('rejeita SQL vazio: %j', (sql) => {
    expect(() => classifyCommand(sql)).toThrowError(InvalidSqlError);
  });

  it('rejeita SQL sem palavra-chave inicial', () => {
    expect(() => classifyCommand('!select 1')).toThrowError(InvalidSqlError);
  });

  it('rejeita comandos desconhecidos', () => {
    expect(() => classifyCommand('grant select on users to analyst')).toThrowError(InvalidSqlError);
  });

  it('rejeita uma condicional sem fechamento', () => {
    expect(() => classifyCommand('if exists (select 1')).toThrowError(InvalidSqlError);
  });

  it('não interpreta select dentro de um bloco if exists como leitura', () => {
    expect(classifyCommand('if exists (select 1 from users) update users set active = 0')).toBe(
      'write',
    );
  });

  it('suporta comando use isolado e prefixando leitura, escrita ou DDL', () => {
    expect(classifyCommand('use SequeleiDev;')).toBe('read');
    expect(classifyCommand('USE [SequeleiDev]\nSELECT * FROM dbo.Clientes')).toBe('read');
    expect(classifyCommand('use SequeleiDev; insert into dbo.Clientes values (1)')).toBe('write');
    expect(classifyCommand('use SequeleiDev;\ncreate table dbo.Clientes (Id int);')).toBe('ddl');
  });

  it('classifica batches multi-comando pelo maior impacto (com e sem ponto e vírgula)', () => {
    expect(
      classifyCommand('select count(1) as total_clientes from dbo.Clientes with (nolock);'),
    ).toBe('read');
    expect(classifyCommand('select 1; delete from dbo.Clientes')).toBe('write');
    expect(
      classifyCommand('select * from dbo.Clientes with (nolock); drop table dbo.Clientes'),
    ).toBe('ddl');
    expect(
      classifyCommand('select * from dbo.Clientes with (nolock)\ndelete from dbo.Clientes'),
    ).toBe('write');
    expect(classifyCommand('select 1\nGO\ndrop table dbo.Clientes')).toBe('ddl');
  });

  it('inspeciona o verbo principal após CTEs (WITH ... SELECT vs DML)', () => {
    expect(
      classifyCommand(
        'WITH a AS (SELECT 1), b (Id) AS (SELECT 2) SELECT * FROM a JOIN b ON a.x = b.Id',
      ),
    ).toBe('read');
    expect(classifyCommand('WITH cte AS (SELECT * FROM dbo.Clientes) DELETE FROM cte')).toBe(
      'write',
    );
    expect(
      classifyCommand(
        'WITH cte AS (SELECT * FROM dbo.Clientes) UPDATE cte SET Ativo = 0 WHERE Id = 1',
      ),
    ).toBe('write');
    expect(
      classifyCommand(
        'WITH cte AS (SELECT 1 AS Id) INSERT INTO dbo.Clientes (Id) SELECT Id FROM cte',
      ),
    ).toBe('write');
    expect(
      classifyCommand(
        'WITH cte AS (SELECT 1 AS Id) MERGE dbo.Clientes AS t USING cte AS s ON t.Id = s.Id WHEN MATCHED THEN DELETE',
      ),
    ).toBe('write');
  });

  it('trata SELECT ... INTO como escrita e EXECUTE como DDL', () => {
    expect(
      classifyCommand('SELECT * INTO dbo.BackupClientes FROM dbo.Clientes WITH (NOLOCK)'),
    ).toBe('write');
    expect(classifyCommand('EXECUTE dbo.sp_FecharMes')).toBe('ddl');
  });

  it('trata blocos IF, BEGIN ... END, DECLARE e transações', () => {
    expect(classifyCommand('IF (1 = 1) DROP TABLE dbo.Clientes')).toBe('ddl');
    expect(classifyCommand('IF @x > 0 BEGIN SELECT 1; DELETE FROM dbo.Clientes END')).toBe('write');
    expect(
      classifyCommand('DECLARE @id int = 1\nUPDATE dbo.Clientes SET Ativo = 0 WHERE Id = @id'),
    ).toBe('write');
    expect(
      classifyCommand('BEGIN TRAN t1; SELECT 1; DELETE FROM dbo.Clientes WHERE Id = 1; COMMIT;'),
    ).toBe('write');
    expect(
      classifyCommand('BEGIN TRY SELECT 1 END TRY BEGIN CATCH ROLLBACK TRAN t1 END CATCH'),
    ).toBe('read');
    expect(
      classifyCommand(
        'IF NOT EXISTS (SELECT 1 FROM dbo.Clientes) INSERT INTO dbo.Clientes VALUES (1) ELSE SELECT 2',
      ),
    ).toBe('write');
    expect(
      classifyCommand('SET NOCOUNT ON\nSELECT case when 1 = 1 then 1 else 0 end FROM dbo.Clientes'),
    ).toBe('read');
    expect(classifyCommand('SELECT 1\nSELECT 2')).toBe('read');
    expect(classifyCommand('SELECT 1\nWITH cte (Id) AS (SELECT 1) DELETE FROM cte')).toBe('write');
    expect(classifyCommand('SELECT 1\nGO 2\nDROP TABLE dbo.Clientes')).toBe('ddl');
    expect(classifyCommand('SELECT (1) INTO #Temp FROM dbo.Clientes')).toBe('write');
    expect(classifyCommand('SELECT 1 UNION SELECT 2')).toBe('read');
    expect(classifyCommand('DECLARE @t TABLE (Id int);')).toBe('read');
  });

  it('rejeita CTEs, condicionais e blocos malformados com InvalidSqlError', () => {
    expect(() => classifyCommand(';;;')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('BEGIN END')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('SET SHOWPLAN_XML OFF')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('IF (1 = 1')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('IF @x = 1')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('WITH')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('WITH cte (Id SELECT 1')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('WITH cte SELECT 1')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('WITH cte AS (SELECT 1')).toThrowError(InvalidSqlError);
    expect(() => classifyCommand('WITH cte AS (SELECT 1)')).toThrowError(InvalidSqlError);
  });
});

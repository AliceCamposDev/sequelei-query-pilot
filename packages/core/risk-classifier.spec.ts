import { describe, expect, it } from 'vitest';

import { SequeleiError } from './errors';
import { classifyRisk } from './risk-classifier';

describe('classifyRisk (30+ casos)', () => {
  describe('leituras (select / with)', () => {
    it.each([
      'select 1',
      'select getdate()',
      'select * from dbo.Clientes with (nolock)',
      'select * from dbo.Clientes c with (nolock) join dbo.Pedidos p with (nolock) on p.ClienteID = c.Id',
      'with cte as (select * from dbo.Clientes with (nolock)) select * from cte',
      'select * from dbo.Clientes (nolock)',
      'use SequeleiDev; select * from dbo.Clientes with (nolock)',
    ])('classifica leitura segura como none: %s', (sql) => {
      const risk = classifyRisk(sql);
      expect(risk.commandKind).toBe('read');
      expect(risk.level).toBe('none');
      expect(risk.requiresConfirmation).toBe(false);
    });

    it.each([
      'select * from dbo.Clientes',
      'select * from dbo.Clientes c join dbo.Pedidos p with (nolock) on p.ClienteID = c.Id',
      'with cte as (select * from dbo.Clientes) select * from cte',
      'use SequeleiDev; select * from dbo.Clientes where Ativo = 1',
    ])('classifica select sem nolock como aviso leve (low): %s', (sql) => {
      const risk = classifyRisk(sql);
      expect(risk.commandKind).toBe('read');
      expect(risk.level).toBe('low');
      expect(risk.requiresConfirmation).toBe(true);
    });
  });

  describe('update / delete com where válido (risco médio)', () => {
    it.each([
      'update dbo.Clientes set Ativo = 0 where ClienteID = 10',
      "UPDATE dbo.Clientes SET Nome = 'Ana' WHERE Email = 'ana@x.com'",
      'delete from dbo.Clientes where ClienteID = 10;',
      "DELETE dbo.Pedidos WHERE DataPedido < '2020-01-01' AND Status = 'Cancelado'",
      'update dbo.Clientes set Ativo = 0 where (Id = 1) or (Id = 2)',
      'update dbo.Clientes set Ativo = 0 where not (Ativo = 1)',
      'update dbo.Clientes set Ativo = 0 where not Ativo = 1',
      "delete from dbo.Clientes where 'a' > 'b'",
      'use SequeleiDev update dbo.Clientes set Ativo = 0 where Id = 5',
      'use SequeleiDev; update dbo.Clientes set Ativo = 0 where Id = 5',
      'if exists (select 1 from dbo.Clientes) update dbo.Clientes set Ativo = 0 where Id = 1',
    ])('classifica como risco médio: %s', (sql) => {
      const risk = classifyRisk(sql);
      expect(risk.commandKind).toBe('write');
      expect(risk.level).toBe('medium');
      expect(risk.requiresConfirmation).toBe(true);
      expect(risk.confirmationMode).toBe('simple');
    });
  });

  describe('update / delete sem where ou sempre-verdadeiro (risco alto)', () => {
    it.each([
      'update dbo.Clientes set Ativo = 0',
      'delete from dbo.Clientes',
      'delete dbo.Clientes',
      'update dbo.Clientes set Ativo = 0 where 1 = 1',
      'delete from dbo.Clientes where 1=1',
      'update dbo.Clientes set Ativo = 0 where (1 = 1)',
      "delete from dbo.Clientes where 'a' = 'a'",
      'update dbo.Clientes set Ativo = 0 where Ativo = 1 or 1 = 1',
      'delete from dbo.Clientes where 1 = 1 and 2 > 1',
      'update dbo.Clientes set Ativo = 0 where 1 < 2',
      'delete from dbo.Clientes where 1 >= 1',
      'update dbo.Clientes set Ativo = 0 where 1 <= 1',
      'delete from dbo.Clientes where 1 <> 0',
      'delete from dbo.Clientes where 1 != 0',
      'update dbo.Clientes set Ativo = (select 1 from dbo.Aux where Id = 1)',
      'update dbo.Clientes set Ativo = 0 where not 1 = 0',
      'delete from dbo.Clientes where Id = Id',
      'update dbo.Clientes set Ativo = 0 where true',
      'update dbo.Clientes set Ativo = 0 where',
    ])('classifica como risco alto com confirmação por palavra-chave: %s', (sql) => {
      const risk = classifyRisk(sql);
      expect(risk.commandKind).toBe('write');
      expect(risk.level).toBe('high');
      expect(risk.requiresConfirmation).toBe(true);
      expect(risk.confirmationMode).toBe('keyword');
    });
  });

  describe('insert, merge e truncate', () => {
    it('classifica insert como risco baixo', () => {
      const risk = classifyRisk("insert into dbo.Clientes (Nome) values ('Alice')");
      expect(risk.level).toBe('low');
      expect(risk.requiresConfirmation).toBe(true);
    });

    it('classifica merge como risco médio', () => {
      const risk = classifyRisk(
        'merge dbo.Clientes as t using dbo.Novos as s on t.Id = s.Id when matched then update set t.Nome = s.Nome;',
      );
      expect(risk.level).toBe('medium');
      expect(risk.requiresConfirmation).toBe(true);
    });

    it('classifica truncate como risco alto com nome do objeto', () => {
      const risk = classifyRisk('truncate table dbo.Logs');
      expect(risk.level).toBe('high');
      expect(risk.confirmationMode).toBe('keyword');
      expect(risk.targetObject).toBe('dbo.Logs');
    });
  });

  describe('DDL (drop, create, alter, exec)', () => {
    it('classifica drop table como risco alto exigindo nome do objeto', () => {
      const risk = classifyRisk('drop table dbo.Clientes');
      expect(risk.commandKind).toBe('ddl');
      expect(risk.level).toBe('high');
      expect(risk.confirmationMode).toBe('object_name');
      expect(risk.targetObject).toBe('dbo.Clientes');
    });

    it('extrai objeto em drop table if exists [dbo].[Pedidos]', () => {
      const risk = classifyRisk('drop table if exists [dbo].[Pedidos]');
      expect(risk.level).toBe('high');
      expect(risk.targetObject).toBe('[dbo].[Pedidos]');
    });

    it('classifica create, alter e exec como risco médio', () => {
      const createRisk = classifyRisk('create table dbo.NovaTabela (Id int)');
      expect(createRisk.level).toBe('medium');
      expect(createRisk.confirmationMode).toBe('object_name');
      expect(createRisk.targetObject).toBe('dbo.NovaTabela');

      const alterRisk = classifyRisk('alter table dbo.Clientes add Telefone varchar(20)');
      expect(alterRisk.level).toBe('medium');
      expect(alterRisk.targetObject).toBe('dbo.Clientes');

      const execRisk = classifyRisk('exec dbo.sp_FecharMes');
      expect(execRisk.level).toBe('medium');
      expect(execRisk.confirmationMode).toBe('simple');
    });

    it('propaga SequeleiError para entrada inválida', () => {
      expect(() => classifyRisk('')).toThrowError(SequeleiError);
    });
  });

  describe('segurança contra bypass em batches, CTEs, SELECT INTO, EXECUTE e IF/BEGIN', () => {
    it('mantém leitura segura com count e nolock como risco none', () => {
      const risk = classifyRisk(
        'select count(1) as total_clientes\nfrom dbo.Clientes with (nolock);',
      );
      expect(risk.commandKind).toBe('read');
      expect(risk.level).toBe('none');
      expect(risk.requiresConfirmation).toBe(false);
    });

    it('detecta comando destrutivo escondido após SELECT seguro no mesmo batch', () => {
      const dropBatch = classifyRisk(
        'select * from dbo.Clientes with (nolock); drop table dbo.Clientes',
      );
      expect(dropBatch.commandKind).toBe('ddl');
      expect(dropBatch.level).toBe('high');
      expect(dropBatch.confirmationMode).toBe('object_name');
      expect(dropBatch.targetObject).toBe('dbo.Clientes');

      const deleteNoSemi = classifyRisk(
        'select * from dbo.Clientes with (nolock)\ndelete from dbo.Clientes',
      );
      expect(deleteNoSemi.commandKind).toBe('write');
      expect(deleteNoSemi.level).toBe('high');
      expect(deleteNoSemi.confirmationMode).toBe('keyword');
    });

    it('detecta escrita após CTE (WITH ... DELETE/UPDATE/INSERT/MERGE)', () => {
      const cteDelete = classifyRisk(
        'WITH cte AS (SELECT * FROM dbo.Clientes WHERE Id = 1) DELETE FROM cte',
      );
      expect(cteDelete.commandKind).toBe('write');
      expect(cteDelete.level).toBe('high');
      expect(cteDelete.confirmationMode).toBe('keyword');

      const cteUpdate = classifyRisk(
        'WITH cte AS (SELECT * FROM dbo.Clientes) UPDATE cte SET Ativo = 0 WHERE Id = 5',
      );
      expect(cteUpdate.commandKind).toBe('write');
      expect(cteUpdate.level).toBe('medium');
      expect(cteUpdate.confirmationMode).toBe('simple');
    });

    it('classifica SELECT ... INTO como escrita de risco médio e EXECUTE como DDL médio', () => {
      const selectInto = classifyRisk(
        'SELECT * INTO dbo.BackupClientes FROM dbo.Clientes WITH (NOLOCK)',
      );
      expect(selectInto.commandKind).toBe('write');
      expect(selectInto.level).toBe('medium');
      expect(selectInto.requiresConfirmation).toBe(true);
      expect(selectInto.targetObject).toBe('dbo.BackupClientes');

      const executeRisk = classifyRisk('EXECUTE dbo.sp_FecharMes');
      expect(executeRisk.commandKind).toBe('ddl');
      expect(executeRisk.level).toBe('medium');
      expect(executeRisk.confirmationMode).toBe('simple');
      expect(executeRisk.targetObject).toBe('dbo.sp_FecharMes');
    });

    it('detecta risco dentro de blocos IF, BEGIN ... END e após DECLARE', () => {
      const ifBegin = classifyRisk('IF (1 = 1) BEGIN SELECT 1; TRUNCATE TABLE dbo.Logs; END');
      expect(ifBegin.commandKind).toBe('write');
      expect(ifBegin.level).toBe('high');
      expect(ifBegin.confirmationMode).toBe('keyword');
      expect(ifBegin.targetObject).toBe('dbo.Logs');

      const declared = classifyRisk(
        'DECLARE @id int = 10; DELETE FROM dbo.Clientes WHERE Id = @id;',
      );
      expect(declared.commandKind).toBe('write');
      expect(declared.level).toBe('medium');

      const tieBreakDropOverDelete = classifyRisk(
        'DELETE FROM dbo.Clientes; DROP TABLE dbo.Clientes;',
      );
      expect(tieBreakDropOverDelete.commandKind).toBe('ddl');
      expect(tieBreakDropOverDelete.confirmationMode).toBe('object_name');

      const tieBreakExecOverUpdate = classifyRisk(
        'UPDATE dbo.Clientes SET Ativo = 0 WHERE Id = 1; EXEC dbo.sp_Atualizar;',
      );
      expect(tieBreakExecOverUpdate.commandKind).toBe('ddl');
      expect(tieBreakExecOverUpdate.level).toBe('medium');
    });
  });
});

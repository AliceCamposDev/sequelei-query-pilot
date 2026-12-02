import { describe, expect, it } from 'vitest';

import { validateGeneratedSql } from './sql-validator';

import type { SchemaContext } from './prompt-builder';

const SCHEMA: SchemaContext = {
  database: 'SequeleiDev',
  tables: [
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'Nome', type: 'varchar(120)' },
        { name: 'Ativo', type: 'bit' },
      ],
      name: 'Clientes',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'ClienteID', type: 'int' },
        { name: 'Total', type: 'decimal(18,2)' },
      ],
      name: 'Pedidos',
      schema: 'dbo',
    },
  ],
};

describe('validateGeneratedSql (Dia 70)', () => {
  it('valida SQL válido contra o schema e sempre aplica lowercase + with (nolock)', () => {
    const result = validateGeneratedSql(
      'SELECT c.Nome, p.Total FROM dbo.Clientes c JOIN dbo.Pedidos p ON p.ClienteID = c.Id WHERE c.Ativo = 1',
      SCHEMA,
    );

    expect(result.valid).toBe(true);
    expect(result.canValidate).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.formattedSql).toContain('select');
    expect(result.formattedSql).toContain('with (nolock)');
    expect(result.executableSql).toContain('with (nolock)');
  });

  it('rejeita tabelas inexistentes no schema', () => {
    const result = validateGeneratedSql('select * from dbo.TabelaFantasma', SCHEMA);

    expect(result.valid).toBe(false);
    expect(result.errors.some((issue) => issue.code === 'UNKNOWN_TABLE')).toBe(true);
  });

  it('rejeita colunas inexistentes (qualificadas por alias e não qualificadas)', () => {
    const qualified = validateGeneratedSql(
      'select c.ColunaInexistente from dbo.Clientes c',
      SCHEMA,
    );
    expect(qualified.valid).toBe(false);
    expect(qualified.errors.some((issue) => issue.code === 'UNKNOWN_COLUMN')).toBe(true);

    const unqualified = validateGeneratedSql(
      'select Nome, CampoQueNaoExiste, count(Id) as Qtd from Clientes',
      SCHEMA,
    );
    expect(unqualified.valid).toBe(false);
    expect(unqualified.errors.some((issue) => issue.code === 'UNKNOWN_COLUMN')).toBe(true);
  });

  it('avisa quando encontra SQL dinâmico / EXEC que não pode ser validado estaticamente', () => {
    const result = validateGeneratedSql("exec sp_executesql N'select 1'", SCHEMA);

    expect(result.valid).toBe(true);
    expect(result.canValidate).toBe(false);
    expect(result.warnings.some((issue) => issue.code === 'DYNAMIC_SQL')).toBe(true);
  });

  it('retorna erro tipado para SQL vazio ou malformado', () => {
    const result = validateGeneratedSql('   ', SCHEMA);

    expect(result.valid).toBe(false);
    expect(result.canValidate).toBe(false);
    expect(result.errors[0]?.code).toBe('INVALID_SQL');
  });
});

import { describe, expect, it } from 'vitest';

import {
  detectAgentCapability,
  detectSqlAntiPatterns,
  explainSqlSteps,
  fixCommonSqlIssues,
  rewriteSqlAsCte,
} from './sql-capabilities';

describe('capacidades avançadas do agente SQL (Dia 80)', () => {
  it('detecta a capacidade solicitada na pergunta do usuário', () => {
    expect(detectAgentCapability('Explique esta query passo a passo')).toBe('explain');
    expect(detectAgentCapability('Corrija esta query com erro de sintaxe')).toBe('fix');
    expect(detectAgentCapability('Reescreva como CTE para ficar legível')).toBe('rewrite_cte');
    expect(detectAgentCapability('Detecte anti-patterns nesta consulta')).toBe(
      'detect_antipatterns',
    );
    expect(detectAgentCapability('Otimize este plano de execução')).toBe('optimize_plan');
    expect(detectAgentCapability('Liste os clientes ativos')).toBe('generate_sql');
  });

  it('detecta anti-patterns: select *, funções em WHERE, like com curinga inicial, falta de nolock e escrita sem WHERE', () => {
    const antiPatterns = detectSqlAntiPatterns(
      "select * from dbo.Pedidos where year(DataPedido) = 2026 and lower(Status) like '%aberto'",
    );
    const codes = antiPatterns.map((item) => item.code);
    expect(codes).toContain('SELECT_STAR');
    expect(codes).toContain('FUNCTION_IN_WHERE');
    expect(codes).toContain('LEADING_WILDCARD_LIKE');
    expect(codes).toContain('MISSING_NOLOCK');

    const unboundedWrite = detectSqlAntiPatterns('delete from dbo.Clientes');
    expect(unboundedWrite.map((item) => item.code)).toContain('UNBOUNDED_WRITE');

    // Consulta limpa não deve disparar anti-patterns
    const clean = detectSqlAntiPatterns(
      "select Id, Total from dbo.Pedidos with (nolock) where DataPedido >= '2026-01-01' and Status like 'PAGO%'",
    );
    expect(clean).toEqual([]);

    expect(detectSqlAntiPatterns('   ')).toEqual([]);
    expect(detectSqlAntiPatterns('-- apenas comentário')).toEqual([]);
    // SQL com sintaxe desconhecida ainda reporta SELECT * sem lançar exceção
    expect(detectSqlAntiPatterns('select * from (')).toHaveLength(1);
  });

  it('produz explicação passo a passo para consultas com CTE, JOIN, WHERE, GROUP BY, HAVING, ORDER BY e TOP', () => {
    const steps = explainSqlSteps(`
      with resumo as (
        select ClienteID, sum(Total) as Total
        from dbo.Pedidos with (nolock)
        group by ClienteID
      )
      select top 10 c.Nome, r.Total
      from dbo.Clientes c with (nolock)
      inner join resumo r on r.ClienteID = c.Id
      where c.Ativo = 1
      group by c.Nome, r.Total
      having r.Total > 1000
      order by r.Total desc;
    `);

    expect(steps.some((step) => step.includes('CTE'))).toBe(true);
    expect(steps.some((step) => step.includes('with (nolock)'))).toBe(true);
    expect(steps.some((step) => step.includes('JOIN'))).toBe(true);
    expect(steps.some((step) => step.includes('WHERE'))).toBe(true);
    expect(steps.some((step) => step.includes('GROUP BY'))).toBe(true);
    expect(steps.some((step) => step.includes('HAVING'))).toBe(true);
    expect(steps.some((step) => step.includes('ORDER BY'))).toBe(true);
    expect(steps.some((step) => step.includes('TOP'))).toBe(true);

    expect(explainSqlSteps('   ')).toEqual([]);
    expect(explainSqlSteps('select 1')).toHaveLength(1);
  });

  it('reescreve consulta SELECT como CTE equivalente com nolock e minúsculas', () => {
    const cte = rewriteSqlAsCte(
      'SELECT ClienteID, SUM(Total) AS Total FROM dbo.Pedidos GROUP BY ClienteID;',
      'pedidos_por_cliente',
    );

    expect(cte).toMatch(/^with pedidos_por_cliente as \(/);
    expect(cte).toContain('from dbo.Pedidos with (nolock)');
    expect(cte).toContain('select *\nfrom pedidos_por_cliente;');

    // CTE já existente é preservada e nome inválido cai no fallback seguro
    const existing = rewriteSqlAsCte(
      'with x as (select 1 as Id) select Id from x;',
      'nome invalido!',
    );
    expect(existing).toMatch(/^with x as/i);
    const fallbackName = rewriteSqlAsCte('select Id from dbo.Clientes', '123-invalido');
    expect(fallbackName).toMatch(/^with base_consulta as \(/);
  });

  it('corrige problemas comuns de SQL (typos, vírgulas duplicadas, maiúsculas e nolock)', () => {
    const result = fixCommonSqlIssues('SELET Id,, Nome, FORM dbo.Clientes WHERE Ativo = 1');

    expect(result.fixedSql).toContain('select');
    expect(result.fixedSql).toContain('from dbo.Clientes with (nolock)');
    expect(result.fixedSql).not.toContain(',,');
    expect(result.fixes.length).toBeGreaterThanOrEqual(4);
  });
});

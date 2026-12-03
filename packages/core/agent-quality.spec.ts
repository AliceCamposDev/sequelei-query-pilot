import { describe, expect, it } from 'vitest';

import { buildPrompt, type SchemaContext } from './prompt-builder';
import { classifyRisk } from './risk-classifier';
import {
  detectAgentCapability,
  detectSqlAntiPatterns,
  explainSqlSteps,
  fixCommonSqlIssues,
  rewriteSqlAsCte,
  type AgentCapability,
} from './sql-capabilities';
import { validateGeneratedSql } from './sql-validator';

const ERP_SCHEMA: SchemaContext = {
  database: 'SequeleiERP',
  foreignKeys: [
    { fromColumn: 'ClienteID', fromTable: 'dbo.Pedidos', toColumn: 'Id', toTable: 'dbo.Clientes' },
    {
      fromColumn: 'VendedorID',
      fromTable: 'dbo.Pedidos',
      toColumn: 'Id',
      toTable: 'dbo.Vendedores',
    },
    {
      fromColumn: 'PedidoID',
      fromTable: 'dbo.ItensPedido',
      toColumn: 'Id',
      toTable: 'dbo.Pedidos',
    },
    {
      fromColumn: 'ProdutoID',
      fromTable: 'dbo.ItensPedido',
      toColumn: 'Id',
      toTable: 'dbo.Produtos',
    },
    {
      fromColumn: 'CategoriaID',
      fromTable: 'dbo.Produtos',
      toColumn: 'Id',
      toTable: 'dbo.Categorias',
    },
    { fromColumn: 'PedidoID', fromTable: 'dbo.Pagamentos', toColumn: 'Id', toTable: 'dbo.Pedidos' },
  ],
  tables: [
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'Nome', type: 'varchar(120)' },
        { name: 'Email', type: 'varchar(160)' },
        { name: 'Cidade', type: 'varchar(80)' },
        { name: 'Estado', type: 'char(2)' },
        { name: 'Ativo', type: 'bit' },
        { name: 'CriadoEm', type: 'datetime2' },
      ],
      name: 'Clientes',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'ClienteID', type: 'int' },
        { name: 'VendedorID', type: 'int' },
        { name: 'DataPedido', type: 'datetime2' },
        { name: 'Status', type: 'varchar(30)' },
        { name: 'Total', type: 'decimal(18,2)' },
      ],
      name: 'Pedidos',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'PedidoID', type: 'int' },
        { name: 'ProdutoID', type: 'int' },
        { name: 'Quantidade', type: 'int' },
        { name: 'PrecoUnitario', type: 'decimal(18,2)' },
      ],
      name: 'ItensPedido',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'CategoriaID', type: 'int' },
        { name: 'Nome', type: 'varchar(120)' },
        { name: 'Preco', type: 'decimal(18,2)' },
        { name: 'Estoque', type: 'int' },
      ],
      name: 'Produtos',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'Nome', type: 'varchar(80)' },
      ],
      name: 'Categorias',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'Nome', type: 'varchar(120)' },
        { name: 'Regiao', type: 'varchar(40)' },
      ],
      name: 'Vendedores',
      schema: 'dbo',
    },
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'PedidoID', type: 'int' },
        { name: 'Metodo', type: 'varchar(30)' },
        { name: 'ValorPago', type: 'decimal(18,2)' },
        { name: 'PagoEm', type: 'datetime2' },
      ],
      name: 'Pagamentos',
      schema: 'dbo',
    },
  ],
};

interface ReferenceQuestion {
  activeSql?: string;
  expectedCapability: AgentCapability;
  expectedSql: string;
  id: number;
  question: string;
  selectedTable?: string;
}

const REFERENCE_QUESTIONS: readonly ReferenceQuestion[] = [
  // 1-6: Leituras e filtros simples
  {
    expectedCapability: 'generate_sql',
    expectedSql: 'select Id, Nome, Email from dbo.Clientes with (nolock) where Ativo = 1;',
    id: 1,
    question: 'Liste Id, Nome e Email dos clientes ativos',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql: "select Id, Nome from dbo.Clientes with (nolock) where Estado = 'SP';",
    id: 2,
    question: 'Quais clientes são do estado de SP?',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql: 'select Id, Nome, Estoque from dbo.Produtos with (nolock) where Estoque < 10;',
    id: 3,
    question: 'Mostre produtos com estoque abaixo de 10 unidades',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      "select Id, DataPedido, Total from dbo.Pedidos with (nolock) where Status = 'CANCELADO';",
    id: 4,
    question: 'Liste os pedidos cancelados com data e valor total',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      "select Id, Nome from dbo.Vendedores with (nolock) where Regiao = 'Sul' order by Nome asc;",
    id: 5,
    question: 'Traga os vendedores da região Sul ordenados por nome',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      "select top 20 Id, PedidoID, ValorPago from dbo.Pagamentos with (nolock) where Metodo = 'PIX' order by PagoEm desc;",
    id: 6,
    question: 'Liste os 20 últimos pagamentos via PIX',
  },

  // 7-12: Agregações, GROUP BY e HAVING
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select Cidade, count(Id) as TotalClientes from dbo.Clientes with (nolock) group by Cidade order by TotalClientes desc;',
    id: 7,
    question: 'Quantos clientes existem por cidade?',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select Status, count(Id) as QtdPedidos, sum(Total) as ValorTotal from dbo.Pedidos with (nolock) group by Status;',
    id: 8,
    question: 'Mostre quantidade e valor total de pedidos por status',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select Metodo, sum(ValorPago) as TotalRecebido from dbo.Pagamentos with (nolock) group by Metodo order by TotalRecebido desc;',
    id: 9,
    question: 'Qual o total recebido por método de pagamento?',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select ClienteID, count(Id) as Qtd from dbo.Pedidos with (nolock) group by ClienteID having count(Id) > 5;',
    id: 10,
    question: 'Quais clientes fizeram mais de 5 pedidos?',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select CategoriaID, avg(Preco) as PrecoMedio, min(Preco) as MenorPreco, max(Preco) as MaiorPreco from dbo.Produtos with (nolock) group by CategoriaID;',
    id: 11,
    question: 'Calcule preço médio, mínimo e máximo de produtos por categoria',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select Estado, count(Id) as Ativos from dbo.Clientes with (nolock) where Ativo = 1 group by Estado having count(Id) >= 10;',
    id: 12,
    question: 'Liste estados com pelo menos 10 clientes ativos',
  },

  // 13-18: JOINs e relacionamentos por FK
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select c.Nome, p.Id, p.Total from dbo.Pedidos p with (nolock) inner join dbo.Clientes c with (nolock) on c.Id = p.ClienteID;',
    id: 13,
    question: 'Liste os pedidos exibindo o nome do cliente',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select c.Cidade, sum(p.Total) as Faturamento from dbo.Pedidos p with (nolock) inner join dbo.Clientes c with (nolock) on c.Id = p.ClienteID group by c.Cidade order by Faturamento desc;',
    id: 14,
    question: 'Faturamento total por cidade dos clientes',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select v.Nome, v.Regiao, sum(p.Total) as TotalVendido from dbo.Pedidos p with (nolock) inner join dbo.Vendedores v with (nolock) on v.Id = p.VendedorID group by v.Nome, v.Regiao order by TotalVendido desc;',
    id: 15,
    question: 'Ranking de vendedores por volume vendido e região',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select cat.Nome, count(prod.Id) as QtdProdutos from dbo.Categorias cat with (nolock) left join dbo.Produtos prod with (nolock) on prod.CategoriaID = cat.Id group by cat.Nome;',
    id: 16,
    question: 'Mostre todas as categorias e a quantidade de produtos em cada uma',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select prod.Nome, sum(ip.Quantidade) as UnidadesVendidas from dbo.ItensPedido ip with (nolock) inner join dbo.Produtos prod with (nolock) on prod.Id = ip.ProdutoID group by prod.Nome order by UnidadesVendidas desc;',
    id: 17,
    question: 'Produtos mais vendidos em quantidade',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select p.Id, p.Total, pg.ValorPago, pg.Metodo from dbo.Pedidos p with (nolock) left join dbo.Pagamentos pg with (nolock) on pg.PedidoID = p.Id;',
    id: 18,
    question: 'Compare o total dos pedidos com os pagamentos registrados',
  },

  // 19-22: Datas, TOP N, janela e seleção no explorador
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      "select Id, Total, DataPedido from dbo.Pedidos with (nolock) where DataPedido >= '2026-01-01' and DataPedido < '2027-01-01';",
    id: 19,
    question: 'Liste os pedidos realizados no ano de 2026 sem função na coluna de data',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select top 10 c.Nome, sum(p.Total) as GastoTotal from dbo.Clientes c with (nolock) inner join dbo.Pedidos p with (nolock) on p.ClienteID = c.Id group by c.Nome order by GastoTotal desc;',
    id: 20,
    question: 'Top 10 clientes que mais gastaram',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select c.Id, c.Nome from dbo.Clientes c with (nolock) left join dbo.Pedidos p with (nolock) on p.ClienteID = c.Id where p.Id is null;',
    id: 21,
    question: 'Encontre clientes que nunca realizaram pedidos',
    selectedTable: 'dbo.Clientes',
  },
  {
    expectedCapability: 'generate_sql',
    expectedSql:
      'select p.Id, p.ClienteID, p.Total, row_number() over (partition by p.ClienteID order by p.DataPedido desc) as Ordem from dbo.Pedidos p with (nolock);',
    id: 22,
    question: 'Numere os pedidos de cada cliente do mais recente para o mais antigo',
    selectedTable: 'dbo.Pedidos',
  },

  // 23-27: Capacidades avançadas (Dia 80)
  {
    activeSql:
      'select c.Cidade, sum(p.Total) as Total from dbo.Pedidos p with (nolock) inner join dbo.Clientes c with (nolock) on c.Id = p.ClienteID where c.Ativo = 1 group by c.Cidade order by Total desc;',
    expectedCapability: 'explain',
    expectedSql:
      'select c.Cidade, sum(p.Total) as Total from dbo.Pedidos p with (nolock) inner join dbo.Clientes c with (nolock) on c.Id = p.ClienteID where c.Ativo = 1 group by c.Cidade order by Total desc;',
    id: 23,
    question: 'Explique esta query passo a passo',
  },
  {
    activeSql: 'SELET Id,, Nome, FORM dbo.Clientes WHERE Ativo = 1',
    expectedCapability: 'fix',
    expectedSql: 'select Id, Nome from dbo.Clientes with (nolock) where Ativo = 1;',
    id: 24,
    question: 'Corrija esta query com erro de sintaxe',
  },
  {
    activeSql:
      'select ClienteID, sum(Total) as Total from dbo.Pedidos with (nolock) group by ClienteID;',
    expectedCapability: 'rewrite_cte',
    expectedSql:
      'with total_por_cliente as (select ClienteID, sum(Total) as Total from dbo.Pedidos with (nolock) group by ClienteID) select ClienteID, Total from total_por_cliente;',
    id: 25,
    question: 'Reescreva como CTE equivalente',
  },
  {
    activeSql: "select * from dbo.Pedidos where year(DataPedido) = 2026 and Status like '%PAGO'",
    expectedCapability: 'detect_antipatterns',
    expectedSql:
      "select Id, ClienteID, DataPedido, Total from dbo.Pedidos with (nolock) where DataPedido >= '2026-01-01' and DataPedido < '2027-01-01' and Status like 'PAGO%';",
    id: 26,
    question: 'Detecte anti-patterns nesta consulta e sugira melhoria',
  },
  {
    activeSql: "select * from dbo.Clientes where lower(Email) = 'ana@x.com'",
    expectedCapability: 'detect_antipatterns',
    expectedSql:
      "select Id, Nome, Email from dbo.Clientes with (nolock) where Email = 'ana@x.com';",
    id: 27,
    question: 'Audite esta query quanto a boas práticas T-SQL',
  },

  // 28-30: Otimização de plano de execução (Gemini Pro)
  {
    activeSql:
      "select p.Id, p.Total from dbo.Pedidos p with (nolock) where p.Status = 'ABERTO' order by p.DataPedido desc;",
    expectedCapability: 'optimize_plan',
    expectedSql:
      "select p.Id, p.Total from dbo.Pedidos p with (nolock) where p.Status = 'ABERTO' order by p.DataPedido desc;",
    id: 28,
    question: 'Otimize este plano de execução com Table Scan em Pedidos',
  },
  {
    activeSql:
      'select c.Nome, p.Total from dbo.Clientes c with (nolock) inner join dbo.Pedidos p with (nolock) on p.ClienteID = c.Id;',
    expectedCapability: 'optimize_plan',
    expectedSql:
      'select c.Nome, p.Total from dbo.Clientes c with (nolock) inner join dbo.Pedidos p with (nolock) on p.ClienteID = c.Id;',
    id: 29,
    question: 'Analise o Clustered Index Scan no plano de execução e sugira índice',
  },
  {
    activeSql:
      'select prod.Nome, sum(ip.Quantidade) as Qtd from dbo.ItensPedido ip with (nolock) inner join dbo.Produtos prod with (nolock) on prod.Id = ip.ProdutoID group by prod.Nome;',
    expectedCapability: 'optimize_plan',
    expectedSql:
      'select prod.Nome, sum(ip.Quantidade) as Qtd from dbo.ItensPedido ip with (nolock) inner join dbo.Produtos prod with (nolock) on prod.Id = ip.ProdutoID group by prod.Nome;',
    id: 30,
    question: 'Otimize esta agregação que tem custo acima de 30% no plano de execução',
  },
];

describe('Suite de regressão de qualidade do agente (30 perguntas de referência — Dia 81–82)', () => {
  it('contém exatamente 30 perguntas de referência cobrindo todas as capacidades', () => {
    expect(REFERENCE_QUESTIONS).toHaveLength(30);
    const capabilities = new Set(REFERENCE_QUESTIONS.map((item) => item.expectedCapability));
    expect(capabilities).toEqual(
      new Set([
        'generate_sql',
        'explain',
        'fix',
        'rewrite_cte',
        'detect_antipatterns',
        'optimize_plan',
      ]),
    );
  });

  it.each(REFERENCE_QUESTIONS)(
    'Q$id ($expectedCapability): constrói prompt consistente e valida SQL de referência contra o schema',
    (item) => {
      expect(detectAgentCapability(item.question)).toBe(item.expectedCapability);

      const built = buildPrompt({
        ...(item.activeSql ? { activeSql: item.activeSql } : {}),
        schema: ERP_SCHEMA,
        ...(item.selectedTable ? { selectedTable: item.selectedTable } : {}),
        userMessage: item.question,
      });

      expect(built.capability).toBe(item.expectedCapability);
      expect(built.systemInstruction).toContain('minúsculas');
      expect(built.systemInstruction).toContain('with (nolock)');
      expect(built.systemInstruction).toContain('schema');
      expect(built.contextSummary.database).toBe('SequeleiERP');
      expect(built.contextSummary.includedTables).toBe(ERP_SCHEMA.tables.length);

      if (item.expectedCapability === 'optimize_plan') {
        expect(built.recommendedTask).toBe('plan_optimization');
      } else {
        expect(built.recommendedTask).toBe('sql_generation');
      }

      if (item.selectedTable) {
        expect(built.messages[built.messages.length - 1]!.content).toContain(
          `Tabela selecionada no explorador: ${item.selectedTable}`,
        );
      }

      if (item.expectedCapability === 'detect_antipatterns' && item.activeSql) {
        const patterns = detectSqlAntiPatterns(item.activeSql);
        expect(patterns.length).toBeGreaterThanOrEqual(2);
        expect(built.messages[built.messages.length - 1]!.content).toContain(
          'Anti-patterns pré-detectados:',
        );
      }

      if (item.expectedCapability === 'explain' && item.activeSql) {
        expect(explainSqlSteps(item.activeSql).length).toBeGreaterThanOrEqual(4);
      }

      if (item.expectedCapability === 'fix' && item.activeSql) {
        const fixed = fixCommonSqlIssues(item.activeSql);
        expect(fixed.fixedSql).toContain('with (nolock)');
      }

      if (item.expectedCapability === 'rewrite_cte' && item.activeSql) {
        expect(rewriteSqlAsCte(item.activeSql)).toMatch(/^with /);
      }

      // Validação rigorosa do SQL de referência esperado
      const validation = validateGeneratedSql(item.expectedSql, ERP_SCHEMA);
      expect(validation.valid).toBe(true);
      expect(validation.errors).toEqual([]);
      expect(validation.formattedSql).toContain('with (nolock)');

      const risk = classifyRisk(item.expectedSql);
      expect(risk.commandKind).toBe('read');
      expect(risk.level).toBe('none');
    },
  );
});

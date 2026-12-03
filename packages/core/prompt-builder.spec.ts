import { describe, expect, it } from 'vitest';

import { buildPrompt, type SchemaContext } from './prompt-builder';

const SAMPLE_SCHEMA: SchemaContext = {
  database: 'SequeleiDev',
  foreignKeys: [
    {
      fromColumn: 'ClienteID',
      fromTable: 'dbo.Pedidos',
      toColumn: 'Id',
      toTable: 'dbo.Clientes',
    },
  ],
  tables: [
    {
      columns: [
        { isPrimaryKey: true, name: 'Id', type: 'int' },
        { name: 'Nome', type: 'varchar(120)' },
        { name: 'Cidade', type: 'varchar(80)' },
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

describe('buildPrompt (Dia 68–69)', () => {
  it('inclui tabelas, colunas, FKs, instruções de lowercase, nolock, validação e query ativa', () => {
    const built = buildPrompt({
      activeSql: 'select * from dbo.Clientes with (nolock);',
      history: [
        { content: 'Quantos clientes temos?', role: 'user' },
        { content: 'Use select count(*) from dbo.Clientes with (nolock);', role: 'assistant' },
      ],
      schema: SAMPLE_SCHEMA,
      userMessage: 'Mostre o faturamento total por cidade',
    });

    expect(built.recommendedTask).toBe('sql_generation');
    expect(built.truncated).toBe(false);
    expect(built.systemInstruction).toContain('minúsculas');
    expect(built.systemInstruction).toContain('with (nolock)');
    expect(built.systemInstruction).toContain('schema');

    const lastMessage = built.messages[built.messages.length - 1]!.content;
    expect(lastMessage).toContain('SequeleiDev');
    expect(lastMessage).toContain('dbo.Clientes');
    expect(lastMessage).toContain('Nome varchar(120)');
    expect(lastMessage).toContain('dbo.Pedidos.ClienteID -> dbo.Clientes.Id');
    expect(lastMessage).toContain('Query ativa no editor');
    expect(lastMessage).toContain('Mostre o faturamento total por cidade');
    expect(built.messages).toHaveLength(3);
  });

  it('ativa instruções de otimização e roteia para plan_optimization quando solicitado', () => {
    const built = buildPrompt({
      mode: 'plan_optimization',
      schema: { tables: SAMPLE_SCHEMA.tables },
      userMessage: 'Otimize este Clustered Index Scan',
    });

    expect(built.recommendedTask).toBe('plan_optimization');
    expect(built.systemInstruction).toContain('plano de execução');
  });

  it('trunca histórico, SQL ativo e schema para nunca exceder o limite de tokens', () => {
    const hugeSchema: SchemaContext = {
      database: 'MegaERP',
      foreignKeys: Array.from({ length: 40 }, (_, i) => ({
        fromColumn: 'RefID',
        fromTable: `dbo.Tabela_${i}`,
        toColumn: 'Id',
        toTable: 'dbo.Tabela_0',
      })),
      tables: Array.from({ length: 120 }, (_, i) => ({
        columns: [
          { isPrimaryKey: true, name: 'Id', type: 'int' },
          { name: `DescricaoLongaColuna_${i}`, type: 'nvarchar(500)' },
          { name: `ValorFinanceiro_${i}`, type: 'decimal(18,4)' },
        ],
        name: `TabelaCorporativa_${i}`,
        schema: 'dbo',
      })),
    };

    const longHistory = Array.from({ length: 20 }, (_, i) => ({
      content: `Mensagem histórica número ${i} `.repeat(30),
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'assistant' | 'user',
    }));

    const maxTokens = 400;
    const built = buildPrompt({
      activeSql: `select ${'ColunaMuitoLonga, '.repeat(80)} Id from dbo.TabelaCorporativa_0;`,
      history: longHistory,
      maxTokens,
      schema: hugeSchema,
      userMessage: 'Gere resumo mensal',
    });

    expect(built.truncated).toBe(true);
    expect(built.userMessageTruncated).toBe(false);
    expect(built.estimatedTokens).toBeLessThanOrEqual(maxTokens + 35);
    expect(built.messages[built.messages.length - 1]!.content).toContain(
      '[schema truncado por limite de tokens]',
    );
  });

  it('trunca userMessage quando ultrapassa o limite configurado e sinaliza userMessageTruncated', () => {
    const hugeQuestion = 'Explique todos os pedidos '.repeat(400);
    const built = buildPrompt({
      maxTokens: 2000,
      maxUserMessageChars: 300,
      schema: SAMPLE_SCHEMA,
      userMessage: hugeQuestion,
    });

    expect(built.truncated).toBe(true);
    expect(built.userMessageTruncated).toBe(true);
    const lastMessage = built.messages[built.messages.length - 1]!.content;
    expect(lastMessage).toContain('[mensagem do usuário truncada por limite de caracteres]');
    expect(built.estimatedTokens).toBeLessThanOrEqual(2000);
  });

  it('enriquece e prioriza a tabela selecionada no explorador mesmo quando o schema é truncado', () => {
    const built = buildPrompt({
      maxTokens: 500,
      schema: {
        database: 'SequeleiDev',
        tables: [
          ...Array.from({ length: 40 }, (_, i) => ({
            columns: [{ isPrimaryKey: true, name: 'Id', type: 'int' }],
            name: `TabelaGenerica_${i}`,
            schema: 'dbo',
          })),
          {
            columns: [
              { isPrimaryKey: true, name: 'Id', type: 'int' },
              { name: 'ChaveFoco', type: 'varchar(50)' },
            ],
            name: 'PedidosPrioritarios',
            schema: 'dbo',
          },
        ],
      },
      selectedTable: 'dbo.PedidosPrioritarios',
      userMessage: 'Liste os registros mais recentes',
    });

    const lastMessage = built.messages[built.messages.length - 1]!.content;
    expect(built.contextSummary.selectedTable).toBe('dbo.PedidosPrioritarios');
    expect(lastMessage).toContain('- dbo.PedidosPrioritarios [SELECIONADA]');
    expect(lastMessage).toContain('Tabela selecionada no explorador: dbo.PedidosPrioritarios');
  });
});

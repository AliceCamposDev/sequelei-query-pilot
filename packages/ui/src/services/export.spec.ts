import { describe, expect, it, vi } from 'vitest';

import {
  buildExportFilename,
  exportLogsToCsv,
  exportToCsv,
  exportToJson,
  saveExportFile,
  UTF8_BOM,
} from './export';

import type { SqlValueDto } from './execution';

describe('serviço de exportação (CSV, JSON e logs)', () => {
  const columns = ['Id', 'Nome', 'Saldo', 'Ativo', 'Obs', 'Bin'];
  const rows: SqlValueDto[][] = [
    [
      { type: 'Int', value: 1 },
      { type: 'Text', value: 'João, "Admin"' },
      { type: 'Decimal', value: '1250.5' },
      { type: 'Boolean', value: true },
      { type: 'Null' },
      { type: 'Binary', value: [0xab, 0xcd] },
    ],
    [
      { type: 'Float', value: 2.5 },
      { type: 'Text', value: 'Maria\nSilva' },
      { type: 'Decimal', value: '0' },
      { type: 'Boolean', value: false },
      { type: 'DateTime', value: '2026-11-25' },
      { type: 'Null' },
    ],
  ];

  it('exporta CSV iniciando com BOM UTF-8 e escapando vírgulas, aspas e quebras de linha', () => {
    const csv = exportToCsv(columns, rows);

    expect(csv.startsWith(UTF8_BOM)).toBe(true);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('Id,Nome,Saldo,Ativo,Obs,Bin\r\n');
    expect(csv).toContain('1,"João, ""Admin""",1250.5,true,,0xabcd\r\n');
    expect(csv).toContain('2.5,"Maria\nSilva",0,false,2026-11-25,\r\n');
  });

  it('exporta JSON preservando tipos nativos (number, boolean, null, string)', () => {
    const json = exportToJson(columns, rows);
    const parsed = JSON.parse(json) as Array<Record<string, unknown>>;

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      Ativo: true,
      Bin: '0xabcd',
      Id: 1,
      Nome: 'João, "Admin"',
      Obs: null,
      Saldo: 1250.5,
    });
    expect(typeof parsed[0]?.Id).toBe('number');
    expect(typeof parsed[0]?.Saldo).toBe('number');
    expect(typeof parsed[0]?.Ativo).toBe('boolean');
    expect(parsed[0]?.Obs).toBeNull();
    expect(parsed[1]?.Ativo).toBe(false);
    expect(parsed[1]?.Obs).toBe('2026-11-25');
  });

  it('gera nome de arquivo contendo nome da aba sanitizado e timestamp', () => {
    const fixedDate = new Date(2026, 10, 25, 14, 30, 5);
    const name = buildExportFilename('Relatório Clientes (2026)', 'csv', fixedDate);

    expect(name).toBe('relatorio_clientes_2026_20261125-143005.csv');
    expect(buildExportFilename('   ', 'json', fixedDate)).toBe('consulta_20261125-143005.json');
  });

  it('exporta logs de execução em CSV com BOM UTF-8', () => {
    const csv = exportLogsToCsv([
      { id: 'm1', level: 'info', text: 'Executando "select 1"', timestamp: '10:00:01' },
      { id: 'm2', level: 'success', text: 'Concluída em 12ms', timestamp: '10:00:02' },
    ]);

    expect(csv.startsWith(UTF8_BOM)).toBe(true);
    expect(csv).toContain('timestamp,level,text\r\n');
    expect(csv).toContain('10:00:01,info,"Executando ""select 1"""\r\n');
    expect(csv).toContain('10:00:02,success,Concluída em 12ms\r\n');
  });

  it('invoca comando Tauri save_file com caminho e conteúdo ao salvar exportação', async () => {
    const invoke = vi.fn().mockResolvedValue('C:/exports/query_20261125-143005.csv');
    const saved = await saveExportFile(
      'query_20261125-143005.csv',
      `${UTF8_BOM}a\r\n1\r\n`,
      invoke,
    );

    expect(invoke).toHaveBeenCalledWith('save_file', {
      content: `${UTF8_BOM}a\r\n1\r\n`,
      path: 'query_20261125-143005.csv',
    });
    expect(saved).toBe('C:/exports/query_20261125-143005.csv');
  });

  it('neutraliza CSV Formula Injection em células de texto mantendo números negativos intactos', () => {
    const csv = exportToCsv(
      ['Formula', 'NegNum', 'NegExpr', 'Plus', 'At', 'Tab', 'PlainNum'],
      [
        [
          { type: 'Text', value: '=CMD("calc")' },
          { type: 'Int', value: -42 },
          { type: 'Text', value: '-1+1' },
          { type: 'Text', value: '+SUM(A1:A2)' },
          { type: 'Text', value: '@SUM(1,2)' },
          { type: 'Text', value: '\t=1+1' },
          { type: 'Text', value: '-15.5' },
        ],
      ],
    );

    expect(csv).toContain(
      '"\'=CMD(""calc"")",-42,\'-1+1,\'+SUM(A1:A2),"\'@SUM(1,2)",\'\t=1+1,-15.5\r\n',
    );
  });

  it('neutraliza fórmulas com espaços/quebras iniciais no CSV e impede prototype pollution (__proto__) no JSON', () => {
    const csv = exportToCsv(['Col'], [[{ type: 'Text', value: '   =1+1' }]]);
    expect(csv).toContain("'   =1+1\r\n");

    const json = exportToJson(
      ['__proto__', 'id'],
      [
        [
          { type: 'Text', value: 'valor-seguro' },
          { type: 'Int', value: 7 },
        ],
      ],
    );
    expect(json).toContain('"__proto__": "valor-seguro"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

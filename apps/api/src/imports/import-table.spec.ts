/** 以實檔及獨立答案驗證本機表格語法、欄位對應與精確金額。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shortAnswers } from './fixtures/answers.fixture-spec';
import {
  readImportTable,
  type ImportTable,
  type ImportTextTableFormat,
} from './import-table-reader';
import { convertImportTable, previewImportTable, type ImportTableMapping } from './import-table';
import { MAX_IMPORT_BYTES } from './import-staging.types';

function read(text: string, format: ImportTextTableFormat = 'CSV'): ImportTable {
  return readImportTable(Buffer.from(text), format);
}

function mapped(table: ImportTable, mapping?: unknown) {
  const result = convertImportTable(table, mapping);
  if (result.status !== 'MAPPED') throw new Error('測試表格缺少欄位對應');
  return result.page;
}

const bankHeader = 'Ref,Date,Details,CCY,Debit,Credit';
const manual: ImportTableMapping = {
  reference: 1,
  dates: { single: 2 },
  currency: { fixed: 'TWD' },
  amount: { signed: 3, positive: 'CREDIT' },
  numberFormat: { decimal: 'DOT', grouping: false },
};

// 逐欄比對實檔，並以 S1 答案核對每筆轉換結果。
describe('本機匯入的實檔與欄位對應', () => {
  it.each([
    {
      file: 'bank-export.csv',
      format: 'CSV',
      header: ['Ref', 'Date', 'Details', 'CCY', 'Debit', 'Credit'],
      data: [
        ['E01', '2023-02-01', 'Transfer, incoming', 'TWD', '', '380'],
        ['E02', '2023-02-02', 'Service charge', 'USD', '1.25', ''],
        ['E03', '2023-02-03', 'Bookshop', 'TWD', '75', ''],
      ],
      expectedTotals: { TWD: 30_500n, USD: -125n },
    },
    {
      file: 'app-export.json',
      format: 'JSON',
      header: ['id', 'date', 'category', 'currency', 'signedAmount', 'account', 'toAccount'],
      data: [
        ['A01', '2023-03-01', 'Food', 'TWD', '-85', 'Cash', ''],
        ['A02', '2023-03-02', 'Transfer', 'TWD', '-300', 'Cash', 'Savings'],
        ['A03', '2023-03-03', 'Refund', 'USD', '2.05', 'Travel card', ''],
      ],
      expectedTotals: { TWD: -38_500n, USD: 205n },
    },
  ] as const)(
    '實讀 $file 並比對全部欄位、草稿、位置與合計',
    ({ file, format, header, data, expectedTotals }) => {
      const table = readImportTable(
        readFileSync(join(__dirname, 'fixtures', 'files', file)),
        format,
      );
      const preview = previewImportTable(table);
      expect(preview.sheet).toBe('1');
      expect(preview.rowCount).toBe(3);
      expect(preview.columns).toEqual(header.map((name, index) => ({ name, column: index + 1 })));
      expect(preview.rows.map(({ cells }) => cells)).toEqual(data);
      const page = mapped(table);
      const totals: Record<string, bigint> = {};
      for (const [index, [reference, currency, amount]] of shortAnswers[file][0]!.slice(
        1,
      ).entries()) {
        if (currency === undefined || amount === undefined) throw new Error('S1 答案缺少金額');
        expect(page.rows[index]).toEqual({
          reference,
          ...(format === 'CSV' ? { description: data[index]?.[2] } : {}),
          currency,
          amountMinor: String(amount),
          minorUnitDigits: 2,
          ordinal: index + 1,
          disposition: 'keep',
          positions: [{ sheet: '1', row: index + 2 }],
        });
        expect(page.drafts?.[index]).toMatchObject({
          rowOrdinals: [index + 1],
          date: data[index]?.[1],
          currency,
          amountMinor: String(amount),
          minorUnitDigits: 2,
        });
        totals[currency] = (totals[currency] ?? 0n) + BigInt(page.rows[index]!.amountMinor!);
      }
      expect(page.drafts).toHaveLength(3);
      expect(totals).toEqual(expectedTotals);
    },
  );

  it('銀行說明有公式時標記待核對，保留其他欄位的轉換', () => {
    const table = read(`${bankHeader}\nE01,2026-01-01,假店名,TWD,75,\n`);
    const page = mapped({
      ...table,
      rows: [{ ...table.rows[0]!, formulaColumns: [3] }],
    });
    expect(page.rows[0]).toMatchObject({ reference: 'E01', amountMinor: '-7500' });
    expect(page.rows[0]).not.toHaveProperty('description');
    expect(page.drafts?.[0]?.issueCodes).toContain('TABLE_FORMULA_REVIEW_REQUIRED');
  });

  it('保留 CSV 引號、逗號、換行與前置零，公式只當文字', () => {
    const table = read(
      '\uFEFF' +
        bankHeader +
        '\r\n' +
        '00001,2024-02-29,"=SUM(A1,B2)""\r\n第二行",TWD,5,\r\n' +
        bankHeader +
        '\n' +
        '00002,2024-02-29,"字面 + 命令",TWD,5,',
    );
    expect(table.rows.map(({ row, repeatedHeader }) => [row, repeatedHeader])).toEqual([
      [2, false],
      [4, true],
      [5, false],
    ]);
    expect(previewImportTable(table).rows[0]?.cells[2]).toBe('=SUM(A1,B2)"\r\n第二行');
    const page = mapped(table);
    expect(
      page.rows.map(({ reference, positions, disposition }) => [
        reference,
        positions[0],
        disposition,
      ]),
    ).toEqual([
      ['00001', { sheet: '1', row: 2 }, 'keep'],
      ['Ref', { sheet: '1', row: 4 }, 'header'],
      ['00002', { sheet: '1', row: 5 }, 'keep'],
    ]);
    expect(
      page.drafts?.map(({ date, amountMinor, rowOrdinals }) => [date, amountMinor, rowOrdinals]),
    ).toEqual([
      ['2024-02-29', '-500', [1]],
      ['2024-02-29', '-500', [3]],
    ]);
  });

  it.each([
    '代碼,日期,金額,金額\n00012,2024-02-29,1,2',
    bankHeader + ',額外日期\n00012,2024-02-29,Demo,TWD,,1,2024-03-01',
  ])('未知或重複欄名時，先提供欄次供人工指定', (text) => {
    const table = read(text);
    expect(convertImportTable(table)).toEqual({
      status: 'NEEDS_MAPPING',
      preview: previewImportTable(table),
    });
    expect(previewImportTable(table).suggestedMapping).toBeUndefined();
  });

  it('人工可指定重名欄位、固定幣別、日期基準及明確的小數規則', () => {
    const table = read('代碼,日期,金額,金額,入帳日\n00012,2024-02-29,2,"1.234,56",2024-03-02');
    const page = mapped(table, {
      ...manual,
      dates: { purchase: 2, posting: 5, basis: 'POSTING' },
      amount: { signed: 4, positive: 'DEBIT' },
      numberFormat: { decimal: 'COMMA', grouping: true },
    });
    expect(page.rows[0]?.reference).toBe('00012');
    expect(page.drafts?.[0]).toMatchObject({
      amountMinor: '-123456',
      currency: 'TWD',
      date: '2024-03-02',
      dateBasis: 'POSTING',
      purchaseDate: '2024-02-29',
      postingDate: '2024-03-02',
      issueCodes: [],
    });
  });

  it.each([
    ['超出欄數', { ...manual, reference: 4 }],
    ['重複使用欄位', { ...manual, reference: 2 }],
    ['欄次非整數', { ...manual, reference: 1.5 }],
    ['欄次為字串', { ...manual, reference: '1' }],
    ['指定未知幣別', { ...manual, currency: { fixed: 'ZZZ' } }],
    ['日期基準缺少欄位', { ...manual, dates: { purchase: 2, basis: 'POSTING' } }],
    ['金額方向缺少設定', { ...manual, amount: { signed: 3 } }],
    ['多餘對應', { ...manual, arbitrary: 3 }],
  ])('拒絕無效對應：%s', (_label, mapping) => {
    expect(() => mapped(read('代碼,日期,金額\n0001,2024-02-29,2'), mapping)).toThrow(
      'TABLE_MAPPING',
    );
  });

  it('保留每列並標記日期、借貸或小數位錯誤', () => {
    const page = mapped(
      read(
        [
          bankHeader,
          '001,2024-02-30,m,TWD,1,2',
          '002,2024-02-29,m,TWD,-1,',
          '003,2024-02-29,m,JPY,,1.2',
          '004,2024-02-29,m,ZZZ,,1.2',
          '005,01/02/2024,m,TWD,,',
          '006,2024-02-29,m,TWD,,"1,234"',
          '007,2024-02-29,m,TWD,,0.00',
          '008,2024-02-29,m,TWD,,21474836.48',
          '009,2024-02-29,m,ZZZ,1,2',
        ].join('\n'),
      ),
    );
    expect(page.rows).toHaveLength(9);
    expect(
      page.drafts?.map(({ issueCodes, amountMinor, date }) => [issueCodes, amountMinor, date]),
    ).toEqual([
      [['TABLE_AMOUNT_AMBIGUOUS', 'TABLE_DATE_INVALID'], undefined, undefined],
      [['TABLE_AMOUNT_INVALID'], undefined, '2024-02-29'],
      [['AMOUNT_PRECISION_MISMATCH'], undefined, '2024-02-29'],
      [['UNSUPPORTED_CURRENCY'], undefined, '2024-02-29'],
      [['TABLE_AMOUNT_MISSING', 'TABLE_DATE_INVALID'], undefined, undefined],
      [['TABLE_AMOUNT_INVALID'], undefined, '2024-02-29'],
      [[], '0', '2024-02-29'],
      [['AMOUNT_OUT_OF_RANGE'], '2147483648', '2024-02-29'],
      [['UNSUPPORTED_CURRENCY', 'TABLE_AMOUNT_AMBIGUOUS'], undefined, '2024-02-29'],
    ]);
  });

  it('使用 JSON 數字原值，保留大整數、字串編號與缺欄位置', () => {
    const table = read(
      '[{"ref":9007199254740993,"day":"2024-02-29","amount":1.23},{"amount":"1,23","ref":"00012"}]',
      'JSON',
    );
    const page = mapped(table, { ...manual, numberFormat: { decimal: 'COMMA', grouping: true } });
    expect(table.rows[1]?.cells).toEqual(['00012', undefined, '1,23']);
    expect(page.rows.map(({ reference, amountMinor }) => [reference, amountMinor])).toEqual([
      ['9007199254740993', '123'],
      ['00012', '123'],
    ]);
    expect(page.drafts?.[1]).toMatchObject({ issueCodes: ['TABLE_DATE_MISSING'] });
  });
});

// 每類不安全輸入都在發出草稿前失敗。邊界以最小可重現資料驗證。
describe('本機表格的拒收條件', () => {
  it('拒絕無效 UTF-8 及超過 16 MiB', () => {
    expect(() => readImportTable(Buffer.from([0x61, 0xc0, 0xaf]), 'CSV')).toThrow('TABLE_ENCODING');
    expect(() => readImportTable(new Uint8Array(MAX_IMPORT_BYTES + 1), 'CSV')).toThrow(
      'TABLE_LIMIT',
    );
  });

  it.each([
    'a,b\n"only one column"',
    'a,b\n"未關閉,z',
    'a,b\nabc"def,z',
    'a,b\n"已關閉"不能接文字,z',
    'a,b\n\0,z',
    '__proto__,b\nx,z',
    'a,b\n\n',
  ])('拒絕壞 CSV 結構 %j', (text) => {
    expect(() => read(text)).toThrow('TABLE_STRUCTURE');
  });

  it.each([
    '{"rows":[]}',
    '[{"a":{"b":1}}]',
    '[{"a":[1]}]',
    '[{"a":1,"\\u0061":2}]',
    '[{"\\u005f_proto__":1}]',
    '[{"constructor":1}]',
    '[{"a":"\\ud800"}]',
    '[{"a":"\\u0000"}]',
    '[{"a":"\\x29"}]',
    '[{"a":001}]',
    '[{"a":1.}]',
    '[{"a":1},]',
    '[{"a":1}] true',
  ])('拒絕壞 JSON 結構 %j', (text) => {
    expect(() => read(text, 'JSON')).toThrow('TABLE_STRUCTURE');
  });

  it('接受 2,000 列但拒絕多出的第 1 列，並檢查欄數及欄長', () => {
    const atLimit = 'a,b' + '\nx,x'.repeat(2000);
    expect(read(atLimit).rows).toHaveLength(2000);
    expect(() => read(atLimit + '\nx,x')).toThrow('TABLE_LIMIT');
    const json = Array(2000).fill('{"a":"x"}').join(',');
    expect(read(`[${json}]`, 'JSON').rows).toHaveLength(2000);
    expect(() => read(`[${json},{"a":"x"}]`, 'JSON')).toThrow('TABLE_LIMIT');
    const tooManyColumns = Array(129).fill('x').join(',');
    expect(() => read(tooManyColumns + '\n' + tooManyColumns)).toThrow('TABLE_LIMIT');
    expect(() => read('a\n' + 'x'.repeat(16_385))).toThrow('TABLE_LIMIT');
    expect(() => read('[{"a":"' + 'x'.repeat(16_385) + '"}]', 'JSON')).toThrow('TABLE_LIMIT');
  });
});

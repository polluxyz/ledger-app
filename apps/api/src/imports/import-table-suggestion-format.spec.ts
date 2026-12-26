/** 用本機產生的遮蔽副本，驗證欄位建議可以沿用現有對應檢查。 */
import { buildImportTableAssistCopy } from './import-table-assist-copy';
import { parseImportTableAssistResponse } from './import-table-assist-mapping';
import { readImportTable } from './import-table-reader';
import { tableSuggestion } from './import-table-suggestion-format';

const csv =
  '消費日期,入帳日期,幣別,金額,備註\n2026-01-02,2026-01-03,TWD,-12.50,虛構資料\n2026-01-04,2026-01-05,TWD,20.50,虛構資料';
const copy = buildImportTableAssistCopy(readImportTable(Buffer.from(csv), 'CSV'), [], {
  columns: [1, 2, 3, 4, 5],
  samples: [
    {
      row: 2,
      cells: [
        { column: 1, kind: 'DATE' },
        { column: 2, kind: 'DATE' },
        { column: 3, kind: 'CURRENCY' },
        { column: 4, kind: 'NUMBER' },
      ],
    },
  ],
})!;
const input = { copy: copy.text };
const mapping = {
  dates: {
    purchase: { column: 1, format: 'ISO' },
    posting: { column: 2, format: 'ISO' },
    basis: 'PURCHASE',
  },
  currency: { column: 3 },
  amount: { signed: 4, positive: 'CREDIT' },
  numberFormat: { decimal: 'DOT', grouping: false },
};

// 有效及無效案例都使用真正的遮蔽副本，並核對下游會採用的字串。
describe('正式欄位建議格式', () => {
  it('原樣送遮蔽副本，以 draft-07 接受下游能讀取的日期與金額對應', () => {
    expect(tableSuggestion.jsonSchema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(tableSuggestion.toContent(input)).toEqual([{ type: 'text', text: copy.text }]);
    expect(copy.text).not.toContain('虛構資料');
    expect(copy.text).not.toContain('2026');
    expect(copy.text).toContain('-00.00');
    const result = tableSuggestion.parse({ status: 'MAPPING', mapping }, input)!;
    expect(parseImportTableAssistResponse(result, copy.columns)).toEqual(mapping);
  });

  it('資訊不足時沿用 UNSURE', () => {
    const result = tableSuggestion.parse({ status: 'UNSURE' }, input)!;
    expect(parseImportTableAssistResponse(result, copy.columns)).toBe('UNSURE');
    expect(tableSuggestion.parse({ status: 'UNSURE', mapping }, input)).toBeUndefined();
    expect(tableSuggestion.parse({ status: 'MAPPING' }, input)).toBeUndefined();
  });

  it('辨別日月順序的責任由可見線索和本機檢查共同承擔', () => {
    expect(tableSuggestion.systemPrompt).toContain('依欄名、語言與幣別等可見線索');
    expect(tableSuggestion.systemPrompt).toContain('本機會用整份表格再核對');
    expect(tableSuggestion.systemPrompt).toContain(
      '只有年月日三段的位置都看不出來時才因日期回 UNSURE',
    );
    expect(tableSuggestion.systemPrompt).not.toContain('日期順序或借貸方向有歧義');
  });

  it.each([
    [['USD'], 'JPY', 'UNSURE'],
    [['USD', 'JPY'], 'USD', 'UNSURE'],
    [['USD'], 'USD', 'MAPPING'],
    [[], 'JPY', 'MAPPING'],
  ] as const)('副本幣別 %j 與固定幣別 %s 的結果是 %s', (currencies, fixed, expected) => {
    const table = readImportTable(
      Buffer.from('Jour,Valeur,Devise\n01/02/2026,-12,USD\n03/03/2026,-5,JPY\n04/05/2026,-1,USD'),
      'CSV',
    );
    const copy = buildImportTableAssistCopy(table, [], {
      columns: [1, 2, 3],
      samples: currencies.map((_, index) => ({
        row: index + 2,
        cells: [{ column: 3, kind: 'CURRENCY' }],
      })),
    })!;
    const mapping = {
      dates: { column: 1, format: 'DMY' },
      currency: { fixed },
      amount: { signed: 2, positive: 'DEBIT' },
      numberFormat: { decimal: 'DOT', grouping: false },
    };
    const result = tableSuggestion.parse({ status: 'MAPPING', mapping }, { copy: copy.text });
    expect(result).toBeDefined();
    expect(parseImportTableAssistResponse(result!, copy.columns)).toEqual(
      expected === 'UNSURE' ? 'UNSURE' : mapping,
    );
  });

  it.each([5, 6])('拒絕未交付的欄號 %i', (column) => {
    expect(
      tableSuggestion.parse(
        { status: 'MAPPING', mapping: { ...mapping, category: column } },
        input,
      ),
    ).toBeUndefined();
  });

  it('拒絕重複欄號、未知欄位及無效副本', () => {
    expect(
      tableSuggestion.parse({ status: 'MAPPING', mapping: { ...mapping, category: 1 } }, input),
    ).toBeUndefined();
    expect(
      tableSuggestion.parse({ status: 'MAPPING', mapping: { ...mapping, description: 5 } }, input),
    ).toBeUndefined();
    expect(tableSuggestion.parse({ status: 'UNSURE' }, { copy: '{}' })).toBeUndefined();
  });
});

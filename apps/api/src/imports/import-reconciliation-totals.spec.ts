/** 驗證確認摘要按幣別和種類加總，每筆轉帳只計一次。 */
import { reconciliationTotals } from './import-reconciliation.service';
import type { EntryPreview } from './import-reconciliation.types';

function entry(
  kind: EntryPreview['kind'],
  amountMinor: string,
  currency = 'TWD',
  settlement?: EntryPreview['settlement'],
): EntryPreview {
  return {
    kind,
    currency,
    amountMinor,
    settlement,
    date: '2026-12-28',
    sources: [],
    draftIds: [],
    movements: [],
  };
}

// 轉帳的兩側不列為收入或支出。原幣與結算幣各有自己的金額。
describe('確認前合計', () => {
  it('同幣別的兩筆轉帳取絕對值，其中一筆為負', () => {
    expect(
      reconciliationTotals([entry('TRANSFER', '-1500000'), entry('TRANSFER', '50000')]),
    ).toEqual([{ currency: 'TWD', incomeMinor: '0', expenseMinor: '0', transferMinor: '1550000' }]);
  });

  it('混合收入、支出和多種幣別時各自加總', () => {
    expect(
      reconciliationTotals([
        entry('INCOME', '30000'),
        entry('EXPENSE', '-50000'),
        entry('TRANSFER', '1500000'),
        entry('TRANSFER', '20', 'JPY'),
        entry('EXPENSE', '-50', 'JPY'),
      ]),
    ).toEqual([
      { currency: 'TWD', incomeMinor: '30000', expenseMinor: '-50000', transferMinor: '1500000' },
      { currency: 'JPY', incomeMinor: '0', expenseMinor: '-50', transferMinor: '20' },
    ]);
  });

  it('結算幣轉帳使用結算金額', () => {
    const entries = [entry('TRANSFER', '-250', 'USD', { currency: 'TWD', amountMinor: '-8000' })];
    expect(reconciliationTotals(entries)).toEqual([
      { currency: 'USD', incomeMinor: '0', expenseMinor: '0', transferMinor: '250' },
    ]);
    expect(reconciliationTotals(entries.map((item) => ({ ...item, ...item.settlement })))).toEqual([
      { currency: 'TWD', incomeMinor: '0', expenseMinor: '0', transferMinor: '8000' },
    ]);
  });

  it('只有連結時沒有金額項目', () => {
    expect(reconciliationTotals([])).toEqual([]);
  });
});

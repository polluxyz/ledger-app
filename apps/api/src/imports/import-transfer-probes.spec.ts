/** 驗證核對和入帳共用的金額與日期查詢條件。 */
import { transferConditions, transferProbe } from './import-transfer-probes';
import type { TransferFact } from './import-transfer-probes';

// 比對實際入帳的金額與資料庫可查的日期。
describe('正式轉帳查詢條件', () => {
  it('B2：外幣只用有效且同方向的台幣結算額', () => {
    const source = {
      accountId: 'cash',
      date: '2026-01-01',
      currency: 'USD',
      amountMinor: '-3000',
    };
    const settlement = { currency: 'TWD', amountMinor: '-91000', minorUnitDigits: 2 };
    expect(transferProbe({ ...source, settlement }, 'TWD')).toMatchObject({
      amount: 91_000,
      flow: 'OUT',
    });
    expect(transferProbe(source, 'TWD')).toBeUndefined();
    expect(
      transferProbe(
        {
          ...source,
          settlement: { ...settlement, amountMinor: '91000' },
        },
        'TWD',
      ),
    ).toBeUndefined();
    expect(
      transferProbe(
        {
          ...source,
          settlement: { ...settlement, minorUnitDigits: 0 },
        },
        'TWD',
      ),
    ).toBeUndefined();
  });

  it.each(['0001-01-01', '9999-12-31'])('B8：%s 的查詢範圍在資料庫日期內', (day) => {
    const source = { accountId: 'cash', currency: 'TWD', amountMinor: '-10' };
    const probe = transferProbe({ ...source, date: day }, 'TWD')!;
    const fact: TransferFact = {
      type: 'TRANSFER',
      accountId: 'cash',
      toAccountId: 'bank',
      amount: 10,
      date: new Date(day),
    };
    const { where, matches } = transferConditions([probe]);
    expect(matches(fact)).toBe(true);
    expect(JSON.stringify(where)).not.toMatch(/0000-|\+010000-/);
    expect(transferProbe({ ...source, date: '0000-05-01' }, 'TWD')).toBeUndefined();
  });
});

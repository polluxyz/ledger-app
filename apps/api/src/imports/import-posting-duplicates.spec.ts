/** 用虛構交易列驗證付款組合與有號金額。 */
import { groupEvidence, type PostingCatalog } from './import-posting-data';
import { postingDuplicateReferences } from './import-posting-duplicates';
import type { PostingGroup } from './import-posting-plan';
import { transferProbe, transferConditions } from './import-transfer-probes';

const scope = { uploaderId: 'owner', ledgerId: 'ledger', batchId: 'batch' };
const date = new Date('2026-01-31');
type Row = Parameters<typeof postingDuplicateReferences>[0][number];

function candidate(id: string, type: Row['type'], amount: number, rest: Partial<Row> = {}): Row {
  return {
    id,
    type,
    amount,
    date,
    creatorId: scope.uploaderId,
    accountId: 'cash',
    toAccountId: null,
    title: null,
    updatedAt: date,
    category: null,
    ledgerSplit: null,
    settlement: null,
    splitId: null,
    split: null,
    mergeId: null,
    mergedFromId: null,
    merge: null,
    differenceOfId: null,
    difference: null,
    debtEntry: null,
    importGroupLinks: [],
    _count: { importGroupLinks: 0 },
    ...rest,
  };
}

const split: NonNullable<Row['split']> = {
  ledgerId: scope.ledgerId,
  ownerId: scope.uploaderId,
  accountId: 'cash',
  total: 120000,
  type: 'EXPENSE',
  date,
  deletedAt: null,
  payerCounterpartyId: null,
  title: null,
  category: { name: '餐飲', ledgerId: scope.ledgerId },
  _count: { transactions: 2 },
};

// 用完整交易列檢查記憶體端的候選條件。
describe('入帳組的候選範圍', () => {
  it('轉入端與對方一般支出共用台灣日曆、金額與方向', () => {
    const probe = transferProbe(
      {
        accountId: 'cash',
        transferAccountId: 'other',
        amountMinor: '100',
        currency: 'TWD',
        date: '2026-02-01',
      },
      'TWD',
    )!;
    const conditions = transferConditions([probe]);
    const at = new Date('2026-02-05T16:00:00Z');
    expect(
      conditions.matches(
        candidate('in', 'TRANSFER', 100, {
          accountId: 'other',
          toAccountId: 'cash',
          date: at,
        }),
      ),
    ).toBe(true);
    expect(
      conditions.matches(
        candidate('wrong-direction', 'TRANSFER', 100, {
          accountId: 'cash',
          toAccountId: 'other',
          date: at,
        }),
      ),
    ).toBe(false);
    expect(
      conditions.matches(candidate('expense', 'EXPENSE', 100, { accountId: 'other', date: at })),
    ).toBe(true);
    for (const row of [
      candidate('income', 'INCOME', 100, { accountId: 'other', date: at }),
      candidate('wrong-account', 'EXPENSE', 100, { accountId: 'elsewhere', date: at }),
      candidate('too-late', 'EXPENSE', 100, {
        accountId: 'other',
        date: new Date('2026-02-06T16:00:00Z'),
      }),
    ])
      expect(conditions.matches(row)).toBe(false);
  });
  const draftDay = '2026-01-31';
  const midnight = candidate('midnight', 'EXPENSE', 100);
  const lastMoment = candidate('last', 'EXPENSE', 100, {
    date: new Date('2026-01-31T23:59:59.999Z'),
  });
  const nextDay = candidate('next', 'TRANSFER', 100, {
    date: new Date('2026-02-01T00:00:00.000Z'),
    toAccountId: 'other',
  });
  const history = [midnight, lastMoment, nextDay];
  const group: PostingGroup = {
    id: 'group',
    entries: [],
    links: [],
    sources: [],
    proposals: [],
    draftDates: [draftDay],
  };
  const catalog: PostingCatalog = {
    accounts: [
      {
        id: 'cash',
        name: '現金',
        ownerId: scope.uploaderId,
        type: 'CASH',
        institutionId: null,
        isTemporary: false,
      },
    ],
    categories: [],
  };

  it('同日條件含當日 00:00 與最後 1 毫秒，排除次日 00:00', () => {
    const evidence = groupEvidence(
      {
        ...group,
        entries: [
          {
            type: 'EXPENSE',
            date: draftDay,
            amount: 100,
            account: { id: 'cash', proposal: false },
            sources: [],
          },
        ],
      },
      catalog,
      history,
    );
    expect(evidence.related).toEqual([midnight, lastMoment]);
  });

  it('純連結只依交易編號納入候選，包含跨日期的連結', () => {
    const evidence = groupEvidence(
      { ...group, links: [{ id: nextDay.id, sources: [] }] },
      catalog,
      history,
    );
    expect(evidence.related).toEqual([nextDay]);
  });
});

// 只核對能證明完整的組別。收入與支出用相反方向計算。
describe('匯入查重的付款還原', () => {
  it.each([
    ['EXPENSE', 'LEND', '-120000'],
    ['INCOME', 'BORROW', '120000'],
  ] as const)('合併 %s 與 %s，只用總額查重', (shareType, debtType, amountMinor) => {
    const merge = {
      mergeId: 'merge',
      mergedFromId: 'original',
      merge: { userId: scope.uploaderId },
    };
    const share = candidate('share', shareType, 40000, merge);
    const advance = candidate('advance', debtType, 80000, merge);
    expect(postingDuplicateReferences([share, advance], scope, 'TWD')).toMatchObject([
      { id: 'share', usage: 'refunds' },
      { id: 'share', amountMinor, usage: 'duplicates' },
    ]);
    const unrelated = { ...advance, mergedFromId: 'other-original' };
    expect(postingDuplicateReferences([share, unrelated], scope, 'TWD')).toMatchObject([
      { id: 'share', amountMinor: shareType === 'EXPENSE' ? '-40000' : '40000' },
    ]);
  });

  it('單筆合併收款以全額查重，無從核對原份額的借出和借入仍排除', () => {
    const merge = {
      mergeId: 'merge',
      merge: { userId: scope.uploaderId },
    };
    const receipt = candidate('settlement', 'COLLECT', 80000, {
      ...merge,
      mergedFromId: 'old-receipt',
    });
    const advance = candidate('advance', 'LEND', 80000, { ...merge, mergedFromId: 'old-advance' });
    const borrowed = candidate('borrowed', 'BORROW', 60000, {
      ...merge,
      mergedFromId: 'old-borrowed',
    });
    expect(postingDuplicateReferences([receipt, advance, borrowed], scope, 'TWD')).toMatchObject([
      { id: 'settlement', amountMinor: '80000', usage: 'duplicates' },
    ]);
  });

  it.each([
    ['REPAY', 'INCOME', '-80000'],
    ['REPAY', 'EXPENSE', '-120000'],
    ['COLLECT', 'EXPENSE', '80000'],
    ['COLLECT', 'INCOME', '120000'],
  ] as const)('以有號金額合計 %s 與 %s', (parentType, branchType, amountMinor) => {
    const parent = candidate('parent', parentType, 100000, {
      difference: { id: 'branch', deletedAt: null },
    });
    const branch = candidate('branch', branchType, 20000, { differenceOfId: parent.id });
    expect(postingDuplicateReferences([parent, branch], scope, 'TWD')).toMatchObject([
      { id: 'branch', usage: 'refunds' },
      { id: 'parent', usage: 'duplicates', amountMinor },
    ]);
    expect(
      postingDuplicateReferences([parent, { ...branch, accountId: 'other' }], scope, 'TWD'),
    ).toMatchObject([{ id: 'branch' }]);
    expect(postingDuplicateReferences([parent], scope, 'TWD')).toEqual([]);
    const repaidExactly = { ...parent, difference: { id: 'branch', deletedAt: date } };
    expect(postingDuplicateReferences([repaidExactly], scope, 'TWD')).toMatchObject([
      { id: 'parent', amountMinor: parentType === 'REPAY' ? '-100000' : '100000' },
    ]);
  });

  it.each([
    ['缺列', undefined],
    ['跨帳戶', { accountId: 'other' }],
    ['跨日', { date: new Date('2026-02-01') }],
    ['無帳戶', { accountId: null }],
    ['其他付款人', { creatorId: 'other' }],
    ['已刪除的往來紀錄', { debtEntry: { deletedAt: date } }],
    ['總額不符', { amount: 70000 }],
  ] as const)('分帳%s時只保留一般收支份額', (_reason, patch) => {
    const share = candidate('share', 'EXPENSE', 40000, { splitId: 'split', split });
    const advance = candidate('advance', 'LEND', 80000, { splitId: 'split', split, ...patch });
    const references = postingDuplicateReferences(patch ? [share, advance] : [share], scope, 'TWD');
    expect(references).toMatchObject([{ id: 'share', amountMinor: '-40000' }]);
    expect(references[0]?.manualExpense).toBeUndefined();
    expect(references[0]?.usage).toBeUndefined();
  });

  it.each([
    ['LEND', '-40000'],
    ['BORROW', '40000'],
    ['COLLECT', '40000'],
    ['REPAY', '-40000'],
  ] as const)('單筆 %s 只供等額查重', (type, amountMinor) => {
    const row = candidate('standalone', type, 40000, { title: '虛構往來' });
    const references = postingDuplicateReferences([row], scope, 'TWD');
    expect(references).toMatchObject([{ amountMinor, usage: 'duplicates' }]);
    expect(references[0]?.manualExpense).toBeUndefined();
  });

  it.each(['EXPENSE', 'INCOME', 'TRANSFER'] as const)('保留本人帳戶上由他人建立的 %s', (type) => {
    const row = candidate('recorded-for-me', type, 40000, {
      creatorId: 'another-member',
      title: '虛構餐館',
      toAccountId: type === 'TRANSFER' ? 'savings' : null,
    });
    const [reference] = postingDuplicateReferences([row], scope, 'TWD');
    expect(reference).toMatchObject({ id: row.id, accountId: 'cash', transactionType: type });
    expect(reference?.usage).toBeUndefined();
    expect(reference?.manualExpense).toBe(type === 'EXPENSE' ? true : undefined);
  });

  it('只把手動的一般支出納入同店不同金額比對', () => {
    const sameName = { title: '虛構餐館' };
    const references = postingDuplicateReferences(
      [
        candidate('manual', 'EXPENSE', 40000, sameName),
        candidate('imported', 'EXPENSE', 40000, { ...sameName, _count: { importGroupLinks: 1 } }),
        candidate('split', 'EXPENSE', 40000, { ...sameName, splitId: 'split', split }),
        candidate('merged', 'EXPENSE', 40000, {
          ...sameName,
          mergeId: 'merge',
          mergedFromId: 'old',
        }),
        candidate('shared-split', 'EXPENSE', 40000, {
          ...sameName,
          ledgerSplit: { id: 'shared-split' },
        }),
        candidate('debt', 'LEND', 40000, sameName),
        candidate('income', 'INCOME', 40000, sameName),
      ],
      scope,
      'TWD',
    );
    expect(references.filter(({ manualExpense }) => manualExpense).map(({ id }) => id)).toEqual([
      'manual',
    ]);
  });
});

import { buildAiCatalog } from './ai-catalog';
import { isRealDate, validateAiDrafts, resolveAccountSlot } from './ai-draft-validation';

/** 每條不可信欄位獨立測試，使用固定代號核對投影，避免測試跟著模型邏輯走。 */
describe('AI draft validation', () => {
  const catalog = buildAiCatalog(
    [
      { id: 'daily', name: '日常' },
      { id: 'trip', name: '旅行' },
    ],
    [
      { id: 'food', name: '餐飲', ledgerId: 'daily', type: 'EXPENSE' },
      { id: 'salary', name: '薪資', ledgerId: 'daily', type: 'INCOME' },
      { id: 'tripFood', name: '餐飲', ledgerId: 'trip', type: 'EXPENSE' },
    ],
    [
      { id: 'cash', name: '現金', type: 'CASH', institutionId: null },
      { id: 'bank', name: '銀行', type: 'BANK', institutionId: 'other' },
    ],
    'daily',
    '2040-03-01',
  );
  const defaults = new Map([
    ['daily', 'cash'],
    ['trip', 'bank'],
  ]);
  const base = {
    type: 'EXPENSE',
    ledger: null,
    amountYuan: '60',
    date: null,
    title: ' 早餐 ',
    category: 'C1',
    newCategory: null,
    account: null,
    toAccount: null,
  };
  const validate = (value: unknown) =>
    validateAiDrafts(value, catalog, defaults, '2040-03-01').drafts;
  const one = (overrides: Record<string, unknown>) =>
    validate({ drafts: [{ ...base, ...overrides }] })[0]!;

  it.each(['EXPENSE', 'INCOME', 'TRANSFER'] as const)(
    'SC-P7.2: keeps only %s drafts in their original order',
    (requestedType) => {
      const content = {
        drafts: [
          { ...base, type: requestedType, title: '第一筆' },
          { ...base, type: 'EXPENSE', title: '支出' },
          { ...base, type: 'INCOME', title: '收入' },
          { ...base, type: 'TRANSFER', title: '轉帳' },
          { ...base, type: requestedType, title: '最後一筆' },
        ],
      };
      const matchingTitle = { EXPENSE: '支出', INCOME: '收入', TRANSFER: '轉帳' }[requestedType];
      const { drafts } = validateAiDrafts(content, catalog, defaults, '2040-03-01', requestedType);
      expect(drafts.map(({ type, title }) => ({ type, title }))).toEqual([
        { type: requestedType, title: '第一筆' },
        { type: requestedType, title: matchingTitle },
        { type: requestedType, title: '最後一筆' },
      ]);
    },
  );

  it('projects only allowed fields and resolves exact codes', () => {
    expect(one({ payerPersonId: 'foreign', ledgerSplit: {}, extra: 'ignored' })).toEqual({
      ledgerId: 'daily',
      type: 'EXPENSE',
      amount: 6000,
      date: '2040-03-01',
      title: '早餐',
      categoryId: 'food',
      newCategoryName: null,
      accountId: 'cash',
      toAccountId: null,
      accountCandidateIds: [],
      toAccountCandidateIds: [],
    });
  });
  it.each([
    ['0.01', 1],
    ['0.29', 29],
    ['20000000', 2000000000],
    ['20000000.01', null],
    ['0', null],
    ['-1', null],
    ['1.234', null],
    ['1e2', null],
    ['1,2', null],
    [29, null],
    [null, null],
    [' 1', null],
    ['+1', null],
  ])('validates amount %p as %p', (amountYuan, expected) => {
    expect(one({ amountYuan }).amount).toBe(expected);
  });
  it.each([
    ['', null],
    [' ', null],
    ['a'.repeat(100), 'a'.repeat(100)],
    ['a'.repeat(101), null],
    ['早餐', '早餐'],
    ['🍳'.repeat(100), '🍳'.repeat(100)],
    ['🍳'.repeat(101), null],
    [5, null],
  ])('validates title %p', (title, expected) => {
    expect(one({ title }).title).toBe(expected);
  });
  it.each([null, 'L999', 'L1x', 'L01', 'daily', 1, '__proto__'])(
    'falls back for ledger %p',
    (ledger) => {
      expect(one({ ledger }).ledgerId).toBe('daily');
    },
  );
  it('uses the final ledger for category and default account', () => {
    expect(one({ ledger: 'L2', category: 'C1' })).toMatchObject({
      ledgerId: 'trip',
      categoryId: null,
      accountId: 'bank',
    });
    expect(one({ ledger: 'L2', category: 'C3' }).categoryId).toBe('tripFood');
    expect(one({ category: 'C2' }).categoryId).toBeNull();
    expect(one({ type: 'INCOME', category: 'C2' }).categoryId).toBe('salary');
  });
  it('SC-P13(a): a valid category code wins and clears a proposed name', () => {
    expect(one({ category: 'C1', newCategory: '另一分類' })).toMatchObject({
      categoryId: 'food',
      newCategoryName: null,
    });
  });
  it.each(['C999', 'C2', 'C3', 123])(
    'SC-P13(b): invalid category %p clears both category fields',
    (category) => {
      expect(one({ category, newCategory: '日用品' })).toMatchObject({
        categoryId: null,
        newCategoryName: null,
      });
    },
  );
  it('SC-P13(c): a null category accepts a valid proposed name', () => {
    expect(one({ category: null, newCategory: '日用品' })).toMatchObject({
      categoryId: null,
      newCategoryName: '日用品',
    });
  });
  it('SC-P13(d): transfers clear both category fields', () => {
    expect(one({ type: 'TRANSFER', category: 'C1', newCategory: '日用品' })).toMatchObject({
      categoryId: null,
      newCategoryName: null,
    });
  });
  it('SC-P13(e): an unresolved named ledger falls back without category fields', () => {
    expect(one({ ledger: 'L999', category: null, newCategory: '日用品' })).toMatchObject({
      ledgerId: 'daily',
      categoryId: null,
      newCategoryName: null,
    });
  });
  it('converts a trimmed proposal to an existing same-ledger, same-type category', () => {
    expect(one({ category: null, newCategory: ' 餐飲 ' })).toMatchObject({
      categoryId: 'food',
      newCategoryName: null,
    });
  });
  it('keeps a same-name category proposal when its existing category has another type', () => {
    expect(one({ category: null, newCategory: '薪資' })).toMatchObject({
      categoryId: null,
      newCategoryName: '薪資',
    });
  });
  it('keeps a proposal when the same name exists only in another ledger', () => {
    const otherLedgerCatalog = buildAiCatalog(
      [
        { id: 'daily', name: '日常' },
        { id: 'trip', name: '旅行' },
      ],
      [{ id: 'tripHousehold', name: '日用品', ledgerId: 'trip', type: 'EXPENSE' }],
      [],
      'daily',
      '2040-03-01',
    );
    const [draft] = validateAiDrafts(
      { drafts: [{ ...base, category: null, newCategory: '日用品' }] },
      otherLedgerCatalog,
      new Map(),
      '2040-03-01',
    ).drafts;
    expect(draft).toMatchObject({ ledgerId: 'daily', categoryId: null, newCategoryName: '日用品' });
  });
  it('trims proposed names and rejects empty, overlong, or non-string values', () => {
    expect(one({ category: null, newCategory: '   ' }).newCategoryName).toBeNull();
    expect(one({ category: null, newCategory: '字'.repeat(50) }).newCategoryName).toBe(
      '字'.repeat(50),
    );
    expect(one({ category: null, newCategory: '字'.repeat(51) }).newCategoryName).toBeNull();
    expect(one({ category: null, newCategory: '  日用品  ' }).newCategoryName).toBe('日用品');
    expect(one({ category: null, newCategory: 123 }).newCategoryName).toBeNull();
  });
  it.each(['?', 'A1x', 'A01', 'cash', undefined, 1, '__proto__'])(
    'does not default explicit invalid account %p',
    (account) => {
      expect(one({ account }).accountId).toBeNull();
    },
  );
  it('does not default a missing account key or unavailable default', () => {
    const missing: Record<string, unknown> = { ...base };
    delete missing.account;
    expect(validate({ drafts: [missing] })[0]!.accountId).toBeNull();
    expect(
      validateAiDrafts({ drafts: [base] }, catalog, new Map(), '2040-03-01').drafts[0]!.accountId,
    ).toBeNull();
    expect(
      validateAiDrafts({ drafts: [base] }, catalog, new Map([['daily', 'foreign']]), '2040-03-01')
        .drafts[0]!.accountId,
    ).toBeNull();
  });
  it('transfer clears category, resolves both accounts, and keeps identical accounts', () => {
    expect(one({ type: 'TRANSFER', account: 'A2', toAccount: 'A1' })).toMatchObject({
      categoryId: null,
      accountId: 'bank',
      toAccountId: 'cash',
    });
    expect(one({ type: 'TRANSFER', account: 'A1', toAccount: 'A1' })).toMatchObject({
      accountId: 'cash',
      toAccountId: 'cash',
    });
    expect(one({ type: 'TRANSFER', toAccount: null }).toAccountId).toBeNull();
    expect(one({ type: 'TRANSFER', toAccount: '?' }).toAccountId).toBeNull();
    expect(one({ toAccount: 'A1' }).toAccountId).toBeNull();
  });
  it.each([
    ['2026-02-30', false],
    ['2024-02-29', true],
    ['1900-02-29', false],
    ['2000-02-29', true],
    ['0000-01-01', false],
    ['2026-13-01', false],
    ['2026-01-00', false],
    ['2026-4-01', false],
    [1, false],
  ])('validates real calendar date %p', (date, expected) => {
    expect(isRealDate(date)).toBe(expected);
    expect(one({ date }).date).toBe(expected ? date : null);
  });
  it.each([null, [], {}, { drafts: null }, { drafts: 'bad' }])(
    'returns empty for malformed envelope %p',
    (value) => {
      expect(validate(value)).toEqual([]);
    },
  );
  it('takes ten before skipping invalid entries without replacing from eleventh', () => {
    expect(
      validate({ drafts: [null, 1, { ...base, type: 'LEND' }, ...Array<unknown>(8).fill(base)] }),
    ).toHaveLength(7);
    expect(validate({ drafts: Array<unknown>(11).fill(base) })).toHaveLength(10);
  });
});

/** SC-AC2、SC-AC3：依條件篩選，不猜機構。 */
describe('SC-AC2 and SC-AC3 account resolution', () => {
  const catalog = buildAiCatalog(
    [],
    [],
    [
      { id: 'cash', name: '現金', type: 'CASH', institutionId: null },
      { id: 'card', name: '國泰卡', type: 'CREDIT_CARD', institutionId: 'cathay' },
      { id: 'other', name: '其他卡', type: 'CREDIT_CARD', institutionId: 'other' },
      { id: 'other', name: '其他卡', type: 'CREDIT_CARD', institutionId: 'other' },
      { id: 'wallet', name: '國泰錢包', type: 'STORED_VALUE', institutionId: null },
    ],
    'ledger',
    '2040-01-01',
  );
  it.each([
    ['A2', null, null, 'card', []],
    ['A2', 'CREDIT_CARD', '國泰', 'card', []],
    ['A2', 'BANK', null, null, []],
    ['?', 'CREDIT_CARD', null, null, ['card', 'other']],
    ['A999', 'CREDIT_CARD', null, null, ['card', 'other']],
    [null, 'CREDIT_CARD', null, null, ['card', 'other']],
    ['?', null, null, null, []],
    ['A999', null, null, null, []],
    ['?', 'CASH', '台新', null, []],
    ['?', 'INVALID', null, null, []],
    ['?', null, '國泰', 'card', []],
  ])('matches slot %p %p %p', (code, type, institution, id, candidates) => {
    expect(resolveAccountSlot(code, type, institution, catalog, 'other')).toEqual({
      id,
      candidates,
    });
    expect(resolveAccountSlot(code, type, institution, catalog, null)).toEqual({ id, candidates });
  });
  it('defaults only on null without conditions', () => {
    expect(resolveAccountSlot(null, null, null, catalog, 'other')).toEqual({
      id: 'other',
      candidates: [],
    });
    expect(resolveAccountSlot(null, null, null, catalog, null)).toEqual({
      id: null,
      candidates: [],
    });
  });
  it('resolves transfer sides independently and clears non-transfer candidates', () => {
    for (const type of ['TRANSFER', 'EXPENSE', 'INCOME']) {
      const result = validateAiDrafts(
        {
          drafts: [
            {
              type,
              account: '?',
              accountType: 'CREDIT_CARD',
              toAccount: '?',
              toAccountType: 'CREDIT_CARD',
            },
          ],
        },
        catalog,
        new Map(),
        '2040-01-01',
      ).drafts[0]!;
      expect(result.accountCandidateIds).toEqual(['card', 'other']);
      expect(result.toAccountCandidateIds).toEqual(type === 'TRANSFER' ? ['card', 'other'] : []);
    }
  });
});

import {
  AI_ENTRY_ACTIONS,
  AI_HELP_CODES,
  AI_UNSUPPORTED_CODES,
  type AssistantQuery,
  type AssistantTurnResponse,
} from '@ledger/shared';
import { buildAssistantCatalog } from './ai-assistant-catalog';
import { interpretAssistantTurn } from './ai-assistant-validation';

/**
 * 模型輸出一律當 `unknown`（規格 4e §4.1）。這裡用固定清單與手寫的模型回應，逐條驗證：
 * 合格的條件原樣通過、缺的條件由程式補、不合格的整句回 `UNCLEAR`，不猜。
 */
describe('interpretAssistantTurn', () => {
  const ledgers = [
    { id: 'daily', name: '日常', writable: true, archived: false },
    { id: 'trip', name: '旅行基金', writable: true, archived: false },
    { id: 'company', name: '公司', writable: false, archived: false },
    { id: 'old', name: '去年墾丁', writable: false, archived: true },
    { id: 'home-a', name: '家庭', writable: true, archived: false },
    { id: 'home-b', name: ' 家庭 ', writable: true, archived: false },
    { id: 'english', name: 'Trip Fund', writable: true, archived: false },
  ];
  // 代號依清單順序：L1 日常、L2 旅行基金、L3 公司、L4 去年墾丁、L5/L6 家庭、L7 Trip Fund。
  const categories = [
    { id: 'food', name: '餐飲', ledgerId: 'daily', type: 'EXPENSE' },
    { id: 'salary', name: '薪資', ledgerId: 'daily', type: 'INCOME' },
    { id: 'transit', name: '交通', ledgerId: 'trip', type: 'EXPENSE' },
    { id: 'work-food', name: '餐飲', ledgerId: 'company', type: 'EXPENSE' },
  ];
  const accounts = [{ id: 'cash', name: '現金', institutionId: null, type: 'CASH' as const }];
  const defaults = new Map<string, string | null>([['daily', 'cash']]);
  const today = '2040-03-15';

  function run(
    content: unknown,
    options: {
      sentence?: string;
      current?: string;
      today?: string;
      previous?: AssistantQuery;
    } = {},
  ): AssistantTurnResponse {
    const day = options.today ?? today;
    const catalog = buildAssistantCatalog(
      ledgers,
      categories,
      accounts,
      options.current ?? 'daily',
      day,
      options.previous,
    );
    return interpretAssistantTurn(content, catalog, defaults, day, options.sentence ?? '測試句子')
      .response;
  }
  const query = (overrides: Partial<AssistantQuery> = {}) => ({
    kind: 'QUERY' as const,
    ledgerId: 'daily',
    from: '2040-03-01',
    to: '2040-03-31',
    perspective: 'LEDGER' as const,
    categoryIds: [] as string[],
    includeUncategorized: false,
    ...overrides,
  });
  const previous: AssistantQuery = {
    ledgerId: 'daily',
    from: '2040-03-01',
    to: '2040-03-31',
    perspective: 'MINE',
    direction: 'EXPENSE',
    categoryIds: ['food'],
    includeUncategorized: true,
  };
  const unclear = { kind: 'UNCLEAR' };

  describe('查詢條件', () => {
    it('沒說的條件由程式補成本月整月、整本帳本、收支都看', () => {
      expect(run({ kind: 'QUERY' })).toEqual(query());
    });

    it('照模型給的帳本、口徑、方向與分類，NONE 代表未分類', () => {
      expect(
        run({
          kind: 'QUERY',
          ledger: 'L1',
          from: '2040-01-05',
          to: '2040-01-20',
          perspective: 'MINE',
          direction: 'EXPENSE',
          categories: ['C1', 'NONE', 'C1'],
        }),
      ).toEqual(
        query({
          from: '2040-01-05',
          to: '2040-01-20',
          perspective: 'MINE',
          direction: 'EXPENSE',
          categoryIds: ['food'],
          includeUncategorized: true,
        }),
      );
    });

    it.each([
      ['2040-02', '2040-02', '2040-02-01', '2040-02-29'],
      ['2039-02', '2039-02', '2039-02-01', '2039-02-28'],
      ['2100-02', '2100-02', '2100-02-01', '2100-02-28'],
      ['2039-12', '2039-12', '2039-12-01', '2039-12-31'],
      ['2039-12', '2040-01', '2039-12-01', '2040-01-31'],
      ['2040-01', '2040-12', '2040-01-01', '2040-12-31'],
      ['2040-04', '2040-04-10', '2040-04-01', '2040-04-10'],
    ])('整月寫法 %s～%s 由程式算月底', (from, to, expectedFrom, expectedTo) => {
      expect(run({ kind: 'QUERY', from, to })).toEqual(
        query({ from: expectedFrom, to: expectedTo }),
      );
    });

    it.each([
      ['2040-02-10', '2040-02-01', '2040-02-29'],
      ['2100-02-10', '2100-02-01', '2100-02-28'],
      ['2039-12-31', '2039-12-01', '2039-12-31'],
    ])('今天是 %s 時的本月整月', (day, from, to) => {
      expect(run({ kind: 'QUERY' }, { today: day })).toEqual(query({ from, to }));
    });

    it('366 天可以查，367 天回上限', () => {
      expect(run({ kind: 'QUERY', from: '2040-01-01', to: '2040-12-31' })).toEqual(
        query({ from: '2040-01-01', to: '2040-12-31' }),
      );
      expect(run({ kind: 'QUERY', from: '2040-01-01', to: '2041-01-01' })).toEqual({
        kind: 'REJECTED',
        reason: 'RANGE_TOO_LONG',
      });
    });

    it('null 與省略相同', () => {
      expect(
        run({
          kind: 'QUERY',
          ledger: null,
          from: null,
          to: null,
          perspective: null,
          direction: null,
          code: null,
          term: null,
        }),
      ).toEqual(query());
    });

    it.each([
      ['不存在的帳本代號', { ledger: 'L99' }],
      ['帳本不是字串', { ledger: 1 }],
      ['不存在的分類代號', { categories: ['C99'] }],
      ['分類是 UUID', { categories: ['food'] }],
      ['分類屬於別本帳本', { categories: ['C3'] }],
      ['分類型別和方向不符', { direction: 'INCOME', categories: ['C1'] }],
      ['分類不是陣列', { categories: 'C1' }],
      ['不存在的日期', { from: '2040-02-30', to: '2040-03-01' }],
      ['非閏年的 2 月 29 日', { from: '2039-02-29', to: '2039-03-01' }],
      ['13 月', { from: '2040-13', to: '2040-13' }],
      ['只有起日', { from: '2040-03-01' }],
      ['只有迄日', { to: '2040-03-01' }],
      ['起日晚於迄日', { from: '2040-03-02', to: '2040-03-01' }],
      ['日期不是字串', { from: 20400301, to: '2040-03-01' }],
      ['口徑不在清單', { perspective: 'ALL' }],
      ['方向是轉帳', { direction: 'TRANSFER' }],
      ['多餘欄位', { amount: 100 }],
      ['帶了回覆文字', { term: '這個月花了 100 元' }],
    ])('%s → UNCLEAR', (_name, extra) => {
      expect(run({ kind: 'QUERY', ...extra })).toEqual(unclear);
    });

    it('沒有內容的記帳欄位不算多餘：hasOtherRequest false 與空的 drafts', () => {
      expect(run({ kind: 'QUERY', hasOtherRequest: false, drafts: [] })).toEqual(query());
      expect(run({ kind: 'QUERY', hasOtherRequest: true })).toEqual(unclear);
    });

    it('超過 50 個分類 → UNCLEAR', () => {
      const many = Array.from({ length: 51 }, (_, index) => ({
        id: `c${index}`,
        name: `分類${index}`,
        ledgerId: 'daily',
        type: 'EXPENSE',
      }));
      const catalog = buildAssistantCatalog(ledgers, many, accounts, 'daily', today);
      const content = { kind: 'QUERY', categories: many.map((_, index) => `C${index + 1}`) };
      expect(interpretAssistantTurn(content, catalog, defaults, today, '測試').response).toEqual(
        unclear,
      );
    });
  });

  describe('接續提問（決策 566）', () => {
    it('只換期間，其他沿用上一個查詢', () => {
      expect(run({ kind: 'FOLLOW_UP', from: '2040-02', to: '2040-02' }, { previous })).toEqual({
        kind: 'QUERY',
        ...previous,
        from: '2040-02-01',
        to: '2040-02-29',
      });
    });

    it('只換方向時，空陣列清掉原本的分類', () => {
      expect(run({ kind: 'FOLLOW_UP', direction: 'INCOME', categories: [] }, { previous })).toEqual(
        {
          kind: 'QUERY',
          ...previous,
          direction: 'INCOME',
          categoryIds: [],
          includeUncategorized: false,
        },
      );
    });

    it('合併後方向和沿用的分類不符 → UNCLEAR', () => {
      expect(run({ kind: 'FOLLOW_UP', direction: 'INCOME' }, { previous })).toEqual(unclear);
    });

    it('換帳本但沒說分類，原本有分類條件 → UNCLEAR', () => {
      expect(run({ kind: 'FOLLOW_UP', ledger: 'L2' }, { previous })).toEqual(unclear);
    });

    it('上一個查詢是別的帳本時沿用那本，只換期間（決策 568）', () => {
      const other: AssistantQuery = { ...previous, ledgerId: 'trip', categoryIds: ['transit'] };
      expect(
        run({ kind: 'FOLLOW_UP', from: '2040-02', to: '2040-02' }, { previous: other }),
      ).toEqual({ kind: 'QUERY', ...other, from: '2040-02-01', to: '2040-02-29' });
    });

    it('沒有上一個查詢 → UNCLEAR', () => {
      expect(run({ kind: 'FOLLOW_UP', from: '2040-02', to: '2040-02' })).toEqual(unclear);
    });

    it.each([
      ['分類已不存在', { ...previous, categoryIds: ['gone'] }],
      ['分類在別本帳本', { ...previous, categoryIds: ['transit'] }],
      ['帳本不在清單', { ...previous, ledgerId: 'someone-else', categoryIds: [] }],
    ])('%s 時整份條件丟掉', (_name, dropped) => {
      const followUp = { kind: 'FOLLOW_UP', from: '2040-02', to: '2040-02' };
      expect(run(followUp, { previous: dropped })).toEqual(unclear);
      expect(run({ kind: 'QUERY' }, { previous: dropped })).toEqual(query());
    });
  });

  describe('其他種類', () => {
    it.each(AI_HELP_CODES)('HELP %s', (code) => {
      expect(run({ kind: 'HELP', code })).toEqual({ kind: 'HELP', code });
    });
    it.each(AI_UNSUPPORTED_CODES)('UNSUPPORTED %s', (code) => {
      expect(run({ kind: 'UNSUPPORTED', code })).toEqual({ kind: 'UNSUPPORTED', code });
    });
    it.each(AI_ENTRY_ACTIONS)('ENTRY_ACTION %s', (action) => {
      expect(run({ kind: 'ENTRY_ACTION', code: action })).toEqual({
        kind: 'ENTRY_ACTION',
        action,
      });
    });
    it('OUT_OF_SCOPE 與 UNCLEAR', () => {
      expect(run({ kind: 'OUT_OF_SCOPE' })).toEqual({ kind: 'OUT_OF_SCOPE' });
      expect(run({ kind: 'UNCLEAR' })).toEqual(unclear);
    });

    it('NOT_FOUND 只回原句中連續的詞', () => {
      const sentence = '露營帳本這個月花多少';
      expect(run({ kind: 'NOT_FOUND', code: 'LEDGER', term: ' 露營帳本 ' }, { sentence })).toEqual({
        kind: 'NOT_FOUND',
        target: 'LEDGER',
        term: '露營帳本',
      });
      expect(run({ kind: 'NOT_FOUND', code: 'CATEGORY', term: '露營' }, { sentence })).toEqual({
        kind: 'NOT_FOUND',
        target: 'CATEGORY',
        term: '露營',
      });
    });

    it.each([
      ['旅行基金', '旅行基金花多少'],
      ['旅行 基金', '旅行 基金花多少'],
      ['家庭', '家庭花多少'],
      ['tripfund', 'tripfund 花多少'],
    ])('NOT_FOUND 的帳本詞「%s」其實存在 → UNCLEAR', (term, sentence) => {
      expect(run({ kind: 'NOT_FOUND', code: 'LEDGER', term }, { sentence })).toEqual(unclear);
      // 分類可能只是目前帳本沒有，所以照常回報。
      expect(run({ kind: 'NOT_FOUND', code: 'CATEGORY', term }, { sentence })).toEqual({
        kind: 'NOT_FOUND',
        target: 'CATEGORY',
        term,
      });
    });

    it.each([
      ['不在原句', 'LEDGER', '滑雪'],
      ['不連續', 'LEDGER', '露營花'],
      ['空白', 'LEDGER', '   '],
      ['超過 50 字', 'LEDGER', '長'.repeat(51)],
      ['不是字串', 'LEDGER', 5],
      ['target 不在清單', 'ACCOUNT', '露營'],
    ])('NOT_FOUND 的詞%s → UNCLEAR', (_name, code, term) => {
      const sentence = `露營帳本花多少 ${'長'.repeat(60)}`;
      expect(run({ kind: 'NOT_FOUND', code, term }, { sentence })).toEqual(unclear);
    });

    it.each([
      ['不是物件', 'QUERY'],
      ['null', null],
      ['陣列', [{ kind: 'OUT_OF_SCOPE' }]],
      ['空物件', {}],
      ['不認得的 kind', { kind: 'DELETE_ALL' }],
      ['模型不能自己回 REJECTED', { kind: 'REJECTED' }],
      ['HELP 代號不在清單', { kind: 'HELP', code: 'NAME_QUERY' }],
      ['UNSUPPORTED 代號不在清單', { kind: 'UNSUPPORTED', code: 'RECORD_ENTRY' }],
      ['ENTRY_ACTION 沒有代號', { kind: 'ENTRY_ACTION' }],
      ['HELP 多餘欄位', { kind: 'HELP', code: 'DEBTS', term: '照這樣做' }],
      ['OUT_OF_SCOPE 帶文字', { kind: 'OUT_OF_SCOPE', reply: '推薦你看這部' }],
    ])('%s → UNCLEAR', (_name, content) => {
      expect(run(content)).toEqual(unclear);
    });
  });

  describe('同名帳本（決策 568）', () => {
    const ambiguous = { kind: 'REJECTED', reason: 'LEDGER_AMBIGUOUS', ledgerName: '家庭' };

    it('目前帳本是同名其中 1 本時優先用它', () => {
      // 目前帳本編為 L1，另一本「家庭」因此是 L6。
      expect(run({ kind: 'QUERY', ledger: 'L6' }, { current: 'home-b' })).toEqual(
        query({ ledgerId: 'home-b' }),
      );
    });

    it('目前帳本不在同名之中就請使用者切換', () => {
      expect(run({ kind: 'QUERY', ledger: 'L5' })).toEqual(ambiguous);
      expect(run({ drafts: [{ type: 'EXPENSE', ledger: 'L6' }] })).toEqual(ambiguous);
    });

    it('模型沒選帳本但句子提到同名帳本時，不改用目前帳本', () => {
      expect(run({ kind: 'QUERY' }, { sentence: '家庭帳本花多少' })).toEqual(ambiguous);
      expect(run({ drafts: [{ type: 'EXPENSE' }] }, { sentence: '家庭 早餐 60' })).toEqual(
        ambiguous,
      );
    });
  });

  it('接續提問提到同名帳本而模型沒選時，不沿用上一本', () => {
    const followUp = { kind: 'FOLLOW_UP', from: '2040-02', to: '2040-02' };
    expect(run(followUp, { previous, sentence: '家庭的呢' })).toEqual({
      kind: 'REJECTED',
      reason: 'LEDGER_AMBIGUOUS',
      ledgerName: '家庭',
    });
  });

  describe('接續提問沒有任何條件、收支都看', () => {
    it.each([
      [{}],
      [{ from: null, to: null, direction: null }],
      [{ hasOtherRequest: false, drafts: [] }],
    ])('FOLLOW_UP 沒給任何條件（%p）→ UNCLEAR', (extra) => {
      expect(run({ kind: 'FOLLOW_UP', ...extra }, { previous })).toEqual(unclear);
    });

    it('direction "ALL" 清掉上一個查詢的方向，回應不帶 direction', () => {
      const rest: Partial<typeof previous> = { ...previous };
      delete rest.direction;
      expect(run({ kind: 'FOLLOW_UP', direction: 'ALL' }, { previous })).toEqual({
        kind: 'QUERY',
        ...rest,
      });
      expect(run({ kind: 'QUERY', direction: 'ALL' })).toEqual(query());
    });
  });

  describe('記帳混了其他要求', () => {
    const wire = { type: 'EXPENSE', amountYuan: '120', title: '午餐' };

    it.each([
      [{ from: '2040-03', to: '2040-03' }],
      [{ direction: 'EXPENSE' }],
      [{ categories: ['C1'] }],
      [{ perspective: 'MINE' }],
      [{ code: 'DEBTS' }],
      [{ term: '露營' }],
      [{ kind: 'QUERY' }],
      [{ kind: 'ENTRY_ACTION', code: 'CONFIRM' }],
    ])('保留草稿並標示還有其他要求（%p）', (extra) => {
      expect(run({ drafts: [wire], ...extra })).toMatchObject({
        kind: 'DRAFTS',
        drafts: [{ amount: 12000 }],
        hasOtherRequest: true,
      });
    });

    it('不認得的 kind 仍是 UNCLEAR', () => {
      expect(run({ kind: 'DELETE_ALL', drafts: [wire] })).toEqual(unclear);
    });

    it.each(['L99', 1])('最外層帳本代號不存在（%p）→ UNCLEAR，即使草稿自己有帳本', (ledger) => {
      expect(run({ ledger, drafts: [{ ...wire, ledger: 'L1' }] })).toEqual(unclear);
    });

    it('最外層是同名帳本時，只有沒寫帳本的草稿才受影響', () => {
      expect(run({ ledger: 'L5', drafts: [{ ...wire, ledger: 'L1' }] })).toMatchObject({
        kind: 'DRAFTS',
        drafts: [{ ledgerId: 'daily' }],
      });
      expect(run({ ledger: 'L5', drafts: [{ ...wire, ledger: 'L1' }, wire] })).toMatchObject({
        reason: 'LEDGER_AMBIGUOUS',
      });
    });
  });

  describe('句子裡的同名帳本被更長的名稱涵蓋', () => {
    const named = (id: string, name: string) => ({ id, name, writable: true, archived: false });
    const judge = (sentence: string) => {
      const catalog = buildAssistantCatalog(
        [named('daily', '日常'), named('a', '家庭'), named('b', '家庭'), named('t', '家庭旅行')],
        [],
        [],
        'daily',
        today,
      );
      return interpretAssistantTurn({ kind: 'QUERY' }, catalog, defaults, today, sentence).response;
    };

    it('只提到較長的名稱時不算同名', () => {
      expect(judge('家庭旅行花多少')).toMatchObject({ kind: 'QUERY', ledgerId: 'daily' });
    });

    it.each(['家庭花多少', '家庭旅行和家庭花多少', '家庭號牛奶花多少'])(
      '「%s」仍請使用者切換',
      (sentence) => {
        expect(judge(sentence)).toMatchObject({ reason: 'LEDGER_AMBIGUOUS' });
      },
    );
  });

  describe('草稿', () => {
    const draft = (overrides: Record<string, unknown> = {}) => ({
      ledgerId: 'daily',
      type: 'EXPENSE',
      amount: 6000,
      date: today,
      title: '早餐',
      categoryId: 'food',
      newCategoryName: null,
      accountId: 'cash',
      accountCandidateIds: [],
      toAccountId: null,
      toAccountCandidateIds: [],
      ...overrides,
    });
    const wire = { type: 'EXPENSE', amountYuan: '60', title: '早餐', category: 'C1' };
    const drafts = (rows: unknown[], extra: Record<string, unknown> = {}) => ({
      kind: 'DRAFTS',
      drafts: rows,
      hasOtherRequest: false,
      skippedReadOnlyCount: 0,
      ...extra,
    });

    it('省略的欄位和寫 null 一樣：今天、預設帳戶', () => {
      expect(run({ drafts: [wire] })).toEqual(drafts([draft()]));
      expect(run({ drafts: [{ ...wire, ledger: null, date: null, account: null }] })).toEqual(
        drafts([draft()]),
      );
    });

    it('省略分類時仍可提議新分類', () => {
      expect(
        run({ drafts: [{ type: 'EXPENSE', amountYuan: '60', newCategory: '日用品' }] }),
      ).toEqual(drafts([draft({ title: null, categoryId: null, newCategoryName: '日用品' })]));
    });

    it('單一欄位不合格只清空該欄，其他筆照留', () => {
      expect(run({ drafts: [{ ...wire, amountYuan: '-60', date: '2040-02-30' }, wire] })).toEqual(
        drafts([draft({ amount: null, date: null }), draft()]),
      );
    });

    it('混了別的要求時只標示，不處理那個要求', () => {
      expect(run({ drafts: [wire], hasOtherRequest: true })).toEqual(
        drafts([draft()], { hasOtherRequest: true }),
      );
      expect(run({ drafts: [wire], hasOtherRequest: 'yes' })).toEqual(drafts([draft()]));
    });

    it.each(['L99', 1, ['L1']])('帳本代號不存在（%p）時整句 UNCLEAR', (ledger) => {
      expect(run({ drafts: [wire, { ...wire, ledger }] })).toEqual(unclear);
    });

    it('可寫與不可寫混合時只列可寫的，並回報筆數', () => {
      expect(run({ drafts: [{ ...wire, ledger: 'L3' }, wire, { ...wire, ledger: 'L4' }] })).toEqual(
        drafts([draft()], { skippedReadOnlyCount: 2 }),
      );
    });

    it.each([
      ['L3', 'LEDGER_READ_ONLY', '公司'],
      ['L4', 'LEDGER_ARCHIVED', '去年墾丁'],
    ])('全部在不能寫入的帳本 %s 時回 %s', (ledger, reason, ledgerName) => {
      expect(run({ drafts: [{ ...wire, ledger }] })).toEqual({
        kind: 'REJECTED',
        reason,
        ledgerName,
      });
    });

    it('檢視者在自己只能檢視的帳本打記帳句子，沒有草稿', () => {
      expect(run({ drafts: [wire] }, { current: 'company' })).toEqual({
        kind: 'REJECTED',
        reason: 'LEDGER_READ_ONLY',
        ledgerName: '公司',
      });
    });

    it.each([
      { drafts: [] },
      { drafts: [], hasOtherRequest: true },
      { drafts: [{ type: 'DEBT' }] },
      { drafts: 'early' },
      { kind: 'DRAFTS', drafts: [{ type: 'EXPENSE' }] },
    ])('沒有可列的草稿或格式矛盾（%#）→ UNCLEAR', (content) => {
      expect(run(content)).toEqual(unclear);
    });

    it('帳本寫在最外層時套用到沒寫帳本的草稿，照樣檢查代號與權限', () => {
      expect(run({ ledger: 'L2', drafts: [wire] })).toMatchObject({
        kind: 'DRAFTS',
        drafts: [{ ledgerId: 'trip' }],
      });
      expect(run({ ledger: 'L99', drafts: [wire] })).toEqual(unclear);
      expect(run({ ledger: 'L3', drafts: [wire] })).toMatchObject({
        reason: 'LEDGER_READ_ONLY',
      });
    });

    it('超過 10 筆只取前 10 筆', () => {
      const result = run({ drafts: Array.from({ length: 12 }, () => wire) });
      expect(result.kind === 'DRAFTS' && result.drafts).toHaveLength(10);
    });
  });
});

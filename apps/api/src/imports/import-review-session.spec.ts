/** 用可重開的替身驗證 T09 審核、選取與版本界線。 */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AppException } from '../common/exceptions/app.exception';
import type { Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ImportMatchingCatalog } from './import-matching.service';
import { DecisionDto, ReceiptDetailsActionDto, SetTypeActionDto } from './import-intake.dto';
import { desktopCommand } from './import-desktop-test.dto';
import { connectGroup, hasPostedReceiptSource as findPostedReceipt } from './import-posting-data';
import { postingGroups } from './import-posting-plan';
import { ImportPostingService } from './import-posting.service';
import { reviewPages, type ImportReviewSnapshot } from './import-review-integration';
import { reasonText } from './import-review-reasons';
import { ImportReviewSession } from './import-review-session';
import { sourceUnit } from './import-review-session-digest';
import { ImportReviewViewService, matchingView } from './import-review-view.service';
import type {
  ReviewDecision,
  ReviewSessionState,
  ReviewSessionStore,
} from './import-review-session.types';
import type { BatchScope, DraftInput, ImportPage, SourceRow } from './import-staging.types';
import type { ImportStagingService } from './import-staging.service';
import { scanUndo } from './import-undo-evidence';

const scope = { ledgerId: 'ledger', uploaderId: 'owner', batchId: 'batch' };
const expiresAt = 9_000;
const all = { filter: 'ALL' } as const;
const ready = { filter: 'READY' } as const;
const pointer = (ordinal: number, documentId = 'card') => ({ documentId, ordinal });

function row(ordinal: number, overrides: Partial<SourceRow> = {}): SourceRow {
  return {
    ordinal,
    reference: `line-${ordinal}`,
    positions: [{ page: 1, row: ordinal }],
    disposition: 'keep',
    currency: 'TWD',
    amountMinor: '-100',
    ...overrides,
  };
}

function draft(source: SourceRow, overrides: Partial<DraftInput> = {}): DraftInput {
  return {
    draftId: `draft-${source.ordinal}`,
    date: '2025-12-01',
    currency: source.currency,
    amountMinor: source.amountMinor,
    rowOrdinals: [source.ordinal],
    issueCodes: [],
    candidateGroups: [
      {
        role: 'ACCOUNT',
        candidates: [
          { target: { kind: 'ACCOUNT', id: 'cash', ownerId: 'owner' }, reason: 'verified' },
        ],
        selection: { candidateIndex: 0, reason: 'verified' },
      },
      {
        role: 'CATEGORY',
        candidates: [
          { target: { kind: 'CATEGORY', id: 'expense', ledgerId: 'ledger' }, reason: 'verified' },
        ],
        selection: { candidateIndex: 0, reason: 'verified' },
      },
    ],
    ...overrides,
  };
}

function statement(count: number): ImportPage {
  const rows = Array.from({ length: count }, (_, index) => row(index + 1));
  return {
    page: 1,
    rows: [...rows, row(count + 1, { disposition: 'subtotal', amountMinor: String(-100 * count) })],
    drafts: rows.map((source) => draft(source)),
  };
}

// 分頁與修改都通過同一個替身，重開服務後仍讀同一份決定。
describe('T09 審核續辦', () => {
  let snapshot: ImportReviewSnapshot;
  let catalog: ImportMatchingCatalog;
  let state: ReviewSessionState;
  let canEdit: boolean;
  let now: number;
  let ledgerCurrency: string;
  let references: NonNullable<ConstructorParameters<typeof ImportReviewSession>[0]['references']>;
  let hasPostedReceiptSource: jest.Mock<Promise<boolean>>;
  let claims: Awaited<
    ReturnType<
      NonNullable<ConstructorParameters<typeof ImportReviewSession>[0]['readSourceClaims']>
    >
  >;
  let store: ReviewSessionStore;

  function changeSource(
    pages: ImportPage[],
    version = 1,
    hints?: ImportReviewSnapshot['hints'],
  ): void {
    snapshot = reviewPages(
      scope,
      version,
      [{ documentId: 'card', pages, pageCount: pages.length, expiresAt }],
      hints ?? [{ documentId: 'card', direction: 'EXPENSE' }],
    );
    state = { ...state, sourceVersion: version };
  }

  function open(
    serializeWithPosting?: ConstructorParameters<
      typeof ImportReviewSession
    >[0]['serializeWithPosting'],
  ): ImportReviewSession {
    return new ImportReviewSession({
      canEdit: () => canEdit,
      readSnapshot: () => snapshot,
      readCatalog: () => catalog,
      clock: () => now,
      readLedgerCurrency: () => ledgerCurrency,
      references,
      hasPostedReceiptSource,
      readSourceClaims: () => Promise.resolve(claims),
      serializeWithPosting,
      store,
    });
  }

  async function control(session: ImportReviewSession, subtotal: number): Promise<void> {
    const { version } = await session.preview(scope, all);
    await session.setDecision(scope, {
      ...all,
      version,
      decision: {
        kind: 'CONTROL',
        documentId: 'card',
        origin: 'SOURCE',
        control: { kind: 'NET', currency: 'TWD', subtotalOrdinals: [subtotal] },
      },
    });
  }

  async function decide(
    session: ImportReviewSession,
    decision: ReviewDecision,
    remove = false,
  ): Promise<void> {
    const { version } = await session.preview(scope, all);
    await session.setDecision(scope, { ...all, version, decision, remove });
  }

  beforeEach(() => {
    now = 1_000;
    canEdit = true;
    ledgerCurrency = 'TWD';
    catalog = {
      accounts: [
        {
          id: 'cash',
          ownerId: 'owner',
          name: '現金',
          type: 'CASH',
          institutionId: null,
          isTemporary: false,
        },
        {
          id: 'bank',
          ownerId: 'owner',
          name: '銀行',
          type: 'BANK',
          institutionId: 'taishin',
          isTemporary: false,
        },
      ],
      categories: [{ id: 'expense', ledgerId: 'ledger', name: '支出', type: 'EXPENSE' }],
    };
    state = {
      scope,
      generation: 'test-generation',
      sourceVersion: 1,
      decisionVersion: 0,
      decisions: [],
      matching: [],
      selections: [],
    };
    references = () => [];
    claims = [];
    hasPostedReceiptSource = jest.fn<Promise<boolean>, [BatchScope, string]>(() =>
      Promise.resolve(false),
    );
    store = {
      read: () => Promise.resolve(structuredClone(state)),
      compareAndSwap: (_scope, expected, changes) => {
        if (
          !canEdit ||
          expected.generation !== state.generation ||
          expected.decisionVersion !== state.decisionVersion ||
          expected.sourceVersion !== state.sourceVersion ||
          now >= (expected.validUntil ?? Infinity)
        )
          return Promise.resolve(false);
        state = structuredClone({
          ...state,
          ...changes,
          decisionVersion: state.decisionVersion + 1,
        });
        return Promise.resolve(true);
      },
    };
    changeSource([statement(1)]);
  });

  const screenScope = { filter: 'all', documentId: '', page: 1 } as const;
  const directions = { EXPENSE: 'OUT', INCOME: 'IN', REFUND: 'IN', FEE: 'OUT' } as const;
  const kinds = Object.keys(directions) as (keyof typeof directions)[];

  function reviewView(session: ImportReviewSession) {
    const staging = { collection: () => Promise.resolve({ version: 1, total: 0, items: [] }) };
    return new ImportReviewViewService(
      staging as unknown as ImportStagingService,
      session,
      () => false,
    );
  }

  it('核心原因有中文，待配對只顯示缺少的欄位', async () => {
    const source = row(1);
    changeSource([{ page: 1, rows: [source], drafts: [draft(source, { candidateGroups: [] })] }]);
    const view = await reviewView(open()).view(scope, screenScope);
    expect(view.rows[0]?.reasons).toEqual(expect.arrayContaining(['請配對帳戶', '請配對分類']));
    expect(view.rows[0]?.reasons).not.toContain('帳戶或分類待配對');
    expect(Object.values(reasonText).every((label) => /\p{Script=Han}/u.test(label))).toBe(true);
  });

  it('無品項的收據限用總額，分次補填日期與店名後可入帳', async () => {
    const paid = row(1, { disposition: 'receipt-paid', amountMinor: '50000' });
    changeSource([
      {
        page: 1,
        rows: [paid],
        drafts: [draft(paid, { amountMinor: '-50000', date: undefined })],
      },
    ]);
    const session = open();
    await decide(session, {
      kind: 'CORRECTION',
      documentId: 'card',
      draftId: 'draft-1',
      values: { amountMinor: '-50000' },
    });
    await decide(session, {
      kind: 'DETAIL',
      documentId: 'card',
      draftId: 'draft-1',
      detail: { original: { amountMinor: '-50000', currency: 'TWD' } },
    });
    const view = reviewView(session);
    let screen = await view.view(scope, screenScope);
    const receipt = screen.rows[0]!;
    expect(receipt.reasons).toContain('請補上日期');
    expect(receipt.reasons).toContain('請核對收據與記法');
    expect(receipt.reasons).not.toContain('缺少可核對的帳單總額，請逐筆複核');
    const action = {
      kind: 'receipt' as const,
      id: receipt.draftId!,
      paid: receipt.receipt!.paid!.id,
      items: [],
      adjustments: [],
    };
    for (const mode of ['ITEMS', 'CATEGORY'] as const)
      await expect(
        view.apply(scope, screenScope, screen.version, {
          ...action,
          mode,
        }),
      ).rejects.toMatchObject({ status: 400 });
    screen = await view.apply(scope, screenScope, screen.version, {
      ...action,
      mode: 'TOTAL',
    });
    expect(screen.rows[0]?.receipt?.plannedEntries).toBe(0);
    for (const fields of [{ date: '2026-12-18' }, { merchant: '虛構商店' }]) {
      const detailAction = {
        kind: 'receiptDetails',
        id: action.id,
        ...fields,
      } as const;
      screen = await view.apply(scope, screenScope, screen.version, detailAction);
    }
    const reopened = open();
    const resumed = await reviewView(reopened).view(scope, screenScope);
    expect(resumed.rows[0]).toMatchObject({
      title: '虛構商店',
      date: '2026-12-18',
      receipt: { plannedEntries: 1, mode: 'TOTAL' },
    });
    expect((await reopened.preview(scope, all)).rows[0]?.drafts[0]).toMatchObject({
      original: { amountMinor: '-50000', currency: 'TWD' },
      correction: { date: '2026-12-18', amountMinor: '-50000' },
    });
  });

  it('兩個入口只接受收據識別碼、日期與店名', () => {
    const id = '11111111-1111-4111-a111-111111111111';
    const action = { kind: 'receiptDetails', id };
    const version = 'a'.repeat(64);
    for (const [fields, valid] of [
      [{ date: '2026-12-18' }, true],
      [{ merchant: '虛構商店' }, true],
      [{ merchant: '' }, true],
      [{ date: '2026-12-18', merchant: '虛構商店' }, true],
      [{}, false],
      [{ date: '2026-02-30' }, false],
      [{ date: '0000-01-01' }, false],
      [{ date: '0001-01-01' }, true],
      [{ date: '2026-12-18T00:00:00Z' }, false],
      [{ merchant: null }, false],
      [{ merchant: '虛構商店', amount: '499' }, false],
      [{ merchant: '虛構商店', flow: 'IN' }, false],
      [{ merchant: '虛構商店', accountId: id }, false],
      [{ merchant: '虛構商店', categoryId: id }, false],
    ] as const) {
      const payload = { ...action, ...fields };
      const dto = plainToInstance(DecisionDto, { scope: screenScope, version, action: payload });
      expect(dto.action).toBeInstanceOf(ReceiptDetailsActionDto);
      expect(validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).length === 0).toBe(
        valid,
      );
      expect(
        desktopCommand.safeParse({
          scope: screenScope,
          viewer: id,
          operation: { kind: 'apply', version, action: payload },
        }).success,
      ).toBe(valid);
    }
  });

  it('收據的總額用支出分類識別碼，舊名稱仍可配對唯一分類', async () => {
    const paid = row(1, { disposition: 'receipt-paid', amountMinor: '50000' });
    changeSource([
      {
        page: 1,
        rows: [paid],
        drafts: [draft(paid, { amountMinor: '-50000', date: undefined, candidateGroups: [] })],
      },
    ]);
    catalog.categories = [
      { id: 'expense', ledgerId: 'ledger', name: '其他', type: 'EXPENSE' },
      { id: 'income', ledgerId: 'ledger', name: '其他', type: 'INCOME' },
      { id: 'food', ledgerId: 'ledger', name: '食品', type: 'EXPENSE' },
    ];
    const session = open();
    const view = reviewView(session);
    let before = await view.view(scope, screenScope);
    const anchor = before.rows[0]!;
    for (const action of [
      { kind: 'setType', id: anchor.id, type: 'INCOME', flow: 'IN' },
      {
        kind: 'edit',
        id: anchor.id,
        fields: {
          title: '',
          date: '2026-12-18',
          amount: '500',
          direction: '收入',
          account: '現金',
          category: '其他',
          keepDuplicate: false,
        },
      },
    ] as const)
      await expect(view.apply(scope, screenScope, before.version, action)).rejects.toMatchObject({
        status: 400,
      });
    before = await view.apply(scope, screenScope, before.version, {
      kind: 'receipt',
      id: anchor.draftId!,
      paid: anchor.id,
      mode: 'TOTAL',
      items: [],
      adjustments: [],
    });
    const match = matchingView(await session.preview(scope, all));
    const action = {
      kind: 'match',
      revision: match.revision,
      ids: match.suggestedIds,
      account: '現金',
    } as const;
    await expect(
      view.apply(scope, screenScope, before.version, { ...action, categoryId: 'income' }),
    ).rejects.toMatchObject({ status: 400 });
    const matched = await view.apply(scope, screenScope, before.version, {
      ...action,
      categoryId: 'expense',
    });
    expect(matched.rows[0]).toMatchObject({ category: '其他', flow: 'OUT' });
    const latestMatch = matchingView(await session.preview(scope, all));
    const named = await view.apply(scope, screenScope, matched.version, {
      ...action,
      revision: latestMatch.revision,
      ids: latestMatch.suggestedIds,
      category: '食品',
    });
    expect(named.rows[0]?.category).toBe('食品');
  });

  it.each(['略過', '轉帳', '已入帳', '已撤銷', '收據'] as const)(
    '隱藏的%s列不可繼續編輯',
    async (status) => {
      if (status === '收據') receiptSource();
      const session = open();
      await decide(session, {
        kind: 'DETAIL',
        documentId: 'card',
        draftId: 'draft-1',
        detail: { kind: status === '轉帳' ? 'TRANSFER' : 'EXPENSE' },
      });
      if (status === '略過')
        await decide(session, {
          kind: 'SKIP',
          documentId: 'card',
          draftId: 'draft-1',
          skipped: true,
        });
      if (status === '已入帳' || status === '已撤銷')
        claims = [
          {
            sourceUnitId: sourceUnit(pointer(1)),
            confirmationId: 'formal',
            undone: status === '已撤銷',
          },
        ];

      const view = reviewView(session);
      const query = { ...screenScope, filter: status === '已入帳' ? 'skipped' : 'booked' } as const;
      const filtered = await view.view(scope, query);
      expect(filtered.rows.some(({ id }) => id === 'card:1')).toBe(false);
      const before = structuredClone(state);
      await expect(
        view.apply(scope, query, filtered.version, {
          kind: 'edit',
          id: 'card:1',
          fields: {
            title: '不得儲存',
            date: '2025-12-01',
            amount: '1.50',
            direction: status === '轉帳' ? '轉帳' : '支出',
            account: '現金',
            category: '支出',
            keepDuplicate: false,
          },
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(state).toEqual(before);
      expect(
        (await view.current(scope, query, filtered.version, 'card:1')).editRow,
      ).toBeUndefined();
      expect(
        (await view.view(scope, screenScope)).rows.find(({ id }) => id === 'card:1')?.canSetType,
      ).toBe(false);
    },
  );

  it.each([{ account: '銀行' }, { category: '其他分類' }])(
    '隱藏列拒絕修改配對文字 %j',
    async (changes) => {
      const session = open();
      await decide(session, {
        kind: 'DETAIL',
        documentId: 'card',
        draftId: 'draft-1',
        detail: { kind: 'EXPENSE' },
      });
      const view = reviewView(session);
      const original = (await view.view(scope, screenScope)).rows[0]!;
      const query = { ...screenScope, filter: 'booked' } as const;
      const filtered = await view.view(scope, query);
      const before = structuredClone(state);
      const action = {
        kind: 'edit',
        id: original.id,
        fields: {
          ...original,
          amount: '1.50',
          direction: '支出',
        },
      } as const;
      await expect(
        view.apply(scope, query, filtered.version, {
          ...action,
          fields: { ...action.fields, ...changes },
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(state).toEqual(before);
      await expect(view.apply(scope, query, filtered.version, action)).resolves.toMatchObject({
        scope: query,
      });
    },
  );

  it('正式與隔離入口接受相同的種類請求欄位', () => {
    const uuid = '11111111-1111-4111-a111-111111111111';
    const action = {
      kind: 'setType',
      id: `${uuid}:1`,
      type: 'REFUND',
      flow: 'IN',
      categoryId: uuid,
    };
    const command = {
      scope: screenScope,
      viewer: uuid,
      operation: { kind: 'apply', version: 'a'.repeat(64), action },
    };
    const parse = (action: object) =>
      plainToInstance(DecisionDto, {
        scope: screenScope,
        version: command.operation.version,
        action,
      });
    const rules = { whitelist: true, forbidNonWhitelisted: true };
    const decision = parse(action);
    expect(decision.action).toBeInstanceOf(SetTypeActionDto);
    expect(validateSync(decision, rules)).toEqual([]);
    expect(desktopCommand.safeParse(command).success).toBe(true);
    for (const changes of [
      { type: 'TRANSFER' },
      { flow: 'CREDIT' },
      { categoryId: null },
      { transferAccountId: uuid },
    ]) {
      const invalid = { ...action, ...changes };
      expect(validateSync(parse(invalid), rules)).not.toEqual([]);
      expect(
        desktopCommand.safeParse({
          ...command,
          operation: { ...command.operation, action: invalid },
        }).success,
      ).toBe(false);
    }
  });

  it.each(
    kinds.flatMap((from) => kinds.filter((to) => to !== from).map((to) => [from, to] as const)),
  )('IMP-21 從 %s 改成 %s 時同時更新決定及清除舊配對', async (from, to) => {
    catalog = {
      ...catalog,
      categories: [
        ...catalog.categories,
        { id: 'income', ledgerId: 'ledger', name: '收入', type: 'INCOME' },
      ],
    };
    changeSource([statement(2)]);
    const session = open();
    const view = reviewView(session);
    const first = await view.view(scope, screenScope);
    const id = first.rows[0]!.id;
    const initialCategory = directions[from] === 'OUT' ? 'expense' : 'income';
    const classified = await view.apply(scope, screenScope, first.version, {
      kind: 'setType',
      id,
      type: from,
      flow: directions[from],
      categoryId: initialCategory,
    });
    expect(classified.rows[0]).toMatchObject({
      type: from,
      flow: directions[from],
      canSetType: true,
    });
    // 舊配對可指向有效種類已不是轉帳的列。另一端的決定要一併失效。
    await decide(session, {
      kind: 'TRANSFER',
      documentId: 'card',
      draftId: directions[from] === 'OUT' ? 'draft-1' : 'draft-2',
      toDraftId: directions[from] === 'OUT' ? 'draft-2' : 'draft-1',
      existingId: 'prior',
    });
    await decide(session, { kind: 'SINGLE_TRANSFER', documentId: 'card', draftId: 'draft-1' });
    for (const draftId of ['draft-1', 'draft-2']) {
      await decide(session, { kind: 'REVIEWED', documentId: 'card', draftId });
      await decide(session, { kind: 'DUPLICATE', documentId: 'card', draftId, keep: true });
    }
    for (const draftId of ['draft-1', 'draft-2']) {
      expect(state.decisions.map(({ decision }) => decision)).toEqual(
        expect.arrayContaining([
          { kind: 'REVIEWED', documentId: 'card', draftId },
          { kind: 'DUPLICATE', documentId: 'card', draftId, keep: true },
        ]),
      );
    }
    // 模擬補件前曾儲存、目前已沒有對方帳戶角色的配對。
    state.matching = [
      ...state.matching,
      {
        documentId: 'card',
        draftId: 'draft-1',
        role: 'TRANSFER_ACCOUNT',
        expiresAt,
        basisDigest: 'old-basis',
        value: { kind: 'DEFER', groupId: 'old-group' },
      },
    ];
    const resumed = await view.view(scope, screenScope);
    expect(resumed.rows).toHaveLength(classified.rows.length);
    expect((await open().preview(scope, all)).matchingConflicts).toEqual([]);
    const after = await view.apply(scope, screenScope, resumed.version, {
      kind: 'setType',
      id,
      type: to,
      flow: directions[to],
    });
    expect(after.rows[0]).toMatchObject({
      type: to,
      flow: directions[to],
      amount: '1.00',
      category:
        directions[from] === directions[to]
          ? initialCategory === 'expense'
            ? '支出'
            : '收入'
          : '',
    });
    expect(state.decisions.map(({ decision }) => decision)).toEqual(
      expect.arrayContaining([
        { kind: 'DETAIL', documentId: 'card', draftId: 'draft-1', detail: { kind: to } },
      ]),
    );
    expect(
      state.decisions.filter(({ decision }) =>
        ['TRANSFER', 'SINGLE_TRANSFER', 'REVIEWED', 'DUPLICATE'].includes(decision.kind),
      ),
    ).toEqual([]);
    expect(state.matching.some(({ role }) => role === 'TRANSFER_ACCOUNT')).toBe(false);
    expect(
      state.matching.find(({ draftId, role }) => draftId === 'draft-1' && role === 'CATEGORY')
        ?.value.kind,
    ).toBe(directions[from] === directions[to] ? 'EXISTING' : 'DEFER');
    expect((await open().preview(scope, all)).matchingConflicts).toEqual([]);
  });

  it('IMP-21 保留同方向分類提案，換方向後撤掉提案和可入帳列的選取', async () => {
    changeSource([statement(2)], 1, [
      { documentId: 'card', direction: 'EXPENSE', categoryName: '旅費' },
    ]);
    const session = open();
    const view = reviewView(session);
    const start = await session.preview(scope, all);
    const category = start.matching.groups.find(({ role }) => role === 'CATEGORY')!;
    await session.applyMatching(scope, {
      ...all,
      version: start.version,
      selections: [{ groupId: category.id, draftIds: ['draft-1'], choice: { kind: 'PROPOSAL' } }],
    });
    await control(session, 3);
    const originalProposal = state.matching.find(
      ({ draftId, role }) => draftId === 'draft-1' && role === 'CATEGORY',
    );
    expect(originalProposal?.value.kind).toBe('PROPOSAL');
    const initial = await view.view(scope, screenScope);
    const selected = await view.apply(scope, screenScope, initial.version, { kind: 'selectScope' });
    expect(selected.selection.expected).toBe(2);
    expect(state.selections.map(({ draftId }) => draftId).sort()).toEqual(['draft-1', 'draft-2']);
    const id = selected.rows[0]!.id;
    const fee = await view.apply(scope, screenScope, selected.version, {
      kind: 'setType',
      id,
      type: 'FEE',
      flow: 'OUT',
    });
    expect(state.matching).toContainEqual(originalProposal);
    expect(state.selections).toEqual([]);
    expect(fee.selection.expected).toBe(0);
    const reselected = await view.apply(scope, screenScope, fee.version, { kind: 'selectScope' });
    expect(reselected.selection.expected).toBe(2);
    const income = await view.apply(scope, screenScope, reselected.version, {
      kind: 'setType',
      id,
      type: 'INCOME',
      flow: 'IN',
    });
    expect(state.matching).not.toContainEqual(originalProposal);
    expect(
      state.matching.find(({ draftId, role }) => draftId === 'draft-1' && role === 'CATEGORY')
        ?.value.kind,
    ).toBe('DEFER');
    expect(state.selections).toEqual([]);
    expect(income.selection.expected).toBe(0);
  });

  it.each(['EXPENSE', 'FEE'] as const)('負數退款拒絕流入，仍可改成 %s', async (type) => {
    const source = row(1);
    changeSource([
      {
        page: 1,
        rows: [source],
        drafts: [draft(source, { issueCodes: ['RECOGNIZED_REFUND_REVIEW'] })],
      },
    ]);
    const view = reviewView(open());
    const before = await view.view(scope, screenScope);
    const item = before.rows[0]!;
    for (const kind of ['INCOME', 'REFUND'] as const) {
      await expect(
        view.apply(scope, screenScope, before.version, {
          kind: 'setType',
          id: item.id,
          type: kind,
          flow: 'IN',
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    const edited = await view.apply(scope, screenScope, before.version, {
      kind: 'edit',
      id: item.id,
      fields: {
        ...item,
        direction: '收入',
        keepDuplicate: false,
      },
    });
    expect(edited.rows[0]?.reasons).toContain('退款金額不可為負數');
    for (const kind of ['INCOME', 'REFUND'] as const) {
      await expect(
        view.apply(scope, screenScope, edited.version, {
          kind: 'setType',
          id: item.id,
          type: kind,
          flow: 'IN',
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    const out = await view.apply(scope, screenScope, edited.version, {
      kind: 'setType',
      id: item.id,
      type,
      flow: 'OUT',
    });
    expect(out.rows[0]).toMatchObject({ type, flow: 'OUT', money: { minor: '-100' } });
    expect(out.rows[0]?.reasons).not.toContain('退款金額不可為負數');
  });

  it('IMP-21 雙向切換外幣草稿時同時保存交易及結算的符號', async () => {
    const source = row(1, { currency: 'USD', amountMinor: '-1000' });
    changeSource([{ page: 1, rows: [source], drafts: [draft(source)] }]);
    const session = open();
    const view = reviewView(session);
    const before = await view.view(scope, screenScope);
    const item = before.rows[0]!;
    let screen = await view.apply(scope, screenScope, before.version, {
      kind: 'edit',
      id: item.id,
      fields: { ...item, direction: '支出', settlement: '320', keepDuplicate: false },
    });
    for (const [type, flow, sign] of [
      ['INCOME', 'IN', ''],
      ['EXPENSE', 'OUT', '-'],
    ] as const) {
      const version = state.decisionVersion;
      screen = await view.apply(scope, screenScope, screen.version, {
        kind: 'setType',
        id: item.id,
        type,
        flow,
      });
      expect(state.decisionVersion).toBe(version + 1);
      const decisions = state.decisions.map(({ decision }) => decision);
      expect(decisions.find(({ kind }) => kind === 'CORRECTION')).toMatchObject({
        values: { amountMinor: `${sign}1000` },
      });
      expect(decisions.find(({ kind }) => kind === 'DETAIL')).toMatchObject({
        detail: {
          settlement: { currency: 'TWD', amountMinor: `${sign}32000`, minorUnitDigits: 2 },
        },
      });
      expect((await session.preview(scope, all)).rows[0]?.issues).not.toContain(
        'LEDGER_SETTLEMENT_REQUIRED',
      );
    }
  });

  it('名稱更正不確認辨識種類，且 edit 和 setType 都拒絕矛盾方向', async () => {
    const credit = row(1, { amountMinor: '300' });
    changeSource(
      [
        {
          page: 1,
          rows: [credit],
          drafts: [draft(credit, { issueCodes: ['RECOGNIZED_REFUND_REVIEW'] })],
        },
      ],
      1,
      [],
    );
    const session = open();
    const view = reviewView(session);
    const before = await view.view(scope, screenScope);
    const item = before.rows[0]!;
    expect(item).toMatchObject({ type: 'REFUND', flow: 'IN', canSetType: true });
    const edit = {
      title: '新名稱',
      date: item.date,
      amount: item.amount,
      account: item.account,
      category: item.category,
      keepDuplicate: false,
    };
    const edited = await view.apply(scope, screenScope, before.version, {
      kind: 'edit',
      id: item.id,
      fields: { ...edit, direction: '收入' },
    });
    expect(state.decisions.map(({ decision }) => decision)).toEqual([
      { kind: 'DETAIL', documentId: 'card', draftId: 'draft-1', detail: { merchant: '新名稱' } },
    ]);
    expect(edited.rows[0]?.reasons).toContain('退款待核對，請確認種類');
    await expect(
      view.apply(scope, screenScope, edited.version, {
        kind: 'setType',
        id: item.id,
        type: 'REFUND',
        flow: 'OUT',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      view.apply(scope, screenScope, edited.version, {
        kind: 'edit',
        id: item.id,
        fields: { ...edit, direction: '支出' },
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await view.view(scope, screenScope)).version).toBe(edited.version);
  });

  it.each(['繳款', '轉帳辨識', '已定轉帳', '有對方帳戶', '表格方向矛盾'] as const)(
    'IMP-21 %s 不能改成收入',
    async (scenario) => {
      const input = statement(1);
      const sourceDraft = input.drafts![0]!;
      if (scenario === '繳款') sourceDraft.issueCodes.push('RECOGNIZED_PAYMENT_MATCH');
      if (scenario === '轉帳辨識') sourceDraft.issueCodes.push('RECOGNIZED_TRANSFER_MATCH');
      if (scenario === '表格方向矛盾') sourceDraft.issueCodes.push('TABLE_DIRECTION_CONFLICT');
      if (scenario === '有對方帳戶')
        sourceDraft.candidateGroups!.push({
          role: 'TRANSFER_ACCOUNT',
          candidates: [
            { target: { kind: 'ACCOUNT', id: 'bank', ownerId: 'owner' }, reason: 'verified' },
          ],
          selection: { candidateIndex: 0, reason: 'verified' },
        });
      changeSource([input]);
      const session = open();
      if (scenario === '已定轉帳')
        await decide(session, {
          kind: 'DETAIL',
          documentId: 'card',
          draftId: 'draft-1',
          detail: { kind: 'TRANSFER' },
        });
      const view = reviewView(session);
      const before = await view.view(scope, screenScope);
      const item = before.rows[0]!;
      expect(item).toMatchObject({ type: 'TRANSFER', canSetType: false });
      await expect(
        view.apply(scope, screenScope, before.version, {
          kind: 'setType',
          id: item.id,
          type: 'INCOME',
          flow: 'IN',
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect((await view.view(scope, screenScope)).version).toBe(before.version);
    },
  );

  it('金額空白可先確認種類，補金額後驗證流向及分類', async () => {
    const source = row(1);
    changeSource([
      { page: 1, rows: [source], drafts: [draft(source, { amountMinor: undefined })] },
    ]);
    catalog = {
      ...catalog,
      categories: [
        ...catalog.categories,
        { id: 'income', ledgerId: 'ledger', name: '收入', type: 'INCOME' },
      ],
    };
    const view = reviewView(open());
    const before = await view.view(scope, screenScope);
    const item = before.rows[0]!;
    expect(item).toMatchObject({ type: null, flow: null, amount: '' });
    const action = { kind: 'setType', id: item.id, type: 'INCOME', flow: 'IN' } as const;
    await expect(
      view.apply(scope, screenScope, before.version, { ...action, categoryId: 'expense' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      view.apply(scope, screenScope, before.version, { ...action, categoryId: 'other-ledger' }),
    ).rejects.toMatchObject({ status: 400 });
    const typed = await view.apply(scope, screenScope, before.version, {
      ...action,
      categoryId: 'income',
    });
    expect(typed.rows[0]).toMatchObject({
      type: 'INCOME',
      flow: 'IN',
      amount: '',
      category: '收入',
    });
    expect(state.decisions.map(({ decision }) => decision.kind)).toEqual(['DETAIL']);
    const fields = {
      title: item.title,
      date: item.date,
      amount: '300',
      account: item.account,
      category: '收入',
      keepDuplicate: false,
    };
    await expect(
      view.apply(scope, screenScope, typed.version, {
        kind: 'edit',
        id: item.id,
        fields: { ...fields, direction: '支出' },
      }),
    ).rejects.toMatchObject({ status: 400 });
    const filled = await view.apply(scope, screenScope, typed.version, {
      kind: 'edit',
      id: item.id,
      fields: { ...fields, direction: '收入' },
    });
    expect(filled.rows[0]).toMatchObject({ type: 'INCOME', flow: 'IN', amount: '300.00' });
  });

  it('集中配對只提供未入帳草稿，已入帳列在目前頁面之外也不會出現在候選', async () => {
    changeSource([statement(2)]);
    claims = [{ sourceUnitId: sourceUnit(pointer(2)), confirmationId: 'formal', undone: false }];
    const session = open();
    await control(session, 3);
    const current = await session.preview(scope, { ...all, limit: 1 });
    expect(current.rows.map(({ ordinal }) => ordinal)).toEqual([1]);
    expect(matchingView(current)).toMatchObject({
      candidates: [{ id: 'draft-1' }],
      suggestedIds: ['draft-1'],
    });
    expect(
      current.matching.groups.flatMap(({ drafts }) => drafts.map(({ draftId }) => draftId)),
    ).not.toContain('draft-2');
  });

  it.each(['桌機操作', '直接送出'] as const)('集中配對的%s拒絕已入帳草稿', async (mode) => {
    changeSource([statement(2)]);
    const session = open();
    await control(session, 3);
    const before = await session.preview(scope, all);
    const account = before.matching.groups.find(({ role }) => role === 'ACCOUNT')!;
    claims = [{ sourceUnitId: sourceUnit(pointer(2)), confirmationId: 'formal', undone: false }];
    const { version, matching } = await session.preview(scope, all);
    const saved = structuredClone(state);
    const staging = { collection: () => Promise.resolve({ version: 1, total: 0, items: [] }) };
    const views = new ImportReviewViewService(
      staging as unknown as ImportStagingService,
      session,
      () => false,
    );
    const query = { filter: 'all', page: 1, documentId: '' } as const;
    const send = (draftIds: string[]) =>
      mode === '桌機操作'
        ? views.apply(scope, query, version, {
            kind: 'match',
            revision: matching.version,
            account: '銀行',
            category: '支出',
            ids: draftIds,
          })
        : session.applyMatching(scope, {
            ...all,
            version,
            selections: [
              { groupId: account.id, draftIds, choice: { kind: 'EXISTING', id: 'bank' } },
            ],
          });
    await expect(send(['draft-1', 'draft-2'])).rejects.toMatchObject({
      errorCode: mode === '桌機操作' ? 'VALIDATION_FAILED' : 'IMPORT_REVIEW_DECISION_INVALID',
    });
    expect(state).toEqual(saved);
    await send(['draft-1']);
    const updated = await session.preview(scope, all);
    expect(updated.rows.flatMap(({ drafts }) => drafts.map(({ accountId }) => accountId))).toEqual([
      'bank',
      'cash',
    ]);
  });

  it('配對等待入帳完成後才重驗版本及草稿，未改動剛入帳的決定', async () => {
    const session = open(async (_scope, run) => {
      claims = [{ sourceUnitId: sourceUnit(pointer(1)), confirmationId: 'formal', undone: false }];
      await run();
    });
    const { version, matching } = await session.preview(scope, all);
    const account = matching.groups.find(({ role }) => role === 'ACCOUNT')!;
    const saved = structuredClone(state);
    await expect(
      session.applyMatching(scope, {
        ...all,
        version,
        selections: [
          { groupId: account.id, draftIds: ['draft-1'], choice: { kind: 'EXISTING', id: 'bank' } },
        ],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    expect(state).toEqual(saved);
  });

  it('保存集中配對，未選 0 筆，明選 36 筆中的 30 筆並只計 2 個共用提案', async () => {
    const input = statement(36);
    input.drafts = input.drafts!.map((data) => ({ ...data, candidateGroups: [] }));
    changeSource([input], 1, [
      {
        documentId: 'card',
        account: { name: '旅行信用卡', type: 'CREDIT_CARD', institutionId: 'taishin' },
        direction: 'EXPENSE',
        categoryName: '旅費',
      },
      ...input.drafts
        .slice(30)
        .map(({ draftId }) => ({ documentId: 'card', draftId, categoryName: '停車費' })),
    ]);
    const first = open();
    const start = await first.preview(scope, all);
    expect(start.selection.counts.plannedEntries).toBe(0);
    await first.applyMatching(scope, {
      ...all,
      version: start.version,
      selections: start.matching.groups.map(({ id, drafts }) => ({
        groupId: id,
        draftIds: drafts.map(({ draftId }) => draftId),
        choice: { kind: 'PROPOSAL' },
      })),
    });
    await control(first, 37);
    const { version } = await first.preview(scope, ready);
    await first.select(scope, {
      ...ready,
      version,
      mode: 'EXPLICIT',
      rows: Array.from({ length: 30 }, (_, index) => pointer(index + 1)),
    });
    const resumed = open();
    const result = await resumed.preview(scope, ready);
    expect(result.matching.pendingDraftIds).toEqual([]);
    expect(state.matching.filter(({ value }) => value.kind === 'PROPOSAL').length).toBe(72);
    expect(result.filterCounts.READY).toBe(36);
    expect(await resumed.summary(scope, { ...ready, version: result.version })).toMatchObject({
      counts: { sourceRows: 30, drafts: 30, plannedEntries: 30, linkOnly: 0, remainingDrafts: 6 },
      totals: [{ currency: 'TWD', expenseMinor: '3000' }],
      proposals: [{ kind: 'ACCOUNT' }, { kind: 'CATEGORY' }],
    });
    expect(
      (await resumed.preview(scope, { filter: 'SKIPPED' })).selection.counts.plannedEntries,
    ).toBe(0);
    input.rows[0]!.reference = 'new-source-reference';
    changeSource([input], 2, snapshot.hints);
    const changed = await open().preview(scope, all);
    expect(changed.rows[0]?.issues).toContain('IMPORT_MATCH_CONFLICT');
    expect(changed.matching.pendingDraftIds).toEqual(['draft-1']);
    expect(state.matching).toHaveLength(72);
    input.drafts[0]!.draftId = 'replacement';
    changeSource([input], 3, snapshot.hints);
    const replacement = await open().preview(scope, all);
    expect(replacement.matchingConflicts.map(({ draftId }) => draftId)).toEqual([
      'draft-1',
      'draft-1',
    ]);
    expect(replacement.rows[1]?.issues).toContain('IMPORT_DECISION_REVIEW_REQUIRED');
    await resumed.applyMatching(scope, {
      ...all,
      version: replacement.version,
      selections: [],
      discard: replacement.matchingConflicts,
    });
    expect((await resumed.preview(scope, all)).matchingConflicts).toEqual([]);
  });

  it('對 1,286 筆跨分頁全選，明選末列後可清空', async () => {
    const first = statement(1_286);
    const second = {
      page: 2,
      rows: first.rows
        .splice(600)
        .map((source) => ({ ...source, positions: [{ page: 2, row: source.ordinal - 600 }] })),
      drafts: first.drafts!.splice(600),
    };
    second.rows.at(-2)!.positions.unshift({ page: 1, row: 601 });
    changeSource([first, second]);
    const session = open();
    await control(session, 1_287);
    const preview = await session.preview(scope, { ...ready, page: 13, limit: 100 });
    expect(preview.rows).toHaveLength(86);
    expect(preview.rows.at(-1)?.source.positions).toHaveLength(2);
    await session.select(scope, { ...ready, version: preview.version, mode: 'ALL_FILTERED' });
    const selected = await session.preview(scope, ready);
    expect(selected.selection.counts.plannedEntries).toBe(1_286);
    await session.select(scope, {
      ...ready,
      version: selected.version,
      mode: 'EXPLICIT',
      rows: [pointer(1_286)],
    });
    const last = await session.preview(scope, ready);
    expect(last.selection.counts.plannedEntries).toBe(1);
    await session.select(scope, { ...ready, version: last.version, mode: 'EXPLICIT', rows: [] });
    expect((await session.preview(scope, ready)).selection.counts.plannedEntries).toBe(0);
  });

  it('核對 7 種篩選，全批查重並拒絕未知、跨文件、隱藏列', async () => {
    const page = statement(9);
    page.drafts![1]!.date = undefined;
    page.drafts![2]!.candidateGroups = [];
    page.rows[3]!.reference = page.rows[4]!.reference;
    page.rows[5]!.disposition = 'posted';
    page.drafts![6]!.issueCodes = ['MANUAL_REVIEW'];
    changeSource([page]);
    const changed = snapshot.documents[0]!.drafts[5]!;
    changed.status = 'POSTED';
    const session = open();
    await control(session, 10);
    let preview = await session.preview(scope, all);
    await session.setDecision(scope, {
      ...all,
      version: preview.version,
      decision: { kind: 'SKIP', documentId: 'card', draftId: 'draft-8', skipped: true },
    });
    preview = await session.preview(scope, all);
    expect(Object.values(preview.statusCounts).reduce((a, b) => a + b)).toBe(preview.total);
    expect(
      preview.rows.find(({ ordinal }) => ordinal === 4)?.duplicates.map(({ id }) => id),
    ).toContain('draft-5');
    expect(preview.rows.find(({ ordinal }) => ordinal === 6)?.issues).toContain(
      'SOURCE_NOT_POSTED',
    );
    for (const [filter, ordinal] of [
      ['READY', 1],
      ['NEEDS_DATA', 2],
      ['NEEDS_MATCH', 3],
      ['DUPLICATE', 4],
      ['POSTED', 6],
      ['SKIPPED', 8],
    ] as const) {
      const checked = await session.preview(scope, { filter });
      expect(checked.rows.map((item) => item.ordinal)).toContain(ordinal);
      expect(checked.total).toBe(preview.filterCounts[filter]);
    }
    const visible = await session.preview(scope, ready);
    for (const item of [pointer(4), pointer(999), pointer(1, 'other-document')])
      await expect(
        session.select(scope, {
          ...ready,
          version: visible.version,
          mode: 'EXPLICIT',
          rows: [item],
        }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_SELECTION_INVALID' });
    const stale = await session.preview(scope, all);
    await session.setDecision(scope, {
      ...all,
      version: stale.version,
      decision: {
        kind: 'CONTROL',
        documentId: 'card',
        origin: 'MANUAL',
        reason: '對照帳單人工更正',
        control: { kind: 'NET', currency: 'TWD', expectedMinor: '-901' },
      },
    });
    const issues = await session.preview(scope, { filter: 'RECONCILIATION_ISSUE' });
    expect(issues.rows.find(({ ordinal }) => ordinal === 2)?.issues).toEqual(
      expect.arrayContaining(['DATE_REQUIRED', 'DIFFERENCE']),
    );
    expect(issues.total).toBeGreaterThan(0);
  });

  it('無總額只能逐筆複核再明選，來源變動後保留修正並提示重核', async () => {
    const page = statement(1);
    page.rows.pop();
    changeSource([page]);
    const session = open();
    const start = await session.preview(scope, all);
    expect(start.rows[0]?.issues).toContain('TOTAL_UNAVAILABLE');
    await expect(
      session.select(scope, {
        ...all,
        version: start.version,
        mode: 'EXPLICIT',
        rows: [pointer(1)],
      }),
    ).rejects.toBeInstanceOf(AppException);
    await session.setDecision(scope, {
      ...all,
      version: start.version,
      decision: {
        kind: 'CORRECTION',
        documentId: 'card',
        draftId: 'draft-1',
        values: { date: '2025-12-02' },
      },
    });
    let preview = await session.preview(scope, all);
    await session.setDecision(scope, {
      ...all,
      version: preview.version,
      decision: { kind: 'REVIEWED', documentId: 'card', draftId: 'draft-1' },
    });
    preview = await session.preview(scope, all);
    expect(preview.rows[0]?.selectable).toEqual({ explicit: true, allFiltered: false });
    await session.select(scope, { ...all, version: preview.version, mode: 'ALL_FILTERED' });
    preview = await open().preview(scope, all);
    expect(preview.selection.counts.plannedEntries).toBe(0);
    expect(preview.rows[0]?.drafts[0]?.date).toBe('2025-12-02');
    await session.select(scope, {
      ...all,
      version: preview.version,
      mode: 'EXPLICIT',
      rows: [pointer(1)],
    });
    preview = await open().preview(scope, all);
    expect(preview.selection.counts.plannedEntries).toBe(1);
    page.rows[0]!.reference = 'changed';
    changeSource([page], 2);
    const changed = await open().preview(scope, all);
    expect(changed.rows[0]?.issues).toContain('IMPORT_DECISION_REVIEW_REQUIRED');
    expect(changed.selection.counts.plannedEntries).toBe(0);
    expect(state.decisions.map(({ decision }) => decision.kind)).toContain('CORRECTION');
    await expect(
      session.summary(scope, { ...all, version: preview.version }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    page.drafts![0]!.draftId = 'replacement';
    changeSource([page], 3);
    const replacement = await open().preview(scope, all);
    expect(replacement.rows[0]?.issues).toContain('IMPORT_DECISION_REVIEW_REQUIRED');
    for (const decision of replacement.decisionConflicts) await decide(session, decision, true);
    expect((await session.preview(scope, all)).rows[0]?.issues).toEqual(['TOTAL_UNAVAILABLE']);
  });

  it('核對控制值的來源與人工更正紀錄，清單變更作廢摘要及套用', async () => {
    const session = open();
    const start = await session.preview(scope, all);
    await expect(control(session, 1)).rejects.toMatchObject({
      errorCode: 'IMPORT_REVIEW_DECISION_INVALID',
    });
    await expect(
      session.setDecision(scope, {
        ...all,
        version: start.version,
        decision: {
          kind: 'CONTROL',
          documentId: 'card',
          origin: 'MANUAL',
          reason: '',
          control: { kind: 'NET', currency: 'TWD', expectedMinor: '-100' },
        },
      }),
    ).rejects.toBeInstanceOf(AppException);
    await control(session, 2);
    let preview = await session.preview(scope, ready);
    expect(preview.documents[0]?.controls).toEqual([
      {
        documentId: 'card',
        kind: 'CONTROL',
        origin: 'SOURCE',
        control: { kind: 'NET', currency: 'TWD', subtotalOrdinals: [2] },
      },
    ]);
    await session.select(scope, { ...ready, version: preview.version, mode: 'ALL_FILTERED' });
    preview = await session.preview(scope, ready);
    catalog = { ...catalog, categories: [{ ...catalog.categories[0]!, name: '改名' }] };
    await expect(
      session.summary(scope, { ...ready, version: preview.version }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    await expect(
      session.applyMatching(scope, { ...ready, version: preview.version, selections: [] }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    expect((await session.preview(scope, ready)).selection.counts.plannedEntries).toBe(0);
  });

  it('拒絕跨人、跨帳及失權，同一版本只有一次寫入成功，過期選取失效', async () => {
    const session = open();
    const { version } = await session.preview(scope, all);
    const decision = {
      ...all,
      version,
      decision: { kind: 'SKIP', documentId: 'card', draftId: 'draft-1', skipped: true },
    } as const;
    const otherScopes: BatchScope[] = [
      { ...scope, uploaderId: 'other' },
      { ...scope, ledgerId: 'other' },
      { ...scope, batchId: 'other' },
    ];
    for (const other of otherScopes)
      await expect(session.preview(other, all)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    const concurrent = await Promise.allSettled([
      session.setDecision(scope, decision),
      open().setDecision(scope, decision),
    ]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    canEdit = false;
    await expect(session.preview(scope, all)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    canEdit = true;
    const preview = await session.preview(scope, ready);
    now = expiresAt;
    await expect(
      session.select(scope, {
        ...ready,
        version: preview.version,
        mode: 'EXPLICIT',
        rows: [pointer(1)],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    expect((await session.preview(scope, all)).rows).toEqual([]);
  });

  it('轉帳跨頁必須明選整組，可選只連結既有交易', async () => {
    const debit = row(1);
    const credit = row(2, { amountMinor: '100', positions: [{ page: 2, row: 1 }] });
    const from = draft(debit);
    const to = draft(credit);
    const account = (role: 'ACCOUNT' | 'TRANSFER_ACCOUNT', id: string) => ({
      role,
      candidates: [
        { target: { kind: 'ACCOUNT' as const, id, ownerId: 'owner' }, reason: 'verified' },
      ],
      selection: { candidateIndex: 0, reason: 'verified' },
    });
    from.candidateGroups = [account('ACCOUNT', 'cash'), account('TRANSFER_ACCOUNT', 'bank')];
    to.candidateGroups = [account('ACCOUNT', 'bank'), account('TRANSFER_ACCOUNT', 'cash')];
    changeSource([
      { page: 1, rows: [debit], drafts: [from] },
      {
        page: 2,
        rows: [credit, row(3, { disposition: 'subtotal', amountMinor: '0' })],
        drafts: [to],
      },
    ]);
    references = () => [
      {
        id: 'prior-transfer',
        origin: 'EXISTING',
        ledgerId: 'ledger',
        visibleTo: 'owner',
        accountId: 'cash',
        transferAccountId: 'bank',
        date: '2025-12-01',
        currency: 'TWD',
        amountMinor: '-100',
      },
    ];
    const session = open();
    await control(session, 3);
    await decide(session, {
      kind: 'TRANSFER',
      documentId: 'card',
      draftId: 'draft-1',
      toDraftId: 'draft-2',
      existingId: 'prior-transfer',
    });
    const preview = await open().preview(scope, { ...ready, limit: 1 });
    expect(preview.total).toBe(2);
    expect(preview.rows[0]?.groupId).toBe(
      (await open().preview(scope, { ...ready, limit: 1, page: 2 })).rows[0]?.groupId,
    );
    await expect(
      session.select(scope, {
        ...ready,
        version: preview.version,
        mode: 'EXPLICIT',
        rows: [pointer(1)],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_GROUP_REQUIRED' });
    await session.select(scope, {
      ...ready,
      version: preview.version,
      mode: 'EXPLICIT',
      rows: [pointer(1), pointer(2)],
    });
    const resumed = await open().preview(scope, ready);
    expect(resumed.selection.counts).toEqual({
      sourceRows: 2,
      drafts: 2,
      plannedEntries: 0,
      linkOnly: 1,
      remainingDrafts: 0,
    });
    expect(resumed.selection.links).toEqual([
      { transactionId: 'prior-transfer', sources: [pointer(1), pointer(2)] },
    ]);
  });

  function receiptSource() {
    const paid = row(1, { disposition: 'subtotal', reference: 'Paid', amountMinor: '50000' });
    const components = [
      ['牛奶', '11000'],
      ['雞蛋', '8000'],
      ['衛生紙', '12000'],
      ['洗衣精', '20000'],
      ['Discount on 牛奶', '-2000'],
      ['Tax on 牛奶', '1000'],
    ].map(([reference, amountMinor], index) =>
      row(index + 2, { disposition: 'receipt-component', reference, amountMinor }),
    );
    catalog = {
      ...catalog,
      categories: [
        ...catalog.categories,
        { id: 'daily', ledgerId: 'ledger', name: '日用品', type: 'EXPENSE' },
      ],
    };
    changeSource([
      { page: 1, rows: [paid, ...components], drafts: [draft(paid, { amountMinor: '-50000' })] },
    ]);
    snapshot = {
      ...snapshot,
      documents: snapshot.documents.map((doc) => ({ ...doc, sourceType: 'PDF' })),
    };
    return {
      kind: 'RECEIPT',
      documentId: 'card',
      receipt: {
        draftId: 'draft-1',
        paidOrdinal: 1,
        items: [
          { ordinal: 2, categoryId: 'expense' },
          { ordinal: 3, categoryId: 'expense' },
          { ordinal: 4, categoryId: 'daily' },
          { ordinal: 5, categoryId: 'daily' },
        ],
        adjustments: [
          { ordinal: 6, itemOrdinal: 2, kind: 'DISCOUNT' },
          { ordinal: 7, itemOrdinal: 2, kind: 'TAX' },
        ],
      },
    } as const satisfies ReviewDecision;
  }

  it.each([
    ['45000', false],
    ['50000', false],
    [undefined, false],
    ['45000', true],
  ] as const)('無品項收據核對實付與小計 %s（另有相符的小計列 %s）', async (subtotal, multiple) => {
    const paid = row(1, { disposition: 'receipt-paid', amountMinor: '50000' });
    const rows = [
      paid,
      ...(multiple
        ? [row(2, { disposition: 'subtotal', reference: '小計', amountMinor: '50000' })]
        : []),
      ...(subtotal === undefined
        ? []
        : [
            row(multiple ? 3 : 2, {
              disposition: 'subtotal',
              reference: '未稅小計',
              amountMinor: subtotal,
            }),
          ]),
    ];
    changeSource([{ page: 1, rows, drafts: [draft(paid, { amountMinor: '-50000' })] }]);
    const view = reviewView(open());
    const before = await view.view(scope, screenScope);
    const anchor = before.rows[0]!;
    const after = await view.apply(scope, screenScope, before.version, {
      kind: 'receipt',
      id: anchor.draftId!,
      paid: anchor.id,
      mode: 'TOTAL',
      items: [],
      adjustments: [],
    });
    const result = after.rows[0]!;
    if (subtotal === '45000') {
      expect(result.reasons).toContain('合計與來源總額不符');
      expect(result.receipt).toMatchObject({ difference: { minor: '-5000' }, plannedEntries: 0 });
      expect(after.bulkCount).toBe(0);
    } else {
      expect(result.receipt).toMatchObject({ difference: { minor: '0' }, plannedEntries: 1 });
    }
  });

  it('補填在鎖內讀到略過決定後拒絕保存', async () => {
    const { receipt } = receiptSource();
    const lock = jest.fn(async (_scope: BatchScope, run: () => Promise<void>) => run());
    const session = open(lock);
    const view = reviewView(session);
    const before = await view.view(scope, screenScope);
    const skipped = await view.apply(scope, screenScope, before.version, {
      kind: 'skip',
      id: before.rows[0]!.id,
      skipped: true,
    });
    await expect(
      session.setReceiptDetails(
        scope,
        { ...all, version: skipped.version },
        {
          documentId: 'card',
          draftId: receipt.draftId,
          merchant: '虛構商店',
        },
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(lock).toHaveBeenCalledTimes(1);
    expect((await view.view(scope, screenScope)).version).toBe(skipped.version);
  });

  it.each(['receiptDetails', 'receipt', 'correctRow'] as const)(
    '已略過時拒絕 %s，復原後可保存',
    async (kind) => {
      receiptSource();
      const view = reviewView(open());
      const before = await view.view(scope, screenScope);
      const anchor = before.rows[0]!;
      const receipt = anchor.receipt!;
      const id = anchor.draftId!;
      const actions = {
        receiptDetails: { kind: 'receiptDetails', id, merchant: '虛構商店' },
        receipt: {
          kind: 'receipt',
          id,
          paid: receipt.paid!.id,
          mode: 'TOTAL',
          items: receipt.items.map(({ id }) => ({ id, categoryId: 'expense' })),
          adjustments: receipt.adjustments.map(({ id, itemId, kind }) => ({ id, itemId, kind })),
        },
        correctRow: {
          kind: 'correctRow',
          id,
          itemId: receipt.items[0]!.id,
          amount: '110',
          reason: '已核對',
        },
      } as const;
      const skip = { kind: 'skip', id: anchor.id } as const;
      const skipped = await view.apply(scope, screenScope, before.version, {
        ...skip,
        skipped: true,
      });
      await expect(
        view.apply(scope, screenScope, skipped.version, actions[kind]),
      ).rejects.toMatchObject({
        status: 400,
      });
      expect(skipped.rows[0]).toMatchObject({
        status: 'skipped',
        receipt: { canEdit: false },
        canSkip: true,
      });
      const restored = await view.apply(scope, screenScope, skipped.version, {
        ...skip,
        skipped: false,
      });
      expect(restored.rows[0]?.receipt?.canEdit).toBe(true);
      await expect(
        view.apply(scope, screenScope, restored.version, actions[kind]),
      ).resolves.toBeDefined();
    },
  );

  it('收據各種記法均為 500 元，沿用同一確認組及來源占用', async () => {
    const { receipt } = receiptSource();
    const session = open();
    const view = reviewView(session);
    const receiptAction = {
      kind: 'receipt' as const,
      id: receipt.draftId,
      paid: 'card:1',
      items: receipt.items.map(({ ordinal, categoryId }) => ({
        id: `card:${ordinal}`,
        categoryId,
      })),
      adjustments: receipt.adjustments.map(({ ordinal, itemOrdinal, kind }) => ({
        id: `card:${ordinal}`,
        itemId: `card:${itemOrdinal}`,
        kind,
      })),
    };
    const original = await view.view(scope, screenScope);
    for (const missing of [
      { items: receiptAction.items.slice(1) },
      { items: [{ id: 'card:999', categoryId: 'expense' }, ...receiptAction.items.slice(1)] },
      { adjustments: receiptAction.adjustments.slice(1) },
      { adjustments: receiptAction.adjustments.map((part) => ({ ...part, itemId: 'card:3' })) },
    ])
      await expect(
        view.apply(scope, screenScope, original.version, {
          ...receiptAction,
          ...missing,
          mode: 'TOTAL',
        }),
      ).rejects.toMatchObject({ status: 400 });
    let previousVersion: string | undefined;
    let sourceIdentity: { groupId: string; unitIds: string[] } | undefined;
    for (const [mode, amounts, ordinals, categories] of [
      ['TOTAL', [50000], [[1, 2, 3, 4, 5, 6, 7]], ['expense']],
      [
        'ITEMS',
        [10000, 8000, 12000, 20000],
        [[2, 6, 7], [3], [4], [5]],
        ['expense', 'expense', 'daily', 'daily'],
      ],
      [
        'CATEGORY',
        [18000, 32000],
        [
          [2, 6, 7, 3],
          [4, 5],
        ],
        ['expense', 'daily'],
      ],
      ['TOTAL', [50000], [[1, 2, 3, 4, 5, 6, 7]], ['expense']],
    ] as const) {
      const { version } = await view.view(scope, screenScope);
      await view.apply(scope, screenScope, version, { ...receiptAction, mode });
      if (previousVersion)
        await expect(
          session.postingSelection(scope, { ...ready, version: previousVersion }),
        ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
      const preview = await open().preview(scope, ready);
      expect(preview.selection.counts.plannedEntries).toBe(0);
      await expect(
        session.select(scope, {
          ...ready,
          version: preview.version,
          mode: 'EXPLICIT',
          rows: [pointer(2)],
        }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_GROUP_REQUIRED' });
      await session.select(scope, { ...ready, version: preview.version, mode: 'ALL_FILTERED' });
      const result = await open().preview(scope, ready);
      expect(result.selection.counts).toEqual({
        sourceRows: 7,
        drafts: 1,
        plannedEntries: amounts.length,
        linkOnly: 0,
        remainingDrafts: 0,
      });
      expect(result.selection.totals).toEqual([
        { currency: 'TWD', incomeMinor: '0', expenseMinor: '50000' },
      ]);
      expect(
        result.selection.entries.map(({ amountMinor, sources, categoryId }) => ({
          amount: Number(amountMinor),
          ordinals: sources.map(({ ordinal }) => ordinal),
          categoryId,
        })),
      ).toEqual(
        amounts.map((amount, index) => ({
          amount,
          ordinals: ordinals[index],
          categoryId: categories[index],
        })),
      );

      const selection = await session.postingSelection(scope, {
        ...ready,
        version: result.version,
      });
      const groups = postingGroups(selection);
      expect(groups).toHaveLength(1);
      const group = groups[0]!;
      expect(group.entries.map(({ amount }) => amount)).toEqual(amounts);
      expect(group.sources.map(({ ordinal, positions }) => [ordinal, positions[0]?.row])).toEqual([
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
        [5, 5],
        [6, 6],
        [7, 7],
      ]);
      const identity = { groupId: group.id, unitIds: group.sources.map(({ unitId }) => unitId) };
      sourceIdentity ??= identity;
      expect(identity).toEqual(sourceIdentity);
      previousVersion = result.version;
    }
  });

  it('部分品項修正後，差額會擋確認，補正差額後可重新選取', async () => {
    const receipt = receiptSource();
    const session = open();
    await decide(session, { ...receipt, receipt: { ...receipt.receipt, mode: 'ITEMS' } });
    const before = await session.preview(scope, ready);
    await session.select(scope, { ...ready, version: before.version, mode: 'ALL_FILTERED' });
    const selected = await session.preview(scope, ready);
    const correction = {
      kind: 'ROW_CORRECTION',
      documentId: 'card',
      ordinal: 2,
      values: { amountMinor: '10500' },
      reason: '品項金額更正',
    } as const;
    await decide(session, correction);
    await expect(
      session.postingSelection(scope, { ...ready, version: selected.version }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    const mismatch = await open().preview(scope, all);
    expect(mismatch.documents[0]?.checks).toEqual([
      {
        currency: 'TWD',
        status: 'DIFFERENCE',
        expectedMinor: '50000',
        calculatedMinor: '49500',
        differenceMinor: '-500',
      },
    ]);
    expect(mismatch.bulkCount).toBe(0);
    await expect(
      session.postingSelection(scope, { ...all, version: mismatch.version }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    await expect(
      session.select(scope, {
        ...all,
        version: mismatch.version,
        mode: 'EXPLICIT',
        rows: Array.from({ length: 7 }, (_, index) => pointer(index + 1)),
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_SELECTION_INVALID' });

    await decide(session, { ...correction, ordinal: 3, values: { amountMinor: '8500' } });
    const repaired = await open().preview(scope, ready);
    await session.select(scope, { ...ready, version: repaired.version, mode: 'ALL_FILTERED' });
    expect(
      (await open().preview(scope, ready)).selection.entries.map(({ amountMinor }) => amountMinor),
    ).toEqual(['9500', '8500', '12000', '20000']);
  });

  it('正式來源已占用時，拒絕切換或移除同張收據的記法', async () => {
    const receipt = receiptSource();
    const session = open();
    await decide(session, receipt);
    const saved = structuredClone(state);
    hasPostedReceiptSource.mockResolvedValue(true);
    await expect(
      decide(session, { ...receipt, receipt: { ...receipt.receipt, mode: 'ITEMS' } }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SOURCE_ALREADY_POSTED' });
    await expect(decide(session, receipt, true)).rejects.toMatchObject({
      errorCode: 'IMPORT_SOURCE_ALREADY_POSTED',
    });
    expect(state).toEqual(saved);
    expect(hasPostedReceiptSource).toHaveBeenLastCalledWith(scope, 'card');
  });

  it('品項更正與入帳共用同批順序，正式來源先占用時不保存更正', async () => {
    receiptSource();
    const serialize = jest.fn<Promise<void>, [BatchScope, () => Promise<void>]>(
      async (_scope, run) => {
        hasPostedReceiptSource.mockResolvedValue(true);
        await run();
      },
    );
    const session = open(serialize);
    const { version } = await session.preview(scope, all);
    const before = structuredClone(state);
    await expect(
      session.setDecision(scope, {
        ...all,
        version,
        decision: {
          kind: 'ROW_CORRECTION',
          documentId: 'card',
          ordinal: 2,
          values: { amountMinor: '10000' },
          reason: '原圖核對',
        },
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SOURCE_ALREADY_POSTED' });
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(state).toEqual(before);
  });

  it('逐項入帳共用收據實付來源，來源無剩餘，改 1 筆或加標註後保護 4 筆', async () => {
    const receipt = receiptSource();
    const session = open();
    await decide(session, { ...receipt, receipt: { ...receipt.receipt, mode: 'ITEMS' } });
    const preview = await session.preview(scope, ready);
    await session.select(scope, { ...ready, version: preview.version, mode: 'ALL_FILTERED' });
    const selected = await session.preview(scope, ready);
    const [group] = postingGroups(
      await session.postingSelection(scope, { ...ready, version: selected.version }),
    );
    const transactions = group!.entries.map(({ sources }, index) => ({
      id: `transaction-${index + 1}`,
      sources,
      created: true,
    }));
    const updatedAt = new Date('2025-12-01T00:00:00.000Z');
    const formal = {
      groups: [] as Prisma.ImportConfirmationGroupUncheckedCreateInput[],
      claims: [] as Prisma.ImportSourceClaimCreateManyInput[],
      rows: [] as Prisma.ImportSourceRowUncheckedCreateInput[],
      members: [] as Prisma.ImportGroupTransactionUncheckedCreateInput[],
      links: [] as Prisma.ImportSourceTransactionCreateManyInput[],
    };
    const findSource = jest.fn().mockResolvedValue({ id: 'row-1' });
    const transactionEvidence = jest.fn();
    const tx = {
      $queryRaw: transactionEvidence,
      ledgerMember: { findUnique: () => ({ role: 'OWNER', ledger: { archivedAt: null } }) },
      importBatch: { findUnique: () => ({ id: scope.batchId }) },
      importConfirmation: { findUnique: () => ({ id: 'confirmation' }) },
      importConfirmationGroup: {
        create: ({ data }: { data: (typeof formal.groups)[number] }) => formal.groups.push(data),
        findMany: () => formal.groups,
      },
      importSourceClaim: {
        createMany: ({ data }: { data: typeof formal.claims }) => formal.claims.push(...data),
        findMany: () => formal.claims,
      },
      importSourceRow: {
        create: ({ data }: { data: (typeof formal.rows)[number] }) => {
          const saved = { ...data, id: `row-${data.ordinal}` };
          formal.rows.push(saved);
          return saved;
        },
        findFirst: findSource,
        findMany: () => formal.rows,
      },
      importSourcePosition: { createMany: jest.fn() },
      importGroupTransaction: {
        create: ({ data }: { data: (typeof formal.members)[number] }) => formal.members.push(data),
        findMany: () => formal.members,
      },
      importSourceTransaction: {
        createMany: ({ data }: { data: typeof formal.links }) => formal.links.push(...data),
      },
      transaction: { findFirst: () => ({ updatedAt }) },
      importUndo: { findMany: () => [] },
    };
    const db = tx as unknown as Prisma.TransactionClient;
    await connectGroup(db, scope, group!, 'confirmation', transactions);
    expect(formal.groups).toEqual([
      {
        ledgerId: scope.ledgerId,
        batchId: scope.batchId,
        groupId: group!.id,
        confirmationId: 'confirmation',
        expectedTransactionCount: 4,
      },
    ]);
    expect(formal.claims).toHaveLength(7);
    const linked = transactions.map(({ id }) =>
      formal.links.filter(({ transactionId }) => transactionId === id).map(({ rowId }) => rowId),
    );
    expect(linked).toEqual([
      ['row-2', 'row-6', 'row-7', 'row-1'],
      ['row-3', 'row-1'],
      ['row-4', 'row-1'],
      ['row-5', 'row-1'],
    ]);
    const posting = new ImportPostingService(
      tx as unknown as PrismaService,
      {} as ImportStagingService,
    );
    transactionEvidence.mockResolvedValueOnce(
      formal.claims.map(({ sourceUnitId }) => ({
        sourceUnitId,
        confirmationId: 'confirmation',
        undone: false,
      })),
    );
    await expect(posting.remaining(scope.uploaderId, scope, group!.sources)).resolves.toEqual([]);
    await expect(findPostedReceipt(db, scope, receipt.documentId)).resolves.toBe(true);
    expect(findSource).toHaveBeenCalledWith({
      where: {
        ledgerId: scope.ledgerId,
        batchId: scope.batchId,
        documentId: receipt.documentId,
        batch: { uploaderId: scope.uploaderId },
      },
      select: { id: true },
    });

    const evidence = transactions.map(({ id }, index) => ({
      id,
      version: '1',
      updatedAt,
      deletedAt: null,
      type: 'EXPENSE',
      marked: [],
      debt: null,
      split: null,
      settlement: null,
      merged: false,
      mergeCopies: [],
      difference: null,
      otherSources: [],
      groupLinks: ['1'],
      sourceRows: linked[index],
    }));
    transactionEvidence.mockResolvedValue(evidence);
    await expect(scanUndo(db, scope, 'confirmation')).resolves.toMatchObject([
      { groupId: group!.id, expectedTransactionCount: 4, eligible: true, reason: 'ELIGIBLE' },
    ]);
    for (const [change, reason] of [
      [{ updatedAt: new Date(updatedAt.getTime() + 1) }, 'EDITED'],
      [{ marked: ['mark-version'] }, 'MARKED'],
    ] as const) {
      transactionEvidence.mockResolvedValue(
        evidence.map((record, index) => (index === 1 ? { ...record, ...change } : record)),
      );
      const [protectedGroup] = await scanUndo(db, scope, 'confirmation');
      expect(protectedGroup).toMatchObject({
        eligible: false,
        expectedTransactionCount: 4,
        reason: 'GROUP_PROTECTED',
      });
      expect(protectedGroup?.members.map((member) => member.reason)).toEqual([
        'GROUP_PROTECTED',
        reason,
        'GROUP_PROTECTED',
        'GROUP_PROTECTED',
      ]);
    }
  });

  it('選取原幣分列，缺少或無法精確表示的帳本結算額擋下', async () => {
    const twd = row(1);
    const usd = row(2, { currency: 'USD', amountMinor: '-250' });
    const totals = [
      row(3, { disposition: 'subtotal' }),
      row(4, { disposition: 'subtotal', currency: 'USD', amountMinor: '-250' }),
    ];
    changeSource([{ page: 1, rows: [twd, usd, ...totals], drafts: [draft(twd), draft(usd)] }]);
    const session = open();
    await control(session, 3);
    await decide(session, {
      kind: 'CONTROL',
      documentId: 'card',
      origin: 'SOURCE',
      control: { kind: 'NET', currency: 'USD', subtotalOrdinals: [4] },
    });
    const missing = await session.preview(scope, all);
    expect(missing.rows[1]?.issues).toContain('LEDGER_SETTLEMENT_REQUIRED');
    await expect(
      session.select(scope, {
        ...all,
        version: missing.version,
        mode: 'EXPLICIT',
        rows: [pointer(2)],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_SELECTION_INVALID' });
    await decide(session, {
      kind: 'DETAIL',
      documentId: 'card',
      draftId: 'draft-2',
      detail: { settlement: { currency: 'TWD', amountMinor: '-8267', minorUnitDigits: 3 } },
    });
    expect((await session.preview(scope, all)).rows[1]?.issues).toContain(
      'LEDGER_SETTLEMENT_REQUIRED',
    );
    await decide(session, {
      kind: 'DETAIL',
      documentId: 'card',
      draftId: 'draft-2',
      detail: { settlement: { currency: 'TWD', amountMinor: '-8267', minorUnitDigits: 2 } },
    });
    const preview = await open().preview(scope, ready);
    await session.select(scope, { ...ready, version: preview.version, mode: 'ALL_FILTERED' });
    const result = await open().preview(scope, ready);
    expect(result.selection.totals).toEqual([
      { currency: 'TWD', expenseMinor: '100', incomeMinor: '0' },
      { currency: 'USD', expenseMinor: '250', incomeMinor: '0' },
    ]);
    expect(result.selection.settlementTotals).toEqual([
      { currency: 'TWD', expenseMinor: '8367', incomeMinor: '0' },
    ]);
  });

  it('帳本幣別有 3 位小數時仍須能換成整數分', async () => {
    ledgerCurrency = 'KWD';
    const source = row(1, { currency: 'KWD', amountMinor: '-2135' });
    changeSource([
      {
        page: 1,
        rows: [source, row(2, { disposition: 'subtotal', currency: 'KWD', amountMinor: '-2135' })],
        drafts: [draft(source)],
      },
    ]);
    const session = open();
    await decide(session, {
      kind: 'CONTROL',
      documentId: 'card',
      origin: 'SOURCE',
      control: { kind: 'NET', currency: 'KWD', subtotalOrdinals: [2] },
    });
    const preview = await session.preview(scope, all);
    expect(preview.documents[0]?.checks[0]?.status).toBe('MATCHED');
    expect(preview.rows[0]?.issues).toContain('LEDGER_SETTLEMENT_REQUIRED');
    expect(preview.rows[0]?.selectable.explicit).toBe(false);
  });

  it('查重參照變更使舊預覽失效，已選保留兩筆的決定須重核', async () => {
    const page = statement(2);
    page.rows[1]!.reference = page.rows[0]!.reference;
    changeSource([page]);
    let extra = false;
    references = () =>
      extra
        ? [
            {
              id: 'fresh-duplicate',
              origin: 'EXISTING',
              ledgerId: 'ledger',
              visibleTo: 'owner',
              accountId: 'cash',
              date: '2025-12-01',
              currency: 'TWD',
              amountMinor: '-100',
              reference: page.rows[0]!.reference,
            },
          ]
        : [];
    const session = open();
    await control(session, 3);
    await decide(session, {
      kind: 'DUPLICATE',
      documentId: 'card',
      draftId: 'draft-1',
      keep: true,
    });
    let preview = await open().preview(scope, ready);
    expect(preview.rows.map(({ ordinal }) => ordinal)).toEqual([1]);
    await session.select(scope, { ...ready, version: preview.version, mode: 'ALL_FILTERED' });
    preview = await session.preview(scope, ready);
    expect(preview.selection.counts.plannedEntries).toBe(1);
    extra = true;
    await expect(
      session.summary(scope, { ...ready, version: preview.version }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    expect((await open().preview(scope, all)).rows[0]?.issues).toEqual(
      expect.arrayContaining(['POSSIBLE_DUPLICATE', 'IMPORT_DECISION_REVIEW_REQUIRED']),
    );
  });

  it('供應端原樣拋錯且只讀 1 次，讀取期間失權不回傳資料', async () => {
    const failure = new Error('虛構供應端原始錯誤');
    const loader = jest.fn(() => {
      throw failure;
    });
    references = loader;
    await expect(open().preview(scope, all)).rejects.toBe(failure);
    expect(loader).toHaveBeenCalledTimes(1);
    references = () => {
      canEdit = false;
      return [];
    };
    await expect(open().preview(scope, all)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
  });
});

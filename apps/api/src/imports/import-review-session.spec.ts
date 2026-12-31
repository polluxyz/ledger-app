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
import type { ReconciliationReference, ReconciliationReview } from './import-reconciliation.types';
import { ImportPostingService } from './import-posting.service';
import { documentRecognition } from './import-recognition-format';
import { reviewPages, type ImportReviewSnapshot } from './import-review-integration';
import { reasonText } from './import-review-reasons';
import { ImportReviewSession } from './import-review-session';
import { duplicateBasis, ReviewDecisionBasis } from './import-review-session-decisions';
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
    const staging = {
      collection: () => Promise.resolve({ version: snapshot.version, total: 0, items: [] }),
    };
    return new ImportReviewViewService(
      staging as unknown as ImportStagingService,
      session,
      () => false,
    );
  }

  it('一般支出的接續列跨頁時拒絕明選整組', async () => {
    const input = statement(12);
    input.drafts![11]!.rowOrdinals = [12, 13];
    input.rows[12] = row(13, { amountMinor: undefined, disposition: 'continuation' });
    input.rows.push(row(14, { amountMinor: '-1200', disposition: 'subtotal' }));
    changeSource([input]);
    const session = open();
    await control(session, 14);
    const view = reviewView(session);
    const before = await view.view(scope, screenScope);
    expect(before.rows.at(-1)).toMatchObject({ id: 'card:12', selection: 'bulk' });
    expect(before.rows.at(-1)?.groupMembers?.map(({ id }) => id)).toEqual(['card:12', 'card:13']);
    expect(before.rows.at(-1)?.canSelectGroup).toBe(false);
    await expect(
      view.apply(scope, screenScope, before.version, {
        kind: 'selectGroup',
        id: 'card:12',
        selected: true,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('待配對的列選帳戶後可在原篩選補存金額、日期與名稱', async () => {
    pairSource();
    const session = open();
    await pairControls(session);
    const view = reviewView(session);
    const query = { ...screenScope, filter: 'match' } as const;
    const before = await view.view(scope, query);
    const item = before.rows.find(({ id }) => id === 'card:1')!;
    const typed = await view.apply(scope, query, before.version, {
      kind: 'setType',
      id: item.id,
      type: 'TRANSFER',
      flow: 'OUT',
      transferAccountId: 'bank',
    });
    expect(typed.rows.some(({ id }) => id === item.id)).toBe(false);
    await view.apply(scope, query, typed.version, {
      kind: 'edit',
      id: item.id,
      fields: {
        ...item,
        title: '修正的轉帳',
        date: '2025-12-02',
        amount: '14999',
        category: '',
        direction: '轉帳',
      },
    });
    expect(
      (await reviewView(open()).view(scope, screenScope)).rows.find(({ id }) => id === item.id),
    ).toMatchObject({
      title: '修正的轉帳',
      date: '2025-12-02',
      money: { minor: '-1499900' },
      type: 'TRANSFER',
      transferAccountId: 'bank',
    });
  });

  it.each([
    ['缺少幣別', undefined, 2, true],
    ['小數位不符', 'TWD', 3, true],
    ['只缺小數位', 'TWD', undefined, false],
    ['金額資料完整', 'TWD', 2, false],
  ] as const)(
    '重填同一金額時處理%s',
    async (_label, currency, minorUnitDigits, needsCorrection) => {
      const source = row(1);
      changeSource([
        {
          page: 1,
          rows: [source],
          drafts: [draft(source, { currency, minorUnitDigits })],
        },
      ]);
      const view = reviewView(open());
      const before = await view.view(scope, screenScope);
      const item = before.rows[0]!;
      await view.apply(scope, screenScope, before.version, {
        kind: 'edit',
        id: item.id,
        fields: { ...item, direction: '支出', amount: '1.00', keepDuplicate: !needsCorrection },
      });
      const decisions = state.decisions.map(({ decision }) => decision);
      if (needsCorrection) {
        expect(decisions).toMatchObject([
          {
            kind: 'CORRECTION',
            values: { currency: 'TWD', amountMinor: '-100', minorUnitDigits: 2 },
          },
        ]);
      } else {
        expect(decisions).toMatchObject([{ kind: 'DUPLICATE', keep: true }]);
      }
    },
  );

  it('外幣轉帳的不同筆只新增查重決定，保留省略精度的舊台幣結算', async () => {
    const debit = row(1, { currency: 'USD', amountMinor: '-001000' });
    const copy = row(2, { currency: 'USD', amountMinor: '-1000', reference: debit.reference });
    changeSource([
      {
        page: 1,
        rows: [debit, copy],
        drafts: [draft(debit, { issueCodes: ['TABLE_TRANSFER_REVIEW'] }), draft(copy)],
      },
    ]);
    const session = open();
    const base = { documentId: 'card', draftId: 'draft-1' };
    await decide(session, {
      ...base,
      kind: 'DETAIL',
      detail: { settlement: { currency: 'TWD', amountMinor: '-32000' } },
    });
    const view = reviewView(session);
    const initial = await view.view(scope, screenScope);
    const typed = await view.apply(scope, screenScope, initial.version, {
      kind: 'setType',
      id: 'card:1',
      type: 'TRANSFER',
      flow: 'OUT',
      transferAccountId: 'bank',
    });
    const item = typed.rows[0]!;
    expect(item).toMatchObject({ status: 'duplicate', settlement: '320.00' });
    const unchanged = state.decisions;
    await view.apply(scope, screenScope, typed.version, {
      kind: 'edit',
      id: item.id,
      fields: { ...item, direction: '轉帳', keepDuplicate: true },
    });
    const reopened = await open().preview(scope, all);
    expect(state.decisions.filter(({ decision }) => decision.kind !== 'DUPLICATE')).toEqual(
      unchanged,
    );
    expect(reopened.decisionConflicts).toEqual([]);
    expect(reopened.rows[0]?.issues).not.toContain('POSSIBLE_DUPLICATE');
  });

  it.each([
    ['略過', false],
    ['取消略過', true],
    ['不同筆', false],
    ['逐筆複核', true],
  ] as const)('%s 在取得入帳鎖後重查正式來源', async (operation, undone) => {
    pairSource();
    const setup = open();
    await pairControls(setup);
    await setup.pairTransfer(
      scope,
      { ...all, version: (await setup.preview(scope, all)).version },
      pairEnds[0],
    );
    if (operation === '取消略過')
      await decide(setup, {
        kind: 'SKIP',
        documentId: 'card',
        draftId: 'draft-1',
        skipped: true,
      });
    const session = open(async (_scope, run) => {
      claims = [{ sourceUnitId: sourceUnit(pointer(1)), confirmationId: 'formal', undone }];
      await run();
    });
    const view = reviewView(session);
    const before = await view.view(scope, screenScope);
    const item = before.rows[0]!;
    if (operation === '取消略過') expect(item.status).toBe('skipped');
    const action =
      operation === '不同筆'
        ? ({
            kind: 'edit',
            id: item.id,
            fields: { ...item, direction: '轉帳', keepDuplicate: true },
          } as const)
        : operation === '逐筆複核'
          ? ({ kind: 'reviewIndividually', id: item.id } as const)
          : ({ kind: 'skip', id: item.id, skipped: operation === '略過' } as const);
    const unchanged = structuredClone(state);
    await expect(view.apply(scope, screenScope, before.version, action)).rejects.toMatchObject({
      status: 409,
    });
    expect(state).toEqual(unchanged);
  });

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

  it.each(['略過', '未確認的轉帳', '已入帳', '已撤銷', '收據'] as const)(
    '隱藏的%s列不可繼續編輯',
    async (status) => {
      if (status === '收據') receiptSource();
      if (status === '未確認的轉帳') {
        const input = statement(1);
        input.drafts![0]!.issueCodes.push('TABLE_TRANSFER_REVIEW');
        changeSource([input]);
      }
      const session = open();
      if (status !== '未確認的轉帳')
        await decide(session, {
          kind: 'DETAIL',
          documentId: 'card',
          draftId: 'draft-1',
          detail: { kind: 'EXPENSE' },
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
            direction: status === '未確認的轉帳' ? '轉帳' : '支出',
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
      ).toBe(status === '未確認的轉帳');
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
    for (const operation of [
      { kind: 'setType', id: action.id, type: 'TRANSFER', flow: 'OUT', transferAccountId: uuid },
      { kind: 'pairTransfer', id: action.id, otherDraftId: uuid, existingId: uuid },
      { kind: 'linkTransfer', id: action.id, existingId: uuid },
      { kind: 'unlinkTransfer', id: action.id },
      { kind: 'skip', id: action.id, skipped: true, existingId: uuid },
    ]) {
      expect(validateSync(parse(operation), rules)).toEqual([]);
      expect(
        desktopCommand.safeParse({
          ...command,
          operation: { ...command.operation, action: operation },
        }).success,
      ).toBe(true);
    }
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

  const allKinds = [...kinds, 'TRANSFER'] as const;

  it.each(
    ['表格', '文件'].flatMap((source) =>
      allKinds.flatMap((from) =>
        allKinds.filter((to) => from !== to).map((to) => [source, from, to] as const),
      ),
    ),
  )('IMP-21 %s 的 %s 改成 %s 後續辦', async (source, from, to) => {
    catalog.categories = [
      ...catalog.categories,
      { id: 'income', ledgerId: 'ledger', name: '收入', type: 'INCOME' },
    ];
    const input = statement(1);
    if (source === '表格') {
      input.rows[0]!.positions = [{ sheet: '帳目', row: 2 }];
      input.drafts![0]!.issueCodes.push('TABLE_DIRECTION_CONFLICT', 'TABLE_TRANSFER_REVIEW');
      input.drafts![0]!.candidateGroups!.push({
        role: 'TRANSFER_ACCOUNT',
        candidates: [
          { target: { kind: 'ACCOUNT', id: 'bank', ownerId: 'owner' }, reason: 'verified' },
        ],
        selection: { candidateIndex: 0, reason: 'verified' },
      });
    } else input.drafts![0]!.issueCodes.push('RECOGNIZED_TRANSFER_MATCH');
    changeSource([input]);
    const session = open();
    const target = { documentId: 'card', draftId: 'draft-1' };
    const flow = (type: typeof from) => (type === 'TRANSFER' ? 'OUT' : directions[type]);
    const first = await session.preview(scope, all);
    const initialCategory = flow(from) === 'OUT' ? 'expense' : 'income';
    await session.setType(
      scope,
      { ...all, version: first.version },
      {
        ...target,
        type: from,
        flow: flow(from),
        ...(from === 'TRANSFER' ? { transferAccountId: 'bank' } : { categoryId: initialCategory }),
      },
    );
    expect((await open().preview(scope, all)).rows[0]?.drafts[0]?.kind).toBe(from);
    await decide(session, { ...target, kind: 'REVIEWED' });
    await decide(session, { ...target, kind: 'DUPLICATE', keep: true });
    expect((await open().preview(scope, all)).decisionConflicts).toEqual([]);
    state.selections = [
      {
        draftId: target.draftId,
        mode: 'EXPLICIT',
        filter: 'ALL',
        expiresAt,
        decisionVersion: state.decisionVersion,
        groupId: 'old-group',
        basisDigest: 'old-basis',
      },
    ];
    const { version } = await open().preview(scope, all);
    await session.setType(
      scope,
      { ...all, version },
      {
        ...target,
        type: to,
        flow: flow(to),
        ...(to === 'TRANSFER' && { transferAccountId: 'bank' }),
      },
    );
    const result = await open().preview(scope, all);
    const row = result.rows[0]!;
    expect(row.drafts[0]).toMatchObject({
      kind: to,
      amountMinor: flow(to) === 'OUT' ? '-100' : '100',
    });
    expect(row.drafts[0]?.transferAccountId).toBe(to === 'TRANSFER' ? 'bank' : undefined);
    expect(row.drafts[0]?.categoryId).toBe(
      from !== 'TRANSFER' && to !== 'TRANSFER' && flow(from) === flow(to)
        ? initialCategory
        : undefined,
    );
    expect(row.issues).not.toContain('TABLE_TRANSFER_REVIEW');
    expect(row.issues).not.toContain('TABLE_DIRECTION_CONFLICT');
    expect(row.issues).toContain('TOTAL_UNAVAILABLE');
    expect(
      state.decisions.some(
        ({ decision }) => decision.kind === 'REVIEWED' || decision.kind === 'DUPLICATE',
      ),
    ).toBe(false);
    expect(state.matching.some(({ role }) => role === 'TRANSFER_ACCOUNT')).toBe(false);
    expect(state.selections).toEqual([]);
    expect(result.matchingConflicts).toEqual([]);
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

  it('IMP-21 房租改成支出後移除舊單列轉帳與對方帳戶', async () => {
    const payment = row(1, {
      description: '房租',
      positions: [{ sheet: '帳目', row: 2 }],
    });
    const item = draft(payment, {
      issueCodes: ['TABLE_TRANSFER_REVIEW', 'TABLE_DIRECTION_CONFLICT'],
    });
    item.candidateGroups!.push({
      role: 'TRANSFER_ACCOUNT',
      candidates: [
        { target: { kind: 'ACCOUNT', id: 'bank', ownerId: 'owner' }, reason: 'verified' },
      ],
    });
    changeSource([
      { page: 1, rows: [payment, row(2, { disposition: 'subtotal' })], drafts: [item] },
    ]);
    const session = open();
    await control(session, 2);
    const { version, matching } = await session.preview(scope, all);
    await session.applyMatching(scope, {
      ...all,
      version,
      selections: [
        {
          draftIds: ['draft-1'],
          groupId: matching.groups.find(({ role }) => role === 'TRANSFER_ACCOUNT')!.id,
          choice: { kind: 'EXISTING', id: 'bank' },
        },
      ],
    });
    const target = { documentId: 'card', draftId: 'draft-1' };
    await decide(session, { ...target, kind: 'SINGLE_TRANSFER' });
    expect(state.matching.some(({ role }) => role === 'TRANSFER_ACCOUNT')).toBe(true);
    await session.setType(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      {
        ...target,
        type: 'EXPENSE',
        flow: 'OUT',
        categoryId: 'expense',
      },
    );
    const after = await open().preview(scope, all);
    expect(after.rows[0]).toMatchObject({
      title: '房租',
      status: 'READY',
      issues: [],
      drafts: [{ kind: 'EXPENSE' }],
    });
    expect(state.matching.some(({ role }) => role === 'TRANSFER_ACCOUNT')).toBe(false);
    expect(state.decisions.some(({ decision }) => decision.kind === 'SINGLE_TRANSFER')).toBe(false);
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

  it.each(['OUT', 'IN'] as const)('轉帳 %s 必須先存金額，後續修正保留流向與帳戶', async (flow) => {
    const source = row(1, { currency: 'USD' });
    changeSource([
      { page: 1, rows: [source], drafts: [draft(source, { amountMinor: undefined })] },
    ]);
    const session = open();
    const view = reviewView(session);
    const initial = await view.view(scope, screenScope);
    const id = initial.rows[0]!.id;
    const expense = await view.apply(scope, screenScope, initial.version, {
      kind: 'setType',
      id,
      type: 'EXPENSE',
      flow: 'OUT',
      categoryId: 'expense',
    });
    expect(expense.rows[0]).toMatchObject({ type: 'EXPENSE', amount: '' });
    const before = structuredClone(state);
    const transfer = {
      kind: 'setType',
      id,
      type: 'TRANSFER',
      flow,
      transferAccountId: 'bank',
    } as const;
    await expect(view.apply(scope, screenScope, expense.version, transfer)).rejects.toMatchObject({
      status: 400,
      errorCode: 'IMPORT_REVIEW_DECISION_INVALID',
    });
    expect(state).toEqual(before);

    const filled = await view.apply(scope, screenScope, expense.version, {
      kind: 'edit',
      id,
      fields: {
        ...expense.rows[0]!,
        direction: '支出',
        amount: '1.00',
        settlement: '3.00',
      },
    });
    const marked = await view.apply(scope, screenScope, filled.version, transfer);
    const sign = flow === 'OUT' ? '-' : '';
    const ends = flow === 'OUT' ? { from: '現金', to: '銀行' } : { from: '銀行', to: '現金' };
    expect(marked.rows[0]).toMatchObject({
      type: 'TRANSFER',
      flow,
      money: { minor: `${sign}100` },
      transferAccountId: 'bank',
      transfer: ends,
    });

    await view.apply(scope, screenScope, marked.version, {
      kind: 'edit',
      id,
      fields: { ...marked.rows[0]!, direction: '轉帳', amount: '2.00', title: '人工轉帳摘要' },
    });
    const reopened = await reviewView(open()).view(scope, screenScope);
    expect(reopened.rows[0]).toMatchObject({
      title: '人工轉帳摘要',
      type: 'TRANSFER',
      flow,
      money: { minor: `${sign}200` },
      transferAccountId: 'bank',
      transfer: ends,
    });
    const raw = await open().preview(scope, all);
    expect(raw.rows[0]?.drafts[0]?.settlement?.amountMinor).toBe(`${sign}300`);
  });

  it('零元支出拒絕改成流出轉帳並選銀行', async () => {
    const source = row(1, { amountMinor: '0' });
    changeSource([{ page: 1, rows: [source], drafts: [draft(source)] }]);
    const session = open();
    await decide(session, {
      documentId: 'card',
      draftId: 'draft-1',
      kind: 'DETAIL',
      detail: { kind: 'EXPENSE' },
    });
    const view = reviewView(session);
    const before = await view.view(scope, screenScope);
    const unchanged = structuredClone(state);
    await expect(
      view.apply(scope, screenScope, before.version, {
        kind: 'setType',
        id: before.rows[0]!.id,
        type: 'TRANSFER',
        flow: 'OUT',
        transferAccountId: 'bank',
      }),
    ).rejects.toMatchObject({ status: 400, errorCode: 'IMPORT_REVIEW_DECISION_INVALID' });
    expect(state).toEqual(unchanged);
  });

  it.each(['辨識分期繳款', '舊決定空白', '舊決定零元'] as const)(
    '%s 不以一般編輯推算轉帳流向',
    async (scenario) => {
      const legacy = scenario !== '辨識分期繳款';
      const rawAmount = scenario === '舊決定零元' ? '0' : undefined;
      if (legacy) {
        const source = row(1);
        changeSource([
          {
            page: 1,
            rows: [source],
            drafts: [draft(source, { amountMinor: rawAmount })],
          },
        ]);
        const decision = {
          documentId: 'card',
          draftId: 'draft-1',
          kind: 'DETAIL',
          detail: { kind: 'TRANSFER', transferAccountId: 'bank' },
        } as const;
        const basis = new ReviewDecisionBasis(snapshot, new Map([['draft-1', expiresAt]]), now);
        state.decisions = [
          {
            decision,
            basisDigest: basis.get(decision)!.digest,
            expiresAt,
          },
        ];
      } else {
        const pages = documentRecognition.parse(
          {
            pages: [
              {
                page: 1,
                rows: [
                  {
                    row: 1,
                    kind: 'PAYMENT',
                    direction: 'OUT',
                    purchaseDate: '2025-12-01',
                    amount: { value: '1.00', currency: 'TWD' },
                    installment: { current: 2, total: 1 },
                  },
                ],
              },
            ],
          },
          { sourceType: 'PDF', pages: [{ page: 1, png: Buffer.alloc(0) }] },
        )!;
        expect(pages[0]?.rows).toMatchObject([
          { amountMinor: '-100' },
          { reference: '分期 2/1', disposition: 'non-transaction' },
        ]);
        expect(pages[0]?.drafts?.[0]?.amountMinor).toBeUndefined();
        pages[0]!.drafts![0]!.draftId = 'draft-1';
        pages[0]!.drafts![0]!.candidateGroups = draft(row(1)).candidateGroups;
        changeSource(pages);
      }
      const session = open();
      const view = reviewView(session);
      const before = await view.view(scope, screenScope);
      const item = before.rows[0]!;
      expect(item).toMatchObject({ type: 'TRANSFER', flow: null });
      const unchanged = structuredClone(state);
      await expect(
        view.apply(scope, screenScope, before.version, {
          kind: 'edit',
          id: item.id,
          fields: { ...item, direction: '轉帳', amount: '1.00', title: '不得假設流向' },
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(state).toEqual(unchanged);
      const named = await view.apply(scope, screenScope, before.version, {
        kind: 'edit',
        id: item.id,
        fields: { ...item, direction: '轉帳', title: '新摘要', date: '2025-12-02' },
      });
      const edit = named.rows[0]!;
      expect(edit).toMatchObject({
        title: '新摘要',
        date: '2025-12-02',
        amount: item.amount,
        flow: null,
      });
      expect(edit.transferAccountId).toBe(legacy ? 'bank' : undefined);
      if (legacy) expect(edit.transfer).toMatchObject({ from: '', to: '' });

      const expense = await view.apply(scope, screenScope, named.version, {
        kind: 'setType',
        id: item.id,
        type: 'EXPENSE',
        flow: 'OUT',
        categoryId: 'expense',
      });
      const filled = await view.apply(scope, screenScope, expense.version, {
        kind: 'edit',
        id: item.id,
        fields: { ...expense.rows[0]!, direction: '支出', amount: '1.00' },
      });
      const transferred = await view.apply(scope, screenScope, filled.version, {
        kind: 'setType',
        id: item.id,
        type: 'TRANSFER',
        flow: 'OUT',
        transferAccountId: 'bank',
      });
      expect(transferred.rows[0]).toMatchObject({
        money: { minor: '-100' },
        flow: 'OUT',
        transferAccountId: 'bank',
        transfer: { from: '現金', to: '銀行' },
      });
    },
  );

  it.each([
    ['空白金額', undefined, 'TWD'],
    ['零元金額', '0', 'TWD'],
    ['沒有結算額', undefined, undefined],
    ['結算幣別不同', '0', 'USD'],
  ] as const)('%s 的轉帳只保留原結算正負號', async (_label, amountMinor, settlementCurrency) => {
    const source = row(1, { currency: 'USD' });
    changeSource([{ page: 1, rows: [source], drafts: [draft(source, { amountMinor })] }]);
    const session = open();
    const view = reviewView(session);
    const savedSettlement = settlementCurrency
      ? { currency: settlementCurrency, amountMinor: '-300' }
      : undefined;
    await decide(session, {
      kind: 'DETAIL',
      documentId: 'card',
      draftId: 'draft-1',
      detail: { kind: 'TRANSFER', settlement: savedSettlement },
    });
    const before = await view.view(scope, screenScope);
    const item = before.rows[0]!;
    const edit = (settlement: string) =>
      ({
        kind: 'edit',
        id: item.id,
        fields: { ...item, direction: '轉帳', title: '修正後的摘要', settlement },
      }) as const;
    const unchanged = structuredClone(state);
    for (const amount of settlementCurrency === 'TWD' ? ['4.00'] : ['3.00', '4.00']) {
      await expect(
        view.apply(scope, screenScope, before.version, edit(amount)),
      ).rejects.toMatchObject({
        status: 400,
        errorCode: 'VALIDATION_FAILED',
        message: '請先改成支出或收入，再儲存金額',
      });
      expect(state).toEqual(unchanged);
    }
    const edited = await view.apply(
      scope,
      screenScope,
      before.version,
      edit(settlementCurrency === 'TWD' ? '3' : ''),
    );
    expect(edited.rows[0]?.title).toBe('修正後的摘要');
    expect((await open().preview(scope, all)).rows[0]?.drafts[0]?.settlement).toEqual(
      savedSettlement,
    );
    if (settlementCurrency === 'TWD') {
      await view.apply(scope, screenScope, edited.version, edit('0.00'));
      expect((await open().preview(scope, all)).rows[0]?.drafts[0]?.settlement).toMatchObject({
        currency: 'TWD',
        amountMinor: '0',
      });
    }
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

  it.each(['OUT', 'IN'] as const)('IMP-16 選另一帳戶即可確認 %s 轉帳', async (flow) => {
    const source = row(1, { amountMinor: flow === 'OUT' ? '-1500000' : '1500000' });
    changeSource([
      {
        page: 1,
        rows: [source, row(2, { disposition: 'subtotal', amountMinor: source.amountMinor })],
        drafts: [draft(source, { issueCodes: ['RECOGNIZED_PAYMENT_MATCH'] })],
      },
    ]);
    snapshot.documents[0]!.sourceType = 'PDF';
    const session = open();
    await control(session, 2);
    const { version } = await session.preview(scope, all);
    await session.setType(
      scope,
      { ...all, version },
      {
        documentId: 'card',
        draftId: 'draft-1',
        type: 'TRANSFER',
        flow,
        transferAccountId: 'bank',
      },
    );
    const restarted = await open().preview(scope, all);
    expect(restarted.rows[0]?.selectable).toEqual({ explicit: true, allFiltered: false });
    const desktop = reviewView(session);
    const screen = await desktop.view(scope, screenScope);
    await expect(
      desktop.apply(scope, screenScope, screen.version, {
        kind: 'selectPage',
        selected: true,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await session.select(scope, {
      ...all,
      version: restarted.version,
      mode: 'EXPLICIT',
      rows: [pointer(1)],
    });
    const after = await open().preview(scope, all);
    const [out, into] = flow === 'OUT' ? ['cash', 'bank'] : ['bank', 'cash'];
    expect(after.selection.entries).toMatchObject([
      {
        date: '2025-12-01',
        kind: 'TRANSFER',
        movements: [
          { accountId: out, amountMinor: '-1500000' },
          { accountId: into, amountMinor: '1500000' },
        ],
      },
    ]);
    expect(after.selection.totals).toEqual([
      { currency: 'TWD', incomeMinor: '0', expenseMinor: '0' },
    ]);
    const selection = await session.postingSelection(scope, { ...all, version: after.version });
    expect(postingGroups(selection)[0]?.entries).toMatchObject([
      {
        account: { id: out },
        toAccount: { id: into },
        amount: 1500000,
      },
    ]);
    selection.groups[0]?.summary.entries[0]?.movements.reverse();
    expect(() => postingGroups(selection)).toThrow();
  });

  /** 轉出辨識為繳款。轉入保留一般收入線索，兩筆分別位於兩份文件。 */
  function pairSource({
    amountMinor = '1500000',
    currency = 'TWD',
    date = '2025-12-04',
    accountId = 'bank',
  } = {}) {
    const debit = row(1, { amountMinor: '-1500000' });
    const credit = row(2, { amountMinor, currency });
    const creditDraft = draft(credit, {
      date,
      purchaseDate: date,
    });
    creditDraft.candidateGroups![0]!.candidates = [
      { target: { kind: 'ACCOUNT', id: accountId, ownerId: 'owner' }, reason: 'verified' },
    ];
    creditDraft.candidateGroups!.pop();
    const doc = (documentId: string, source: SourceRow, item: DraftInput) => ({
      documentId,
      pageCount: 1,
      expiresAt,
      pages: [{ page: 1, rows: [source], drafts: [item] }],
    });
    snapshot = reviewPages(scope, 1, [
      doc('card', debit, draft(debit, { issueCodes: ['RECOGNIZED_PAYMENT_MATCH'] })),
      doc('bank', credit, creditDraft),
    ]);
    state.sourceVersion = 1;
  }

  async function pairControls(session: ImportReviewSession) {
    for (const [documentId, expectedMinor] of [
      ['card', '-1500000'],
      ['bank', '1500000'],
    ] as const)
      await decide(session, {
        kind: 'CONTROL',
        origin: 'MANUAL',
        documentId,
        reason: '核對帳單',
        control: { kind: 'NET', currency: 'TWD', expectedMinor },
      });
  }

  const pairEnds = [
    { documentId: 'card', draftId: 'draft-1', otherDraftId: 'draft-2' },
    { documentId: 'bank', draftId: 'draft-2', otherDraftId: 'draft-1' },
  ] as const;

  it('桌機在文件篩選內配對另一文件，可看到兩端並從全部文件明選整組', async () => {
    pairSource();
    for (let i = 1; i <= 12; i++) addReviewRow(String(-100 - i), 'cash');
    snapshot = {
      ...snapshot,
      documents: [
        ...snapshot.documents.filter(({ documentId }) => documentId !== 'bank'),
        snapshot.documents.find(({ documentId }) => documentId === 'bank')!,
      ],
    };
    const session = open();
    await pairControls(session);
    const desktop = reviewView(session);
    const filtered = { ...screenScope, documentId: 'card' };
    const initial = await desktop.view(scope, filtered);
    expect(initial.rows[0]).toMatchObject({
      accountId: 'cash',
      transferCandidates: [{ id: 'draft-2', kind: 'PAIR', account: '銀行', dayGap: 3 }],
    });
    const paired = await desktop.apply(scope, filtered, initial.version, {
      kind: 'pairTransfer',
      id: 'card:1',
      otherDraftId: 'draft-2',
    });
    expect(paired.rows[0]).toMatchObject({
      transfer: { kind: 'PAIR', from: '現金', to: '銀行' },
      canSelectGroup: false,
    });
    expect(paired.rows[0]?.groupMembers?.map(({ id, documentId }) => [id, documentId])).toEqual([
      ['card:1', 'card'],
      ['bank:2', 'bank'],
    ]);
    const allDocuments = await desktop.view(scope, screenScope);
    expect(allDocuments.rows.some(({ id }) => id === 'bank:2')).toBe(false);
    const selected = await desktop.apply(scope, screenScope, allDocuments.version, {
      kind: 'selectGroup',
      id: 'card:1',
      selected: true,
    });
    expect(selected.selection.expected).toBe(1);
    const nextPage = { ...screenScope, page: 2 };
    const second = await desktop.view(scope, nextPage);
    const undone = await desktop.apply(scope, nextPage, second.version, {
      kind: 'unlinkTransfer',
      id: 'bank:2',
    });
    expect(undone.selection.expected).toBe(0);
  });

  it('跨頁的單列轉帳仍須通過接續列複核', async () => {
    const debit = row(1);
    const continued = row(2, {
      positions: [{ page: 2, row: 1 }],
      amountMinor: undefined,
      disposition: 'continuation',
    });
    changeSource([
      {
        page: 1,
        rows: [debit],
        drafts: [
          draft(debit, {
            rowOrdinals: [1, 2],
            issueCodes: ['CONTINUATION_REVIEW_REQUIRED', 'RECOGNIZED_TRANSFER_MATCH'],
          }),
        ],
      },
      { page: 2, rows: [continued, row(3, { disposition: 'subtotal' })] },
    ]);
    const session = open();
    await control(session, 3);
    const target = { documentId: 'card', draftId: 'draft-1' };
    await session.setType(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      {
        ...target,
        type: 'TRANSFER',
        flow: 'OUT',
        transferAccountId: 'bank',
      },
    );
    const pending = await open().preview(scope, all);
    expect(pending.rows[0]?.issues).toEqual(['CONTINUATION_REVIEW_REQUIRED']);
    expect(pending.rows[0]?.selectable.explicit).toBe(false);
    await decide(session, { ...target, kind: 'REVIEWED' });
    const checked = await open().preview(scope, all);
    expect(checked.rows.slice(0, 2).map(({ selectable }) => selectable.explicit)).toEqual([
      true,
      true,
    ]);
    await session.select(scope, {
      ...all,
      version: checked.version,
      mode: 'EXPLICIT',
      rows: [pointer(1), pointer(2)],
    });
    expect((await open().preview(scope, all)).selection.entries).toMatchObject([
      {
        kind: 'TRANSFER',
        sources: [pointer(1), pointer(2)],
      },
    ]);
  });

  it.each(['cash', 'other', 'temporary', 'proposed'])('單列轉帳拒絕對方帳戶 %s', async (id) => {
    catalog.accounts = [
      ...catalog.accounts,
      { ...catalog.accounts[1]!, id: 'temporary', isTemporary: true },
      { ...catalog.accounts[1]!, id: 'other', ownerId: 'other-user' },
    ];
    const session = open();
    const { version } = await session.preview(scope, all);
    const before = structuredClone(state);
    await expect(
      session.setType(
        scope,
        { ...all, version },
        {
          documentId: 'card',
          draftId: 'draft-1',
          type: 'TRANSFER',
          flow: 'OUT',
          transferAccountId: id,
        },
      ),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_DECISION_INVALID' });
    expect(state).toEqual(before);
  });

  it('單列可手動更正帳戶衝突，來源猜測的對方帳戶不預選', async () => {
    const input = statement(1);
    input.drafts![0]!.candidateGroups!.push({
      role: 'TRANSFER_ACCOUNT',
      candidates: [
        { target: { kind: 'ACCOUNT', id: 'cash', ownerId: 'owner' }, reason: 'verified' },
      ],
      selection: { candidateIndex: 0, reason: 'verified' },
    });
    changeSource([input]);
    const session = open();
    await control(session, 2);
    const before = await session.preview(scope, all);
    expect(before.rows[0]?.issues).toContain('IMPORT_MATCH_CONFLICT');
    await session.setType(
      scope,
      { ...all, version: before.version },
      {
        documentId: 'card',
        draftId: 'draft-1',
        type: 'TRANSFER',
        flow: 'OUT',
        transferAccountId: 'bank',
      },
    );
    expect((await open().preview(scope, all)).rows[0]).toMatchObject({
      status: 'READY',
      drafts: [{ accountId: 'cash', transferAccountId: 'bank' }],
    });

    const inferred = statement(1);
    inferred.drafts![0]!.candidateGroups!.push({
      role: 'TRANSFER_ACCOUNT',
      candidates: [
        { target: { kind: 'ACCOUNT', id: 'bank', ownerId: 'owner' }, reason: 'verified' },
      ],
      selection: { candidateIndex: 0, reason: 'verified' },
    });
    changeSource([inferred], 2);
    state.decisions = [];
    const reopened = open();
    const reloaded = await reopened.preview(scope, all);
    expect(reloaded.rows[0]?.drafts[0]?.transferAccountId).toBe('bank');
    const display = await reviewView(reopened).view(scope, screenScope);
    expect(display.rows[0]?.transferAccountId).toBeUndefined();
  });

  it.each(pairEnds)('已知單列轉帳的另一端可從 $documentId 解除', async (target) => {
    pairSource();
    const session = open();
    await pairControls(session);
    await session.setType(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      {
        ...pairEnds[1],
        type: 'TRANSFER',
        flow: 'IN',
        transferAccountId: 'cash',
      },
    );
    const confirmed = await open().preview(scope, all);
    expect(confirmed.rows[0]?.issues).toContain('POSSIBLE_DUPLICATE');
    expect(confirmed.rows[0]?.issues).not.toContain('TRANSFER_MATCH_REQUIRED');
    await decide(session, { ...pairEnds[0], kind: 'REVIEWED' });
    await decide(session, { ...pairEnds[0], kind: 'DUPLICATE', keep: true });
    await session.unlinkTransfer(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      target,
    );
    const after = await open().preview(scope, all);
    expect(after.rows.every(({ issues }) => issues.includes('TRANSFER_MATCH_REQUIRED'))).toBe(true);
    expect(
      state.decisions.some(
        ({ decision }) => decision.kind === 'REVIEWED' || decision.kind === 'DUPLICATE',
      ),
    ).toBe(false);
  });

  it.each(pairEnds)('解除 $documentId 的配對時保留第 3 列的單列轉帳', async (target) => {
    pairSource();
    const session = open();
    await session.pairTransfer(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      target,
    );
    const credit = target.draftId === 'draft-1';
    const third = row(3, { amountMinor: credit ? '1500000' : '-1500000' });
    const item = draft(third);
    item.candidateGroups![0]!.candidates = [
      {
        target: { kind: 'ACCOUNT', id: credit ? 'bank' : 'cash', ownerId: 'owner' },
        reason: 'verified',
      },
    ];
    const added = reviewPages(scope, 2, [
      {
        documentId: 'another',
        pageCount: 1,
        expiresAt,
        pages: [{ page: 1, rows: [third], drafts: [item] }],
      },
    ]);
    snapshot = {
      ...snapshot,
      version: 2,
      documents: [...snapshot.documents, ...added.documents],
      drafts: [...snapshot.drafts, ...added.drafts],
      sourceRows: [...snapshot.sourceRows, ...added.sourceRows],
    };
    state.sourceVersion = 2;
    const otherAccount = credit ? 'cash' : 'bank';
    await session.setType(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      {
        documentId: 'another',
        draftId: 'draft-3',
        type: 'TRANSFER',
        flow: credit ? 'IN' : 'OUT',
        transferAccountId: otherAccount,
      },
    );
    const before = await session.preview(scope, all);
    expect(
      before.rows
        .find(({ documentId }) => documentId === target.documentId)
        ?.duplicates.map(({ id }) => id),
    ).toContain('draft-3');
    await session.unlinkTransfer(scope, { ...all, version: before.version }, target);
    expect(state.decisions.some(({ decision }) => decision.kind === 'TRANSFER')).toBe(false);
    const after = await open().preview(scope, all);
    expect(
      after.rows.find(({ documentId }) => documentId === 'another')?.drafts[0]?.transferAccountId,
    ).toBe(otherAccount);
  });

  it.each(pairEnds)('IMP-15 可從 $documentId 配對、明選和解除', async (target) => {
    pairSource();
    const session = open();
    await pairControls(session);
    const before = await session.preview(scope, all);
    expect(before.rows.map(({ transferCandidates }) => transferCandidates)).toEqual([
      ['draft-2'],
      ['draft-1'],
    ]);
    await session.pairTransfer(scope, { ...all, version: before.version }, target);
    for (const end of pairEnds) {
      await decide(session, { ...end, kind: 'REVIEWED' });
      await decide(session, { ...end, kind: 'DUPLICATE', keep: true });
    }
    const paired = await open().preview(scope, ready);
    expect(paired.rows).toHaveLength(2);
    for (const item of paired.rows) {
      expect(item).toMatchObject({
        transferCandidates: [],
        drafts: [{ kind: 'TRANSFER' }],
        selectable: { explicit: true, allFiltered: false },
      });
      expect(item.issues).not.toContain('TRANSFER_MATCH_REQUIRED');
    }
    await session.select(scope, { ...ready, version: paired.version, mode: 'ALL_FILTERED' });
    const bulk = await open().preview(scope, ready);
    expect(bulk.selectedRows).toEqual([]);
    await session.select(scope, {
      ...ready,
      version: bulk.version,
      mode: 'EXPLICIT',
      rows: [pointer(1), pointer(2, 'bank')],
    });
    const selected = await open().preview(scope, all);
    expect((await open().preview(scope, ready)).selection.entries).toMatchObject([
      {
        kind: 'TRANSFER',
        date: '2025-12-01',
        amountMinor: '1500000',
        movements: [
          { accountId: 'cash', amountMinor: '-1500000' },
          { accountId: 'bank', amountMinor: '1500000' },
        ],
      },
    ]);
    expect(state.selections).toHaveLength(2);
    expect(
      state.matching.find(({ draftId, role }) => draftId === 'draft-1' && role === 'CATEGORY')
        ?.value.kind,
    ).toBe('DEFER');
    await session.unlinkTransfer(scope, { ...all, version: selected.version }, target);
    const after = await open().preview(scope, all);
    expect(after.rows.every(({ issues }) => issues.includes('TRANSFER_MATCH_REQUIRED'))).toBe(true);
    expect(after.decisionConflicts).toEqual([]);
    expect(state.decisions.map(({ decision }) => decision.kind)).toEqual(['CONTROL', 'CONTROL']);
    expect(state.selections).toEqual([]);
  });

  it.each(['連結', '略過'] as const)('正式轉帳的%s只對有效候選生效', async (action) => {
    pairSource();
    const reference = {
      id: 'prior',
      origin: 'EXISTING',
      ledgerId: 'ledger',
      visibleTo: 'owner',
      accountId: 'cash',
      transferAccountId: 'bank',
      transactionType: 'TRANSFER',
      currency: 'TWD',
      amountMinor: '-1500000',
      transferEvidence: {
        at: new Date('2025-12-06T16:00:00Z'),
        cents: 1500000,
        ...(action === '略過' && { batchDisposition: 'CREATED' as const }),
      },
    } as const;
    references = () => [reference];
    const session = open();
    await pairControls(session);
    const target = pairEnds[1];
    const before = await session.preview(scope, all);
    expect(before.rows[1]?.existingTransferCandidates).toEqual(['prior']);
    if (action === '略過') {
      await session.setDecision(scope, {
        ...all,
        version: before.version,
        decision: { ...target, kind: 'SKIP', skipped: true, existingId: 'prior' },
      });
      expect((await open().preview(scope, all)).rows[1]?.status).toBe('SKIPPED');
      references = () => [];
      expect((await open().preview(scope, all)).rows[1]?.issues).toContain(
        'TRANSFER_DUPLICATE_CHANGED',
      );
    } else {
      await session.linkTransfer(
        scope,
        { ...all, version: before.version },
        { ...target, existingId: 'prior' },
      );
      const next = await open().preview(scope, all);
      expect(next.rows[1]?.selectable).toEqual({ explicit: true, allFiltered: false });
      await session.select(scope, {
        ...all,
        version: next.version,
        mode: 'EXPLICIT',
        rows: [pointer(2, 'bank')],
      });
      const confirmed = await open().preview(scope, all);
      expect(confirmed.selection.entries).toEqual([]);
      expect(confirmed.selection.links).toEqual([
        { transactionId: 'prior', sources: [pointer(2, 'bank')] },
      ]);
    }
  });

  function addReviewRow(
    amountMinor: string,
    accountId: string,
    date = '2025-12-04',
    receipt = false,
  ) {
    const ordinal = snapshot.drafts.length + 1;
    const source = row(ordinal, { amountMinor, ...(receipt && { disposition: 'receipt-paid' }) });
    const item = draft(source, { date });
    item.candidateGroups![0]!.candidates[0] = {
      target: { kind: 'ACCOUNT', id: accountId, ownerId: 'owner' },
      reason: 'verified',
    };
    const documentId = `doc-${ordinal}`;
    const version = snapshot.version + 1;
    const next = reviewPages(scope, version, [
      {
        documentId,
        pageCount: 1,
        expiresAt,
        pages: [{ page: 1, rows: [source], drafts: [item] }],
      },
    ]);
    snapshot = {
      ...snapshot,
      version,
      documents: [...snapshot.documents, ...next.documents],
      drafts: [...snapshot.drafts, ...next.drafts],
      sourceRows: [...snapshot.sourceRows, ...next.sourceRows],
    };
    state.sourceVersion = version;
    return { documentId, draftId: `draft-${ordinal}`, ordinal };
  }

  function formalReference(transferAccountId = 'bank'): ReconciliationReference {
    return {
      id: 'prior',
      origin: 'EXISTING',
      ledgerId: 'ledger',
      visibleTo: 'owner',
      accountId: 'cash',
      transferAccountId,
      transactionType: 'TRANSFER',
      currency: 'TWD',
      amountMinor: '-1500000',
      transferEvidence: { at: new Date('2025-12-03T16:00:00Z'), cents: 1500000 },
    };
  }

  async function linkPrior(
    session: ImportReviewSession,
    target: { documentId: string; draftId: string },
  ) {
    return session.linkTransfer(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      { ...target, existingId: 'prior' },
    );
  }

  it('B1：選帳戶仍提示同端既有轉帳', async () => {
    pairSource();
    references = () => [formalReference('other')];
    const session = open();
    await typeAt(session, pairEnds[0], 'TRANSFER', 'bank');
    expect((await open().preview(scope, all)).rows[0]?.existingTransferCandidates).toContain(
      'prior',
    );
  });

  it('B1：配對只能連結兩端相符的交易', async () => {
    pairSource();
    let reference = formalReference('other');
    references = () => [reference];
    const session = open();
    const pair = async () =>
      session.pairTransfer(
        scope,
        {
          ...all,
          version: (await session.preview(scope, all)).version,
        },
        { ...pairEnds[0], existingId: 'prior' },
      );
    await expect(pair()).rejects.toMatchObject({ status: 400 });
    reference = {
      ...formalReference(),
      transferEvidence: {
        at: new Date('2025-12-08T00:00:00Z'),
        cents: 1500000,
      },
    };
    await expect(pair()).rejects.toMatchObject({ status: 400 });
    reference = formalReference();
    await expect(pair()).resolves.toBeUndefined();
  });

  it('B3：獨立費用與連結互斥', async () => {
    pairSource();
    references = () => [formalReference()];
    const session = open();
    const fee = {
      ...pairEnds[0],
      kind: 'DETAIL' as const,
      detail: {
        fee: {
          currency: 'TWD',
          amountMinor: '1500000',
          included: false,
          draftId: 'draft-2',
        },
      },
    };
    await decide(session, fee);
    await expect(linkPrior(session, pairEnds[1])).rejects.toMatchObject({ status: 400 });
    await decide(session, fee, true);
    await linkPrior(session, pairEnds[1]);
    await expect(decide(session, fee)).rejects.toMatchObject({ status: 400 });
  });

  it.each(['SKIP', 'ROW_SKIP', 'DUPLICATE'] as const)(
    'B4：%s 略過時移除連結，取消略過也不還原',
    async (kind) => {
      pairSource();
      references = () => [formalReference()];
      const session = open();
      await linkPrior(session, pairEnds[1]);
      await decide(session, { ...pairEnds[1], kind: 'REVIEWED' });
      const skip =
        kind === 'DUPLICATE'
          ? { ...pairEnds[1], kind, keep: false }
          : kind === 'ROW_SKIP'
            ? { documentId: 'bank', kind, ordinal: 2, skipped: true }
            : { ...pairEnds[1], kind, skipped: true };
      await decide(session, skip);
      expect((await open().preview(scope, all)).rows[1]?.status).toBe('SKIPPED');
      expect(
        state.decisions.some(
          ({ decision }) =>
            decision.kind === 'REVIEWED' ||
            (decision.kind === 'DETAIL' && decision.detail.linkedTransferId === 'prior'),
        ),
      ).toBe(false);
      await decide(session, skip, true);
      expect((await open().preview(scope, all)).rows[1]?.issues).toContain('POSSIBLE_DUPLICATE');
      await expect(linkPrior(session, pairEnds[0])).resolves.toBeUndefined();
    },
  );

  it('B4：失效的連結釋出交易，兩個連結再次相符時兩列都受阻', async () => {
    pairSource();
    references = () => [formalReference()];
    const session = open();
    await linkPrior(session, pairEnds[1]);
    const correction = {
      ...pairEnds[1],
      kind: 'CORRECTION' as const,
      values: { amountMinor: '1400000' },
    };
    await decide(session, correction);
    await linkPrior(session, pairEnds[0]);
    await decide(session, correction, true);
    const after = await open().preview(scope, all);
    for (const row of after.rows) expect(row.issues).toContain('TRANSFER_MATCH_REQUIRED');
    expect(after.selection.links).toEqual([]);
  });

  it('B7：手改一般列日期後可還原 957aaf84 的選取', async () => {
    const session = open();
    await control(session, 2);
    await decide(session, {
      documentId: 'card',
      draftId: 'draft-1',
      kind: 'CORRECTION',
      values: { date: '2025-12-19' },
    });
    await session.select(scope, {
      ...all,
      version: (await session.preview(scope, all)).version,
      mode: 'EXPLICIT',
      rows: [pointer(1)],
    });
    const baseline = '98082716d00d3a96685d27f87126775cda65eea0af6a84ea273747fef6b00b3e';
    expect(state.selections[0]?.basisDigest).toBe(baseline);
    state.selections[0]!.basisDigest = baseline;
    const restarted = await open().preview(scope, all);
    expect(restarted.selection.counts.plannedEntries).toBe(1);
    expect(restarted.rows[0]?.drafts[0]).not.toHaveProperty('transferDates');
  });

  async function typeAt(
    session: ImportReviewSession,
    target: { documentId: string; draftId: string },
    type: 'TRANSFER' | 'EXPENSE',
    transferAccountId?: string,
  ) {
    await session.setType(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      {
        ...target,
        type,
        flow: 'OUT',
        transferAccountId,
      },
    );
  }

  it('審查 1：配對保留同日同端副本提示，保留兩筆後解除擋件', async () => {
    pairSource();
    const copy = addReviewRow('1500000', 'bank');
    const session = open();
    await session.pairTransfer(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      pairEnds[0],
    );
    const get = (view: Awaited<ReturnType<typeof session.preview>>, id: string) =>
      view.rows.find(({ draftIds }) => draftIds.includes(id))!;
    const preview = await open().preview(scope, all);
    expect(get(preview, copy.draftId).duplicates.map(({ id }) => id)).toContain('draft-2');
    expect(get(preview, 'draft-2').issues).toContain('POSSIBLE_DUPLICATE');
    expect(get(preview, 'draft-1').issues).toContain('TRANSFER_PARTNER_NEEDS_REVIEW');
    await decide(session, { ...pairEnds[1], kind: 'DUPLICATE', keep: true });
    await decide(session, { ...copy, kind: 'DUPLICATE', keep: true });
    const kept = await open().preview(scope, all);
    expect(get(kept, 'draft-2').issues).not.toContain('POSSIBLE_DUPLICATE');
    expect(get(kept, copy.draftId).issues).not.toContain('POSSIBLE_DUPLICATE');
  });

  it.each(['CORRECTION', 'ROW_CORRECTION'] as const)(
    '審查 2：%s 改方向清除單列決定，原方向可改金額',
    async (kind) => {
      pairSource();
      const session = open();
      const target = pairEnds[0];
      await typeAt(session, target, 'TRANSFER', 'bank');
      await decide(session, { ...target, kind: 'CORRECTION', values: { amountMinor: '-1400000' } });
      expect((await open().preview(scope, all)).rows[0]?.drafts[0]?.transferAccountId).toBe('bank');
      await decide(session, { ...target, kind: 'REVIEWED' });
      await decide(session, { ...target, kind: 'DUPLICATE', keep: true });
      const values = { amountMinor: '1400000' };
      await decide(
        session,
        kind === 'CORRECTION'
          ? { ...target, kind, values }
          : { kind, documentId: target.documentId, ordinal: 1, values, reason: '更正流向' },
      );
      const after = await open().preview(scope, all);
      expect(after.rows[0]?.drafts[0]?.transferAccountId).toBeUndefined();
      expect(after.rows[0]?.issues).toContain('TRANSFER_MATCH_REQUIRED');
      expect(
        state.decisions.some(
          ({ decision }) => decision.kind === 'REVIEWED' || decision.kind === 'DUPLICATE',
        ),
      ).toBe(false);
    },
  );

  it.each(['零', '來源列零', '移除更正', '金額大小'] as const)(
    'A1/A2：%s 更正後清除已過時的轉帳核對決定',
    async (change) => {
      pairSource();
      const session = open();
      const target = pairEnds[0];
      const reversed = {
        ...target,
        kind: 'CORRECTION' as const,
        values: { amountMinor: '1500000' },
      };
      const counterpart = change === '移除更正' ? addReviewRow('-1500000', 'bank') : pairEnds[1];
      if (change === '移除更正') {
        await decide(session, reversed);
        await session.setType(
          scope,
          { ...all, version: (await session.preview(scope, all)).version },
          {
            ...target,
            type: 'TRANSFER',
            flow: 'IN',
            transferAccountId: 'bank',
          },
        );
      } else await typeAt(session, target, 'TRANSFER', 'bank');
      for (const end of [target, counterpart]) {
        await decide(session, { ...end, kind: 'REVIEWED' });
        await decide(session, { ...end, kind: 'DUPLICATE', keep: true });
      }
      if (change === '移除更正') await decide(session, reversed, true);
      else if (change === '來源列零')
        await decide(session, {
          kind: 'ROW_CORRECTION',
          documentId: target.documentId,
          ordinal: 1,
          values: { amountMinor: '0' },
          reason: '更正金額',
        });
      else
        await decide(session, {
          ...target,
          kind: 'CORRECTION',
          values: { amountMinor: change === '零' ? '0' : '-1400000' },
        });
      const after = await open().preview(scope, all);
      expect(after.rows[0]?.drafts[0]?.transferAccountId).toBe(
        change === '金額大小' ? 'bank' : undefined,
      );
      expect(after.decisionConflicts).toEqual([]);
      if (change === '零') {
        await decide(session, reversed);
        expect(
          (await open().preview(scope, all)).rows[0]?.drafts[0]?.transferAccountId,
        ).toBeUndefined();
      }
    },
  );

  it.each(['配對', '選帳戶'] as const)('A4：%s 的來源端在同文件比對商家', async (mode) => {
    pairSource();
    const bank = snapshot.documents[1]!;
    const bankDraft = draft(bank.rows[0]!, { date: '2025-12-04' });
    bankDraft.candidateGroups![0]!.candidates[0] = {
      target: { kind: 'ACCOUNT', id: 'bank', ownerId: 'owner' },
      reason: 'verified',
    };
    bankDraft.candidateGroups!.pop();
    const rows = [1, 3, 4].map((ordinal, index) =>
      row(ordinal, {
        amountMinor: '-1500000',
        description: ['商家 A', '商家 B', '商家 Ａ'][index],
      }),
    );
    snapshot = reviewPages(scope, 1, [
      {
        documentId: 'card',
        pageCount: 1,
        expiresAt,
        pages: [
          {
            page: 1,
            rows,
            drafts: rows.map((source, index) =>
              draft(source, {
                issueCodes: index === 0 ? ['RECOGNIZED_PAYMENT_MATCH'] : [],
              }),
            ),
          },
        ],
      },
      {
        documentId: 'bank',
        pageCount: 1,
        expiresAt,
        pages: [
          {
            page: 1,
            rows: [...bank.rows],
            drafts: [bankDraft],
          },
        ],
      },
    ]);
    const session = open();
    if (mode === '配對')
      await session.pairTransfer(
        scope,
        { ...all, version: (await session.preview(scope, all)).version },
        pairEnds[0],
      );
    else await typeAt(session, pairEnds[0], 'TRANSFER', 'bank');
    const reviewed = (await open().preview(scope, all)).rows.find(({ draftIds }) =>
      draftIds.includes('draft-1'),
    )!;
    expect(reviewed.duplicates.map(({ id }) => id)).toContain('draft-4');
    expect(reviewed.duplicates.map(({ id }) => id)).not.toContain('draft-3');
  });

  it('審查 3：獨立費用列與轉帳互斥，轉帳可附另一列費用', async () => {
    pairSource();
    const fee = addReviewRow('-1500000', 'cash');
    const session = open();
    const cost = { currency: 'TWD', amountMinor: '1500000', included: false };
    await decide(session, {
      ...pairEnds[1],
      kind: 'DETAIL',
      detail: { fee: { ...cost, draftId: 'draft-1' } },
    });
    await expect(
      session.pairTransfer(
        scope,
        { ...all, version: (await session.preview(scope, all)).version },
        pairEnds[0],
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(typeAt(session, pairEnds[0], 'TRANSFER', 'bank')).rejects.toMatchObject({
      status: 400,
    });
    await decide(session, { ...pairEnds[1], kind: 'DETAIL', detail: {} });
    await typeAt(session, pairEnds[0], 'TRANSFER', 'bank');
    await expect(
      decide(session, {
        ...pairEnds[1],
        kind: 'DETAIL',
        detail: { fee: { ...cost, draftId: 'draft-1' } },
      }),
    ).rejects.toMatchObject({ status: 400 });
    await decide(session, { ...fee, kind: 'DETAIL', detail: { kind: 'FEE' } });
    await decide(session, {
      ...pairEnds[0],
      kind: 'DETAIL',
      detail: { kind: 'TRANSFER', fee: { ...cost, draftId: fee.draftId } },
    });
    expect((await open().preview(scope, all)).rows[0]?.issues).not.toContain(
      'SEPARATE_FEE_SOURCE_REQUIRED',
    );
  });

  it('審查 4：單列自身只比同日，另選帳戶可跨 3 天，排除收據', async () => {
    pairSource();
    const same = addReviewRow('-1500000', 'cash', '2025-12-01');
    const late = addReviewRow('-1500000', 'cash', '2025-12-04');
    const receipt = addReviewRow('1500000', 'bank', '2025-12-04', true);
    const session = open();
    await typeAt(session, pairEnds[0], 'TRANSFER', 'bank');
    const result = (await open().preview(scope, all)).rows[0]!.duplicates.map(({ id }) => id);
    expect(result).toEqual(expect.arrayContaining(['draft-2', same.draftId]));
    expect(result).not.toContain(late.draftId);
    expect(result).not.toContain(receipt.draftId);
  });

  it.each(['SKIP', 'ROW_SKIP', 'DUPLICATE'] as const)(
    '審查 5：%s 略過一端時清除整組，取消略過不恢復',
    async (kind) => {
      pairSource();
      const session = open();
      const target = pairEnds[1];
      await session.pairTransfer(
        scope,
        { ...all, version: (await session.preview(scope, all)).version },
        target,
      );
      for (const end of pairEnds) {
        await decide(session, { ...end, kind: 'REVIEWED' });
        await decide(session, { ...end, kind: 'DUPLICATE', keep: true });
      }
      const skip =
        kind === 'DUPLICATE'
          ? { ...target, kind, keep: false }
          : kind === 'ROW_SKIP'
            ? { kind, documentId: target.documentId, ordinal: 2, skipped: true }
            : { ...target, kind, skipped: true };
      await decide(session, skip);
      expect(
        (await open().preview(scope, all)).rows.find(({ draftIds }) =>
          draftIds.includes(target.draftId),
        )?.status,
      ).toBe('SKIPPED');
      expect(
        state.decisions.some(
          ({ decision }) =>
            decision.kind === 'TRANSFER' ||
            decision.kind === 'REVIEWED' ||
            (decision.kind === 'DUPLICATE' && decision.keep),
        ),
      ).toBe(false);
      expect((await open().preview(scope, all)).rows[0]?.issues).toContain(
        'TRANSFER_MATCH_REQUIRED',
      );
      await decide(session, skip, true);
      expect(state.decisions.some(({ decision }) => decision.kind === 'TRANSFER')).toBe(false);
    },
  );

  it.each(['改種類', '改帳戶', '更正方向'] as const)(
    '審查 6：%s 清除單列轉帳對端的核對決定',
    async (change) => {
      pairSource();
      const session = open();
      catalog.accounts = [...catalog.accounts, { ...catalog.accounts[0]!, id: 'wallet' }];
      await typeAt(session, pairEnds[0], 'TRANSFER', 'bank');
      await decide(session, { ...pairEnds[1], kind: 'REVIEWED' });
      await decide(session, { ...pairEnds[1], kind: 'DUPLICATE', keep: true });
      if (change === '更正方向')
        await decide(session, {
          ...pairEnds[0],
          kind: 'CORRECTION',
          values: { amountMinor: '1500000' },
        });
      else if (change === '改帳戶') await typeAt(session, pairEnds[0], 'TRANSFER', 'wallet');
      else await typeAt(session, pairEnds[0], 'EXPENSE');
      expect(
        state.decisions.some(
          ({ decision }) =>
            'draftId' in decision &&
            decision.draftId === 'draft-2' &&
            (decision.kind === 'REVIEWED' || decision.kind === 'DUPLICATE'),
        ),
      ).toBe(false);
    },
  );

  it('審查 7：已有轉帳端的保留兩筆改為略過後，另一端不同筆可續辦', async () => {
    pairSource();
    const third = addReviewRow('-1500000', 'cash', '2025-12-02');
    const session = open();
    await decide(session, { ...third, kind: 'DETAIL', detail: { kind: 'TRANSFER' } });
    await decide(session, { ...third, kind: 'DUPLICATE', keep: false });
    await decide(session, { ...pairEnds[1], kind: 'DUPLICATE', keep: true });
    expect((await open().preview(scope, all)).decisionConflicts).toEqual([]);
  });

  it('審查 7：沒有轉帳候選時沿用 957aaf84 的摘要', () => {
    const review: ReconciliationReview = {
      rows: [
        {
          documentId: 'doc-a',
          ordinal: 1,
          source: row(1),
          title: '',
          draftIds: ['current'],
          drafts: [],
          status: 'DUPLICATE',
          statuses: ['DUPLICATE'],
          issues: [],
          duplicates: [
            {
              id: 'older',
              documentId: 'doc-b',
              origin: 'SAME_BATCH',
              reasons: ['SAME_TRANSACTION'],
              details: { amountMinor: '-100' },
            },
          ],
          transferCandidates: [],
          existingTransferCandidates: [],
          refundCandidates: [],
        },
      ],
      documents: [],
      counts: { sourceRows: 1, drafts: 1, plannedEntries: 0 },
      statusCounts: {
        READY: 0,
        NEEDS_DATA: 0,
        DUPLICATE: 1,
        NEEDS_MATCH: 0,
        RECONCILIATION_ISSUE: 0,
        SKIPPED: 0,
        POSTED: 0,
        UNDONE: 0,
      },
      entries: [],
      links: [],
      totals: [],
    };
    expect(duplicateBasis('proof', 'current', review)).toBe(
      '9ee4a46fe5482db9f682d70fca6a338a568aaac1a4ec846b34717ffbf99387ed',
    );
  });

  it.each([2, 3])('固定種子操作 %i 列，轉帳方向及來源占用一致', async (count) => {
    pairSource();
    const targets: { documentId: string; draftId: string }[] = [...pairEnds];
    if (count === 3) targets.push(addReviewRow('1500000', 'bank', '2025-12-05'));
    let withReference = false;
    references = () => (withReference ? [formalReference()] : []);
    const session = open();
    await pairControls(session);
    await session.pairTransfer(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      pairEnds[0],
    );
    let seed = 41218;
    const draw = (size: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 16) % size;
    };
    let transfers = 0;
    for (let step = 0; step < 42; step++) {
      if (step === 10) withReference = true;
      const before = await open().preview(scope, all);
      expect(before.rows).toHaveLength(count);
      await session.select(scope, {
        ...all,
        version: before.version,
        mode: 'EXPLICIT',
        rows: before.rows
          .filter(({ selectable }) => selectable.explicit)
          .map(({ documentId, ordinal }) => ({ documentId, ordinal })),
      });
      const checked = await open().preview(scope, all);
      const used = new Set<string>();
      for (const entry of checked.selection.entries) {
        if (entry.kind === 'TRANSFER') {
          transfers++;
          expect(entry.movements).toHaveLength(2);
          expect(entry.movements.map(({ amountMinor }) => amountMinor)).toEqual([
            `-${entry.amountMinor}`,
            entry.amountMinor,
          ]);
          const accounts = entry.movements.map((item) =>
            'accountId' in item ? item.accountId : undefined,
          );
          expect(accounts).not.toContain(undefined);
          expect(new Set(accounts).size).toBe(2);
        }
        for (const source of entry.sources) {
          const key = JSON.stringify(source);
          expect(used.has(key)).toBe(false);
          used.add(key);
        }
      }
      for (const link of checked.selection.links) {
        expect(link.transactionId).toBe('prior');
        for (const source of link.sources) {
          const key = JSON.stringify(source);
          expect(used.has(key)).toBe(false);
          used.add(key);
        }
      }
      const index = draw(count);
      const target = targets[index]!;
      const request = { ...all, version: checked.version };
      const other = targets[(index + 1) % count]!;
      const actions = [
        () => session.pairTransfer(scope, request, { ...target, otherDraftId: other.draftId }),
        () => typeAt(session, target, 'TRANSFER', index === 0 ? 'bank' : 'cash'),
        () =>
          decide(session, {
            ...target,
            kind: 'CORRECTION',
            values: { amountMinor: ['1500000', '-1500000', '0'][draw(3)]! },
          }),
        () => decide(session, { ...target, kind: 'SKIP', skipped: true }),
        () => decide(session, { ...target, kind: 'SKIP', skipped: false }),
        () => typeAt(session, target, 'EXPENSE'),
        () => session.unlinkTransfer(scope, request, target),
        () => linkPrior(session, target),
      ];
      try {
        await actions[draw(actions.length)]!();
      } catch (error) {
        expect(error).toMatchObject({ status: 400 });
      }
    }
    expect(transfers).toBeGreaterThan(0);
  });

  it.each([
    { amountMinor: '-1500000' },
    { amountMinor: '1499999' },
    { accountId: 'cash' },
    { date: '2025-12-07' },
    { currency: 'USD' },
  ])('核心拒絕偽造配對 %j', async (changes) => {
    pairSource(changes);
    const session = open();
    const { version } = await session.preview(scope, all);
    const before = structuredClone(state);
    await expect(
      session.pairTransfer(scope, { ...all, version }, pairEnds[0]),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_DECISION_INVALID' });
    expect(state).toEqual(before);
  });

  it.each([{ amountMinor: '1400000' }, { date: '2025-12-10' }])(
    '更正轉入端 %j 會同次清理無效配對',
    async (values) => {
      pairSource();
      const session = open();
      await pairControls(session);
      const { version } = await session.preview(scope, all);
      await session.pairTransfer(scope, { ...all, version }, pairEnds[1]);
      for (const target of pairEnds) {
        await decide(session, { ...target, kind: 'REVIEWED' });
        await decide(session, { ...target, kind: 'DUPLICATE', keep: true });
      }
      const readyView = await session.preview(scope, ready);
      await session.select(scope, {
        ...ready,
        version: readyView.version,
        mode: 'EXPLICIT',
        rows: [pointer(1), pointer(2, 'bank')],
      });
      await decide(session, { ...pairEnds[1], kind: 'CORRECTION', values });
      const after = await open().preview(scope, all);
      expect(after.rows).toHaveLength(2);
      expect(after.rows[1]?.drafts[0]).toMatchObject(values);
      expect(after.decisionConflicts).toEqual([]);
      expect(state.decisions.map(({ decision }) => decision.kind).sort()).toEqual([
        'CONTROL',
        'CONTROL',
        'CORRECTION',
      ]);
      expect(state.selections).toEqual([]);
    },
  );

  it.each(pairEnds)('修改已配對的 $documentId 種類會清理整組', async (target) => {
    pairSource();
    const session = open();
    await pairControls(session);
    await session.pairTransfer(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      target,
    );
    for (const end of pairEnds) {
      await decide(session, { ...end, kind: 'REVIEWED' });
      await decide(session, { ...end, kind: 'DUPLICATE', keep: true });
    }
    const before = await session.preview(scope, ready);
    await session.select(scope, {
      ...ready,
      version: before.version,
      mode: 'EXPLICIT',
      rows: [pointer(1), pointer(2, 'bank')],
    });
    await session.setType(
      scope,
      { ...all, version: (await session.preview(scope, all)).version },
      {
        ...target,
        type: 'EXPENSE',
        flow: 'OUT',
        categoryId: 'expense',
      },
    );
    const after = await open().preview(scope, all);
    expect(
      after.rows.find(({ documentId }) => documentId === target.documentId)?.drafts[0]?.kind,
    ).toBe('EXPENSE');
    expect(after.decisionConflicts).toEqual([]);
    expect(
      state.decisions.some(({ decision }) =>
        ['TRANSFER', 'REVIEWED', 'DUPLICATE'].includes(decision.kind),
      ),
    ).toBe(false);
    expect(state.selections).toEqual([]);
  });

  it('轉帳候選的名稱改變或新增時，重新核對「不同筆」', async () => {
    pairSource();
    const session = open();
    const keep = { documentId: 'bank', draftId: 'draft-2', kind: 'DUPLICATE', keep: true } as const;
    await decide(session, keep);
    expect((await open().preview(scope, all)).decisionConflicts).toEqual([]);
    await decide(session, {
      documentId: 'card',
      draftId: 'draft-1',
      kind: 'DETAIL',
      detail: { merchant: '更正繳款名稱' },
    });
    expect((await open().preview(scope, all)).decisionConflicts).toEqual([keep]);
    await decide(session, keep);
    const extra = row(3, { amountMinor: '-1500000' });
    const more = reviewPages(scope, 2, [
      {
        documentId: 'another',
        pageCount: 1,
        expiresAt,
        pages: [{ page: 1, rows: [extra], drafts: [draft(extra)] }],
      },
    ]);
    snapshot = {
      ...snapshot,
      version: more.version,
      documents: [...snapshot.documents, ...more.documents],
      drafts: [...snapshot.drafts, ...more.drafts],
      sourceRows: [...snapshot.sourceRows, ...more.sourceRows],
    };
    state.sourceVersion = 2;
    // 新列為一般支出時，只有另一端表明繳款或轉帳才列為候選。
    expect((await open().preview(scope, all)).decisionConflicts).toEqual([]);
    await decide(session, {
      documentId: 'another',
      draftId: 'draft-3',
      kind: 'DETAIL',
      detail: { kind: 'TRANSFER' },
    });
    const after = await open().preview(scope, all);
    expect(after.decisionConflicts).toEqual([keep]);
    expect(after.rows.find(({ documentId }) => documentId === 'bank')?.transferCandidates).toEqual([
      'draft-1',
      'draft-3',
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
    expect(lock).toHaveBeenCalledTimes(1);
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
    expect(lock).toHaveBeenCalledTimes(2);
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

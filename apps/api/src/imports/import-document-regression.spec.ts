/** 以本機辨識替身與實際暫存、核對和選取服務重現合送缺陷。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { PrismaService } from '../prisma/prisma.service';
import {
  ImportDocumentService,
  type OfflineDocumentBatchRecognizer,
  type OfflineDocumentRecognizer,
} from './import-document.service';
import { postingGroups } from './import-posting-plan';
import { createStagedReviewSession } from './import-review-staging';
import { rowId } from './import-review-view';
import { ImportReviewViewService } from './import-review-view.service';
import { ImportStagingService } from './import-staging.service';
import type {
  DocumentScope,
  DraftInput,
  DraftValues,
  ImportPage,
  SourceRow,
} from './import-staging.types';
import { makePdf } from './import-test-pdf.fixture-spec';

jest.setTimeout(45_000);

const date = '2020-03-06';
const amountMinor = '-80000';
const currency = 'TWD';
const issue = 'CONTINUATION_REVIEW_REQUIRED';
const query = { filter: 'all', documentId: '', page: 1 } as const;
const all = { filter: 'ALL' } as const;

function row(page: number, ordinal: number, fields: Partial<SourceRow> = {}): SourceRow {
  return {
    ordinal,
    reference: String(ordinal),
    disposition: 'keep',
    positions: [{ page, row: ordinal }],
    amountMinor,
    currency,
    ...fields,
  };
}

function draft(source: SourceRow, fields: Partial<DraftInput> = {}): DraftInput {
  return {
    date,
    amountMinor: source.amountMinor,
    currency: source.currency,
    rowOrdinals: [source.ordinal],
    issueCodes: [],
    ...fields,
  };
}

function fragment(page: number, ordinal = 1): ImportPage {
  const source = row(page, ordinal, {
    disposition: 'continuation',
    reference: page === 1 ? 'B06' : 'B06+',
    amountMinor: page === 1 ? undefined : amountMinor,
  });
  return { page, rows: [source], drafts: [draft(source, { date: page === 1 ? date : undefined })] };
}

// 權限和辨識為替身。選取及入帳計畫使用正式服務與各案例獨立的暫存。
describe('T14 合送與續行回歸', () => {
  const owner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
  const testTime = Date.UTC(2026, 11, 21);
  let now: number;
  const clock = () => now;
  const cash = randomUUID();
  const expense = randomUUID();
  let root: string;
  let role: 'OWNER' | 'VIEWER';
  let staging: ImportStagingService;
  let service: ImportDocumentService;
  let review: ReturnType<typeof createStagedReviewSession>;
  let view: ImportReviewViewService;
  let scope: DocumentScope;
  let expenseStatement: boolean;
  let recognize: jest.Mock<
    ReturnType<OfflineDocumentBatchRecognizer>,
    Parameters<OfflineDocumentBatchRecognizer>
  >;
  let recognizeSingle: jest.Mock<
    ReturnType<OfflineDocumentRecognizer>,
    Parameters<OfflineDocumentRecognizer>
  >;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-t14-review-'));
    role = 'OWNER';
    expenseStatement = false;
    const prisma = {
      ledgerMember: { findUnique: () => ({ role }) },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    initializeGenerationMarker({ root, generation: 't14-review' });
    staging = new ImportStagingService({ root, generation: 't14-review', clock }, prisma);
    now = testTime - 86_400_000;
    await staging.onModuleInit();
    now = testTime;
    recognize = jest.fn(({ pages }) => pages.map(({ page }, index) => fragment(page, index + 1)));
    recognizeSingle = jest.fn(({ page }) => fragment(page, page));
    service = new ImportDocumentService(
      staging,
      prisma,
      recognizeSingle,
      64,
      clock,
      (input, expiresAt) => staging.decodePreview(input, expiresAt),
      recognize,
      undefined,
      true,
    );
    review = createStagedReviewSession(staging, {
      canEdit: () => role === 'OWNER',
      clock,
      readLedgerCurrency: () => currency,
      references: () => [],
      hints: () =>
        expenseStatement ? [{ documentId: scope.documentId, direction: 'EXPENSE' }] : [],
      readCatalog: () => ({
        accounts: [
          {
            id: cash,
            ownerId: owner.uploaderId,
            name: '現金',
            type: 'CASH',
            institutionId: null,
            isTemporary: false,
          },
        ],
        categories: [{ id: expense, ledgerId: owner.ledgerId, name: '旅費', type: 'EXPENSE' }],
      }),
    });
    view = new ImportReviewViewService(staging, review, () => false);
    const { id: batchId } = (await staging.mutate(
      { action: 'create', scope: owner },
      randomUUID(),
    )) as { id: string };
    const batch = { ...owner, batchId };
    const { version } = (await staging.batch(batch)) as { version: number };
    const incoming = await staging.receive(batch, Readable.from([makePdf([{}, {}])]));
    try {
      const { documentId } = (await staging.upload(
        batch,
        version,
        'PDF',
        incoming,
        randomUUID(),
      )) as { documentId: string };
      scope = { ...batch, documentId };
    } finally {
      await staging.discard(incoming.fileId);
    }
    expect(await service.drain()).toBe(1);
  });

  afterEach(async () => {
    service.close();
    await staging.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });

  async function approve(
    plan?: number[],
    stillAuthorized?: () => Promise<boolean>,
  ): Promise<string> {
    if (!(await service.preview(scope))) {
      await service.resume(scope);
      expect(await service.drain()).toBe(1);
    }
    const { version } = (await service.preview(scope))!;
    expect(await service.confirm(scope, version, [0, 1], true, stillAuthorized, plan)).toBe(true);
    return version;
  }

  async function rows(): Promise<SourceRow[]> {
    return (
      (await staging.collection(scope, 'source-rows', { page: 1, limit: 100 })) as {
        items: SourceRow[];
      }
    ).items;
  }

  async function storedDrafts() {
    return (
      (await staging.collection(scope, 'drafts', { page: 1, limit: 100 })) as {
        items: {
          id: string;
          sourceOrdinals: number[];
          amountMinor?: string;
          issueCodes: string[];
          recognized: DraftValues;
          correction: DraftValues;
        }[];
      }
    ).items;
  }

  const snapshot = () => review.preview(scope, all);

  async function match(draftId?: string): Promise<void> {
    const { version, matching } = await snapshot();
    await review.applyMatching(scope, {
      ...all,
      version,
      selections: matching.groups.flatMap(({ id, role, drafts }) => {
        const draftIds = drafts
          .map((item) => item.draftId)
          .filter((id) => !draftId || id === draftId);
        return draftIds.length
          ? [
              {
                groupId: id,
                draftIds,
                choice: { kind: 'EXISTING' as const, id: role === 'ACCOUNT' ? cash : expense },
              },
            ]
          : [];
      }),
    });
  }

  async function total(expectedMinor: string): Promise<void> {
    const { version } = await snapshot();
    await review.setDecision(scope, {
      ...all,
      version,
      decision: {
        kind: 'CONTROL',
        documentId: scope.documentId,
        origin: 'MANUAL',
        reason: '合計測試',
        control: { kind: 'NET', currency, expectedMinor },
      },
    });
  }

  async function selectBulk() {
    const current = await view.view(scope, query);
    return view.apply(scope, query, current.version, { kind: 'selectScope' });
  }

  async function reviewRow(ordinal: number) {
    const current = await view.view(scope, query);
    return view.apply(scope, query, current.version, {
      kind: 'reviewIndividually',
      id: rowId({ ...scope, ordinal }),
    });
  }

  async function selectRow(ordinal: number, grouped = false) {
    const current = await view.view(scope, query);
    return view.apply(scope, query, current.version, {
      kind: grouped ? 'selectGroup' : 'select',
      id: rowId({ ...scope, ordinal }),
      selected: true,
    });
  }

  async function expectPosting(ordinal: number, positions: number, grouped = false) {
    await selectRow(ordinal, grouped);
    const { version } = await snapshot();
    const groups = postingGroups(await review.postingSelection(scope, { ...all, version }));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries).toHaveLength(1);
    expect(groups[0]!.entries[0]).toMatchObject({ amount: 80000, date, type: 'EXPENSE' });
    expect(groups[0]!.sources.flatMap((source) => source.positions)).toHaveLength(positions);
  }

  it.each([{ plan: [1, 1] }, { plan: 'malformed' }])(
    '撤回同意時忽略已失效的計畫 $plan',
    async ({ plan }) => {
      let revoked = false;
      const version = await approve([1, 1], async () => {
        if (!revoked && recognize.mock.calls.length === 1) {
          revoked = true;
          expect(
            await service.confirm(
              scope,
              version,
              [],
              false,
              undefined,
              plan as unknown as number[],
            ),
          ).toBe(false);
        }
        return true;
      });
      expect(await service.drain()).toBe(1);
      expect(revoked).toBe(true);
      expect(recognize).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['batch', 'single'])('憑證查驗期間失去編輯權時不送出 %s 頁面', async (mode) => {
    let checks = 0;
    await approve(mode === 'batch' ? [2] : undefined, async () => {
      await Promise.resolve();
      if (++checks === (mode === 'batch' ? 2 : 1)) role = 'VIEWER';
      return true;
    });
    expect(await service.drain()).toBe(1);
    role = 'OWNER';
    expect(recognize).not.toHaveBeenCalled();
    expect(recognizeSingle).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('交付後失去編輯權時拒絕採用回覆', async () => {
    recognize.mockImplementationOnce(({ pages }) => {
      role = 'VIEWER';
      return pages.map(({ page }, index) => fragment(page, index + 1));
    });
    await approve([2]);
    await service.drain();
    role = 'OWNER';
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([]);
  });

  it('回覆第 2 頁的列若只指向第 1 頁，整次採用 0 頁', async () => {
    recognize.mockReturnValueOnce([fragment(1), { page: 2, rows: [row(1, 2)] }]);
    await approve([2]);
    expect(await service.drain()).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it('核可呼叫開始後補上的漏審頁不算已審', async () => {
    const { version } = (await service.preview(scope))!;
    const reviewedPages = [0];
    const confirmation = service.confirm(scope, version, reviewedPages, true, undefined, [2]);
    reviewedPages.push(1);
    expect(await confirmation).toBe(false);
  });

  it.each(['currency', 'amountMinor'] as const)(
    '尾列來源缺 %s 時保留兩筆待核對草稿',
    async (field) => {
      const tail = fragment(2);
      delete tail.rows[0]![field];
      recognize.mockReturnValueOnce([fragment(1)]).mockReturnValueOnce([tail]);
      await approve([1, 1]);
      await service.drain();
      const drafts = await storedDrafts();
      expect(drafts).toHaveLength(2);
      for (const item of drafts) expect(item.issueCodes).toContain(issue);
    },
  );

  it('非頁首且資料完整的 Other+ 維持原草稿', async () => {
    const head = fragment(1);
    const ordinary = row(2, 2, { reference: 'Other+' });
    head.rows.push(row(1, 2, { reference: 'R' }));
    recognize
      .mockReturnValueOnce([head])
      .mockReturnValueOnce([{ page: 2, rows: [row(2, 1), ordinary], drafts: [draft(ordinary)] }]);
    await approve([1, 1]);
    await service.drain();
    const drafts = await storedDrafts();
    const standalone = drafts.find(({ sourceOrdinals }) => sourceOrdinals[0] === 4);
    expect(standalone).toBeDefined();
    expect(standalone!.issueCodes).not.toContain(issue);
  });

  it('續行尾列逐筆複核並明選後可入帳，缺日期時仍擋住', async () => {
    const headWithAmount = fragment(1);
    headWithAmount.rows[0]!.amountMinor = amountMinor;
    headWithAmount.drafts![0]!.amountMinor = amountMinor;
    const other = fragment(2);
    other.rows[0]!.reference = 'OTHER+';
    recognize.mockReturnValueOnce([headWithAmount]).mockReturnValueOnce([other]);
    await approve([1, 1]);
    await service.drain();
    const [head, tail] = (await snapshot()).rows;
    const initial = await view.view(scope, query);
    const displayedTail = initial.rows.find(({ id }) => id === rowId(tail!));
    expect(displayedTail).toMatchObject({
      canEdit: true,
      canSkip: true,
      canReviewIndividually: true,
    });
    expect(displayedTail?.reasons).toContain('跨頁交易待核對，請逐筆複核');
    await view.apply(scope, query, initial.version, {
      kind: 'skip',
      id: rowId(head!),
      skipped: true,
    });
    await match(tail!.draftIds[0]);
    await total('-160000');
    expect((await snapshot()).documents[0]?.checks[0]?.status).toBe('MATCHED');
    await reviewRow(2);
    await expect(selectRow(2)).rejects.toMatchObject({
      errorCode: 'IMPORT_REVIEW_SELECTION_INVALID',
    });
    const { version } = await snapshot();
    await review.setDecision(scope, {
      ...all,
      version,
      decision: {
        kind: 'CORRECTION',
        documentId: scope.documentId,
        draftId: tail!.draftIds[0]!,
        values: { date },
      },
    });
    await reviewRow(2);
    expect((await selectBulk()).selection.expected).toBe(0);
    await expectPosting(2, 1);
  });

  it('續行草稿各多引用一列時，入帳計畫仍為 0 筆', async () => {
    const head = fragment(1);
    head.rows[0]!.amountMinor = amountMinor;
    head.rows.push(row(1, 2, { disposition: 'page-footer', amountMinor: undefined }));
    head.drafts = [draft(head.rows[0]!, { rowOrdinals: [1, 2] })];
    const tail = fragment(2, 2);
    tail.rows.unshift(row(2, 1, { disposition: 'header', amountMinor: undefined }));
    tail.drafts = [draft(tail.rows[1]!, { rowOrdinals: [1, 2] })];
    recognize.mockReturnValueOnce([head]).mockReturnValueOnce([tail]);
    await approve([1, 1]);
    await service.drain();
    await match();
    await total('-160000');
    expect((await snapshot()).documents[0]?.checks[0]?.status).toBe('MATCHED');
    const bulk = await selectBulk();
    expect(bulk.selection.expected).toBe(0);
    const drafts = await storedDrafts();
    expect(drafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceOrdinals: [1, 2] }),
        expect.objectContaining({ sourceOrdinals: [3, 4] }),
      ]),
    );
    expect(drafts).toHaveLength(2);
    for (const item of drafts) expect(item.issueCodes).toContain(issue);
  });

  it.each([false, true])('B06 合併後保留 2 處來源，有帳單總額=%s', async (hasTotal) => {
    await approve([1, 1]);
    await service.drain();
    await match();
    if (hasTotal) {
      await total(amountMinor);
      expect((await selectBulk()).selection.expected).toBe(1);
    } else {
      expect((await view.view(scope, query)).rows[0]?.canReviewIndividually).toBe(true);
      await reviewRow(1);
      expect((await selectBulk()).selection.expected).toBe(0);
    }
    await expectPosting(1, 2, true);
  });

  it('尾列缺草稿，配對與填入總額後仍無整批入帳計畫', async () => {
    expenseStatement = true;
    const tail = fragment(2);
    delete tail.drafts;
    recognize.mockReturnValueOnce([fragment(1)]).mockReturnValueOnce([tail]);
    await approve([1, 1]);
    expect(await service.drain()).toBe(1);
    await match();
    await total(amountMinor);
    expect((await selectBulk()).selection.expected).toBe(0);
    const drafts = (await storedDrafts()).sort(
      (left, right) => left.sourceOrdinals[0]! - right.sourceOrdinals[0]!,
    );
    expect(drafts).toMatchObject([{ sourceOrdinals: [1] }, { sourceOrdinals: [2], amountMinor }]);
    expect(drafts[0]!.amountMinor).toBeUndefined();
    for (const item of drafts) expect(item.issueCodes).toContain(issue);
  });

  it.each(['staging.correctDraft', 'review.setDecision'] as const)(
    '經 %s 更正的頭列與尾列分開待核對',
    async (method) => {
      expenseStatement = true;
      await approve([1]);
      expect(await service.drain()).toBe(1);
      const [head] = await storedDrafts();
      const values = { amountMinor: '-79900' };
      if (method === 'staging.correctDraft') {
        const job = await staging.claim(scope);
        await staging.correctDraft(job, head!.id, values);
        await staging.pause(job);
      } else {
        const { version } = await snapshot();
        await review.setDecision(scope, {
          ...all,
          version,
          decision: { kind: 'CORRECTION', documentId: scope.documentId, draftId: head!.id, values },
        });
      }
      const [corrected] = await storedDrafts();
      await approve([1]);
      expect(await service.drain()).toBe(1);
      expect((await snapshot()).decisionConflicts).toEqual([]);
      const drafts = await storedDrafts();
      expect(drafts).toHaveLength(2);
      expect(drafts.find(({ id }) => id === head!.id)).toEqual(corrected);
      const tail = drafts.find(({ id }) => id !== head!.id);
      expect(tail).toMatchObject({ sourceOrdinals: [2], amountMinor });
      for (const item of drafts) expect(item.issueCodes).toContain(issue);
      await match();
      await total('-159900');
      const reviewed = await snapshot();
      expect(reviewed.decisionConflicts).toEqual([]);
      expect(reviewed.rows.find(({ ordinal }) => ordinal === 1)?.drafts[0]).toMatchObject(values);
      expect((await selectBulk()).selection.expected).toBe(0);
    },
  );

  it.each([
    { label: '商家', fields: { title: '測試商家' }, detail: { merchant: '測試商家' } },
    {
      label: '結算金額',
      fields: { settlement: '799' },
      detail: { settlement: { currency, amountMinor: '-79900' } },
    },
  ])('桌機只改 $label 時保留兩筆待核對草稿與原決定', async ({ fields, detail }) => {
    expenseStatement = true;
    await approve([1]);
    expect(await service.drain()).toBe(1);
    const current = await view.view(scope, query);
    const { id, title, date, amount, account, category } = current.rows[0]!;
    await view.apply(scope, query, current.version, {
      kind: 'edit',
      id,
      fields: {
        title,
        date,
        amount,
        account,
        category,
        direction: '支出',
        keepDuplicate: false,
        ...fields,
      },
    });
    const before = (await staging.readReviewState(scope)).decisions;
    expect(before).toMatchObject([
      { decisionKind: 'DETAIL', value: detail, requiresReview: false },
    ]);
    expect((await snapshot()).rows[0]?.drafts[0]).toMatchObject(detail);

    await approve([1]);
    expect(await service.drain()).toBe(1);
    const reviewed = await snapshot();
    expect(reviewed.decisionConflicts).toEqual([]);
    expect(reviewed.rows[0]?.drafts[0]).toMatchObject(detail);
    expect((await staging.readReviewState(scope)).decisions).toEqual(before);
    const drafts = await storedDrafts();
    expect(drafts.map(({ sourceOrdinals }) => sourceOrdinals).sort()).toEqual([[1], [2]]);
    for (const item of drafts) expect(item.issueCodes).toContain(issue);
    await match();
    await total(amountMinor);
    expect((await selectBulk()).selection.expected).toBe(0);
  });

  it('頭列來源的人工更正仍有效，頭尾分開待核對', async () => {
    await approve([1]);
    expect(await service.drain()).toBe(1);
    const { version } = await snapshot();
    const values = { amountMinor: '-79900' };
    await review.setDecision(scope, {
      ...all,
      version,
      decision: {
        kind: 'ROW_CORRECTION',
        documentId: scope.documentId,
        ordinal: 1,
        values,
        reason: '依來源更正',
      },
    });
    const before = (await staging.readReviewState(scope)).decisions;
    expect(before).toMatchObject([
      {
        subjectKind: 'SOURCE_ROW',
        subjectId: 1,
        decisionKind: 'ROW_CORRECTION',
        value: values,
        requiresReview: false,
      },
    ]);

    await approve([1]);
    expect(await service.drain()).toBe(1);
    const drafts = await storedDrafts();
    expect(drafts.map(({ sourceOrdinals }) => sourceOrdinals).sort()).toEqual([[1], [2]]);
    for (const item of drafts) expect(item.issueCodes).toContain(issue);
    expect((await staging.readReviewState(scope)).decisions).toEqual(before);
    const reviewed = await snapshot();
    expect(reviewed.decisionConflicts).toEqual([]);
    expect(reviewed.rows[0]?.source.amountMinor).toBeUndefined();
    expect(reviewed.rows[0]?.issues).not.toContain('SOURCE_DATA_REQUIRED');
  });

  it.each(['ACCOUNT', 'CATEGORY'] as const)(
    '只有 %s 配對時仍合併，可重新配對及複核',
    async (matchingRole) => {
      expenseStatement = true;
      await approve([1]);
      expect(await service.drain()).toBe(1);
      const [head] = await storedDrafts();
      const { version, matching } = await snapshot();
      const group = matching.groups.find((candidate) => candidate.role === matchingRole)!;
      await review.applyMatching(scope, {
        ...all,
        version,
        selections: [
          {
            groupId: group.id,
            draftIds: [head!.id],
            choice: { kind: 'EXISTING', id: matchingRole === 'ACCOUNT' ? cash : expense },
          },
        ],
      });
      expect((await staging.readReviewState(scope)).decisions).toMatchObject([
        { decisionKind: 'MATCH', role: matchingRole, requiresReview: false },
      ]);

      await approve([1]);
      expect(await service.drain()).toBe(1);
      expect(await storedDrafts()).toMatchObject([
        { id: head!.id, amountMinor, sourceOrdinals: [1, 2] },
      ]);
      expect((await staging.readReviewState(scope)).decisions).toMatchObject([
        { decisionKind: 'MATCH', role: matchingRole, requiresReview: true },
      ]);
      await match();
      const rematched = await snapshot();
      expect(rematched.matching.pendingDraftIds).toEqual([]);
      expect(rematched.matchingConflicts).toEqual([]);
      await reviewRow(1);
      expect((await selectBulk()).selection.expected).toBe(0);
      await expectPosting(1, 2, true);
    },
  );

  it('頭列只有逐筆複核時仍可合併，合併前的複核失效', async () => {
    await approve([1]);
    await service.drain();
    const [head] = await storedDrafts();
    const { version } = await snapshot();
    const decision = { kind: 'REVIEWED', documentId: scope.documentId, draftId: head!.id } as const;
    await review.setDecision(scope, { ...all, version, decision });
    await approve([1]);
    await service.drain();
    const [merged] = await storedDrafts();
    expect(merged).toMatchObject({ id: head!.id, amountMinor, sourceOrdinals: [1, 2] });
    expect(merged!.issueCodes).not.toContain(issue);
    expect(merged!.issueCodes).not.toContain('RECOGNITION_CHANGED');
    await match();
    await total(amountMinor);
    expect((await snapshot()).decisionConflicts).toContainEqual(decision);
    await expect(selectRow(1, true)).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    // 總額已相符，仍須提供重做複核的操作，否則這筆無法入帳。
    expect((await view.view(scope, query)).rows[0]?.canReviewIndividually).toBe(true);
    const reviewed = await reviewRow(1);
    expect(reviewed.rows[0]?.canReviewIndividually).toBe(false);
    expect((await snapshot()).decisionConflicts).toEqual([]);
    await expectPosting(1, 2, true);
  });

  it('缺總額時複核，補上相符總額後可重做失效的複核', async () => {
    const source = row(1, 1);
    recognize.mockReturnValueOnce([
      { page: 1, rows: [source], drafts: [draft(source)] },
      { page: 2, rows: [row(2, 2, { disposition: 'page-footer', amountMinor: undefined })] },
    ]);
    await approve([2]);
    await service.drain();
    await match();
    await reviewRow(1);
    await total(amountMinor);
    const stale = (await view.view(scope, query)).rows[0];
    expect(stale).toMatchObject({ canReviewIndividually: true, selection: 'none' });
    const reviewed = await reviewRow(1);
    expect(reviewed.rows[0]?.canReviewIndividually).toBe(false);
    await expectPosting(1, 1);
  });

  it('同次完整 B06 即使草稿另引用頁尾，也可依相符總額入帳', async () => {
    const head = fragment(1);
    const tail = fragment(2, 3);
    head.rows.push(row(1, 2, { disposition: 'page-footer', amountMinor: undefined }));
    delete head.drafts;
    tail.drafts = [draft(tail.rows[0]!, { rowOrdinals: [1, 2, 3] })];
    recognize.mockReturnValueOnce([head, tail]);
    await approve([2]);
    await service.drain();
    await match();
    await total(amountMinor);
    expect((await selectBulk()).selection.expected).toBe(1);
    expect((await storedDrafts())[0]?.issueCodes).not.toContain(issue);
  });
});

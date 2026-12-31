/** 以虛構資料驗證審核服務與隔離 SQLite 一起重啟。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { ImportDocumentService } from './import-document.service';
import type { ImportMatchingCatalog } from './import-matching.service';
import type { ReconciliationReference } from './import-reconciliation.types';
import { createStagedReviewSession, type StagedReviewSessionInputs } from './import-review-staging';
import type { ReviewDecision } from './import-review-session.types';
import { IMPORT_STAGING_OPTIONS, ImportStagingService } from './import-staging.service';
import { DAY, type BatchScope, type DraftInput, type SourceRow } from './import-staging.types';
import { makePdf } from './import-test-pdf.fixture-spec';

const owner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
const cash = randomUUID();
const bank = randomUUID();
const expense = randomUUID();
const all = { filter: 'ALL' } as const;
const ready = { filter: 'READY' } as const;
const initial = Date.UTC(2026, 11, 18);

function row(ordinal: number, overrides: Partial<SourceRow> = {}): SourceRow {
  return {
    ordinal,
    reference: `synthetic-${ordinal}`,
    disposition: 'keep',
    positions: [{ sheet: 'CSV', row: ordinal }],
    currency: 'TWD',
    amountMinor: String(-100 - ordinal),
    ...overrides,
  };
}

function draft(source: SourceRow, ordinal = source.ordinal): DraftInput {
  return {
    date: new Date(Date.UTC(2020, 0, ordinal)).toISOString().slice(0, 10),
    amountMinor: source.amountMinor,
    currency: source.currency,
    rowOrdinals: [source.ordinal],
    issueCodes: [],
  };
}

// 每例用新的隔離目錄。關閉工作執行緒後重建服務，再由同一資料庫讀回。
describe('T09 審核 SQLite 接線', () => {
  let root: string;
  let staging: ImportStagingService;
  let review: ReturnType<typeof createStagedReviewSession>;
  let now: number;
  let role: string;
  let scope: BatchScope;
  let catalog: ImportMatchingCatalog;
  let references: ReconciliationReference[];
  let proposalDocuments: string[];
  const write = jest.fn();
  const recognize = jest.fn();
  const prisma = {
    ledgerMember: { findUnique: jest.fn() },
    ledger: { findUnique: () => ({ archivedAt: null }) },
    transaction: { create: write },
    account: { create: write },
    category: { create: write },
  };

  function session(
    overrides: Partial<Pick<StagedReviewSessionInputs, 'canEdit' | 'hasPostedReceiptSource'>> = {},
  ) {
    return createStagedReviewSession(staging, {
      canEdit: () => role === 'OWNER' || role === 'EDITOR',
      clock: () => now,
      readCatalog: () => catalog,
      readLedgerCurrency: () => 'TWD',
      references: () => references,
      hints: () =>
        proposalDocuments.map((documentId) => ({
          documentId,
          direction: 'EXPENSE',
          account: {
            name: '旅行卡',
            type: 'CREDIT_CARD',
            institutionId: 'taishin',
            sourceKey: 'fixture-card',
          },
          categoryName: '旅費',
        })),
      ...overrides,
    });
  }

  async function start(generation = 'session-fixture'): Promise<void> {
    const module = await Test.createTestingModule({
      providers: [
        ImportStagingService,
        { provide: IMPORT_STAGING_OPTIONS, useValue: { root, generation, clock: () => now } },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    staging = module.get(ImportStagingService);
    await staging.onModuleInit();
    review = session();
  }

  async function restart(): Promise<void> {
    await staging.onModuleDestroy();
    await start();
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-t09d1-'));
    initializeGenerationMarker({ root, generation: 'session-fixture' });
    now = initial;
    role = 'OWNER';
    references = [];
    proposalDocuments = [];
    catalog = {
      accounts: [
        {
          id: cash,
          ownerId: owner.uploaderId,
          name: '現金',
          type: 'CASH',
          institutionId: null,
          isTemporary: false,
        },
        {
          id: bank,
          ownerId: owner.uploaderId,
          name: '銀行',
          type: 'BANK',
          institutionId: 'taishin',
          isTemporary: false,
        },
      ],
      categories: [{ id: expense, ledgerId: owner.ledgerId, name: '支出', type: 'EXPENSE' }],
    };
    prisma.ledgerMember.findUnique.mockImplementation(() => (role ? { role } : null));
    write.mockClear();
    recognize.mockClear();
    await start();
    const { id } = (await staging.mutate({ action: 'create', scope: owner }, randomUUID())) as {
      id: string;
    };
    scope = { ...owner, batchId: id };
  });

  afterEach(async () => {
    await staging.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
    expect(write).toHaveBeenCalledTimes(0);
    expect(recognize).toHaveBeenCalledTimes(0);
  });

  async function upload(pages?: number) {
    const { version } = (await staging.batch(scope)) as { version: number };
    const contents = pages
      ? makePdf(Array.from({ length: pages }, () => ({})))
      : Buffer.from('name,amount\nsynthetic,50\n');
    const file = await staging.receive(scope, Readable.from([contents]));
    const { documentId } = (await staging.upload(
      scope,
      version,
      pages ? 'PDF' : 'CSV',
      file,
      randomUUID(),
    )) as { documentId: string };
    return { ...scope, documentId };
  }

  async function statement(count: number, category = true) {
    const doc = await upload();
    const rows = Array.from({ length: count }, (_, index) => row(index + 1));
    const amount = rows.reduce((sum, data) => sum + BigInt(data.amountMinor!), 0n);
    await staging.publishPage(await staging.claim(doc), {
      page: 1,
      rows: [...rows, row(count + 1, { disposition: 'subtotal', amountMinor: String(amount) })],
      drafts: rows.map((source) => ({
        ...draft(source),
        candidateGroups: category
          ? [
              {
                role: 'ACCOUNT',
                candidates: [
                  {
                    target: { kind: 'ACCOUNT', id: cash, ownerId: owner.uploaderId },
                    reason: 'VERIFIED',
                  },
                ],
                selection: { candidateIndex: 0, reason: 'VERIFIED' },
              },
              {
                role: 'CATEGORY',
                candidates: [
                  {
                    target: { kind: 'CATEGORY', id: expense, ledgerId: owner.ledgerId },
                    reason: 'VERIFIED',
                  },
                ],
                selection: { candidateIndex: 0, reason: 'VERIFIED' },
              },
            ]
          : [],
      })),
    });
    return doc.documentId;
  }

  async function decide(decision: ReviewDecision, remove = false): Promise<void> {
    const { version } = await review.preview(scope, all);
    await review.setDecision(scope, { ...all, version, decision, remove });
  }

  async function control(documentId: string, subtotal: number): Promise<void> {
    await decide({
      kind: 'CONTROL',
      documentId,
      origin: 'SOURCE',
      control: { kind: 'NET', currency: 'TWD', subtotalOrdinals: [subtotal] },
    });
  }

  async function matchAccounts(choice: 'EXISTING' | 'PROPOSAL' | 'DEFER'): Promise<void> {
    const { version, matching } = await review.preview(scope, all);
    await review.applyMatching(scope, {
      ...all,
      version,
      selections: matching.groups
        .filter(({ role }) => choice === 'PROPOSAL' || role === 'ACCOUNT')
        .map(({ id, drafts }) => ({
          groupId: id,
          draftIds: drafts.map(({ draftId }) => draftId),
          choice: choice === 'EXISTING' ? { kind: choice, id: cash } : { kind: choice },
        })),
    });
  }

  it('重啟後逐筆比對 36 選 30 留 6、修正值、配對及分幣合計', async () => {
    const documentId = await statement(36, false);
    proposalDocuments = [documentId];
    const before = await review.preview(scope, all);
    expect(before.selection.counts.plannedEntries).toBe(0);
    const draftId = before.rows[0]!.draftIds[0]!;
    await matchAccounts('PROPOSAL');
    await decide({ kind: 'CORRECTION', documentId, draftId, values: { amountMinor: '-106' } });
    await decide({
      kind: 'CONTROL',
      documentId,
      origin: 'MANUAL',
      reason: '虛構合計更正',
      control: { kind: 'NET', currency: 'TWD', expectedMinor: '-4271' },
    });
    const { version } = await review.preview(scope, ready);
    await review.select(scope, {
      ...ready,
      version,
      mode: 'EXPLICIT',
      rows: Array.from({ length: 30 }, (_, index) => ({ documentId, ordinal: index + 1 })),
    });
    const saved = await review.preview(scope, ready);
    await restart();
    const after = await review.preview(scope, ready);
    expect(after).toEqual(saved);
    expect(
      after.rows.map(({ ordinal, selected, drafts }) => [
        ordinal,
        selected,
        drafts[0]?.amountMinor,
      ]),
    ).toEqual(
      Array.from({ length: 36 }, (_, index) => [
        index + 1,
        index < 30,
        String(index === 0 ? -106 : -101 - index),
      ]),
    );
    expect(
      after.matching.groups
        .flatMap(({ drafts }) => drafts)
        .filter(({ selection }) => selection && 'proposalId' in selection),
    ).toHaveLength(72);
    expect(after.selection).toMatchObject({
      counts: { sourceRows: 30, drafts: 30, plannedEntries: 30, remainingDrafts: 6, linkOnly: 0 },
      totals: [{ currency: 'TWD', expenseMinor: '3470' }],
      proposals: [{ kind: 'ACCOUNT' }, { kind: 'CATEGORY' }],
    });
    catalog = { ...catalog, categories: [] };
    await expect(review.summary(scope, { ...ready, version: saved.version })).rejects.toMatchObject(
      {
        errorCode: 'IMPORT_SNAPSHOT_CHANGED',
      },
    );
  });

  it('取消一份文件時保留另一份文件的共用提案，最後一份取消才清除', async () => {
    const first = await statement(1, false);
    const second = await statement(1, false);
    proposalDocuments = [first, second];
    const staged = await review.preview(scope, all);
    const draftId = staged.rows.find(
      ({ documentId, ordinal }) => documentId === second && ordinal === 1,
    )!.draftIds[0]!;
    const { version } = await staging.readReviewState(scope);
    await staging.saveReviewState(scope, {
      expected: version,
      decisions: [
        {
          documentId: second,
          subjectKind: 'PROPOSAL',
          subjectId: randomUUID(),
          decisionKind: 'PROPOSAL',
          value: { kind: 'ACCOUNT', name: '待配對提案', type: 'CASH', draftIds: [draftId] },
        },
      ],
    });
    await matchAccounts('PROPOSAL');
    const both = (await staging.readReviewState(scope)).decisions.filter(
      ({ decisionKind }) => decisionKind === 'PROPOSAL',
    );
    expect(both).toHaveLength(5);
    expect(new Set(both.map(({ subjectId }) => subjectId)).size).toBe(3);
    const cancel = async (documentId: string) => {
      const { version } = (await staging.batch(scope)) as { version: number };
      await staging.mutate(
        { action: 'cancel', scope: { ...scope, documentId }, version, documentVersion: 1 },
        randomUUID(),
      );
    };
    await cancel(first);
    await restart();
    const kept = (await staging.readReviewState(scope)).decisions;
    expect(kept).toHaveLength(5);
    expect(kept.every(({ documentId }) => documentId === second)).toBe(true);
    expect((await review.preview(scope, all)).matching.pendingDraftIds).toEqual([]);
    await cancel(second);
    expect((await staging.readReviewState(scope)).decisions).toEqual([]);
    expect((await review.preview(scope, all)).rows).toEqual([]);
  });

  it('跨頁選取 1,286 筆並在重啟後取消', async () => {
    const documentId = await statement(1286);
    await control(documentId, 1287);
    const { version } = await review.preview(scope, ready);
    await review.select(scope, { ...ready, version, mode: 'ALL_FILTERED' });
    await restart();
    const selected = await review.preview(scope, { ...ready, page: 13 });
    expect(selected.total).toBe(1286);
    expect(selected.rows.map(({ ordinal, selected }) => [ordinal, selected])).toEqual(
      Array.from({ length: 86 }, (_, index) => [1201 + index, true]),
    );
    expect(selected.selection.counts).toMatchObject({ plannedEntries: 1286, remainingDrafts: 0 });
    await review.select(scope, { ...ready, version: selected.version, mode: 'EXPLICIT', rows: [] });
    await restart();
    expect((await review.preview(scope, ready)).selection.counts).toMatchObject({
      plannedEntries: 0,
      remainingDrafts: 1286,
    });
  }, 30_000);

  it('無總額僅能逐筆複核後明選，改動來源後須重核', async () => {
    const doc = await upload();
    const source = row(1);
    await staging.publishPage(await staging.claim(doc), {
      page: 1,
      rows: [source],
      drafts: [
        {
          ...draft(source),
          candidateGroups: [
            {
              role: 'CATEGORY',
              candidates: [
                {
                  target: { kind: 'CATEGORY', id: expense, ledgerId: owner.ledgerId },
                  reason: 'VERIFIED',
                },
              ],
              selection: { candidateIndex: 0, reason: 'VERIFIED' },
            },
          ],
        },
      ],
    });
    await matchAccounts('EXISTING');
    const missing = await review.preview(scope, all);
    const draftId = missing.rows[0]!.draftIds[0]!;
    const base = { documentId: doc.documentId, draftId };
    expect(missing.rows[0]?.issues).toContain('TOTAL_UNAVAILABLE');
    await decide({ ...base, kind: 'REVIEWED' });
    await restart();
    const reviewed = await review.preview(scope, all);
    const pointer = { documentId: doc.documentId, ordinal: 1 };
    expect(reviewed.rows[0]?.selectable).toEqual({ explicit: true, allFiltered: false });
    await review.select(scope, { ...all, version: reviewed.version, mode: 'ALL_FILTERED' });
    const afterAll = await review.preview(scope, all);
    expect(afterAll.selection.counts.plannedEntries).toBe(0);
    await review.select(scope, {
      ...all,
      version: afterAll.version,
      mode: 'EXPLICIT',
      rows: [pointer],
    });
    await restart();
    expect((await review.preview(scope, all)).selection.counts.plannedEntries).toBe(1);
    await decide({
      ...pointer,
      kind: 'ROW_CORRECTION',
      values: { amountMinor: '-100' },
      reason: '虛構更正',
    });
    await restart();
    const corrected = await review.preview(scope, all);
    expect(corrected.rows[0]?.source.amountMinor).toBe('-101');
    expect((await staging.readReviewState(scope)).decisions).toContainEqual(
      expect.objectContaining({
        decisionKind: 'ROW_CORRECTION',
        value: { amountMinor: '-100', reason: '虛構更正' },
      }),
    );
    expect(corrected.decisionConflicts).toContainEqual({ ...base, kind: 'REVIEWED' });
    expect(corrected.selection.counts.plannedEntries).toBe(0);
  });

  it('只有來源列時仍可修正帳單控制值，依來源期限清除', async () => {
    const doc = await upload();
    const documentId = doc.documentId;
    await staging.publishPage(await staging.claim(doc), {
      page: 1,
      rows: [row(1, { disposition: 'subtotal', amountMinor: '-105' })],
    });
    await control(documentId, 1);
    const pointer = { documentId, ordinal: 1 };
    await decide({
      ...pointer,
      kind: 'ROW_CORRECTION',
      values: { amountMinor: '0' },
      reason: '虛構小計更正',
    });
    now += DAY;
    await restart();
    const result = await review.preview(scope, all);
    expect(result.documents[0]?.checks).toMatchObject([
      { status: 'MATCHED', expectedMinor: '0', calculatedMinor: '0' },
    ]);
    expect(result.rows[0]?.source.amountMinor).toBe('-105');
    expect(
      (await staging.readReviewState(scope)).decisions.map(({ expiresAt }) => expiresAt),
    ).toEqual([initial + 30 * DAY, initial + 30 * DAY]);
  });

  it('保存跨頁轉帳兩端並拒絕單邊選取', async () => {
    const doc = await upload(2);
    const account = (role: 'ACCOUNT' | 'TRANSFER_ACCOUNT', id: string) => ({
      role,
      candidates: [
        {
          target: { kind: 'ACCOUNT' as const, id, ownerId: owner.uploaderId },
          reason: 'VERIFIED',
        },
      ],
      selection: { candidateIndex: 0, reason: 'VERIFIED' },
    });
    const debit = row(1, { positions: [{ page: 1, row: 1 }], amountMinor: '-100' });
    const credit = row(2, { positions: [{ page: 2, row: 1 }], amountMinor: '100' });
    const job = await staging.claim(doc);
    await staging.publishPage(job, {
      page: 1,
      rows: [debit],
      drafts: [
        {
          ...draft(debit, 1),
          candidateGroups: [account('ACCOUNT', cash), account('TRANSFER_ACCOUNT', bank)],
        },
      ],
    });
    await staging.publishPage(job, {
      page: 2,
      rows: [
        credit,
        row(3, { positions: [{ page: 2, row: 2 }], disposition: 'subtotal', amountMinor: '0' }),
      ],
      drafts: [
        {
          ...draft(credit, 1),
          candidateGroups: [account('ACCOUNT', bank), account('TRANSFER_ACCOUNT', cash)],
        },
      ],
    });
    const { documentId } = doc;
    const snapshot = await review.preview(scope, all);
    const draftId = snapshot.rows[0]!.draftIds[0]!;
    const toDraftId = snapshot.rows[1]!.draftIds[0]!;
    const existingId = randomUUID();
    references = [
      {
        id: existingId,
        origin: 'EXISTING',
        ...owner,
        visibleTo: owner.uploaderId,
        accountId: cash,
        transferAccountId: bank,
        date: '2020-01-01',
        currency: 'TWD',
        amountMinor: '-100',
      },
    ];
    await control(documentId, 3);
    await decide({ documentId, draftId, toDraftId, existingId, kind: 'TRANSFER' });
    await restart();
    const first = await review.preview(scope, { ...ready, limit: 1 });
    const second = await review.preview(scope, { ...ready, page: 2, limit: 1 });
    expect(first.rows[0]?.groupId).toBe(second.rows[0]?.groupId);
    expect(first.total).toBe(2);
    const rows = [
      { documentId, ordinal: 1 },
      { documentId, ordinal: 2 },
    ];
    const command = { ...ready, version: first.version, mode: 'EXPLICIT' } as const;
    await expect(
      review.select(scope, { ...command, rows: rows.slice(0, 1) }),
    ).rejects.toMatchObject({
      errorCode: 'IMPORT_REVIEW_GROUP_REQUIRED',
    });
    await review.select(scope, { ...command, rows });
    await restart();
    const resumed = await review.preview(scope, ready);
    expect(resumed.selection.counts).toMatchObject({ drafts: 2, plannedEntries: 0, linkOnly: 1 });
    expect(resumed.selection.links).toEqual([{ transactionId: existingId, sources: rows }]);
  });

  it('保存收據拆分、手續費、略過與復原、查重及單列轉帳決定', async () => {
    const doc = await upload();
    const paid = row(1, { disposition: 'subtotal', amountMinor: '500' });
    const item = row(2, { disposition: 'receipt-component', amountMinor: '500' });
    const fee = row(3, { amountMinor: '-15' });
    const skipped = row(4);
    await staging.publishPage(await staging.claim(doc), {
      page: 1,
      rows: [paid, item, fee, skipped],
      drafts: [{ ...draft(paid), amountMinor: '-500' }, draft(fee), draft(skipped)],
    });
    const { documentId } = doc;
    const initial = await review.preview(scope, all);
    const firstId = initial.rows[0]!.draftIds[0]!;
    const feeId = initial.rows[2]!.draftIds[0]!;
    const skippedId = initial.rows[3]!.draftIds[0]!;
    await matchAccounts('DEFER');
    await decide({
      documentId,
      kind: 'RECEIPT',
      receipt: {
        draftId: firstId,
        mode: 'CATEGORY',
        paidOrdinal: 1,
        items: [{ ordinal: 2, categoryId: expense }],
      },
    });
    await decide({
      documentId,
      kind: 'DETAIL',
      draftId: firstId,
      detail: {
        merchant: '虛構商家',
        fee: { currency: 'TWD', amountMinor: '15', included: false, draftId: feeId },
      },
    });
    await decide({ documentId, kind: 'DETAIL', draftId: feeId, detail: { kind: 'FEE' } });
    await decide({ documentId, kind: 'SKIP', draftId: skippedId, skipped: true });
    await decide({ documentId, kind: 'ROW_SKIP', ordinal: 3, skipped: true });
    await decide({ documentId, kind: 'DUPLICATE', draftId: skippedId, keep: false });
    await decide({ documentId, kind: 'SINGLE_TRANSFER', draftId: skippedId });
    const saved = await review.preview(scope, all);
    const records = await staging.readReviewState(scope);
    expect(records.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decisionKind: 'RECEIPT',
          value: { mode: 'CATEGORY', paidOrdinal: 1, items: [{ ordinal: 2, categoryId: expense }] },
        }),
        expect.objectContaining({
          decisionKind: 'DETAIL',
          value: {
            merchant: '虛構商家',
            fee: { draftId: feeId, currency: 'TWD', amountMinor: '15', included: false },
          },
        }),
        expect.objectContaining({ decisionKind: 'SKIP', subjectKind: 'DRAFT', value: true }),
        expect.objectContaining({ decisionKind: 'SKIP', subjectKind: 'SOURCE_ROW', value: true }),
        expect.objectContaining({ decisionKind: 'SINGLE_TRANSFER', value: true }),
        expect.objectContaining({ decisionKind: 'DUPLICATE', value: 'SKIP' }),
      ]),
    );
    expect(
      records.decisions.flatMap((record) =>
        record.decisionKind === 'MATCH' ? [record.value.kind] : [],
      ),
    ).toEqual(['DEFER', 'DEFER', 'DEFER']);
    await restart();
    expect(await review.preview(scope, all)).toEqual(saved);
    await decide({ documentId, kind: 'SKIP', draftId: skippedId, skipped: false });
    await decide({ documentId, kind: 'ROW_SKIP', ordinal: 3, skipped: false });
    await decide({ documentId, kind: 'DUPLICATE', draftId: skippedId, keep: true });
    await decide({ documentId, kind: 'SINGLE_TRANSFER', draftId: skippedId }, true);
    await restart();
    expect(
      (await staging.readReviewState(scope)).decisions.some(
        ({ decisionKind }) => decisionKind === 'DUPLICATE',
      ),
    ).toBe(false);
    await decide({ documentId, kind: 'DUPLICATE', draftId: skippedId, keep: true });
    const restored = (await staging.readReviewState(scope)).decisions;
    expect(
      restored.filter(({ decisionKind }) => decisionKind === 'SKIP').map(({ value }) => value),
    ).toEqual([false, false]);
    expect(restored).toContainEqual(
      expect.objectContaining({ decisionKind: 'DUPLICATE', value: 'KEEP' }),
    );
    expect(restored.some(({ decisionKind }) => decisionKind === 'SINGLE_TRANSFER')).toBe(false);
  });

  it('收據切換等同批確認完成後才檢查正式來源', async () => {
    const doc = await upload();
    const paid = row(1, { disposition: 'subtotal', amountMinor: '50000' });
    const item = row(2, { disposition: 'receipt-component', amountMinor: '50000' });
    await staging.publishPage(await staging.claim(doc), {
      page: 1,
      rows: [paid, item],
      drafts: [{ ...draft(paid), amountMinor: '-50000' }],
    });
    const { documentId } = doc;
    const start = await review.preview(scope, all);
    const receipt = {
      draftId: start.rows[0]!.draftIds[0]!,
      paidOrdinal: 1,
      items: [{ ordinal: 2, categoryId: expense }],
    };
    await decide({ documentId, kind: 'RECEIPT', receipt });
    const before = await staging.readReviewState(scope);
    const { version } = await review.preview(scope, all);
    let posted = false;
    const postedCheck = jest.fn(() => Promise.resolve(posted));
    const canEdit = jest.fn(() => true);
    const afterCommit = session({ hasPostedReceiptSource: postedCheck, canEdit });
    let signalLocked!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const canFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const confirming = staging.withPostingLock(scope, async () => {
      signalLocked();
      await canFinish;
      posted = true;
    });
    await Promise.race([locked, confirming]);
    const changing = expect(
      afterCommit.setDecision(scope, {
        ...all,
        version,
        decision: { documentId, kind: 'RECEIPT', receipt: { ...receipt, mode: 'ITEMS' } },
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SOURCE_ALREADY_POSTED' });
    const accessChecksBeforeRelease = canEdit.mock.calls.length;
    release();
    await Promise.all([confirming, changing]);
    expect(accessChecksBeforeRelease).toBe(0);
    expect(postedCheck).toHaveBeenCalledWith(scope, documentId);
    expect((await staging.readReviewState(scope)).decisions).toEqual(before.decisions);
  });

  it('重辨識保留失效修正及配對。另存決定不會重綁舊依據', async () => {
    const doc = await upload(2);
    const source = row(1, { positions: [{ page: 1, row: 1 }] });
    const job = await staging.claim(doc);
    await staging.publishPage(job, { page: 1, rows: [source], drafts: [draft(source)] });
    const { documentId } = doc;
    const before = await review.preview(scope, all);
    const draftId = before.rows[0]!.draftIds[0]!;
    const correction = {
      documentId,
      draftId,
      kind: 'CORRECTION',
      values: { amountMinor: '-120' },
    } as const;
    await decide(correction);
    await matchAccounts('EXISTING');
    await staging.publishPage(job, {
      page: 2,
      rows: [row(2, { positions: [{ page: 2, row: 1 }] })],
      drafts: [{ ...draft(source), draftId, amountMinor: '-130' }],
    });
    await restart();
    const next = await review.preview(scope, all);
    expect(next.rows[0]?.drafts[0]?.amountMinor).toBe('-130');
    expect(next.decisionConflicts).toEqual([correction]);
    expect(next.rows[0]?.issues).toContain('IMPORT_MATCH_CONFLICT');
    await decide({ documentId, kind: 'ROW_SKIP', ordinal: 2, skipped: true });
    await restart();
    expect((await review.preview(scope, all)).decisionConflicts).toEqual([correction]);
    expect((await staging.readReviewState(scope)).decisions).toContainEqual(
      expect.objectContaining({ decisionKind: 'CORRECTION', requiresReview: true }),
    );
    await decide(correction);
    await matchAccounts('EXISTING');
    const reapplied = await review.preview(scope, all);
    expect(reapplied.decisionConflicts).toEqual([]);
    expect(reapplied.rows[0]?.issues).not.toContain('IMPORT_MATCH_CONFLICT');
    expect(reapplied.rows[0]?.drafts[0]?.amountMinor).toBe('-120');
  });

  it('只允許 1 頁寫入同版本，拒讀跨人、拒寫失權與跨世代，30 天到期清除', async () => {
    const documentId = await statement(1);
    await matchAccounts('EXISTING');
    await control(documentId, 2);
    const { version, decisionVersion } = await review.preview(scope, ready);
    const command = { ...ready, version, mode: 'ALL_FILTERED' } as const;
    const writeReview = staging.saveReviewState.bind(staging);
    let arrived = 0;
    let release!: () => void;
    const bothReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = jest
      .spyOn(staging, 'saveReviewState')
      .mockImplementation(async (requestedScope, update) => {
        if (++arrived === 2) release();
        await bothReady;
        return writeReview(requestedScope, update);
      });
    try {
      const results = await Promise.allSettled([
        review.select(scope, command),
        session().select(scope, command),
      ]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      expect(rejected?.reason).toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      save.mockRestore();
    }
    const stored = await staging.readReviewState(scope);
    expect(stored.version.decisionVersion).toBe(decisionVersion + 1);
    await expect(
      staging.saveReviewState(scope, {
        expected: { ...stored.version, generation: 'earlier-generation' },
        selections: [],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
    await expect(review.preview({ ...scope, uploaderId: randomUUID() }, all)).rejects.toMatchObject(
      {
        errorCode: 'NOT_FOUND',
      },
    );
    await expect(review.preview({ ...scope, ledgerId: randomUUID() }, all)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    const current = await review.preview(scope, ready);
    role = 'VIEWER';
    await expect(
      review.select(scope, { ...command, version: current.version }),
    ).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    role = 'OWNER';
    const loseAccess = jest
      .spyOn(staging, 'saveReviewState')
      .mockImplementationOnce((requestedScope, update) => {
        role = 'VIEWER';
        return writeReview(requestedScope, update);
      });
    try {
      await expect(
        review.select(scope, { ...command, version: current.version }),
      ).rejects.toMatchObject({
        errorCode: 'FORBIDDEN',
      });
    } finally {
      loseAccess.mockRestore();
      role = 'OWNER';
    }
    expect((await staging.readReviewState(scope)).version).toEqual(stored.version);
    await staging.onModuleDestroy();
    await expect(start('earlier-generation')).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    await restart();
    now = initial + 30 * DAY - 1;
    expect((await review.preview(scope, ready)).selection.counts.plannedEntries).toBe(1);
    now += 1;
    await restart();
    await expect(review.preview(scope, all)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
  });

  it('重啟不復原文件外傳同意，辨識交付 0 次', async () => {
    const doc = await upload(1);
    const openDocuments = () =>
      new ImportDocumentService(
        staging,
        prisma as unknown as PrismaService,
        recognize,
        2,
        () => now,
      );
    const before = openDocuments();
    try {
      await before.drain();
      const copy = await before.preview(doc);
      expect(copy).toBeDefined();
      expect(await before.confirm(doc, copy!.version, [0], true)).toBe(true);
      before.close();
      await restart();
      const after = openDocuments();
      try {
        expect(await after.confirm(doc, copy!.version, [0], true)).toBe(false);
        await after.drain();
        expect(await after.preview(doc)).toBeDefined();
        expect(await after.usage(scope)).toBe(0);
      } finally {
        after.close();
      }
    } finally {
      before.close();
    }
  });
});

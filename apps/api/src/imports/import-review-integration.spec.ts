/** 用 S3 實檔輸出與 S2 隔離暫存驗證配對及逐列核對。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { PrismaService } from '../prisma/prisma.service';
import { documents as fixtureDocuments } from './fixtures/sources.fixture-spec';
import { ImportDocumentService, type OfflineDocumentRecognizer } from './import-document.service';
import type { ImportMatchingCatalog, ImportMatchingSnapshot } from './import-matching.service';
import {
  ImportReviewIntegration,
  reviewPages,
  stagedReviewSource,
} from './import-review-integration';
import { ImportStagingService } from './import-staging.service';
import {
  DAY,
  type BatchScope,
  type DocumentScope,
  type ImportPage,
  type SourceType,
} from './import-staging.types';
import { convertImportTable, readLocalImportTable } from './import-table';
import { makePdf } from './import-test-pdf.fixture-spec';

jest.setTimeout(45_000);

const fixtureDir = join(__dirname, 'fixtures', 'files');
const card = { name: '旅遊卡', type: 'CREDIT_CARD', institutionId: 'taishin' } as const;

function cardPage(file: string, page: number): ImportPage {
  const fixture = fixtureDocuments().find((item) => item.file === file)!;
  const lines = fixture.pages[page - 1]!.slice(1);
  const rows = lines.map(([reference, , , , currency, amount], index) => ({
    ordinal: index + 1,
    reference: reference!,
    currency,
    amountMinor: String(BigInt(amount!) * 100n),
    positions: [{ page, row: index + 2 }],
    disposition: 'keep',
  }));
  return {
    page,
    rows,
    drafts: rows.map(({ ordinal, currency, amountMinor }, index) => ({
      purchaseDate: lines[index]![1],
      postingDate: lines[index]![2],
      currency,
      amountMinor,
      rowOrdinals: [ordinal],
      issueCodes: [],
    })),
  };
}

function paymentPage(reference: string, amountMinor: string): ImportPage {
  return {
    page: 1,
    rows: [
      {
        ordinal: 1,
        reference,
        positions: [{ page: 1, row: 1 }],
        disposition: 'keep',
        currency: 'TWD',
        amountMinor,
      },
    ],
    drafts: [
      { date: '2023-03-02', currency: 'TWD', amountMinor, rowOrdinals: [1], issueCodes: [] },
    ],
  };
}

// 用虛構頁面及可控制時鐘重現取得參照時跨過草稿期限。
describe('S4 核對結果期限', () => {
  const scope = { ledgerId: 'ledger', uploaderId: 'uploader', batchId: 'batch' };
  const catalog: ImportMatchingCatalog = {
    accounts: [
      {
        id: 'cash',
        name: 'Cash',
        type: 'CASH',
        institutionId: null,
        isTemporary: false,
        ownerId: scope.uploaderId,
      },
    ],
    categories: [{ id: 'food', name: 'Food', type: 'EXPENSE', ledgerId: scope.ledgerId }],
  };

  let now: number;
  let service: ImportReviewIntegration;
  beforeEach(() => {
    now = 1_000;
  });
  afterEach(() => service.close());

  function open(
    snapshot: ReturnType<typeof reviewPages>,
    overrides: Partial<ConstructorParameters<typeof ImportReviewIntegration>[0]> = {},
  ): void {
    service = new ImportReviewIntegration({
      canEdit: () => true,
      readSnapshot: () => snapshot,
      readCatalog: () => catalog,
      clock: () => now,
      ...overrides,
    });
  }

  it.each([2_000, 2_001])('參照回傳於 %i 時拒絕過時結果', async (completionTime) => {
    const page: ImportPage = { page: 1, rows: [], drafts: [] };
    for (let ordinal = 1; ordinal <= 12; ordinal += 1) {
      const item = paymentPage(`到期來源 ${ordinal}`, String(-100 * ordinal));
      page.rows.push({ ...item.rows[0]!, ordinal, positions: [{ page: 1, row: ordinal }] });
      page.drafts!.push({ ...item.drafts![0]!, rowOrdinals: [ordinal] });
    }
    const snapshot = reviewPages(
      scope,
      1,
      [{ documentId: 'short', pageCount: 1, pages: [page], expiresAt: 2_000 }],
      [{ documentId: 'short', direction: 'EXPENSE' }],
    );
    let referenceTime = 1_999;
    const references = jest.fn(() => {
      now = referenceTime;
      return [];
    });
    open(snapshot, { references });
    const preview = await service.preview(scope);
    const draftIds = preview.pendingDraftIds;
    expect(draftIds).toHaveLength(12);
    const applied = await service.apply(scope, {
      version: preview.version,
      selections: preview.groups.map(({ id, role }) => ({
        groupId: id,
        draftIds,
        choice: { kind: 'EXISTING', id: role === 'ACCOUNT' ? 'cash' : 'food' },
      })),
    });
    expect(applied.status).toBe('APPLIED');
    const options = { selectedDraftIds: draftIds, reviewedDraftIds: draftIds };
    const ready = await service.review(scope, options);
    expect(ready.reconciliation.counts).toEqual({
      sourceRows: 12,
      drafts: 12,
      plannedEntries: 12,
    });

    now = 1_000;
    referenceTime = completionTime;
    await expect(
      service.review(scope, options).then(({ reconciliation }) => reconciliation.counts),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    expect(references).toHaveBeenCalledTimes(2);
    const expired = await service.review(scope, options);
    expect(expired.matching.drafts).toEqual([]);
    expect(expired.reconciliation).toMatchObject({
      rows: [],
      documents: [],
      entries: [],
      links: [],
    });
  });

  it('核對只保留有效草稿引用的共用來源列', async () => {
    const page = paymentPage('共用來源', '-100');
    page.rows.push({ ...page.rows[0]!, ordinal: 2, reference: '到期來源' });
    page.drafts!.push({ ...page.drafts![0]!, rowOrdinals: [1, 2] });
    const snapshot = reviewPages(scope, 1, [
      { documentId: 'mixed', pageCount: 1, pages: [page], expiresAt: 3_000 },
    ]);
    const [active, expired] = snapshot.drafts;
    const drafts = [active!, { ...expired!, expiresAt: 2_000 }];
    const [doc] = snapshot.documents;
    open({ ...snapshot, drafts, documents: [{ ...doc!, drafts }] });
    now = 2_000;
    const { matching, reconciliation } = await service.review(scope);
    expect(matching.drafts.map(({ draftId }) => draftId)).toEqual([active!.id]);
    expect(reconciliation.rows.map(({ source }) => source.reference)).toEqual(['共用來源']);
    expect(reconciliation.rows[0]?.draftIds).toEqual([active!.id]);
  });

  it('沒有草稿的文件到期後也不回傳來源', async () => {
    const page = paymentPage('只有來源列', '-100');
    page.drafts = [];
    const references = jest.fn(() => {
      now = 2_000;
      return [];
    });
    open(
      reviewPages(scope, 1, [
        { documentId: 'rows-only', pageCount: 1, pages: [page], expiresAt: 2_000 },
      ]),
      { references },
    );
    await expect(service.review(scope)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    expect(references).toHaveBeenCalledTimes(1);
    const { reconciliation } = await service.review(scope);
    expect(reconciliation.rows).toEqual([]);
    expect(reconciliation.documents).toEqual([]);
  });

  it.each([
    ['cancel', 'IMPORT_MATCHING_CANCELLED'],
    ['close', 'IMPORT_MATCHING_CLOSED'],
    ['revoke', 'FORBIDDEN'],
  ] as const)('取得參照時 %s 會阻止結果交付', async (action, errorCode) => {
    let editable = true;
    const references = jest.fn(() => {
      if (action === 'revoke') editable = false;
      else service[action](scope);
      return [];
    });
    open(
      reviewPages(scope, 1, [
        { documentId: 'doc', pageCount: 1, pages: [paymentPage('來源', '-100')], expiresAt: 2_000 },
      ]),
      { canEdit: () => editable, references },
    );
    await expect(service.review(scope)).rejects.toMatchObject({ errorCode });
    expect(references).toHaveBeenCalledTimes(1);
  });
});

// 從實檔與虛構辨識輸出選取來源。寫入帳務的替身只用來計數。
describe('S4 配對與逐列核對整合', () => {
  let root: string;
  let now: number;
  let scope: BatchScope;
  let staging: ImportStagingService;
  let document: ImportDocumentService;
  let recognize: jest.MockedFunction<OfflineDocumentRecognizer>;
  let catalog: ImportMatchingCatalog;
  let foreignLedger: string;
  let otherEditor: string;
  let canEdit: (scope: BatchScope) => boolean;
  const reviews: ImportReviewIntegration[] = [];
  const formalWrites = { account: jest.fn(), category: jest.fn(), transaction: jest.fn() };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-s4-'));
    now = Date.UTC(2026, 11, 17);
    const ledgerId = randomUUID();
    const uploaderId = randomUUID();
    foreignLedger = randomUUID();
    otherEditor = randomUUID();
    canEdit = (owner) =>
      [ledgerId, foreignLedger].includes(owner.ledgerId) &&
      [uploaderId, otherEditor].includes(owner.uploaderId);
    const prisma = {
      ledgerMember: {
        findUnique: ({
          where: { ledgerId_userId },
        }: {
          where: { ledgerId_userId: { ledgerId: string; userId: string } };
        }) =>
          canEdit({
            ledgerId: ledgerId_userId.ledgerId,
            uploaderId: ledgerId_userId.userId,
            batchId: '',
          })
            ? { role: 'EDITOR' }
            : null,
      },
      ledger: { findUnique: () => ({ archivedAt: null }) },
      account: { create: formalWrites.account },
      category: { create: formalWrites.category },
      transaction: { create: formalWrites.transaction },
    } as unknown as PrismaService;
    initializeGenerationMarker({ root, generation: 's4-test' });
    staging = new ImportStagingService({ root, generation: 's4-test', clock: () => now }, prisma);
    now -= 86_400_000;
    await staging.onModuleInit();
    now += 86_400_000;
    recognize = jest.fn<
      ReturnType<OfflineDocumentRecognizer>,
      Parameters<OfflineDocumentRecognizer>
    >(({ page }) => ({ page, rows: [] }));
    document = new ImportDocumentService(staging, prisma, recognize, 30, () => now);
    const owner = { ledgerId, uploaderId };
    const { id } = (await staging.mutate({ action: 'create', scope: owner }, randomUUID())) as {
      id: string;
    };
    scope = { ...owner, batchId: id };
    catalog = {
      accounts: [
        {
          id: 'cash',
          name: 'Cash',
          type: 'CASH',
          institutionId: null,
          isTemporary: false,
          ownerId: uploaderId,
        },
        {
          id: 'savings',
          name: 'Savings',
          type: 'BANK',
          institutionId: 'taishin',
          isTemporary: false,
          ownerId: uploaderId,
        },
        {
          id: 'foreign-account',
          name: 'Savings',
          type: 'BANK',
          institutionId: 'taishin',
          isTemporary: false,
          ownerId: otherEditor,
        },
      ],
      categories: [
        { id: 'food', name: 'Food', type: 'EXPENSE', ledgerId },
        { id: 'foreign-category', name: 'Food', type: 'EXPENSE', ledgerId: foreignLedger },
      ],
    };
    jest.clearAllMocks();
  });

  afterEach(async () => {
    for (const integration of reviews.splice(0)) integration.close();
    document.close();
    await staging.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });

  async function batchVersion(): Promise<number> {
    return ((await staging.batch(scope)) as { version: number }).version;
  }

  async function upload(bytes: Buffer, sourceType: SourceType): Promise<DocumentScope> {
    now += 1;
    const incoming = await staging.receive(scope, Readable.from([bytes]));
    try {
      const { documentId } = (await staging.upload(
        scope,
        await batchVersion(),
        sourceType,
        incoming,
        randomUUID(),
      )) as { documentId: string };
      return { ...scope, documentId };
    } finally {
      await staging.discard(incoming.fileId);
    }
  }

  async function recognizePdf(
    bytes: Buffer,
    output: OfflineDocumentRecognizer,
  ): Promise<DocumentScope> {
    recognize.mockImplementation(output);
    const source = await upload(bytes, 'PDF');
    await document.drain();
    const preview = await document.preview(source);
    expect(preview?.pages.length).toBeGreaterThan(0);
    await expect(
      document.confirm(
        source,
        preview!.version,
        preview!.pages.map((_, index) => index),
        true,
      ),
    ).resolves.toBe(true);
    await document.drain();
    return source;
  }

  function open(
    readSnapshot: ConstructorParameters<typeof ImportReviewIntegration>[0]['readSnapshot'],
  ): ImportReviewIntegration {
    const service = new ImportReviewIntegration({
      canEdit,
      readSnapshot,
      readCatalog: () => catalog,
      clock: () => now,
    });
    reviews.push(service);
    return service;
  }

  function expectNoWrites(): void {
    for (const write of Object.values(formalWrites)) expect(write).not.toHaveBeenCalled();
  }

  it('兩份 PDF 選 30 留 6，只保留 1 個新帳戶及 1 個共用新分類提案', async () => {
    const paths = ['selection-0007.pdf', 'selection-0008.pdf'];
    const [first, second] = [
      await recognizePdf(await readFile(join(fixtureDir, paths[0]!)), ({ page }) =>
        cardPage(paths[0]!, page),
      ),
      await recognizePdf(await readFile(join(fixtureDir, paths[1]!)), ({ page }) =>
        cardPage(paths[1]!, page),
      ),
    ];
    const categoryName = '旅行';
    const hints: ImportMatchingSnapshot['hints'] = [
      { documentId: first.documentId, account: card, categoryName, direction: 'EXPENSE' },
      {
        documentId: second.documentId,
        account: { ...card, name: '第二張卡' },
        categoryName,
        direction: 'EXPENSE',
      },
    ];
    const service = open(stagedReviewSource(staging, () => hints));
    const initial = await service.preview(scope);
    expect(initial.pendingDraftIds).toHaveLength(36);
    const account = initial.groups.find(({ proposal }) => proposal?.name === card.name)!;
    const category = initial.groups.find(({ role }) => role === 'CATEGORY')!;
    const selectedDraftIds = account.drafts.map(({ draftId }) => draftId);
    expect(selectedDraftIds).toHaveLength(30);
    expect(category.drafts).toHaveLength(36);
    const applied = await service.apply(scope, {
      version: initial.version,
      selections: [account, category].map(({ id }) => ({
        groupId: id,
        draftIds: selectedDraftIds,
        choice: { kind: 'PROPOSAL' },
      })),
    });
    expect(applied.status).toBe('APPLIED');
    const remaining = initial.pendingDraftIds.filter((id) => !selectedDraftIds.includes(id));
    expect(applied.preview.pendingDraftIds).toEqual(remaining);
    const corrections = { [selectedDraftIds[0]!]: { dateBasis: 'POSTING' as const } };
    const { matching, reconciliation } = await service.review(scope, {
      selectedDraftIds,
      reviewedDraftIds: selectedDraftIds,
      corrections,
    });
    expect(matching.proposals.map(({ kind }) => kind).sort()).toEqual(['ACCOUNT', 'CATEGORY']);
    expect(matching.pendingDraftIds).toHaveLength(6);
    expect(reconciliation.counts).toEqual({ sourceRows: 36, drafts: 36, plannedEntries: 30 });
    expect(reconciliation.entries[0]?.draftIds).toHaveLength(1);
    expect(
      reconciliation.entries.find(({ draftIds }) => draftIds.includes(selectedDraftIds[0]!))?.date,
    ).toBe('2022-10-04');
    const accountProposalId = matching.proposals.find(({ kind }) => kind === 'ACCOUNT')?.id;
    const categoryProposalId = matching.proposals.find(({ kind }) => kind === 'CATEGORY')?.id;
    expect(typeof accountProposalId).toBe('string');
    expect(typeof categoryProposalId).toBe('string');
    for (const entry of reconciliation.entries) {
      expect(entry.sources[0]?.documentId).toBe(first.documentId);
      expect(entry.movements[0]).toEqual({
        accountProposalId,
        amountMinor: '-' + entry.amountMinor,
      });
      expect(entry.categoryProposalId).toBe(categoryProposalId);
      expect(entry.categoryId).toBeUndefined();
    }
    const remainingRows = reconciliation.rows.filter(
      ({ documentId }) => documentId === second.documentId,
    );
    expect(remainingRows).toHaveLength(6);
    for (const row of remainingRows) expect(row.statuses).toContain('NEEDS_MATCH');
    await expect(service.review({ ...scope, ledgerId: foreignLedger })).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    await expect(service.review({ ...scope, uploaderId: otherEditor })).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    const stored = (await staging.collection(scope, 'proposals', { page: 1, limit: 100 })) as {
      total: number;
    };
    expect(stored.total).toBe(0);
    expectNoWrites();

    await document.cancel(
      { action: 'removeBatch', scope, version: await batchVersion() },
      randomUUID(),
    );
    service.cancel(scope);
    await expect(service.review(scope)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    service.close();
    await expect(service.preview(scope)).rejects.toMatchObject({
      errorCode: 'IMPORT_MATCHING_CLOSED',
    });
  });

  it('本機 JSON 與兩份文件用同一批識別碼，人工配對後只預覽一次繳款', async () => {
    const app = await upload(await readFile(join(fixtureDir, 'app-export.json')), 'JSON');
    await document.drain();
    const debit = await recognizePdf(makePdf([{}]), () => paymentPage('bank-debit', '-30000'));
    const credit = await recognizePdf(makePdf([{}]), () => paymentPage('card-credit', '30000'));
    const hints: ImportMatchingSnapshot['hints'] = [
      {
        documentId: debit.documentId,
        account: { name: 'Cash' },
        transferAccount: { name: 'Savings' },
        direction: 'TRANSFER',
      },
      {
        documentId: credit.documentId,
        account: { name: 'Savings' },
        transferAccount: { name: 'Cash' },
        direction: 'TRANSFER',
      },
    ];
    const service = open(stagedReviewSource(staging, () => hints));
    const initial = await service.preview(scope);
    const reference = (id: string) =>
      initial.groups
        .flatMap(({ drafts }) => drafts)
        .find(({ sources }) => sources.some((row) => row.reference === id))!.draftId;
    const singleId = reference('A02');
    const fromDraftId = reference('bank-debit');
    const toDraftId = reference('card-credit');
    const ids = [singleId, fromDraftId, toDraftId];
    const selections = initial.groups.flatMap((group) => {
      const draftIds = group.drafts.map(({ draftId }) => draftId).filter((id) => ids.includes(id));
      return group.recommendedId && draftIds.length
        ? [
            {
              groupId: group.id,
              draftIds,
              choice: { kind: 'EXISTING' as const, id: group.recommendedId },
            },
          ]
        : [];
    });
    expect(selections.flatMap(({ draftIds }) => draftIds)).toHaveLength(6);
    const forced = await service.review(scope, {
      singleTransferDraftIds: [singleId],
      selectedDraftIds: [singleId],
      reviewedDraftIds: [singleId],
      details: {
        [singleId]: { accountId: 'cash', transferAccountId: 'savings', kind: 'TRANSFER' },
      },
    });
    expect(forced.reconciliation.entries).toHaveLength(0);
    expect(
      forced.reconciliation.rows.find(({ draftIds }) => draftIds.includes(singleId))?.statuses,
    ).toContain('NEEDS_MATCH');
    const sourceChoice = selections.find(
      ({ draftIds, choice }) => draftIds.includes(singleId) && choice.id === 'cash',
    )!;
    await expect(
      service.apply(scope, {
        version: initial.version,
        selections: [{ ...sourceChoice, choice: { kind: 'EXISTING', id: 'foreign-account' } }],
      }),
    ).resolves.toMatchObject({ status: 'NEEDS_MATCHING' });
    await expect(
      service.apply(scope, { version: initial.version, selections }),
    ).resolves.toMatchObject({ status: 'APPLIED' });
    const single = { singleTransferDraftIds: [singleId], selectedDraftIds: [singleId] };
    const skipPair = { [fromDraftId]: 'SKIP', [toDraftId]: 'SKIP' } as const;
    expect(
      (await service.review(scope, { ...single, decisions: skipPair })).reconciliation.entries,
    ).toHaveLength(0);
    expect(
      (await service.review(scope, { ...single, reviewedDraftIds: [singleId] })).reconciliation
        .entries,
    ).toHaveLength(0);
    const appOnly = (
      await service.review(scope, { ...single, reviewedDraftIds: [singleId], decisions: skipPair })
    ).reconciliation;
    expect(appOnly.entries).toEqual([
      expect.objectContaining({
        kind: 'TRANSFER',
        amountMinor: '30000',
        draftIds: [singleId],
        sources: [{ documentId: app.documentId, ordinal: 2 }],
        movements: [
          { accountId: 'cash', amountMinor: '-30000' },
          { accountId: 'savings', amountMinor: '30000' },
        ],
      }),
    ]);
    const pair = (
      await service.review(scope, {
        transfers: [{ fromDraftId, toDraftId }],
        decisions: { [singleId]: 'SKIP' },
        selectedDraftIds: [fromDraftId, toDraftId],
        reviewedDraftIds: [fromDraftId, toDraftId],
      })
    ).reconciliation;
    expect(pair.entries).toEqual([
      expect.objectContaining({
        kind: 'TRANSFER',
        amountMinor: '30000',
        draftIds: [fromDraftId, toDraftId],
        sources: [
          { documentId: debit.documentId, ordinal: 1 },
          { documentId: credit.documentId, ordinal: 1 },
        ],
      }),
    ]);
    expect(pair.totals).toEqual([{ currency: 'TWD', incomeMinor: '0', expenseMinor: '0' }]);
    expect(new Set(pair.rows.map(({ documentId }) => documentId))).toEqual(
      new Set([app.documentId, debit.documentId, credit.documentId]),
    );
    expectNoWrites();
  });

  it('續讀真實暫存時保留人工修正與配對，帳戶移除後退回核對', async () => {
    const cashId = randomUUID();
    const foodId = randomUUID();
    catalog = {
      accounts: catalog.accounts.map((account) =>
        account.id === 'cash' ? { ...account, id: cashId } : account,
      ),
      categories: catalog.categories.map((category) =>
        category.id === 'food' ? { ...category, id: foodId } : category,
      ),
    };
    const source = await upload(makePdf([{}, {}]), 'PDF');
    const job = await staging.claim(source);
    const first = paymentPage('purchase', '-8000');
    await staging.publishPage(job, {
      ...first,
      drafts: [
        {
          ...first.drafts![0]!,
          purchaseDate: '2023-03-02',
          postingDate: '2023-03-05',
          candidateGroups: [
            {
              role: 'ACCOUNT',
              candidates: [
                {
                  reason: 'MANUAL',
                  target: { kind: 'ACCOUNT', id: cashId, ownerId: scope.uploaderId },
                },
              ],
              selection: { candidateIndex: 0, reason: 'MANUAL' },
            },
            {
              role: 'CATEGORY',
              candidates: [
                {
                  reason: 'MANUAL',
                  target: { kind: 'CATEGORY', id: foodId, ledgerId: scope.ledgerId },
                },
              ],
              selection: { candidateIndex: 0, reason: 'MANUAL' },
            },
          ],
        },
      ],
    });
    const hints: ImportMatchingSnapshot['hints'] = [
      {
        documentId: source.documentId,
        direction: 'EXPENSE',
      },
    ];
    const service = open(stagedReviewSource(staging, () => hints));
    const firstReview = await service.preview(scope);
    expect(firstReview.pendingDraftIds).toEqual([]);
    const account = firstReview.groups.find(({ role }) => role === 'ACCOUNT')!;
    const draftId = account.drafts[0]!.draftId;
    expect(account.drafts[0]?.selection).toMatchObject({ id: cashId });
    await expect(
      service.apply(scope, {
        version: firstReview.version,
        selections: [
          { groupId: account.id, draftIds: [draftId], choice: { kind: 'EXISTING', id: 'savings' } },
        ],
      }),
    ).resolves.toMatchObject({ status: 'APPLIED' });
    await staging.correctDraft(job, draftId, { amountMinor: '-9000', dateBasis: 'POSTING' });
    await staging.publishPage(job, { page: 2, rows: [] });
    const options = { selectedDraftIds: [draftId], reviewedDraftIds: [draftId] };
    const corrected = (await service.review(scope, options)).reconciliation;
    expect(corrected.rows[0]?.drafts[0]).toMatchObject({
      id: draftId,
      recognized: { amountMinor: '-8000' },
      correction: { amountMinor: '-9000', dateBasis: 'POSTING' },
    });
    expect(corrected.entries).toEqual([
      expect.objectContaining({
        date: '2023-03-05',
        categoryId: foodId,
        amountMinor: '9000',
        movements: [{ accountId: 'savings', amountMinor: '-9000' }],
      }),
    ]);
    catalog = { ...catalog, accounts: catalog.accounts.filter(({ id }) => id !== 'savings') };
    const blocked = await service.review(scope, {
      ...options,
      details: { [draftId]: { accountId: cashId } },
    });
    expect(blocked.matching.conflictingDraftIds).toEqual([draftId]);
    expect(blocked.reconciliation.rows[0]?.issues).toContain('IMPORT_MATCH_CONFLICT');
    expect(blocked.reconciliation.entries).toHaveLength(0);
    expectNoWrites();
  });

  it('直接使用 S3 讀表頁，取消清除套用選擇，關閉清除待完成的核對', async () => {
    const { table } = await readLocalImportTable(
      await readFile(join(fixtureDir, 'app-export.json')),
      'JSON',
    );
    const converted = convertImportTable(table);
    if (converted.status !== 'MAPPED') throw new Error('虛構表格缺少欄位');
    const snapshot = reviewPages(scope, 1, [
      { documentId: 'app', pageCount: 1, pages: [converted.page], expiresAt: now + DAY },
    ]);
    let resume: (() => void) | undefined;
    let pause = false;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const service = open(async () => {
      if (pause)
        await new Promise<void>((resolve) => {
          resume = resolve;
          entered();
        });
      return snapshot;
    });
    const initial = await service.preview(scope);
    const { id: groupId, drafts } = initial.groups.find(
      ({ recommendedId }) => recommendedId === 'food',
    )!;
    const draftIds = drafts.map(({ draftId }) => draftId);
    await service.apply(scope, {
      version: initial.version,
      selections: [{ groupId, draftIds, choice: { kind: 'EXISTING', id: 'food' } }],
    });
    const reviewed = await service.review(scope);
    expect(
      reviewed.reconciliation.rows.find(({ source }) => source.reference === 'A01')?.draftIds,
    ).toEqual(draftIds);
    service.cancel(scope);
    expect(
      (await service.preview(scope)).groups.find(({ id }) => id === groupId)?.drafts[0]?.selection,
    ).toBeUndefined();

    pause = true;
    const pending = service.review(scope);
    await reading;
    service.close();
    resume?.();
    await expect(pending).rejects.toMatchObject({ errorCode: 'IMPORT_MATCHING_CLOSED' });
  });

  it('回報 S3 離線供應商固定錯誤，後續排空不重試', async () => {
    const error = new Error('offline-provider: mocked failure');
    recognize.mockRejectedValue(error);
    const source = await upload(makePdf([{}]), 'PDF');
    await document.drain();
    const preview = await document.preview(source);
    await document.confirm(source, preview!.version, [0], true);
    const report = jest.fn<void, [unknown]>();
    await document.drain(undefined, { scope: source, report });
    await document.drain(undefined, { scope: source, report });
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toMatchObject({
      kind: 'OTHER',
      message: 'IMPORT_PROCESSING_FAILED',
    });
    const reviewed = await open(stagedReviewSource(staging)).review(scope);
    expect(reviewed.reconciliation.entries).toHaveLength(0);
    expectNoWrites();
  });
});

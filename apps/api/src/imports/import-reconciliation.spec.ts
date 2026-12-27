/** 用虛構來源與權限替身驗收逐列核對及入帳預覽。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaService } from '../prisma/prisma.service';
import { ImportDocumentService } from './import-document.service';
import { currencyDigits } from './import-reconciliation-amounts';
import {
  ImportReconciliationService,
  documentFromImportPages,
} from './import-reconciliation.service';
import type {
  ReconciliationDocument,
  ReconciliationOptions,
  ReconciliationReference,
} from './import-reconciliation.types';
import { sourceUnit } from './import-review-session-digest';
import type { ImportStagingService, OfflineProcessor } from './import-staging.service';
import type { DraftInput, ImportJob, ImportPage, SourceRow } from './import-staging.types';
import { convertImportTable, readLocalImportTable } from './import-table';

const scope = { uploaderId: 'uploader', ledgerId: 'ledger', batchId: 'batch' };
const date = '2026-12-01';
const access = { ownedAccountIds: ['bank', 'card', 'cash'], categoryIds: ['food', 'daily'] };

function row(ordinal: number, amountMinor?: string, rest: Partial<SourceRow> = {}): SourceRow {
  return {
    ordinal,
    positions: [{ page: 1, row: ordinal }],
    reference: '',
    disposition: 'keep',
    ...(amountMinor !== undefined ? { amountMinor, currency: 'TWD' } : {}),
    ...rest,
  };
}

function draft(id: string, ordinal: number, amountMinor: string, rest: Partial<DraftInput> = {}) {
  return {
    draftId: id,
    rowOrdinals: [ordinal],
    date,
    currency: 'TWD',
    amountMinor,
    issueCodes: [],
    ...rest,
  };
}

function document(id: string, page: Omit<ImportPage, 'page'>): ReconciliationDocument {
  return documentFromImportPages(id, [{ page: 1, ...page }], 1);
}

function reference(
  id: string,
  rest: Partial<ReconciliationReference> = {},
): ReconciliationReference {
  return {
    id,
    origin: 'EXISTING',
    ledgerId: scope.ledgerId,
    visibleTo: scope.uploaderId,
    accountId: 'cash',
    date,
    currency: 'TWD',
    amountMinor: '-12500',
    merchant: '同店',
    ...rest,
  };
}

function openService(references: ReconciliationReference[] = []) {
  return new ImportReconciliationService(
    () => access,
    () => references,
  );
}

/** 以 S3 實際解析記帳匯出檔，再用替身選取該列提出的兩個帳戶。 */
async function appTransfer(documentId = 'app', destination = 'bank') {
  const fixture = await readFile(join(__dirname, 'fixtures', 'files', 'app-export.json'), 'utf8');
  const { table } = await readLocalImportTable(
    Buffer.from(fixture.replace('"-300"', '"-3000"')),
    'JSON',
  );
  const conversion = convertImportTable(table);
  if (conversion.status !== 'MAPPED') throw new Error('記帳匯出樣本缺少欄位對應');
  const page = conversion.page;
  const source = page.rows.find(({ reference }) => reference === 'A02')!;
  const original = page.drafts!.find(({ rowOrdinals }) => rowOrdinals.includes(source.ordinal))!;
  const id = `${documentId}-transfer`;
  const mapped: DraftInput = {
    ...original,
    draftId: id,
    candidateGroups: original.candidateGroups?.map((group) => {
      const accountId =
        group.role === 'ACCOUNT'
          ? 'cash'
          : group.role === 'TRANSFER_ACCOUNT'
            ? destination
            : undefined;
      if (!accountId) return group;
      const proposal = group.candidates[0]?.target;
      if (!proposal || !('proposalIndex' in proposal) || !page.proposals?.[proposal.proposalIndex])
        throw new Error('記帳匯出樣本缺少帳戶提案');
      return {
        ...group,
        candidates: [
          ...group.candidates,
          {
            target: { kind: 'ACCOUNT', id: accountId, ownerId: scope.uploaderId },
            reason: 'REVIEWED',
          },
        ],
        selection: { candidateIndex: group.candidates.length, reason: 'REVIEWED' },
      };
    }),
  };
  const docs = documentFromImportPages(
    documentId,
    [
      {
        ...page,
        drafts: page.drafts!.map((candidate) => (candidate === original ? mapped : candidate)),
      },
    ],
    1,
  );
  const controls: NonNullable<ReconciliationOptions['controls']> = {
    [documentId]: [
      { kind: 'NET', currency: 'TWD', expectedMinor: '-308500' },
      { kind: 'NET', currency: 'USD', expectedMinor: '205' },
    ],
  };
  return { docs, id, ordinal: source.ordinal, controls };
}

// 單列帳務匯出與銀行兩端明細混用時，核對結果最多只能預覽一次。
describe('T08 記帳匯出單列轉帳', () => {
  it('同列有轉出與轉入帳戶，明確選取且複核後才產生一筆預覽', async () => {
    const app = await appTransfer();
    const service = openService();
    const snapshot = { scope, documents: [app.docs] };
    const known = { controls: app.controls, selectedDraftIds: [app.id] };
    const rowResult = (result: Awaited<ReturnType<typeof service.review>>) =>
      result.rows.find(({ ordinal }) => ordinal === app.ordinal);
    const unmarked = await service.review(scope, snapshot, {
      ...known,
      reviewedDraftIds: [app.id],
    });
    expect(rowResult(unmarked)?.issues).toContain('TRANSFER_MATCH_REQUIRED');
    expect(unmarked.entries).toHaveLength(0);
    const unreviewed = await service.review(scope, snapshot, {
      ...known,
      singleTransferDraftIds: [app.id],
    });
    expect(unreviewed.entries).toHaveLength(0);
    expect(rowResult(unreviewed)?.issues).toContain('SINGLE_TRANSFER_CONFIRMATION_REQUIRED');
    const unselected = await service.review(scope, snapshot, {
      controls: app.controls,
      singleTransferDraftIds: [app.id],
      reviewedDraftIds: [app.id],
    });
    expect(unselected.entries).toHaveLength(0);
    const confirmed = await service.review(scope, snapshot, {
      ...known,
      singleTransferDraftIds: [app.id],
      reviewedDraftIds: [app.id],
    });
    expect(rowResult(confirmed)).toMatchObject({
      status: 'READY',
      source: { reference: 'A02', amountMinor: '-300000' },
    });
    expect(confirmed.counts).toEqual({ sourceRows: 3, drafts: 3, plannedEntries: 1 });
    expect(confirmed.entries).toEqual([
      {
        kind: 'TRANSFER',
        amountMinor: '300000',
        minorUnitDigits: 2,
        currency: 'TWD',
        date: '2023-03-02',
        draftIds: [app.id],
        sources: [{ documentId: 'app', ordinal: app.ordinal }],
        movements: [
          { accountId: 'cash', amountMinor: '-300000' },
          { accountId: 'bank', amountMinor: '300000' },
        ],
      },
    ]);
    expect(confirmed.totals).toEqual([{ currency: 'TWD', incomeMinor: '0', expenseMinor: '0' }]);
  });

  it('同帳戶、轉入帳戶失權與沒有轉入來源的銀行扣款均不通過', async () => {
    const app = await appTransfer('app', 'cash');
    const confirmed = {
      controls: app.controls,
      singleTransferDraftIds: [app.id],
      reviewedDraftIds: [app.id],
      selectedDraftIds: [app.id],
    };
    const same = await openService().review(scope, { scope, documents: [app.docs] }, confirmed);
    expect(same.entries).toHaveLength(0);
    expect(same.rows.find(({ draftIds }) => draftIds.includes(app.id))?.issues).toContain(
      'TRANSFER_SAME_ACCOUNT',
    );
    const owned = await appTransfer();
    const lost = await new ImportReconciliationService(() => ({
      ...access,
      ownedAccountIds: ['cash'],
    })).review(scope, { scope, documents: [owned.docs] }, confirmed);
    expect(lost.entries).toHaveLength(0);
    expect(lost.rows.find(({ draftIds }) => draftIds.includes(owned.id))?.issues).toContain(
      'TRANSFER_ACCOUNT_REQUIRED',
    );
    const debit = document('bank', {
      rows: [row(1, '-300000')],
      drafts: [draft('debit', 1, '-300000')],
    });
    const bank = await openService().review(
      scope,
      { scope, documents: [debit] },
      {
        details: { debit: { accountId: 'cash', categoryId: 'daily' } },
        controls: { bank: [{ kind: 'NET', currency: 'TWD', expectedMinor: '-300000' }] },
        singleTransferDraftIds: ['debit'],
        selectedDraftIds: ['debit'],
        reviewedDraftIds: ['debit'],
      },
    );
    expect(bank.entries).toHaveLength(0);
    expect(bank.rows[0]?.issues).toContain('SINGLE_TRANSFER_SOURCE_REQUIRED');
  });

  it('同批其他文件的重複單列即使未選取也會阻擋，略過副本後只預覽一次', async () => {
    const first = await appTransfer();
    const second = await appTransfer('other');
    const settings = {
      controls: { ...first.controls, ...second.controls },
      singleTransferDraftIds: [first.id],
      selectedDraftIds: [first.id],
      reviewedDraftIds: [first.id],
    };
    const snapshot = { scope, documents: [first.docs, second.docs] };
    const service = openService();
    const blocked = await service.review(scope, snapshot, settings);
    expect(blocked.entries).toHaveLength(0);
    expect(
      blocked.rows.find(({ draftIds }) => draftIds.includes(first.id))?.duplicates,
    ).toMatchObject([
      {
        origin: 'SAME_BATCH',
        id: second.id,
        documentId: 'other',
        reasons: ['SOURCE_REFERENCE', 'SAME_TRANSACTION'],
        details: { transactionType: 'TRANSFER', date: '2023-03-02', amountMinor: '-300000' },
      },
    ]);
    const unpairedCopy = {
      ...second.docs,
      drafts: second.docs.drafts.map((draft) =>
        draft.id === second.id ? { ...draft, matches: [] } : draft,
      ),
    };
    const withUnpaired = await service.review(
      scope,
      { scope, documents: [first.docs, unpairedCopy] },
      settings,
    );
    expect(withUnpaired.entries).toHaveLength(0);
    expect(
      withUnpaired.rows.find(({ draftIds }) => draftIds.includes(first.id))?.duplicates[0]?.reasons,
    ).toEqual(['SOURCE_REFERENCE']);
    const skipped = await service.review(scope, snapshot, {
      ...settings,
      decisions: { [second.id]: 'SKIP' },
    });
    expect(skipped.entries.map(({ draftIds }) => draftIds)).toEqual([[first.id]]);
  });

  it('既有可見對應轉帳只列候選，其他帳本的紀錄不影響核對', async () => {
    const app = await appTransfer();
    const known = reference('recorded', {
      date: '2023-03-02',
      accountId: 'cash',
      transferAccountId: 'bank',
      amountMinor: '-300000',
    });
    const outside = { ...known, id: 'hidden', ledgerId: 'other' };
    const snapshot = { scope, documents: [app.docs] };
    const confirm = {
      controls: app.controls,
      singleTransferDraftIds: [app.id],
      selectedDraftIds: [app.id],
      reviewedDraftIds: [app.id],
    };
    const blocked = await openService([known, outside]).review(scope, snapshot, confirm);
    expect(blocked.entries).toHaveLength(0);
    expect(blocked.links).toHaveLength(0);
    expect(
      blocked.rows.find(({ draftIds }) => draftIds.includes(app.id))?.existingTransferCandidates,
    ).toEqual(['recorded']);
    const visibleOnly = await openService([outside]).review(scope, snapshot, confirm);
    expect(visibleOnly.entries).toHaveLength(1);
  });

  it('已有名稱的過往匯入仍列入轉帳核對候選', async () => {
    const app = await appTransfer();
    const prior = reference('named-import', {
      date: '2023-03-02',
      accountId: 'cash',
      amountMinor: '-300000',
      merchant: '過往匯入說明',
      pastImport: true,
    });
    const review = await openService([prior]).review(
      scope,
      { scope, documents: [app.docs] },
      {
        controls: app.controls,
        singleTransferDraftIds: [app.id],
        selectedDraftIds: [app.id],
        reviewedDraftIds: [app.id],
      },
    );
    expect(review.rows.find(({ draftIds }) => draftIds.includes(app.id))?.duplicates).toMatchObject(
      [{ id: 'named-import', details: { merchant: '過往匯入說明' } }],
    );
    expect(review.entries).toHaveLength(0);
  });

  it('單列與跨文件銀行兩端互斥，明確略過其中一種來源後可預覽一次', async () => {
    const app = await appTransfer();
    const date = '2023-03-02';
    const out = document('bank-out', {
      rows: [row(1, '-300000')],
      drafts: [draft('debit', 1, '-300000', { date })],
    });
    const into = document('bank-in', {
      rows: [row(1, '300000')],
      drafts: [draft('credit', 1, '300000', { date })],
    });
    const options: ReconciliationOptions = {
      details: {
        debit: { accountId: 'cash', kind: 'TRANSFER' },
        credit: { accountId: 'bank', kind: 'TRANSFER' },
      },
      controls: {
        ...app.controls,
        'bank-out': [{ kind: 'NET', currency: 'TWD', expectedMinor: '-300000' }],
        'bank-in': [{ kind: 'NET', currency: 'TWD', expectedMinor: '300000' }],
      },
      transfers: [{ fromDraftId: 'debit', toDraftId: 'credit' }],
      singleTransferDraftIds: [app.id],
      selectedDraftIds: [app.id, 'debit', 'credit'],
      reviewedDraftIds: [app.id],
    };
    const snapshot = { scope, documents: [app.docs, out, into] };
    const service = openService();
    const mixed = await service.review(scope, snapshot, options);
    expect(mixed.entries).toHaveLength(0);
    expect(
      mixed.rows.find(({ draftIds }) => draftIds.includes(app.id))?.duplicates.map(({ id }) => id),
    ).toEqual(['debit', 'credit']);
    const oneLeg = await service.review(
      scope,
      { scope, documents: [app.docs, out] },
      { ...options, transfers: [] },
    );
    expect(oneLeg.entries).toHaveLength(0);
    expect(
      oneLeg.rows.find(({ draftIds }) => draftIds.includes(app.id))?.duplicates.map(({ id }) => id),
    ).toEqual(['debit']);
    const bankOnly = await service.review(scope, snapshot, {
      ...options,
      decisions: { [app.id]: 'SKIP' },
    });
    expect(bankOnly.entries.map(({ draftIds }) => draftIds)).toEqual([['debit', 'credit']]);
    const appOnly = await service.review(scope, snapshot, {
      ...options,
      decisions: { debit: 'SKIP', credit: 'SKIP' },
    });
    expect(appOnly.entries.map(({ draftIds }) => draftIds)).toEqual([[app.id]]);
  });
});

// 核對來源數與預計筆數。用已知實付額檢查每種預覽的結果。
describe('T08 離線逐列核對', () => {
  it.each([
    ['REFUND', '-30000'],
    ['INCOME', '-30000'],
    ['REFUND', undefined],
    ['INCOME', undefined],
  ] as const)('負數退款的來源經金額更正後仍擋下 %s（辨識金額 %s）', async (kind, amountMinor) => {
    const statement = document('negative-refund', {
      rows: [row(1, '-30000')],
      drafts: [
        draft('refund', 1, '-30000', { amountMinor, issueCodes: ['RECOGNIZED_REFUND_REVIEW'] }),
      ],
    });
    const result = await openService().review(
      scope,
      { scope, documents: [statement] },
      {
        details: { refund: { kind, accountId: 'card', categoryId: 'daily' } },
        corrections: { refund: { amountMinor: '30000' } },
        controls: { 'negative-refund': [{ kind: 'NET', currency: 'TWD', expectedMinor: '30000' }] },
      },
    );
    expect(result.rows[0]?.issues).toContain('REFUND_AMOUNT_NEGATIVE');
    expect(result.entries).toEqual([]);
  });

  it('表格有對方帳戶，保存支出種類後解除方向矛盾並保留合計檢查', async () => {
    const statement = document('table', {
      rows: [row(1, '-100')],
      drafts: [draft('conflict', 1, '-100', { issueCodes: ['TABLE_DIRECTION_CONFLICT'] })],
    });
    const result = await openService().review(
      scope,
      { scope, documents: [statement] },
      {
        details: { conflict: { kind: 'EXPENSE', accountId: 'bank', categoryId: 'daily' } },
      },
    );
    expect(result.rows[0]?.issues).not.toContain('TABLE_DIRECTION_CONFLICT');
    expect(result.rows[0]?.issues).toContain('TOTAL_UNAVAILABLE');
  });

  it('有效種類是轉帳時保留收支的辨識擋件', async () => {
    const codes = [
      'RECOGNIZED_REFUND_REVIEW',
      'RECOGNIZED_FEE_DIRECTION',
      'TABLE_DIRECTION_UNKNOWN',
    ];
    const statement = document('transfer', {
      rows: [row(1, '-100')],
      drafts: [draft('transfer', 1, '-100', { issueCodes: codes })],
    });
    const result = await openService().review(
      scope,
      {
        scope,
        documents: [
          {
            ...statement,
            drafts: statement.drafts.map((draft) => ({ ...draft, matchingTransfer: true })),
          },
        ],
      },
      {
        details: { transfer: { kind: 'TRANSFER', accountId: 'bank', transferAccountId: 'cash' } },
        corrections: { transfer: { amountMinor: '-100' } },
      },
    );
    expect(result.rows[0]?.drafts[0]?.kind).toBe('TRANSFER');
    for (const code of codes) expect(result.rows[0]?.issues).toContain(code);
  });

  it.each([
    ['3000', '-7000', 'PARTIAL'],
    ['10000', '0', 'FULL'],
  ] as const)('原消費保留，%s 分退款寫成收入', async (refund, net, extent) => {
    const statement = document('refund-doc', {
      rows: [row(1, '-10000'), row(2, refund)],
      drafts: [draft('purchase', 1, '-10000'), draft('refund', 2, refund)],
    });
    const match = { accountId: 'card', categoryId: 'daily', merchant: '同店' };
    const result = await openService().review(
      scope,
      { scope, documents: [statement] },
      {
        details: { purchase: match, refund: { ...match, kind: 'REFUND' } },
        controls: { 'refund-doc': [{ kind: 'NET', currency: 'TWD', expectedMinor: net }] },
        decisions: { refund: 'KEEP' },
      },
    );
    expect(result.documents[0]?.checks[0]).toMatchObject({
      status: 'MATCHED',
      calculatedMinor: net,
    });
    expect(result.rows[1]).toMatchObject({
      status: 'READY',
      refundCandidates: [{ id: 'purchase', extent }],
    });
    expect(result.entries.map(({ kind, amountMinor }) => [kind, amountMinor])).toEqual([
      ['EXPENSE', '10000'],
      ['INCOME', refund],
    ]);
    expect(result.totals).toEqual([
      { currency: 'TWD', incomeMinor: refund, expenseMinor: '10000' },
    ]);
  });

  it('保留內含費與獨立費的來源，等人工解除矛盾後重算', async () => {
    const statement = document('fee-doc', {
      rows: [row(1, '-10000'), row(2, '-200')],
      drafts: [draft('purchase', 1, '-10000'), draft('fee', 2, '-200')],
    });
    const match = { accountId: 'card', categoryId: 'daily', merchant: '同店' };
    const options: ReconciliationOptions = {
      details: {
        purchase: {
          ...match,
          fee: { currency: 'TWD', amountMinor: '200', included: true, draftId: 'fee' },
        },
        fee: { ...match, kind: 'FEE' },
      },
      controls: { 'fee-doc': [{ kind: 'NET', currency: 'TWD', expectedMinor: '-10200' }] },
    };
    const service = openService();
    const snapshot = { scope, documents: [statement] };
    const blocked = await service.review(scope, snapshot, options);
    expect(blocked.rows.map(({ source }) => source.amountMinor)).toEqual(['-10000', '-200']);
    expect(blocked.rows.map(({ issues }) => issues)).toEqual([
      expect.arrayContaining(['INCLUDED_FEE_LINK_CONFLICT']),
      expect.arrayContaining(['INCLUDED_FEE_LINK_CONFLICT']),
    ]);
    expect(blocked.documents[0]?.checks[0]?.status).toBe('UNRESOLVED_AMOUNT');
    expect(blocked.entries).toHaveLength(0);
    const corrected = await service.review(scope, snapshot, {
      ...options,
      details: {
        ...options.details,
        purchase: {
          ...match,
          fee: { currency: 'TWD', amountMinor: '200', included: false, draftId: 'fee' },
        },
      },
    });
    expect(corrected.documents[0]?.checks[0]?.status).toBe('MATCHED');
    expect(corrected.entries.map(({ amountMinor }) => amountMinor)).toEqual(['10000', '200']);
  });

  it('來源與草稿金額的人工更正互相矛盾時阻擋，對齊後重算', async () => {
    const statement = document('correction-doc', {
      rows: [row(1, '-10000')],
      drafts: [draft('purchase', 1, '-10000')],
    });
    const options: ReconciliationOptions = {
      corrections: { purchase: { amountMinor: '-10000' } },
      rowCorrections: [{ documentId: 'correction-doc', ordinal: 1, amountMinor: '-20000' }],
      details: { purchase: { accountId: 'card', categoryId: 'daily', merchant: '同店' } },
      controls: { 'correction-doc': [{ kind: 'NET', currency: 'TWD', expectedMinor: '-10000' }] },
    };
    const service = openService();
    const snapshot = { scope, documents: [statement] };
    const blocked = await service.review(scope, snapshot, options);
    expect(blocked.rows[0]).toMatchObject({
      status: 'NEEDS_DATA',
      drafts: [{ recognized: { amountMinor: '-10000' }, correction: { amountMinor: '-10000' } }],
    });
    expect(blocked.rows[0]?.issues).toContain('SOURCE_AMOUNT_MISMATCH');
    expect(blocked.documents[0]?.checks[0]?.status).toBe('UNRESOLVED_AMOUNT');
    expect(blocked.entries).toHaveLength(0);
    const alignedOptions: ReconciliationOptions = {
      ...options,
      corrections: { purchase: { amountMinor: '-20000' } },
      controls: { 'correction-doc': [{ kind: 'NET', currency: 'TWD', expectedMinor: '-20000' }] },
    };
    const aligned = await service.review(scope, snapshot, alignedOptions);
    expect(aligned.rows[0]?.status).toBe('READY');
    expect(aligned.entries[0]?.amountMinor).toBe('20000');
    const draftOnly = await service.review(scope, snapshot, {
      ...alignedOptions,
      rowCorrections: [],
    });
    expect(draftOnly.rows[0]?.source.amountMinor).toBe('-10000');
    expect(draftOnly.entries[0]?.amountMinor).toBe('20000');
  });

  it('混用 S3 本機讀表與 PDF 核可後實際交出的草稿', async () => {
    const fixtures = join(__dirname, 'fixtures', 'files');
    const original = await readFile(join(fixtures, 'historical-bank.pdf'));
    const now = Date.UTC(2026, 11, 17);
    const job: ImportJob = {
      ...scope,
      documentId: 'pdf',
      pageCount: 2,
      pagesDone: 0,
      originalPageOffset: 0,
      contentVersion: 1,
      generation: 'test',
      executionId: 'test',
    };
    let status = 'PROCESSING';
    const published: ImportPage[] = [];
    const staging = {
      recognitionDocument: () => ({
        ...job,
        status,
        sourceType: 'PDF',
        uploadedAt: now,
        expiresAt: now + 60_000,
        recognitionMaxPages: 4,
      }),
      deliverRecognition: (
        _target: unknown,
        _limit: unknown,
        current: () => boolean,
        _authorized: unknown,
        send: () => unknown,
      ) => Promise.resolve(current() ? { result: send() } : undefined),
      collection: () => ({
        total: 1,
        items: [{ ...job, status, sourceType: 'PDF', uploadedAt: now, expiresAt: now + 60_000 }],
      }),
      batch: () => ({ version: 1 }),
      mutate: () => {
        status = 'QUEUED';
      },
      drain: async (processor: OfflineProcessor) => {
        status = 'PROCESSING';
        for await (const page of processor({ job, original, signal: new AbortController().signal }))
          published.push(page);
        status = published.length === 2 ? 'REVIEW_READY' : 'PAUSED';
        return 1;
      },
    } as unknown as ImportStagingService;
    const prisma = {
      ledgerMember: { findUnique: () => ({ role: 'EDITOR' }) },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    const recognize = jest.fn(({ page }: { page: number }): ImportPage =>
      page === 1
        ? {
            page,
            rows: [
              row(1, '100000', { disposition: 'balance' }),
              row(2, undefined, { disposition: 'continuation' }),
            ],
          }
        : {
            page,
            rows: [
              row(3, '-80000', {
                positions: [
                  { page: 1, row: 2 },
                  { page: 2, row: 1 },
                ],
              }),
              row(4, '20000', { disposition: 'balance', positions: [{ page: 2, row: 2 }] }),
            ],
            drafts: [draft('', 3, '-80000', { draftId: undefined, rowOrdinals: [2, 3] })],
          },
    );
    const documents = new ImportDocumentService(staging, prisma, recognize, 2, () => now);
    try {
      await documents.drain();
      const preview = await documents.preview(job);
      expect(preview?.pages).toHaveLength(2);
      expect(recognize).toHaveBeenCalledTimes(0);
      await expect(documents.confirm(job, preview!.version, [0, 1], true)).resolves.toBe(true);
      await documents.drain();
      expect(recognize).toHaveBeenCalledTimes(2);
      const converted = convertImportTable(
        (await readLocalImportTable(await readFile(join(fixtures, 'bank-export.csv')), 'CSV'))
          .table,
      );
      if (converted.status !== 'MAPPED') throw new Error('固定樣本缺少欄位對應');
      const pdf = documentFromImportPages(job.documentId, published, job.pageCount);
      const table = documentFromImportPages('csv', [converted.page], 1);
      const result = await openService().review(
        scope,
        { scope, documents: [pdf, table] },
        {
          details: Object.fromEntries(
            [...pdf.drafts, ...table.drafts].map(({ id }) => [
              id,
              { accountId: 'bank', categoryId: 'food' },
            ]),
          ),
          controls: {
            pdf: [{ kind: 'BANK', currency: 'TWD', openingOrdinal: 1, closingOrdinal: 4 }],
            csv: [
              { kind: 'NET', currency: 'USD', expectedMinor: '-125' },
              { kind: 'NET', currency: 'TWD', expectedMinor: '30500' },
            ],
          },
        },
      );
      expect(result.counts).toEqual({ sourceRows: 7, drafts: 4, plannedEntries: 4 });
      expect(result.rows[2]?.source.positions).toEqual([
        { page: 1, row: 2 },
        { page: 2, row: 1 },
      ]);
      expect(result.entries[0]?.sources).toEqual([
        { documentId: 'pdf', ordinal: 2 },
        { documentId: 'pdf', ordinal: 3 },
      ]);
    } finally {
      documents.close();
    }
  });

  it('接收 S3 實際 CSV 草稿與 S2 讀取形狀，逐幣重算且維持原值', async () => {
    const bytes = await readFile(join(__dirname, 'fixtures', 'files', 'bank-export.csv'));
    const { table } = await readLocalImportTable(bytes, 'CSV');
    const result = convertImportTable(table);
    if (result.status !== 'MAPPED') throw new Error('固定樣本缺少欄位對應');
    const tableDocument = documentFromImportPages('table', [result.page], 1);
    const list = (items: unknown[]) => ({ version: 7, items, total: items.length });
    const collection = jest.fn((_: typeof scope, kind: string) =>
      Promise.resolve(
        kind === 'documents'
          ? list([{ documentId: 'table', pageCount: 1, pagesDone: 1, status: 'REVIEW_READY' }])
          : kind === 'source-rows'
            ? list(result.page.rows.map((source) => ({ ...source, documentId: 'table' })))
            : list(tableDocument.drafts.map((value) => ({ ...value, documentId: 'table' }))),
      ),
    );
    const settings: ReconciliationOptions = {
      details: Object.fromEntries(
        tableDocument.drafts.map(({ id }) => [id, { accountId: 'bank', categoryId: 'food' }]),
      ),
      controls: {
        table: [
          { kind: 'NET', currency: 'TWD', expectedMinor: '30400' },
          { kind: 'NET', currency: 'USD', expectedMinor: '-125' },
        ],
      },
    };
    const service = openService();
    const checked = await service.reviewStaged(scope, { collection }, settings);
    expect(checked.counts).toEqual({ sourceRows: 3, drafts: 3, plannedEntries: 1 });
    expect(checked.documents[0]?.checks).toEqual([
      expect.objectContaining({ currency: 'TWD', differenceMinor: '100', status: 'DIFFERENCE' }),
      expect.objectContaining({ currency: 'USD', differenceMinor: '0', status: 'MATCHED' }),
    ]);
    const corrected = await service.reviewStaged(
      scope,
      { collection },
      {
        ...settings,
        corrections: { [tableDocument.drafts[0]!.id]: { amountMinor: '37900' } },
      },
    );
    expect(corrected.documents[0]?.checks.map(({ status }) => status)).toEqual([
      'MATCHED',
      'MATCHED',
    ]);
    expect(corrected.entries).toHaveLength(3);
    expect(corrected.rows[0]?.source.amountMinor).toBe('38000');
  });

  it('跨文件和既有交易以等額比對，任一日期相同即可', async () => {
    const main = document('main', {
      rows: [row(1, '-12500'), row(2, '-12500')],
      drafts: [draft('one', 1, '-12500', { postingDate: '2026-12-03' }), draft('two', 2, '-12500')],
    });
    const other = document('other', {
      rows: [row(1, '-12500')],
      drafts: [draft('three', 1, '-12500')],
    });
    const review = await openService([
      reference('different-merchant', { merchant: '別家店' }),
      reference('no-merchant', { merchant: undefined, date: '2026-12-03' }),
      reference('different-day', { date: '2026-12-04' }),
      reference('different-account', { accountId: 'bank' }),
      reference('different-currency', { currency: 'USD' }),
      reference('different-direction', { amountMinor: '12500' }),
      reference('different-amount', { amountMinor: '-12300' }),
      reference('other-user', { visibleTo: 'other' }),
      reference('other-ledger', { ledgerId: 'other' }),
    ]).review(
      scope,
      { scope, documents: [main, other] },
      {
        details: {
          one: { accountId: 'cash', categoryId: 'food', merchant: '甲店' },
          two: { accountId: 'cash', categoryId: 'food', merchant: '乙店' },
          three: { accountId: 'cash', categoryId: 'food' },
        },
      },
    );
    expect(review.rows[0]?.duplicates.map(({ id }) => id).sort()).toEqual([
      'different-merchant',
      'no-merchant',
      'three',
    ]);
    expect(review.rows[0]?.status).toBe('DUPLICATE');
    expect(review.rows[1]?.duplicates.map(({ id }) => id).sort()).toEqual([
      'different-merchant',
      'three',
    ]);
  });

  it('依來源說明提示同文件同店同額、規則三及既有重複', async () => {
    const main = document('top', {
      rows: [
        row(1, '-12500', { reference: 'O01', description: '同店' }),
        row(2, '-12500', { reference: 'O02', description: '同店' }),
      ],
      drafts: [draft('one', 1, '-12500'), draft('two', 2, '-12500')],
    });
    const overlap = document('bottom', {
      rows: [row(1, '-12500', { reference: 'O02', disposition: 'overlap' })],
    });
    const service = openService([
      reference('existing'),
      reference('previous', { origin: 'PAST_IMPORT', uploaderId: scope.uploaderId }),
      reference('manual-other-amount', { manualExpense: true, amountMinor: '-9000' }),
      reference('other-ledger', { ledgerId: 'foreign' }),
      reference('other-person', { origin: 'PAST_IMPORT', uploaderId: 'someone-else' }),
    ]);
    const detail = { accountId: 'cash', categoryId: 'food' };
    const options: ReconciliationOptions = {
      details: { one: detail, two: detail },
      controls: { top: [{ kind: 'NET', currency: 'TWD', expectedMinor: '-25000' }] },
    };
    const review = await service.review(scope, { scope, documents: [main, overlap] }, options);
    expect(review.rows[0]?.duplicates.map(({ origin, id }) => [origin, id])).toEqual([
      ['SAME_DOCUMENT', 'two'],
      ['EXISTING', 'existing'],
      ['PAST_IMPORT', 'previous'],
      ['EXISTING', 'manual-other-amount'],
    ]);
    expect(review.rows[2]).toMatchObject({ status: 'DUPLICATE', duplicates: [{ id: 'two' }] });
    expect(review.entries).toEqual([]);
    const kept = await service.review(
      scope,
      { scope, documents: [main, overlap] },
      {
        ...options,
        decisions: { one: 'KEEP', two: 'KEEP' },
        skippedRows: [{ documentId: 'bottom', ordinal: 1 }],
      },
    );
    expect(kept.counts).toEqual({ sourceRows: 3, drafts: 2, plannedEntries: 2 });
    expect(kept.rows.map(({ status }) => status)).toEqual(['READY', 'READY', 'SKIPPED']);
  });

  it('把 15,000 元兩端預覽成 1 筆轉帳，收支均為 0，選單端無法納入', async () => {
    const bank = document('bank-doc', {
      rows: [row(1, '-1500000')],
      drafts: [draft('debit', 1, '-1500000')],
    });
    const card = document('card-doc', {
      rows: [row(1, '1500000')],
      drafts: [draft('credit', 1, '1500000')],
    });
    const options: ReconciliationOptions = {
      details: {
        debit: { accountId: 'bank', kind: 'TRANSFER' },
        credit: { accountId: 'card', kind: 'TRANSFER' },
      },
      controls: {
        'bank-doc': [
          { kind: 'BANK', currency: 'TWD', openingMinor: '1900000', closingMinor: '400000' },
        ],
        'card-doc': [{ kind: 'CARD', currency: 'TWD', openingMinor: '1500000', closingMinor: '0' }],
      },
      transfers: [{ fromDraftId: 'debit', toDraftId: 'credit' }],
    };
    const service = openService();
    const snapshot = { scope, documents: [bank, card] };
    const suggested = await service.review(scope, snapshot, { ...options, transfers: [] });
    expect(suggested.rows[0]?.transferCandidates).toEqual(['credit']);
    expect(suggested.entries).toHaveLength(0);
    const selected = await service.review(scope, snapshot, {
      ...options,
      selectedDraftIds: ['debit'],
    });
    expect(selected.entries).toHaveLength(0);
    const both = await service.review(scope, snapshot, options);
    expect(both.counts).toEqual({ sourceRows: 2, drafts: 2, plannedEntries: 1 });
    expect(both.entries[0]).toMatchObject({
      kind: 'TRANSFER',
      amountMinor: '1500000',
      sources: [
        { documentId: 'bank-doc', ordinal: 1 },
        { documentId: 'card-doc', ordinal: 1 },
      ],
      movements: [
        { accountId: 'bank', amountMinor: '-1500000' },
        { accountId: 'card', amountMinor: '1500000' },
      ],
    });
    expect(both.totals).toEqual([{ currency: 'TWD', incomeMinor: '0', expenseMinor: '0' }]);
    const matching = openService([
      reference('prior-transfer', {
        accountId: 'bank',
        transferAccountId: 'card',
        amountMinor: '-1500000',
      }),
    ]);
    const unlinked = await matching.review(scope, snapshot, options);
    expect(unlinked.entries).toHaveLength(0);
    expect(unlinked.rows[0]?.existingTransferCandidates).toEqual(['prior-transfer']);
    const linked = await matching.review(scope, snapshot, {
      ...options,
      transfers: [{ fromDraftId: 'debit', toDraftId: 'credit', existingId: 'prior-transfer' }],
    });
    expect(linked.entries).toHaveLength(0);
    expect(linked.links).toEqual([
      { transactionId: 'prior-transfer', sources: both.entries[0]!.sources },
    ]);
  });

  it.each([
    ['TWD', 'debit', '-1500000', true],
    ['TWD', 'credit', '1500000', true],
    ['TWD', 'credit', '1500001', false],
    ['USD', 'debit', '-1500000', false],
    ['USD', 'credit', '1500000', false],
  ] as const)(
    '%s 的 %s 只填結算 %s，兩端可確認為 %s',
    async (currency, leg, amountMinor, valid) => {
      const service = new ImportReconciliationService(() => ({ ...access, ledgerCurrency: 'TWD' }));
      const doc = document('pair', {
        rows: [row(1, '-1500000', { currency }), row(2, '1500000', { currency })],
        drafts: [
          draft('debit', 1, '-1500000', { currency }),
          draft('credit', 2, '1500000', { currency }),
        ],
      });
      const review = await service.review(
        scope,
        { scope, documents: [doc] },
        {
          details: {
            debit: { kind: 'TRANSFER', accountId: 'bank' },
            credit: { kind: 'TRANSFER', accountId: 'card' },
            [leg]: {
              kind: 'TRANSFER',
              accountId: leg === 'debit' ? 'bank' : 'card',
              settlement: { currency: 'TWD', amountMinor },
            },
          },
          controls: { pair: [{ kind: 'NET', currency, expectedMinor: '0' }] },
          transfers: [{ fromDraftId: 'debit', toDraftId: 'credit' }],
        },
      );
      expect(review.entries).toHaveLength(valid ? 1 : 0);
      expect(
        review.rows.map(({ issues }) => issues.includes('TRANSFER_SETTLEMENT_MISMATCH')),
      ).toEqual([!valid, !valid]);
      if (valid)
        expect(review.entries[0]?.movements).toEqual([
          { accountId: 'bank', amountMinor: '-1500000' },
          { accountId: 'card', amountMinor: '1500000' },
        ]);
    },
  );

  it('轉帳只有單邊已入帳時仍需核對，雙邊已入帳時不提示', async () => {
    const documents = [
      document('bank-doc', { rows: [row(1, '-1500000')], drafts: [draft('debit', 1, '-1500000')] }),
      document('card-doc', { rows: [row(1, '1500000')], drafts: [draft('credit', 1, '1500000')] }),
    ];
    const service = openService();
    const snapshot = { scope, documents };
    const options = {
      details: {
        debit: { accountId: 'bank', kind: 'TRANSFER' },
        credit: { accountId: 'card', kind: 'TRANSFER' },
      },
      transfers: [{ fromDraftId: 'debit', toDraftId: 'credit' }],
    } as const;
    const sourceIds = documents.map(({ documentId }) => sourceUnit({ documentId, ordinal: 1 }));
    const one = await service.review(scope, snapshot, {
      ...options,
      postedSourceUnits: new Set(sourceIds.slice(0, 1)),
    });
    expect(one.rows[1]?.issues).toContain('TRANSFER_PARTNER_NEEDS_REVIEW');
    expect(one.entries).toHaveLength(0);
    const both = await service.review(scope, snapshot, {
      ...options,
      postedSourceUnits: new Set(sourceIds),
    });
    expect(both.rows.map(({ status }) => status)).toEqual(['POSTED', 'POSTED']);
    for (const { issues } of both.rows)
      expect(issues).not.toContain('TRANSFER_PARTNER_NEEDS_REVIEW');
    expect(both.entries).toHaveLength(0);
  });

  it('IMP-18 轉帳候選取台灣日曆的最小日差，依日差及固定順序排列', async () => {
    const dates = {
      debit: '2026-11-30',
      'same-b': '2026-11-30',
      'same-a': '2026-11-30',
      five: '2026-12-06',
      'six-midnight': '2026-12-05T16:00:00Z',
      'six-date': '2026-12-06',
    };
    const documents = Object.entries(dates).map(([id, date]) => {
      const signed = id === 'debit' ? '-1500000' : '1500000';
      return document(id, {
        rows: [row(1, signed)],
        drafts: [
          draft(id, 1, signed, {
            date,
            ...(id === 'five' && { postingDate: '2026-12-05' }),
          }),
        ],
      });
    });
    const details: ReconciliationOptions['details'] = Object.fromEntries(
      Object.keys(dates).map((id) => [
        id,
        id === 'debit'
          ? { kind: 'TRANSFER', accountId: 'bank' }
          : { kind: 'INCOME', accountId: 'card', categoryId: 'daily' },
      ]),
    );
    const result = await openService().review(scope, { scope, documents }, { details });
    expect(result.rows[0]?.transferCandidates).toEqual(['same-a', 'same-b', 'five']);
    for (const item of result.rows.slice(1, 4)) expect(item.transferCandidates).toEqual(['debit']);
    expect(result.rows[4]?.transferCandidates).toEqual([]);
    expect(result.rows[5]?.transferCandidates).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it('IMP-18 一般收支沿用同日重複檢查，也不互列為轉帳候選', async () => {
    const documents = [
      ['base', '2026-11-30', '-100'],
      ['same', '2026-11-30', '-100'],
      ['five', '2026-12-05', '-100'],
      ['opposite', '2026-11-30', '100'],
    ].map(([id, date, amount]) =>
      document(id!, {
        rows: [row(1, amount)],
        drafts: [draft(id!, 1, amount!, { date })],
      }),
    );
    const result = await openService().review(
      scope,
      { scope, documents },
      {
        details: {
          base: { accountId: 'bank', categoryId: 'daily' },
          same: { accountId: 'bank', categoryId: 'daily' },
          five: { accountId: 'bank', categoryId: 'daily' },
          opposite: { accountId: 'card', categoryId: 'daily' },
        },
      },
    );
    expect(result.rows[0]?.duplicates.map(({ id }) => id)).toEqual(['same']);
    expect(result.rows[2]?.duplicates).toEqual([]);
    expect(result.rows.every(({ transferCandidates }) => !transferCandidates.length)).toBe(true);
  });

  it('已撤銷的來源只列為已撤銷，不讓其他列出現重複提示或轉帳候選', async () => {
    const documents = [
      document('first', { rows: [row(1, '-12500')], drafts: [draft('undone', 1, '-12500')] }),
      document('second', { rows: [row(1, '-12500')], drafts: [draft('pending', 1, '-12500')] }),
      document('debit-doc', { rows: [row(1, '-9000')], drafts: [draft('debit', 1, '-9000')] }),
      document('credit-doc', { rows: [row(1, '9000')], drafts: [draft('credit', 1, '9000')] }),
    ];
    const options = {
      details: {
        undone: { accountId: 'cash', categoryId: 'food', merchant: '同店' },
        pending: { accountId: 'cash', categoryId: 'food', merchant: '同店' },
        debit: { accountId: 'bank', kind: 'TRANSFER' },
        credit: { accountId: 'card', kind: 'TRANSFER' },
      },
    } as const;
    const service = openService();
    const before = await service.review(scope, { scope, documents }, options);
    expect(before.rows[1]?.statuses).toContain('DUPLICATE');
    expect(before.rows[3]?.transferCandidates).toEqual(['debit']);

    const after = await service.review(
      scope,
      { scope, documents },
      {
        ...options,
        undoneSourceUnits: new Set(
          ['first', 'debit-doc'].map((documentId) => sourceUnit({ documentId, ordinal: 1 })),
        ),
      },
    );
    expect(after.rows[0]).toMatchObject({ status: 'UNDONE', statuses: ['UNDONE'], duplicates: [] });
    expect(after.rows[1]).toMatchObject({ duplicates: [] });
    expect(after.rows[1]?.statuses).not.toContain('DUPLICATE');
    expect(after.rows[3]?.transferCandidates).toEqual([]);
    expect(after.statusCounts.UNDONE).toBe(2);
    expect(after.entries.flatMap(({ draftIds }) => draftIds)).not.toContain('undone');
  });

  it('已撤銷的單列轉帳不讓另一端的明細提示重複', async () => {
    const app = await appTransfer();
    const bank = document('bank-doc', {
      rows: [row(1, '-300000')],
      drafts: [draft('bank-leg', 1, '-300000', { date: '2023-03-02' })],
    });
    const snapshot = { scope, documents: [app.docs, bank] };
    const options: ReconciliationOptions = {
      controls: app.controls,
      details: { 'bank-leg': { accountId: 'cash', kind: 'TRANSFER' } },
    };
    const service = openService();
    const before = await service.review(scope, snapshot, options);
    expect(before.rows.at(-1)?.statuses).toContain('DUPLICATE');
    const after = await service.review(scope, snapshot, {
      ...options,
      undoneSourceUnits: new Set([
        sourceUnit({ documentId: app.docs.documentId, ordinal: app.ordinal }),
      ]),
    });
    expect(after.rows.at(-1)).toMatchObject({ duplicates: [] });
  });

  it('跨頁採第一段說明，依來源說明配對退款，保留兩種日期', async () => {
    const first = {
      page: 1,
      rows: [
        row(1, undefined, { disposition: 'continuation', description: '虛構交易開頭' }),
        row(2, undefined, { disposition: 'page-footer' }),
      ],
    };
    const second = {
      page: 2,
      rows: [
        row(3, '-50400', {
          description: '跨頁尾段',
          positions: [
            { page: 1, row: 1 },
            { page: 2, row: 1 },
          ],
        }),
        row(4, '7000', { positions: [{ page: 2, row: 2 }], description: '同店' }),
        row(5, '-40900', { positions: [{ page: 2, row: 3 }] }),
      ],
      drafts: [
        draft('installment', 3, '-50400', {
          rowOrdinals: [1, 3],
          date: undefined,
          purchaseDate: date,
          postingDate: '2026-12-03',
        }),
        draft('refund', 4, '7000'),
        draft('foreign', 5, '-40900'),
      ],
    };
    const statement = documentFromImportPages('card-doc', [first, second], 2);
    const common = { accountId: 'card', categoryId: 'daily' };
    const options: ReconciliationOptions = {
      details: {
        installment: {
          ...common,
          installment: { current: 2, total: 6, currentAmountMinor: '50400' },
        },
        refund: { ...common, kind: 'REFUND' },
        foreign: {
          ...common,
          original: { currency: 'USD', amountMinor: '-1300' },
          fee: { currency: 'TWD', amountMinor: '900', included: true },
        },
      },
      controls: {
        'card-doc': [{ kind: 'CARD', currency: 'TWD', openingMinor: '0', closingMinor: '84300' }],
      },
    };
    const service = openService([reference('purchase', { accountId: 'card', date: '2026-11-30' })]);
    const snapshot = { scope, documents: [statement] };
    const review = await service.review(scope, snapshot, options);
    expect(review.entries.map(({ amountMinor }) => amountMinor)).toEqual([
      '50400',
      '7000',
      '40900',
    ]);
    expect(review.rows[0]).toMatchObject({
      draftIds: ['installment'],
      exclusion: undefined,
      title: '虛構交易開頭',
    });
    expect(review.rows[2]?.title).toBe('虛構交易開頭');
    expect(review.rows[3]?.refundCandidates).toEqual([{ id: 'purchase', extent: 'PARTIAL' }]);
    expect(review.rows[4]?.drafts[0]).toMatchObject({
      original: { currency: 'USD' },
      fee: { included: true },
    });
    expect(review.totals).toEqual([
      { currency: 'TWD', incomeMinor: '7000', expenseMinor: '91300' },
    ]);
    const changed = await service.review(scope, snapshot, {
      ...options,
      corrections: { installment: { dateBasis: 'POSTING' } },
    });
    expect(review.entries[0]).toMatchObject({ date, dateBasis: 'PURCHASE' });
    expect(changed.entries[0]).toMatchObject({ date: '2026-12-03', dateBasis: 'POSTING' });
    // 桌機仍以既有 date 欄位送出手填日，不能沿用辨識時的日期依據。
    for (const [manual, expectedBasis] of [
      ['2026-12-05', undefined],
      ['2026-12-03', 'POSTING'],
      [date, 'PURCHASE'],
    ] as const) {
      const edited = await service.review(scope, snapshot, {
        ...options,
        corrections: { installment: { date: manual, amountMinor: '-50400' } },
      });
      expect(edited.entries[0]?.date).toBe(manual);
      expect(edited.entries[0]?.dateBasis).toBe(expectedBasis);
    }
  });

  it('分開核對手續費、全額退款及未明的外幣結算', async () => {
    const fixture = document('card-2', {
      rows: [
        row(1, '12500'),
        row(2, '-40900'),
        row(3, '-900'),
        row(4, undefined, { currency: 'TWD' }),
      ],
      drafts: [
        draft('refund', 1, '12500'),
        draft('foreign', 2, '-40900'),
        draft('fee', 3, '-900'),
        {
          ...draft('missing', 4, '-1300'),
          amountMinor: undefined,
        },
      ],
    });
    const account = { accountId: 'card', categoryId: 'daily' };
    const options: ReconciliationOptions = {
      details: {
        refund: { ...account, kind: 'REFUND', merchant: '同店' },
        foreign: {
          ...account,
          original: { currency: 'USD', amountMinor: '-1300' },
          fee: { currency: 'TWD', amountMinor: '900', included: false, draftId: 'fee' },
        },
        fee: { ...account, kind: 'FEE' },
        missing: { ...account, original: { currency: 'USD', amountMinor: '-1300' } },
      },
      controls: {
        'card-2': [{ kind: 'CARD', currency: 'TWD', openingMinor: '0', closingMinor: '29300' }],
      },
    };
    const service = openService([
      reference('original', { accountId: 'card', date: '2026-11-30' }),
      reference('restored-split', {
        accountId: 'card',
        date: '2026-11-30',
        amountMinor: '-50000',
        usage: 'duplicates',
      }),
      reference('loan', {
        accountId: 'card',
        date: '2026-11-30',
        usage: 'duplicates',
        transactionType: 'LEND',
      }),
    ]);
    const blocked = await service.review(scope, { scope, documents: [fixture] }, options);
    expect(blocked.entries).toHaveLength(0);
    expect(blocked.rows[3]?.issues).toEqual(
      expect.arrayContaining(['FOREIGN_SETTLEMENT_REQUIRED', 'UNRESOLVED_AMOUNT']),
    );
    const complete = {
      ...fixture,
      rows: fixture.rows.slice(0, 3),
      drafts: fixture.drafts.slice(0, 3),
    };
    const checked = await service.review(scope, { scope, documents: [complete] }, options);
    expect(checked.rows[0]?.refundCandidates).toEqual([{ id: 'original', extent: 'FULL' }]);
    expect(checked.documents[0]?.checks[0]?.components).toEqual({
      purchasesMinor: '40900',
      feesMinor: '900',
      refundsMinor: '12500',
      paymentsMinor: '0',
    });
    expect(checked.entries.map(({ amountMinor }) => amountMinor)).toEqual([
      '12500',
      '40900',
      '900',
    ]);
  });

  it('以 JPY 最小單位核對超過安全數字範圍的銀行餘額', async () => {
    const fixture = document('jpy', {
      rows: [row(1, '-101', { currency: 'JPY', minorUnitDigits: 0 })],
      drafts: [draft('yen', 1, '-101', { currency: 'JPY', minorUnitDigits: 0 })],
    });
    const result = await openService().review(
      scope,
      { scope, documents: [fixture] },
      {
        details: { yen: { accountId: 'bank', categoryId: 'daily' } },
        controls: {
          jpy: [
            {
              kind: 'BANK',
              currency: 'JPY',
              openingMinor: '90071992547409930',
              closingMinor: '90071992547409829',
            },
          ],
        },
      },
    );
    expect(result.documents[0]?.checks[0]).toMatchObject({
      status: 'MATCHED',
      differenceMinor: '0',
    });
    expect(result.entries[0]).toMatchObject({
      currency: 'JPY',
      amountMinor: '101',
      minorUnitDigits: 0,
    });
  });

  it('阻擋缺末頁、無總額及截斷列，保留同列的問題原因', async () => {
    const partial = documentFromImportPages(
      'incomplete',
      [{ page: 1, rows: [row(1, '-100')], drafts: [draft('partial', 1, '-100')] }],
      2,
    );
    const screenshot = document('screen', {
      rows: [
        row(1, '-101'),
        row(2, undefined, { disposition: 'clipped' }),
        row(3, '-200', { disposition: 'pending' }),
      ],
      drafts: [draft('screen', 1, '-101')],
    });
    const service = openService();
    const snapshot = { scope, documents: [partial, screenshot] };
    const options: ReconciliationOptions = {
      details: {
        partial: { accountId: 'cash', categoryId: 'daily' },
        screen: { accountId: 'cash', categoryId: 'daily' },
      },
      controls: { incomplete: [{ kind: 'NET', currency: 'TWD', expectedMinor: '-100' }] },
      reviewedDraftIds: ['partial', 'screen'],
    };
    const review = await service.review(scope, snapshot, options);
    expect(review.entries).toHaveLength(0);
    expect(review.rows[0]?.issues).toContain('MISSING_PAGES');
    expect(review.rows[1]?.issues).toContain('TOTAL_UNAVAILABLE');
    expect(review.rows[2]?.issues).toEqual(
      expect.arrayContaining(['SOURCE_CLIPPED', 'TOTAL_UNAVAILABLE']),
    );
    expect(review.rows[3]?.exclusion).toBe('pending');
    expect(Object.values(review.statusCounts).reduce((sum, count) => sum + count, 0)).toBe(4);
    const accepted = await service.review(scope, snapshot, {
      ...options,
      selectedDraftIds: ['partial', 'screen'],
    });
    expect(accepted.entries.map(({ draftIds }) => draftIds)).toEqual([['screen']]);
  });

  it('尚未選擇收據記法時，實付標籤不參與商家查重與退款配對', async () => {
    const receipt = document('receipt', {
      rows: [
        row(1, '50000', { disposition: 'subtotal', description: '實付' }),
        row(2, '50000', { disposition: 'receipt-component', description: '虛構品項' }),
      ],
      drafts: [draft('receipt', 1, '-50000')],
    });
    const refund = document('refund', {
      rows: [row(1, '50000', { description: '實付' })],
      drafts: [draft('refund', 1, '50000')],
    });
    const service = openService([
      reference('manual-expense', { merchant: '實付', manualExpense: true }),
    ]);
    const review = await service.review(
      scope,
      { scope, documents: [receipt, refund] },
      {
        details: {
          receipt: { accountId: 'cash', categoryId: 'food' },
          refund: { accountId: 'cash', categoryId: 'food', kind: 'REFUND' },
        },
      },
    );
    expect(review.rows[0]).toMatchObject({ title: '', duplicates: [] });
    expect(review.rows[2]?.refundCandidates).toEqual([]);
  });

  it('收據切換 1、4、2 筆，各 50,000 分。折扣、稅與修正須保留來源', async () => {
    const amounts = ['11000', '8000', '12000', '20000', '-2000', '1000', '50000'];
    const receipt = document('receipt', {
      rows: amounts.map((amount, index) =>
        row(index + 1, amount, { disposition: index === 6 ? 'subtotal' : 'receipt-component' }),
      ),
      drafts: [draft('receipt', 7, '-50000', { rowOrdinals: [1, 2, 3, 4, 5, 6, 7] })],
    });
    const service = openService();
    const snapshot = { scope, documents: [receipt] };
    const base = {
      draftId: 'receipt',
      paidOrdinal: 7,
      items: [
        { ordinal: 1, categoryId: 'food' },
        { ordinal: 2, categoryId: 'food' },
        { ordinal: 3, categoryId: 'daily' },
        { ordinal: 4, categoryId: 'daily' },
      ],
      adjustments: [
        { ordinal: 5, itemOrdinal: 1, kind: 'DISCOUNT' },
        { ordinal: 6, itemOrdinal: 1, kind: 'TAX' },
      ],
    } as const;
    const details = { receipt: { accountId: 'cash', categoryId: 'food' } };
    for (const [mode, expected] of [
      ['TOTAL', ['50000']],
      ['ITEMS', ['10000', '8000', '12000', '20000']],
      ['CATEGORY', ['18000', '32000']],
      ['TOTAL', ['50000']],
    ] as const) {
      const review = await service.review(scope, snapshot, {
        details,
        receipts: { receipt: { ...base, mode } },
      });
      expect(review.entries.map(({ amountMinor }) => amountMinor)).toEqual(expected);
      expect(review.totals[0]?.expenseMinor).toBe('50000');
      expect(
        review.entries.flatMap(({ sources }) => sources).map(({ ordinal }) => ordinal),
      ).toEqual(expect.arrayContaining([5, 6]));
    }
    const changed = await service.review(scope, snapshot, {
      details,
      receipts: { receipt: { ...base, mode: 'ITEMS' } },
      rowCorrections: [{ documentId: 'receipt', ordinal: 1, amountMinor: '10900' }],
    });
    expect(changed.entries).toHaveLength(0);
    expect(changed.documents[0]?.checks[0]).toMatchObject({
      status: 'DIFFERENCE',
      differenceMinor: '-100',
    });

    const alreadyPosted = {
      ...receipt,
      rows: receipt.rows.map((source) =>
        source.ordinal === 1 ? { ...source, disposition: 'posted' } : source,
      ),
      drafts: receipt.drafts.map((draft) => ({ ...draft, sourceOrdinals: [7] })),
    };
    for (const mode of ['TOTAL', 'ITEMS', 'CATEGORY'] as const) {
      const review = await service.review(
        scope,
        { scope, documents: [alreadyPosted] },
        {
          details,
          receipts: { receipt: { ...base, mode } },
        },
      );
      expect(review.entries).toHaveLength(0);
      expect(review.rows.find(({ ordinal }) => ordinal === 1)?.status).toBe('POSTED');
    }
  });

  it('發現 S2 進度跨版本就停止，辨識資料不交給供應商', async () => {
    const loadReferences = jest.fn(() => []);
    const service = new ImportReconciliationService(() => access, loadReferences);
    let progressVersion = 0;
    const collection = jest.fn((_: typeof scope, kind: string) =>
      Promise.resolve(
        kind === 'documents'
          ? {
              version: 1,
              total: 1,
              items: [{ documentId: 'doc', progressVersion: ++progressVersion }],
            }
          : { version: 1, total: 0, items: [] },
      ),
    );
    await expect(service.reviewStaged(scope, { collection })).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    expect(loadReferences).not.toHaveBeenCalled();
    expect(collection).toHaveBeenCalledTimes(4);
  });

  it('拒絕別人的快照及失權讀取，照原樣拋出供應商錯誤且只呼叫一次', async () => {
    const failure = new Error('虛構供應商原始錯誤');
    const loadReferences = jest.fn(() => {
      throw failure;
    });
    const authorize = jest.fn(() => access);
    const service = new ImportReconciliationService(authorize, loadReferences);
    await expect(
      service.review(scope, { scope: { ...scope, uploaderId: 'other' }, documents: [] }),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(loadReferences).not.toHaveBeenCalled();
    await expect(service.review(scope, { scope, documents: [] })).rejects.toBe(failure);
    expect(loadReferences).toHaveBeenCalledTimes(1);
    authorize.mockImplementation(() => {
      throw new Error('失去權限');
    });
    await expect(service.review(scope, { scope, documents: [] })).rejects.toThrow('失去權限');
    expect(loadReferences).toHaveBeenCalledTimes(1);
  });
});

// 小數位數會保存供後續查詢。重複查詢須得到相同結果，清單外的代碼仍視為無法辨識。
describe('幣別小數位數', () => {
  it('重複查詢結果相同，清單外的代碼一律不接受', () => {
    for (let round = 0; round < 2; round += 1) {
      expect(['TWD', 'USD', 'JPY', 'KWD'].map(currencyDigits)).toEqual([2, 2, 0, 3]);
      expect(['ZZZ', 'twd', '', undefined].map(currencyDigits)).toEqual(Array(4).fill(undefined));
    }
  });
});

/** 用獨立答案核對暫存、人工審核與正式入帳。專庫防護和清理由共用夾具負責。 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { MAX_AMOUNT_CENTS, TEMPORARY_ACCOUNT_NAME } from '@ledger/shared';
import { AccountsService } from '../src/accounts/accounts.service';
import { CategoriesService } from '../src/categories/categories.service';
import { ImportReconciliationService } from '../src/imports/import-reconciliation.service';
import type { ReconciliationDetail } from '../src/imports/import-reconciliation.types';
import { IdempotencyService } from '../src/idempotency/idempotency.service';
import type { ImportPostingService, PostingApproval } from '../src/imports/import-posting.service';
import type { ImportUndoService } from '../src/imports/import-undo.service';
import type { RowPointer } from '../src/imports/import-reconciliation.types';
import type { ReviewDecision, SessionReviewRow } from '../src/imports/import-review-session.types';
import type { DraftInput, ImportPage, SourceRow } from '../src/imports/import-staging.types';
import { LedgerPeopleService } from '../src/ledger-people/ledger-people.service';
import { StatisticsService } from '../src/statistics/statistics.service';
import { TransactionsService } from '../src/transactions/transactions.service';
import { ImportAccountingFixture } from './import-accounting.fixture';
import {
  independentAnswers,
  recognitionPages,
  reviewDetails,
  scaleSamples,
} from './import-posting-scale.samples';
import { ImportPostingFixture, postingSource } from './import-posting.fixture';

const all = { filter: 'ALL', limit: 100 } as const;
const day = '2026-01-31';
const cases = scaleSamples();
type ScaleSample = (typeof cases)[number]['sample'];
type Answer = ReturnType<typeof independentAnswers>;

function statementControl(
  sample: ScaleSample,
  { sources }: Answer,
): Extract<ReviewDecision, { kind: 'CONTROL'; origin: 'SOURCE' }>['control'] {
  return sample.layout === 'BANK'
    ? { currency: 'TWD', kind: 'BANK', openingOrdinal: 2, closingOrdinal: sources.length }
    : {
        currency: 'TWD',
        kind: 'NET',
        subtotalOrdinals: sources
          .filter(({ disposition }) => disposition === 'subtotal')
          .map(({ ordinal }) => ordinal),
      };
}

function rowValues({
  ordinal,
  reference,
  currency,
  amountMinor,
  disposition,
  positions,
}: SourceRow) {
  return { ordinal, reference, currency, amountMinor, disposition, position: positions[0] };
}

function reviewedDraft(row: SessionReviewRow) {
  expect(row.drafts).toHaveLength(1);
  return row.drafts[0]!;
}

async function publishPdf(fixture: ImportPostingFixture, sample: ScaleSample, pages: ImportPage[]) {
  const stage = fixture.stage();
  const { version } = (await stage.batch(fixture.scope)) as { version: number };
  const received = await stage.receive(fixture.scope, Readable.from([await sample.pdf()]));
  const { documentId } = (await stage.upload(
    fixture.scope,
    version,
    'PDF',
    received,
    randomUUID(),
  )) as { documentId: string };
  const job = await stage.claim({ ...fixture.scope, documentId });
  for (const page of pages) await stage.publishPage(job, page);
  return documentId;
}

async function reviewStatement(
  fixture: ImportPostingFixture,
  sample: ScaleSample,
  documentId: string,
  answers: Answer,
) {
  const session = fixture.posting.reviewSession();
  const query = { ...all, documentId };
  const first = await session.preview(fixture.scope, query);
  const control: ReviewDecision = {
    documentId,
    kind: 'CONTROL',
    origin: 'SOURCE',
    control: statementControl(sample, answers),
  };
  const details = first.rows.flatMap((row) => {
    if (row.drafts.length !== 1) return [];
    const detail = reviewDetails(sample, answers.sources[row.ordinal - 1]!);
    return detail && row.source.disposition !== 'continuation'
      ? [
          {
            decision: {
              documentId,
              kind: 'DETAIL' as const,
              draftId: reviewedDraft(row).id,
              detail,
            },
          },
        ]
      : [];
  });
  await session.setDecisions(fixture.scope, { ...query, version: first.version }, [
    { decision: control },
    ...details,
  ]);
  const head = await session.preview(fixture.scope, query);
  expect(head.documents).toMatchObject([
    {
      documentId,
      checks: [
        {
          currency: 'TWD',
          status: 'MATCHED',
          expectedMinor: sample.closingMinor,
          calculatedMinor: sample.closingMinor,
          differenceMinor: '0',
        },
      ],
    },
  ]);
  expect(head.total).toBe(answers.sources.length);
  const rows = [...head.rows];
  for (let page = 2; page <= Math.ceil(head.total / all.limit); page++) {
    const next = await session.preview(fixture.scope, { ...query, page });
    expect(next).toMatchObject({ version: head.version, total: head.total });
    rows.push(...next.rows);
  }
  expect(rows.map(({ source }) => rowValues(source))).toEqual(answers.sources);
  return rows;
}

async function verifyFormalSources(
  fixture: ImportPostingFixture,
  documentId: string,
  expected: Answer['entries'],
  categories: { income: string; expense: string },
  accountId: string,
) {
  const { ledgerId, batchId, uploaderId } = fixture.scope;
  const formal = await fixture.prisma.importSourceRow.findMany({
    where: { ledgerId, batchId },
    orderBy: { ordinal: 'asc' },
    include: { positions: { orderBy: { ordinal: 'asc' } }, transactions: true },
  });
  expect(formal.map(({ ordinal }) => ordinal)).toEqual(
    expected
      .flatMap(({ sources }) => sources.map(({ ordinal }) => ordinal))
      .sort((left, right) => left - right),
  );
  const byOrdinal = new Map(formal.map((row) => [row.ordinal, row]));
  const transactions = await fixture.transactions();
  const byId = new Map(transactions.map((transaction) => [transaction.id, transaction]));
  const linked = new Set<string>();
  for (const { sources, date, booked, amount } of expected) {
    const income = amount > 0;
    const ids = sources.map((source) => {
      const row = byOrdinal.get(source.ordinal)!;
      expect(row).toMatchObject({
        ledgerId,
        batchId,
        documentId,
        sourceType: 'PDF',
        acceptedDate: new Date(date),
        acceptedAmount: sources.length === 1 ? amount : null,
        purchaseDate: booked ? new Date(date) : null,
        postingDate: booked ? new Date(booked) : null,
        dateBasis: booked ? 'PURCHASE' : null,
        positions: [{ ordinal: 1, ...source.position }],
      });
      expect(row.transactions).toHaveLength(1);
      return row.transactions[0]!.transactionId;
    });
    expect(new Set(ids).size).toBe(1);
    expect(linked.has(ids[0]!)).toBe(false);
    linked.add(ids[0]!);
    expect(byId.get(ids[0]!)).toMatchObject({
      ledgerId,
      creatorId: uploaderId,
      accountId,
      toAccountId: null,
      deletedAt: null,
      type: income ? 'INCOME' : 'EXPENSE',
      categoryId: income ? categories.income : categories.expense,
      date: new Date(date),
      amount: Math.abs(amount),
    });
  }
  expect(linked).toEqual(new Set(byId.keys()));
  expect(
    transactions.reduce(
      (sum, { type, amount }) => sum + BigInt(type === 'INCOME' ? amount : -amount),
      0n,
    ),
  ).toBe(expected.reduce((sum, { amount }) => sum + BigInt(amount), 0n));
  return transactions;
}

// 可單獨驗證原始欄位與人工答案。這組不建立資料庫夾具。
describe('IMP-03 離線樣本', () => {
  it.each(cases)('$sample.name 逐列、分與日期符合人工答案', ({ sample, total, holds }) => {
    const pages = recognitionPages(sample);
    const { sources, entries } = independentAnswers(sample);
    expect(entries).toHaveLength(total);
    expect(pages.flatMap(({ rows }) => rows.map(rowValues))).toEqual(sources);
    expect(
      pages.flatMap(({ drafts = [] }) =>
        drafts.map((draft) => ({
          ordinals: draft.rowOrdinals,
          currency: draft.currency,
          amountMinor: draft.amountMinor,
          date: draft.purchaseDate ?? draft.date,
          booked: draft.postingDate,
        })),
      ),
    ).toEqual(
      entries.map(({ sources: rows, amount, date, booked }) => ({
        ordinals: rows.map(({ ordinal }) => ordinal),
        currency: 'TWD',
        amountMinor: String(amount),
        date,
        booked,
      })),
    );
    expect(sources.filter(({ disposition }) => disposition === 'header')).toHaveLength(
      sample.answers.length,
    );
    expect(
      entries
        .filter(({ amount }) => Math.abs(amount) > MAX_AMOUNT_CENTS)
        .map(({ reference }) => reference),
    ).toEqual(
      holds
        .filter(({ issue }) => issue === 'LEDGER_SETTLEMENT_REQUIRED')
        .map(({ reference }) => reference),
    );
  });

  it.each(cases)('$sample.name 核對完整帳單與各筆待辦原因', async ({ sample, posted, holds }) => {
    const pages = recognitionPages(sample);
    const answers = independentAnswers(sample);
    const scope = { ledgerId: 'test-ledger', uploaderId: 'test-uploader', batchId: 'test-batch' };
    const documentId = 'test-document';
    const details: Record<string, ReconciliationDetail> = {};
    const drafts = pages
      .flatMap(({ drafts = [] }) => drafts)
      .map((draft, index) => {
        const id = String(index + 1);
        const source = answers.sources[draft.rowOrdinals.at(-1)! - 1]!;
        const detail = reviewDetails(sample, source);
        if (detail) details[id] = detail;
        return {
          ...draft,
          id,
          sourceOrdinals: draft.rowOrdinals,
          matches: [
            {
              role: 'ACCOUNT' as const,
              targetKind: 'ACCOUNT',
              targetId: 'account',
              selected: true,
            },
            {
              role: 'CATEGORY' as const,
              targetKind: 'CATEGORY',
              targetId: 'category',
              selected: true,
            },
          ],
        };
      });
    const service = new ImportReconciliationService(() => ({
      ownedAccountIds: ['account'],
      categoryIds: ['category'],
      ledgerCurrency: 'TWD',
    }));
    const review = await service.review(
      scope,
      {
        scope,
        documents: [
          {
            documentId,
            pageCount: pages.length,
            pagesDone: pages.length,
            status: 'REVIEW_READY',
            rows: pages.flatMap(({ rows }) => rows),
            drafts,
          },
        ],
      },
      { controls: { [documentId]: [statementControl(sample, answers)] }, details },
    );
    expect(review.documents[0]?.checks).toEqual([
      {
        currency: 'TWD',
        status: 'MATCHED',
        expectedMinor: sample.closingMinor,
        calculatedMinor: sample.closingMinor,
        differenceMinor: '0',
      },
    ]);
    expect(review.entries).toHaveLength(posted);
    for (const hold of holds) {
      const entry = answers.entries.find(({ reference }) => reference === hold.reference)!;
      for (const { ordinal } of entry.sources) {
        expect(review.rows[ordinal - 1]).toMatchObject({
          status: hold.status,
          issues: [hold.issue],
        });
      }
    }
  });
});

// 真實暫存與正式庫。從審核服務選全組，重送後逐一比對正式來源與交易。
describe('T13c 正式入帳驗收', () => {
  let fixture: ImportPostingFixture | undefined;

  async function start() {
    const current = new ImportPostingFixture();
    fixture = current;
    await current.start();
    return current;
  }

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('同帳戶同日有 33,500 筆既有交易時仍可預覽並入帳', async () => {
    const fixture = await start();
    const { prisma, scope, ledgerId, uploaderId } = fixture;
    const account = await fixture.createAccount('虛構付款帳戶');
    const category = await fixture.createCategory('虛構支出');
    const documentId = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -200), postingSource(2, -200, 'subtotal')],
      drafts: [
        expenseDraft(1, '-200', [fixture.match(account.id), fixture.categoryMatch(category.id)]),
      ],
    });
    await fixture.control(documentId, 2);
    const session = fixture.posting.reviewSession();
    const ready = { filter: 'READY' } as const;
    const { version } = await session.preview(scope, ready);
    await session.select(scope, {
      ...ready,
      version,
      mode: 'EXPLICIT',
      rows: [{ documentId, ordinal: 1 }],
    });

    // 歷史列都符合鎖內查詢範圍，且筆數超過一次可傳給資料庫的參數上限。
    const historyCount = 33_500;
    const batchSize = 2_000;
    const history = {
      ledgerId,
      creatorId: uploaderId,
      accountId: account.id,
      categoryId: category.id,
      type: 'EXPENSE' as const,
      date: new Date(day),
      amount: 100,
    };
    for (let inserted = 0; inserted < historyCount; inserted += batchSize) {
      await prisma.transaction.createMany({
        data: Array.from({ length: Math.min(batchSize, historyCount - inserted) }, () => history),
      });
    }
    expect((await fixture.counts()).transactions).toBe(historyCount);

    const review = await session.preview(scope, ready);
    expect(review.rows[0]?.duplicates).toEqual([]);
    const preview = await fixture.posting.preview(uploaderId, scope, {
      ...ready,
      version: review.version,
    });
    expect(preview.summary.counts.plannedEntries).toBe(1);
    const result = await fixture.confirm(preview);
    expect(result.groups.map(({ status }) => status)).toEqual(['POSTED']);
    expect(await fixture.counts()).toMatchObject({ transactions: historyCount + 1, claims: 1 });
    expect(await prisma.transaction.count({ where: { ledgerId, amount: 200 } })).toBe(1);
  });

  it.each(cases)(
    'IMP-03 $sample.name 原始 $total 筆、預計入帳 $posted 筆',
    async ({ sample, total, posted, holds }) => {
      const fixture = await start();
      const account = await fixture.createAccount('虛構明細帳戶', sample.layout === 'CARD');
      const expense = await fixture.createCategory('虛構明細支出');
      const income = await fixture.prisma.category.create({
        data: { ledgerId: fixture.ledgerId, type: 'INCOME', name: '虛構明細收入' },
      });
      const pages = recognitionPages(sample, (amount) => [
        fixture.match(account.id),
        fixture.categoryMatch(amount.startsWith('-') ? expense.id : income.id),
      ]);
      const answers = independentAnswers(sample);
      const documentId = await publishPdf(fixture, sample, pages);
      await fixture.restart();

      const session = fixture.posting.reviewSession();
      await fixture.prisma.ledgerMember.create({
        data: { userId: fixture.uploaderId, ledgerId: fixture.otherLedgerId, role: 'EDITOR' },
      });
      const other = { ...fixture.scope, ledgerId: fixture.otherLedgerId };
      await expect(session.preview(other, all)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      await expect(
        session.preview({ ...fixture.scope, uploaderId: fixture.strangerId }, all),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });

      const rows = await reviewStatement(fixture, sample, documentId, answers);
      const held = new Map(holds.map((hold) => [hold.reference, hold]));
      const expected = answers.entries.filter(({ reference }) => !held.has(reference));
      expect(answers.entries).toHaveLength(total);
      expect(expected).toHaveLength(posted);
      expect(held.size).toBe(total - posted);
      for (const { reference, sources, amount, date, booked } of answers.entries) {
        const hold = held.get(reference);
        for (const { ordinal } of sources) {
          const row = rows[ordinal - 1]!;
          const draft = reviewedDraft(row);
          expect(draft).toMatchObject({
            amountMinor: String(amount),
            currency: 'TWD',
            date,
            sourceOrdinals: sources.map((source) => source.ordinal),
          });
          if (booked)
            expect(draft).toMatchObject({
              purchaseDate: date,
              postingDate: booked,
              dateBasis: 'PURCHASE',
            });
          if (hold) {
            expect({
              reference,
              reason: hold.reason,
              issues: row.issues,
              status: row.status,
              selected: row.selectable.explicit,
            }).toEqual({
              reference,
              reason: hold.reason,
              issues: [hold.issue],
              status: hold.status,
              selected: false,
            });
          } else {
            expect(row).toMatchObject({ status: 'READY', selectable: { explicit: true } });
          }
        }
      }

      const selected = expected.flatMap(({ sources }) =>
        sources.map(({ ordinal }) => ({ documentId, ordinal })),
      );
      const selectedOrdinals = new Set(selected.map(({ ordinal }) => ordinal));
      expect(
        rows.filter(({ selectable }) => selectable.explicit).map(({ ordinal }) => ordinal),
      ).toEqual(
        rows.filter(({ ordinal }) => selectedOrdinals.has(ordinal)).map(({ ordinal }) => ordinal),
      );
      const excluded = rows.filter(({ draftIds }) => draftIds.length === 0);
      expect(excluded.map(({ exclusion }) => exclusion)).toEqual(
        answers.sources
          .filter(({ disposition }) =>
            ['header', 'page-footer', 'balance', 'subtotal'].includes(disposition),
          )
          .map(({ disposition }) => disposition),
      );
      const current = await session.preview(fixture.scope, all);
      const excludedHeader = excluded.find(({ exclusion }) => exclusion === 'header')!;
      await expect(
        session.select(fixture.scope, {
          ...all,
          version: current.version,
          mode: 'EXPLICIT',
          rows: [{ documentId, ordinal: excludedHeader.ordinal }],
        }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_SELECTION_INVALID' });
      const crossPage = expected.find(({ sources }) => sources.length > 1);
      if (crossPage) {
        await expect(
          session.select(fixture.scope, {
            ...all,
            version: current.version,
            mode: 'EXPLICIT',
            rows: [{ documentId, ordinal: crossPage.sources[0]!.ordinal }],
          }),
        ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_GROUP_REQUIRED' });
      }

      const preview = await fixture.pick(selected);
      expect(preview.summary.counts).toMatchObject({
        plannedEntries: posted,
        remainingDrafts: holds.length,
        sourceRows: selected.length,
        linkOnly: 0,
      });
      const before = { ...fixture.empty, accounts: 1, categories: 2 };
      expect(await fixture.counts()).toEqual(before);
      const key = randomUUID();
      const command = {
        review: preview.review,
        previewId: preview.previewId,
        groupIds: preview.groupIds,
        key,
      };
      await fixture.assertUnauthorized(preview, key);
      await expect(
        fixture.posting.confirm(fixture.uploaderId, other, {
          ...command,
          confirmed: true,
        }),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      expect(await fixture.counts()).toEqual(before);

      const result = await fixture.confirm(preview, key);
      expect(result.progressSynced).toBe(true);
      expect(result.groups.map(({ groupId }) => groupId)).toEqual(preview.groupIds);
      expect(
        result.groups.map((group) =>
          group.status === 'POSTED' ? group.transactionIds.length : group.status,
        ),
      ).toEqual(Array.from({ length: posted }, () => 1));
      const transactions = await verifyFormalSources(
        fixture,
        documentId,
        expected,
        {
          income: income.id,
          expense: expense.id,
        },
        account.id,
      );
      const after = {
        ...before,
        transactions: posted,
        groups: posted,
        claims: selected.length,
        sourceLinks: selected.length,
        keys: 1,
        batches: 1,
        confirmations: 1,
      };
      await expect(
        fixture.posting.remaining(fixture.uploaderId, fixture.scope, selected),
      ).resolves.toEqual([]);
      expect(await fixture.counts()).toEqual(after);
      await expect(fixture.confirm(preview, key)).resolves.toEqual(result);
      expect((await fixture.confirm(preview, randomUUID())).groups).toEqual(result.groups);
      expect(await fixture.counts()).toEqual(after);
      expect(await fixture.transactions()).toEqual(transactions);
      const where = { ledgerId: fixture.otherLedgerId };
      expect(await fixture.prisma.transaction.count({ where })).toBe(0);
      expect(await fixture.prisma.importBatch.count({ where })).toBe(0);
      expect(await fixture.prisma.importSourceRow.count({ where })).toBe(0);
      const pendingReview = await session.preview(fixture.scope, { ...all, documentId });
      for (const hold of holds) {
        const entry = answers.entries.find(({ reference }) => reference === hold.reference)!;
        const pending = entry.sources.map(({ ordinal }) => ({ documentId, ordinal }));
        await expect(
          fixture.posting.remaining(fixture.uploaderId, fixture.scope, pending),
        ).resolves.toEqual(pending);
        for (const { ordinal } of pending) {
          const row = pendingReview.rows.find((row) => row.ordinal === ordinal)!;
          expect(row).toMatchObject({ status: hold.status, issues: [hold.issue] });
          expect(reviewedDraft(row).amountMinor).toBe(String(entry.amount));
        }
      }
    },
    300_000,
  );

  it('IMP-05：先選新分類提案，再改選同帳本既有分類', async () => {
    const fixture = await start();
    const account = await fixture.createAccount('虛構分類測試帳戶');
    const category = await fixture.createCategory('虛構既有交通');
    const documentId = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -10_500), postingSource(2, -10_500, 'subtotal')],
      drafts: [expenseDraft(1, '-10500', [fixture.match(account.id)])],
    });
    fixture.proposalDocument = documentId;
    await fixture.control(documentId, 2);
    const session = fixture.posting.reviewSession();
    const { version, matching } = await session.preview(fixture.scope, all);
    const group = matching.groups.find(({ role }) => role === 'CATEGORY')!;
    expect(group.proposal).toEqual({ kind: 'CATEGORY', name: '匯入旅費', type: 'EXPENSE' });
    const selection = { groupId: group.id, draftIds: group.drafts.map(({ draftId }) => draftId) };
    await session.applyMatching(fixture.scope, {
      ...all,
      version,
      selections: [{ ...selection, choice: { kind: 'PROPOSAL' } }],
    });
    const rows = [{ documentId, ordinal: 1 }];
    const proposal = await fixture.pick(rows);
    expect(proposal.summary.proposals).toMatchObject([{ kind: 'CATEGORY', name: '匯入旅費' }]);
    const current = await session.preview(fixture.scope, all);
    await session.applyMatching(fixture.scope, {
      ...all,
      version: current.version,
      selections: [{ ...selection, choice: { kind: 'EXISTING', id: category.id } }],
    });
    await expect(fixture.confirm(proposal)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    expect(await fixture.counts()).toEqual({ ...fixture.empty, accounts: 1, categories: 1 });
    const preview = await fixture.pick(rows);
    expect(preview.summary.proposals).toEqual([]);
    expect(preview.summary.entries).toMatchObject([
      { categoryId: category.id, amountMinor: '10500' },
    ]);
    expect((await fixture.confirm(preview)).groups).toMatchObject([{ status: 'POSTED' }]);
    expect(await fixture.transactions()).toMatchObject([
      { categoryId: category.id, amount: 10_500 },
    ]);
    expect(await fixture.counts()).toMatchObject({
      transactions: 1,
      categories: 1,
      resolutions: 0,
    });
  });

  it('IMP-06：同店同日同額留 2 筆，略過重疊列，既有交易完整保留', async () => {
    const fixture = await start();
    const account = await fixture.createAccount('虛構消費帳戶');
    const category = await fixture.createCategory('虛構消費分類');
    const { prisma, ledgerId, uploaderId } = fixture;
    // 一般記帳完成後會讀取交易畫面。手動建立的使用者也需要註冊時建立的暫用帳戶。
    await prisma.account.create({
      data: { userId: uploaderId, name: TEMPORARY_ACCOUNT_NAME, isTemporary: true },
    });
    const merchant = '虛構同店';
    const transactions = new TransactionsService(
      prisma,
      new IdempotencyService(prisma),
      new LedgerPeopleService(prisma),
      new CategoriesService(prisma),
    );
    const prior = await transactions.create(
      ledgerId,
      uploaderId,
      {
        type: 'EXPENSE',
        date: day,
        amount: 12_500,
        accountId: account.id,
        categoryId: category.id,
        title: merchant,
      },
      randomUUID(),
    );
    const before = await prisma.transaction.findUniqueOrThrow({ where: { id: prior.id } });
    const matches = [fixture.match(account.id), fixture.categoryMatch(category.id)];
    const publish = async (references: string[]) => {
      const rows = references.map((reference, index) => ({
        ...postingSource(index + 1, -12_500),
        reference,
      }));
      const subtotal = references.length + 1;
      const documentId = await fixture.publish({
        page: 1,
        rows: [...rows, postingSource(subtotal, -12_500 * references.length, 'subtotal')],
        drafts: rows.map(({ ordinal }) => expenseDraft(ordinal, '-12500', matches)),
      });
      await fixture.control(documentId, subtotal);
      return documentId;
    };
    const top = await publish(['同店甲', '同店乙']);
    const lower = await publish(['同店甲']);
    const session = fixture.posting.reviewSession();
    const beforeDetails = await session.preview(fixture.scope, all);
    const purchases = beforeDetails.rows.filter(({ draftIds }) => draftIds.length === 1);
    expect(purchases).toHaveLength(3);
    await session.setDecisions(
      fixture.scope,
      { ...all, version: beforeDetails.version },
      purchases.map((row) => ({
        decision: {
          kind: 'DETAIL',
          documentId: row.documentId,
          draftId: reviewedDraft(row).id,
          detail: { merchant },
        },
      })),
    );
    const duplicated = await session.preview(fixture.scope, all);
    const candidates = duplicated.rows.filter(({ draftIds }) => draftIds.length === 1);
    expect(candidates).toHaveLength(3);
    for (const row of candidates) {
      expect(row.status).toBe('DUPLICATE');
      expect(row.duplicates).toContainEqual(
        expect.objectContaining({
          id: prior.id,
          origin: 'EXISTING',
          documentId: undefined,
          reasons: ['SAME_TRANSACTION'],
        }),
      );
    }
    const overlap = candidates.find(({ documentId }) => documentId === lower)!;
    const overlappingId = candidates.find(
      ({ documentId, ordinal }) => documentId === top && ordinal === 1,
    )!.draftIds[0];
    expect(overlap.duplicates).toContainEqual(
      expect.objectContaining({
        id: overlappingId,
        origin: 'SAME_BATCH',
        documentId: top,
        reasons: ['SOURCE_REFERENCE', 'SAME_TRANSACTION'],
      }),
    );
    await session.setDecisions(
      fixture.scope,
      { ...all, version: duplicated.version },
      candidates.map((row) => ({
        decision: {
          kind: 'DUPLICATE',
          documentId: row.documentId,
          draftId: reviewedDraft(row).id,
          keep: row.documentId === top,
        },
      })),
    );
    const kept: RowPointer[] = [
      { documentId: top, ordinal: 1 },
      { documentId: top, ordinal: 2 },
    ];
    const reviewed = await session.preview(fixture.scope, all);
    expect(
      reviewed.rows.find(({ documentId, ordinal }) => documentId === lower && ordinal === 1),
    ).toMatchObject({ status: 'SKIPPED', selectable: { explicit: false } });
    const preview = await fixture.pick(kept);
    expect(preview.summary.counts).toMatchObject({ plannedEntries: 2, linkOnly: 0 });
    expect(await fixture.transactions()).toEqual([before]);
    expect((await fixture.confirm(preview)).groups).toMatchObject([
      { status: 'POSTED' },
      { status: 'POSTED' },
    ]);
    const after = await fixture.transactions();
    expect(after.find(({ id }) => id === prior.id)).toEqual(before);
    expect(after.filter(({ id }) => id !== prior.id)).toMatchObject(
      Array.from({ length: 2 }, () => ({
        type: 'EXPENSE',
        date: new Date(day),
        amount: 12_500,
        accountId: account.id,
        categoryId: category.id,
      })),
    );
    expect(
      await prisma.importSourceRow.findMany({
        where: { ledgerId },
        orderBy: { ordinal: 'asc' },
        select: { documentId: true, ordinal: true },
      }),
    ).toEqual(kept);
    expect(await fixture.dispositions()).toEqual(['CREATED', 'CREATED']);
    expect(await fixture.counts()).toMatchObject({
      transactions: 3,
      groups: 2,
      sourceLinks: 2,
      claims: 2,
    });
  });

  it('IMP-07：兩個來源只記 1 筆轉帳，正式報表收支皆為 0', async () => {
    const fixture = await start();
    const { preview } = await fixture.prepareTransfer(false);
    const { prisma, ledgerId, uploaderId } = fixture;
    const from = await prisma.account.findFirstOrThrow({
      where: { userId: uploaderId, type: 'CASH' },
    });
    const to = await prisma.account.findFirstOrThrow({
      where: { userId: uploaderId, type: 'CREDIT_CARD' },
    });
    expect(preview.summary.entries).toMatchObject([
      {
        kind: 'TRANSFER',
        amountMinor: '1500000',
        movements: [
          { accountId: from.id, amountMinor: '-1500000' },
          { accountId: to.id, amountMinor: '1500000' },
        ],
      },
    ]);
    const report = new StatisticsService(prisma);
    const statistics = () =>
      report.getStatistics(uploaderId, ledgerId, { from: day, to: day, perspective: 'LEDGER' });
    const before = await statistics();
    const zero = { income: 0, expense: 0, net: 0 };
    expect(before).toMatchObject({
      totals: zero,
      ledger: zero,
      mine: zero,
      incomeGroups: [],
      expenseGroups: [],
    });
    expect(await fixture.balances()).toEqual([0, 0]);
    const outcome = await fixture.confirm(preview);
    expect(outcome.groups).toMatchObject([{ status: 'POSTED' }]);
    expect(await fixture.transactions()).toMatchObject([
      {
        type: 'TRANSFER',
        amount: 1_500_000,
        accountId: from.id,
        toAccountId: to.id,
      },
    ]);
    expect(await fixture.counts()).toMatchObject({
      transactions: 1,
      groups: 1,
      claims: 2,
      sourceLinks: 2,
    });
    expect(await fixture.balances()).toEqual([-1_500_000, 1_500_000]);
    expect(await statistics()).toEqual(before);
  });
});

// 經正式登入與 HTTP 路由走完整批上限。請求大小限制只在這一層出現。
describe('整批 1,999 筆經 HTTP 入帳與撤銷', () => {
  let fixture: ImportAccountingFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('1,999 筆加 1 列小計可一次入帳並撤銷，餘額回到入帳前', async () => {
    const current = (fixture = new ImportAccountingFixture());
    await current.start();
    const { userId, token } = await current.login();
    const { prisma, ledgerId } = current;
    await prisma.ledger.create({
      data: { id: ledgerId, name: '虛構整批帳本', members: { create: { userId, role: 'OWNER' } } },
    });
    const count = 1_999;
    const { scope, review } = await current.prepare(userId, count);
    const route = `/api/ledgers/${ledgerId}/import-batches/${scope.batchId}`;
    const post = (path: string, body: object, status: number, key?: string) =>
      current
        .http()
        .post(`${route}/${path}`)
        .auth(token, { type: 'bearer' })
        .set(key ? { 'Idempotency-Key': key } : {})
        .send(body)
        .expect(status);
    const accounts = await prisma.account.findMany({
      where: { userId, name: `虛構現金 ${scope.batchId}` },
    });
    const balance = async () => {
      const { balances } = await new AccountsService(prisma).calculateBalances(accounts);
      return [...balances.values()];
    };
    const active = () => prisma.transaction.count({ where: { ledgerId, deletedAt: null } });
    expect(await balance()).toEqual([0]);

    const { approval } = (await post('confirmation-previews', review, 200)).body as {
      approval: PostingApproval;
    };
    expect(approval.groupIds).toHaveLength(count);
    const posted = (
      await post('confirmations', { ...approval, confirmed: true }, 201, randomUUID())
    ).body as Awaited<ReturnType<ImportPostingService['confirm']>>;
    expect(posted.groups.filter(({ status }) => status === 'POSTED')).toHaveLength(count);
    expect(await active()).toBe(count);
    // 各筆金額依序為 1 至 1,999 元，以分表示。
    expect(await balance()).toEqual([(-count * (count + 1) * 100) / 2]);

    const undoPreview = (
      await post(
        'undo-previews',
        { confirmationId: posted.confirmationId, groupIds: approval.groupIds },
        200,
      )
    ).body as Awaited<ReturnType<ImportUndoService['preview']>>;
    const command = { ...undoPreview.approval, confirmed: true };
    // 確認此案例確實超過一般端點的 100 KiB。
    expect(Buffer.byteLength(JSON.stringify(command))).toBeGreaterThan(300 * 1024);
    const undone = (await post('undos', command, 201, randomUUID())).body as Awaited<
      ReturnType<ImportUndoService['execute']>
    >;
    expect(undone.groups).toHaveLength(count);
    expect(await active()).toBe(0);
    expect(await balance()).toEqual([0]);
  }, 900_000);
});

function expenseDraft(
  ordinal: number,
  amountMinor: string,
  candidateGroups: DraftInput['candidateGroups'],
): DraftInput {
  return {
    date: day,
    currency: 'TWD',
    amountMinor,
    rowOrdinals: [ordinal],
    issueCodes: [],
    candidateGroups,
  };
}

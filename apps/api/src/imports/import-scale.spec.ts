/** IMP-03 的離線驗收。從實際 PDF 預覽走到暫存及 T09 審核。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import type { PrismaService } from '../prisma/prisma.service';
import { ImportDocumentService, type OfflineDocumentRecognizer } from './import-document.service';
import { createStagedReviewSession } from './import-review-staging';
import type { SessionReviewRow } from './import-review-session.types';
import {
  recognizeScalePage,
  scaleAnswer,
  scaleDraftErrors,
  scaleTotals,
  type ScaleDraft,
  type ScaleFile,
} from './import-scale.fixture-spec';
import { ImportStagingService } from './import-staging.service';
import type {
  BatchScope,
  Collection,
  DocumentScope,
  OwnerScope,
  SourceRow,
} from './import-staging.types';

const pageSize = 100;
const all = { filter: 'ALL', limit: pageSize } as const;
const noDraftErrors = { missing: 0, repeated: 0, header: 0, foreign: 0 };
const bankFile = 'historical-bank.pdf';
const cardFile = 'historical-card.pdf';
type StagedDraft = ScaleDraft & { id: string };

function checksum(png: Buffer): string {
  return createHash('sha256').update(png).digest('hex');
}

function draftValues({
  documentId,
  sourceOrdinals,
  currency,
  amountMinor,
}: ScaleDraft): ScaleDraft {
  return { documentId, sourceOrdinals, currency, amountMinor };
}

function sourceValues({
  documentId,
  ordinal,
  reference,
  positions,
  disposition,
  currency,
  amountMinor,
}: SourceRow & { documentId: string }) {
  return { documentId, ordinal, reference, positions, disposition, currency, amountMinor };
}

// 真實預覽與工作佇列處理 35 頁。辨識回應及帳本權限由本機替身提供。
describe('IMP-03 跨頁明細的暫存及審核', () => {
  it('兩人各匯入一份，重啟後逐列核對 11 與 1,286 筆', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ledger-import-scale-'));
    initializeGenerationMarker({ root, generation: 'import-scale' });
    let now = Date.UTC(2026, 11, 18, 15, 55);
    const clock = () => now;
    const bankOwner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
    const cardOwner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
    const memberRole = ({ ledgerId, userId }: { ledgerId: string; userId: string }) => {
      if (ledgerId === bankOwner.ledgerId && userId === bankOwner.uploaderId) return 'OWNER';
      if (ledgerId === cardOwner.ledgerId && userId === cardOwner.uploaderId) return 'OWNER';
      if (ledgerId === bankOwner.ledgerId && userId === cardOwner.uploaderId) return 'EDITOR';
      return undefined;
    };
    const write = jest.fn();
    const prisma = {
      ledgerMember: {
        findUnique: ({
          where: { ledgerId_userId },
        }: {
          where: { ledgerId_userId: Parameters<typeof memberRole>[0] };
        }) => {
          const role = memberRole(ledgerId_userId);
          return role ? { role } : null;
        },
      },
      ledger: { findUnique: () => ({ archivedAt: null }) },
      account: { create: write },
      category: { create: write },
      transaction: { create: write },
    } as unknown as PrismaService;

    const approved = new Map<string, { file: ScaleFile; page: number }>();
    const delivered: { file: ScaleFile; page: number }[] = [];
    const recognize: OfflineDocumentRecognizer = ({ png, page }) => {
      const input = approved.get(checksum(png));
      if (!input || input.page !== page) throw new Error('辨識收到錯誤頁次或未核可的副本');
      delivered.push(input);
      return recognizeScalePage(input.file, page);
    };

    async function start(limit: number) {
      const staging = new ImportStagingService({ root, generation: 'import-scale', clock }, prisma);
      const document = new ImportDocumentService(staging, prisma, recognize, limit, clock);
      const review = createStagedReviewSession(staging, {
        canEdit: async ({ ledgerId, uploaderId }) => {
          await requireLedgerAccess(prisma, uploaderId, ledgerId, 'EDITOR', false);
          return true;
        },
        clock,
        readCatalog: () => ({ accounts: [], categories: [] }),
        readLedgerCurrency: () => 'TWD',
      });
      try {
        await staging.onModuleInit();
        return { staging, document, review };
      } catch (error) {
        document.close();
        await staging.onModuleDestroy();
        throw error;
      }
    }

    let services: Awaited<ReturnType<typeof start>> | undefined;
    async function stop() {
      const current = services;
      services = undefined;
      current?.document.close();
      await current?.staging.onModuleDestroy();
    }

    async function upload(owner: OwnerScope, file: ScaleFile): Promise<DocumentScope> {
      const { staging } = services!;
      const bytes = await readFile(join(__dirname, 'fixtures', 'files', file));
      const { id: batchId, version } = (await staging.mutate(
        { action: 'create', scope: owner },
        randomUUID(),
      )) as { id: string; version: number };
      const batch = { ...owner, batchId };
      const incoming = await staging.receive(batch, Readable.from([bytes]));
      try {
        const { documentId } = (await staging.upload(
          batch,
          version,
          'PDF',
          incoming,
          randomUUID(),
        )) as { documentId: string };
        return { ...batch, documentId };
      } finally {
        await staging.discard(incoming.fileId);
      }
    }

    async function approve(scope: DocumentScope, file: ScaleFile, pages: number) {
      const { document } = services!;
      const copy = (await document.preview(scope))!;
      expect(copy.pages).toHaveLength(pages);
      for (const [index, png] of copy.pages.entries()) {
        approved.set(checksum(png), { file, page: index + 1 });
      }
      expect(
        await document.confirm(
          scope,
          copy.version,
          copy.pages.map((_, index) => index),
          true,
        ),
      ).toBe(true);
    }

    async function collect<T>(scope: BatchScope, kind: Collection): Promise<T[]> {
      const items: T[] = [];
      for (let page = 1; ; page += 1) {
        const response = (await services!.staging.collection(scope, kind, {
          page,
          limit: pageSize,
        })) as { items: T[]; total: number };
        items.push(...response.items);
        if (page * pageSize >= response.total) return items;
      }
    }

    async function verify(
      scope: DocumentScope,
      file: ScaleFile,
      counts: { pages: number; rows: number; drafts: number; headers: number },
      totals: { income: bigint; expense: bigint },
    ) {
      const answer = scaleAnswer(file, scope.documentId);
      const rows = (await collect<SourceRow & { documentId: string }>(scope, 'source-rows')).map(
        sourceValues,
      );
      expect(rows).toHaveLength(counts.rows);
      expect(rows).toEqual(answer.rows);
      expect(rows.filter(({ disposition }) => disposition === 'header')).toHaveLength(
        counts.headers,
      );
      expect(await collect(scope, 'documents')).toMatchObject([
        {
          documentId: scope.documentId,
          pageCount: counts.pages,
          pagesDone: counts.pages,
          status: 'REVIEW_READY',
        },
      ]);

      const staged = await collect<StagedDraft>(scope, 'drafts');
      expect(staged).toHaveLength(counts.drafts);
      expect(new Set(staged.map(({ id }) => id)).size).toBe(counts.drafts);
      expect(scaleDraftErrors(staged, answer)).toEqual(noDraftErrors);
      expect(
        staged.map(draftValues).sort((a, b) => a.sourceOrdinals.at(-1)! - b.sourceOrdinals.at(-1)!),
      ).toEqual(answer.drafts);
      expect(scaleTotals(staged)).toEqual(new Map([['TWD', totals]]));

      const reviewRows: SessionReviewRow[] = [];
      for (let page = 1; page <= Math.ceil(counts.rows / pageSize); page += 1) {
        const review = await services!.review.preview(scope, { ...all, page });
        expect(review.total).toBe(counts.rows);
        expect(review.batch).toEqual({ sourceRows: counts.rows, drafts: counts.drafts });
        expect(review.documents.map(({ documentId }) => documentId)).toEqual([scope.documentId]);
        reviewRows.push(...review.rows);
      }
      const draftsBySource = new Map(
        answer.drafts.flatMap((draft) =>
          draft.sourceOrdinals.map((ordinal) => [ordinal, draft] as const),
        ),
      );
      expect(
        reviewRows.map(({ documentId, ordinal, source, exclusion }) => ({
          ordinal,
          exclusion,
          source: sourceValues({ ...source, documentId }),
        })),
      ).toEqual(
        answer.rows.map((source) => ({
          ordinal: source.ordinal,
          exclusion:
            source.disposition === 'keep' ||
            (source.disposition === 'continuation' && draftsBySource.has(source.ordinal))
              ? undefined
              : source.disposition,
          source,
        })),
      );
      const reviewed = new Map<string, ScaleDraft>();
      for (const { ordinal, documentId, drafts, draftIds } of reviewRows) {
        const expected = draftsBySource.get(ordinal);
        expect(draftIds).toEqual(drafts.map(({ id }) => id));
        expect(drafts.map((draft) => draftValues({ ...draft, documentId }))).toEqual(
          expected ? [expected] : [],
        );
        for (const draft of drafts) reviewed.set(draft.id, { ...draft, documentId });
      }
      const reviewDrafts = [...reviewed.values()];
      expect(reviewDrafts).toHaveLength(counts.drafts);
      expect([...reviewed.keys()].sort()).toEqual(staged.map(({ id }) => id).sort());
      expect(scaleDraftErrors(reviewDrafts, answer)).toEqual(noDraftErrors);
      expect(scaleTotals(reviewDrafts)).toEqual(new Map([['TWD', totals]]));
    }

    try {
      now -= 86_400_000;
      services = await start(1);
      now += 86_400_000;
      const bank = await upload(bankOwner, bankFile);
      const card = await upload(cardOwner, cardFile);
      expect(await services.document.drain()).toBe(2);
      expect(delivered).toEqual([]);
      await approve(bank, bankFile, 2);
      expect(await services.document.drain()).toBe(1);
      now += 5 * 60_000;
      await approve(card, cardFile, 33);
      expect(await services.document.drain()).toBe(1);
      const firstPages = [
        { file: bankFile, page: 1 },
        { file: cardFile, page: 1 },
      ];
      expect(delivered).toEqual(firstPages);
      const partialIds = new Map<string, string[]>();
      for (const source of [bank, card]) {
        expect(await collect(source, 'documents')).toMatchObject([
          { pagesDone: 1, status: 'PAUSED' },
        ]);
        partialIds.set(
          source.documentId,
          (await collect<StagedDraft>(source, 'drafts')).map(({ id }) => id),
        );
      }
      expect(partialIds.get(bank.documentId)).toHaveLength(5);
      expect(partialIds.get(card.documentId)).toHaveLength(40);

      await stop();
      services = await start(40);
      approved.clear();
      for (const source of [bank, card]) {
        const saved = await collect<StagedDraft>(source, 'drafts');
        expect(saved.map(({ id }) => id)).toEqual(partialIds.get(source.documentId));
        await services.document.resume(source);
      }
      expect(await services.document.drain()).toBe(2);
      expect(delivered).toEqual(firstPages);
      await approve(bank, bankFile, 2);
      expect(await services.document.drain()).toBe(1);
      await approve(card, cardFile, 33);
      expect(await services.document.drain()).toBe(1);
      expect(delivered).toEqual([
        ...firstPages,
        { file: bankFile, page: 2 },
        ...Array.from({ length: 32 }, (_, index) => ({ file: cardFile, page: index + 2 })),
      ]);

      await verify(
        bank,
        bankFile,
        { pages: 2, rows: 17, drafts: 11, headers: 2 },
        { income: 377_500n, expense: 12_345_679_325_200n },
      );
      await verify(
        card,
        cardFile,
        { pages: 33, rows: 1352, drafts: 1286, headers: 33 },
        { income: 307_000n, expense: 95_664_400n },
      );
      for (const scope of [
        { ...bank, uploaderId: card.uploaderId },
        { ...card, ledgerId: bank.ledgerId },
        { ...card, uploaderId: bank.uploaderId },
      ]) {
        await expect(
          services.staging.collection(scope, 'source-rows', { page: 1, limit: pageSize }),
        ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
        await expect(services.review.preview(scope, all)).rejects.toMatchObject({
          errorCode: 'NOT_FOUND',
        });
      }
      expect(write).toHaveBeenCalledTimes(0);
    } finally {
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});

// 對同一套計數逐一注入錯誤，證明每個零值斷言會抓到對應錯誤。
describe('IMP-03 逐列核對的負對照', () => {
  const expected = scaleAnswer(bankFile, 'bank');
  const first = expected.drafts[0]!;

  it.each([
    ['missing', expected.drafts.slice(1)],
    ['repeated', [...expected.drafts, first]],
    ['header', [...expected.drafts, { ...first, sourceOrdinals: [1] }]],
    ['foreign', [...expected.drafts, { ...first, documentId: 'card' }]],
  ] as const)('單獨抓到 %s', (kind, drafts) => {
    expect(scaleDraftErrors(drafts, expected)).toEqual({ ...noDraftErrors, [kind]: 1 });
  });
});

/** 從正式控制器分別量測核對、入帳預覽和確認，使用專庫與虛構歷史。 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Prisma } from '../src/generated/prisma/client';
import { ImportAccountingBatchController } from '../src/imports/import-accounting.controller';
import { ImportAccountingService } from '../src/imports/import-accounting.service';
import { ImportHistoryService } from '../src/imports/import-history.service';
import { ImportIntakeController } from '../src/imports/import-intake.controller';
import { ImportIntakeService } from '../src/imports/import-intake.service';
import { ImportPostingService } from '../src/imports/import-posting.service';
import { ImportUndoService } from '../src/imports/import-undo.service';
import { ImportPostingFixture } from './import-posting.fixture';

const historyCount = 50_000;
const benchmark = process.env.LEDGER_IMPORT_POSTING_BENCHMARK === '1' ? describe : describe.skip;
const extendedTimeout = 60_000;
const cases = [
  { name: 'dispersed default', distribution: 'dispersed', extend: false },
  { name: 'same-day default', distribution: 'same-day', extend: false },
];
if (process.env.LEDGER_IMPORT_POSTING_BENCHMARK_EXTENDED === '1') {
  cases.push({ name: 'same-day extended', distribution: 'same-day', extend: true });
}

type Stage = 'reviewMs' | 'previewMs' | 'confirmMs';
type BenchmarkResult = 'POSTED' | 'TIMEOUT' | 'ERROR';

function extendBenchmarkTransactions(prisma: ImportPostingFixture['prisma']) {
  const transact = prisma.$transaction.bind(prisma);
  type Transact = typeof transact;
  // 保留批次呼叫與已明定的期限。只有量測用戶端會套用延長期限。
  return jest
    .spyOn(prisma, '$transaction')
    .mockImplementation(
      (
        operation: Parameters<Transact>[0] | Prisma.PrismaPromise<unknown>[],
        options?: Parameters<Transact>[1],
      ) =>
        Array.isArray(operation)
          ? transact(operation, options)
          : transact(operation, {
              ...options,
              timeout: options?.timeout ?? extendedTimeout,
            }),
    );
}

// 各案只選 1 組入帳。建樣本、選取與清理都在計時外。
benchmark('正式匯入 50,000 筆歷史量測', () => {
  it.each(cases)(
    '$name',
    async ({ distribution, extend }) => {
      const fixture = new ImportPostingFixture();
      let intake: ImportIntakeService | undefined;
      let transaction: ReturnType<typeof extendBenchmarkTransactions> | undefined;
      const timings: Partial<Record<Stage, number>> = {};
      let result: BenchmarkResult = 'ERROR';
      let newTransactions: number | null = null;
      const measure = async <T>(stage: Stage, run: () => Promise<T>): Promise<T> => {
        const start = performance.now();
        try {
          return await run();
        } finally {
          timings[stage] = Math.round(performance.now() - start);
        }
      };
      try {
        await fixture.start();
        // 夾具有提案提示即使為空也會進入核對版本。正式核對與入帳都沿用無提示的預設值。
        fixture.posting = new ImportPostingService(fixture.prisma, fixture.stage(), {
          clock: () => fixture.now,
        });
        await fixture.prepare(1);
        const { prisma, scope, posting } = fixture;
        const account = await prisma.account.findFirstOrThrow({
          where: { userId: scope.uploaderId },
        });
        const category = await prisma.category.findFirstOrThrow({
          where: { ledgerId: scope.ledgerId },
        });
        const chunk = 2_000;
        for (let offset = 0; offset < historyCount; offset += chunk) {
          await prisma.transaction.createMany({
            data: Array.from({ length: Math.min(chunk, historyCount - offset) }, (_, index) => ({
              ledgerId: scope.ledgerId,
              creatorId: scope.uploaderId,
              accountId: account.id,
              categoryId: category.id,
              type: 'EXPENSE',
              amount: 500,
              // 分散樣本涵蓋入帳日及前 999 天。
              date: new Date(
                Date.UTC(2026, 0, 1 - (distribution === 'same-day' ? 0 : (offset + index) % 1_000)),
              ),
            })),
          });
        }

        const history = new ImportHistoryService(prisma);
        const accounting = new ImportAccountingBatchController(
          new ImportAccountingService(posting, history),
          posting,
          history,
          new ImportUndoService(prisma),
        );
        intake = new ImportIntakeService(fixture.stage(), prisma, {
          staging: {
            root: fixture.root!,
            generation: fixture.generation,
            clock: () => fixture.now,
          },
        });
        const review = new ImportIntakeController(intake);
        const params = { ledgerId: scope.ledgerId, id: scope.batchId };
        const user = {
          sub: scope.uploaderId,
          email: 'benchmark@example.invalid',
          sid: 'benchmark',
        };
        const key = randomUUID();
        try {
          const reviewed = await measure('reviewMs', () =>
            review.reviews(params, user, { filter: 'ready' }),
          );
          const previewed = await measure('previewMs', () =>
            accounting.preview(user, params, reviewed.reviewVersion),
          );
          expect(previewed.approval.groupIds).toHaveLength(1);
          if (extend) transaction = extendBenchmarkTransactions(prisma);
          const confirmed = await measure('confirmMs', () =>
            accounting.confirm(user, params, { ...previewed.approval, confirmed: true }, key),
          );
          expect(confirmed.groups).toMatchObject([{ status: 'POSTED' }]);
        } catch (error) {
          if (
            extend ||
            !(error instanceof Prisma.PrismaClientKnownRequestError) ||
            error.code !== 'P2028' ||
            !error.message.includes('expired transaction')
          )
            throw error;
          const counts = await fixture.counts();
          newTransactions = counts.transactions - historyCount;
          expect(counts).toMatchObject({ transactions: historyCount, claims: 0 });
          result = 'TIMEOUT';
          return;
        }
        const counts = await fixture.counts();
        newTransactions = counts.transactions - historyCount;
        expect(counts).toMatchObject({ transactions: historyCount + 1, claims: 1 });
        expect(
          await prisma.transaction.count({ where: { ledgerId: scope.ledgerId, amount: 100 } }),
        ).toBe(1);
        result = 'POSTED';
      } finally {
        console.log(
          'IMPORT_POSTING_BENCHMARK',
          JSON.stringify({
            distribution,
            timeout: extend ? 'extended-60s' : 'default',
            reviewMs: timings.reviewMs ?? null,
            previewMs: timings.previewMs ?? null,
            confirmMs: timings.confirmMs ?? null,
            result,
            newTransactions,
          }),
        );
        intake?.onModuleDestroy();
        // 清理大量樣本不列入量測。預設期限也只保留到確認結束。
        const cleanupTransaction = transaction ?? extendBenchmarkTransactions(fixture.prisma);
        try {
          await fixture.close();
        } finally {
          cleanupTransaction.mockRestore();
        }
      }
    },
    180_000,
  );
});

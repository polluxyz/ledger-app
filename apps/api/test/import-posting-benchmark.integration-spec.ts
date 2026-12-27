/** 從正式控制器分別量測核對、入帳預覽和確認，使用專庫與虛構歷史。 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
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

async function measure<T>(run: () => Promise<T>) {
  const start = performance.now();
  const result = await run();
  return { result, ms: Math.round(performance.now() - start) };
}

// 兩案各選 1 組入帳。建樣本、選取與清理都在計時外。
benchmark('正式匯入 50,000 筆歷史量測', () => {
  it.each(['dispersed', 'same-day'])(
    '%s',
    async (distribution) => {
      const fixture = new ImportPostingFixture();
      let intake: ImportIntakeService | undefined;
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
        const reviewed = await measure(() => review.reviews(params, user, { filter: 'ready' }));
        const previewed = await measure(() =>
          accounting.preview(user, params, reviewed.result.reviewVersion),
        );
        const confirmed = await measure(() =>
          accounting.confirm(user, params, { ...previewed.result.approval, confirmed: true }, key),
        );
        expect(previewed.result.approval.groupIds).toHaveLength(1);
        expect(confirmed.result.groups).toMatchObject([{ status: 'POSTED' }]);
        expect(await fixture.counts()).toMatchObject({ transactions: historyCount + 1, claims: 1 });
        expect(
          await prisma.transaction.count({ where: { ledgerId: scope.ledgerId, amount: 100 } }),
        ).toBe(1);
        console.log(
          'IMPORT_POSTING_BENCHMARK',
          JSON.stringify({
            distribution,
            reviewMs: reviewed.ms,
            previewMs: previewed.ms,
            confirmMs: confirmed.ms,
          }),
        );
      } finally {
        intake?.onModuleDestroy();
        await fixture.close();
      }
    },
    180_000,
  );
});

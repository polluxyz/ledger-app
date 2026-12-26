/** 以可控制的辨識回覆測試匯入服務，暫存與登入均使用替身。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { JwtPayload } from '@ledger/shared';
import type { PrismaService } from '../prisma/prisma.service';
import type { StagedReviewDocument } from './import-document-review';
import { ImportIntakeService } from './import-intake.service';
import { ImportPreview } from './import-preview';
import { importPreviewPixels } from './import-preview-pixels';
import type {
  DocumentTurn,
  ImportStagingService,
  OfflineProcessor,
} from './import-staging.service';
import type { DocumentScope, ImportJob, ImportPage, SourceType } from './import-staging.types';

const clock = () => 1_000;
const actor: JwtPayload = { sub: 'uploader', sid: 'session', email: 'test@example.invalid' };
const source = (documentId: string): DocumentScope => ({
  uploaderId: actor.sub,
  ledgerId: 'ledger',
  batchId: 'batch',
  documentId,
});
const scopeA = source('A');
const scopeB = source('B');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(beforePublish?: () => Promise<void>) {
  const original = await readFile(join(__dirname, 'fixtures', 'preview-files', 'transparent.png'));
  const started = deferred();
  const unblock = deferred();
  const completed = deferred();
  const documents = new Map<string, StagedReviewDocument>();
  const written: string[] = [];
  const add = (documentId: string, sourceType: SourceType = 'IMAGE') =>
    documents.set(documentId, {
      documentId,
      status: 'QUEUED',
      sourceType,
      pagesDone: 0,
      contentVersion: 1,
      expiresAt: 60_000,
      pageCount: 1,
      ...{ uploadedAt: clock() },
    });
  const record = (doc: StagedReviewDocument) => {
    written.push(doc.documentId);
    doc.pagesDone = 1;
    doc.status = 'REVIEW_READY';
  };
  let active = false;
  const staging = {
    collection: jest.fn(() => ({
      version: 1,
      items: structuredClone([...documents.values()]),
      total: documents.size,
    })),
    recognitionDocument: jest.fn((scope: DocumentScope) => ({
      ...documents.get(scope.documentId),
      originalPageOffset: 0,
      recognitionMaxPages: 4,
    })),
    deliverRecognition: jest.fn(
      async (
        _target: unknown,
        _limit: number,
        current: () => boolean,
        stillAuthorized: (() => Promise<boolean>) | undefined,
        send: () => unknown,
      ) =>
        (!stillAuthorized || (await stillAuthorized())) && current()
          ? { result: send() }
          : undefined,
    ),
    batch: jest.fn(() => ({ version: 1 })),
    mutate: jest.fn(({ scope }: { scope: DocumentScope }) => {
      documents.get(scope.documentId)!.status = 'QUEUED';
    }),
    drain: jest.fn(
      async (process: OfflineProcessor<ImportPage | ImportPage[]>, turn?: DocumentTurn) => {
        expect(active).toBe(false);
        active = true;
        try {
          let handled = 0;
          for (;;) {
            const doc = [...documents.values()].find(({ status }) => status === 'QUEUED');
            if (!doc) return handled;
            const job: ImportJob = {
              ...source(doc.documentId),
              contentVersion: doc.contentVersion,
              pageCount: 1,
              originalPageOffset: 0,
              rowsDone: 0,
              pagesDone: 0,
              generation: 'test',
              executionId: 'test',
            };
            const work = async () => {
              doc.status = 'PROCESSING';
              let authorize: (() => Promise<boolean>) | undefined;
              for await (const result of process({
                job,
                original,
                signal: new AbortController().signal,
                setPublishAuthorization: (check) => {
                  authorize = check;
                },
              })) {
                await beforePublish?.();
                if (authorize && !(await authorize())) break;
                expect(result).toMatchObject([{ page: 1 }]);
                record(doc);
              }
              if (doc.status === 'PROCESSING') doc.status = 'PAUSED';
            };
            await (turn ? turn(job, work) : work());
            handled += 1;
          }
        } finally {
          active = false;
          if (unblocked) completed.resolve();
        }
      },
    ),
    decodePreview: jest.fn(() =>
      Promise.resolve({
        pages: [
          {
            index: 0,
            width: original.readUInt32BE(16),
            height: original.readUInt32BE(20),
            png: original,
          },
        ],
        peakRssKiB: 0,
      }),
    ),
    readPreviewOriginal: jest.fn((scope: DocumentScope) =>
      Promise.resolve(
        scope.documentId === 'table' ? Buffer.from('Day,Value\n2024-02-29,1.25\n') : original,
      ),
    ),
    publishMappedTable: jest.fn(
      async (
        scope: DocumentScope,
        _version: number,
        readPage: () => ImportPage | undefined,
        stillAuthorized: () => Promise<boolean>,
      ) => {
        expect(await stillAuthorized()).toBe(true);
        expect(readPage()).toMatchObject({ page: 1 });
        record(documents.get(scope.documentId)!);
      },
    ),
  };
  let unblocked = false;
  let allowed = true;
  let loggedIn = true;
  let recognizing = 0;
  const recognize = jest.fn(async ({ pages }: { pages: { page: number; png: Buffer }[] }) => {
    const first = pages[0];
    if (!first) throw new Error('測試需要一頁');
    try {
      expect(++recognizing).toBe(1);
      started.resolve();
      await unblock.promise;
    } finally {
      recognizing -= 1;
    }
    return [{ page: first.page, rows: [] }];
  });
  const prisma = {
    ledgerMember: {
      findUnique: () =>
        allowed ? { role: 'OWNER', updatedAt: new Date(1), ledger: { archivedAt: null } } : null,
    },
    ledger: { findUnique: () => ({ archivedAt: null }) },
    authSession: {
      findUnique: () =>
        loggedIn ? { userId: actor.sub, revokedAt: null, expiresAt: new Date(60_000) } : null,
    },
  };
  const intake = new ImportIntakeService(
    staging as unknown as ImportStagingService,
    prisma as unknown as PrismaService,
    {
      staging: { root: 'unused', generation: 'test', clock },
      recognition: {
        recognize,
        dailyPageLimit: 10,
      },
    },
  );
  return {
    intake,
    staging,
    started,
    completed,
    documents,
    add,
    written,
    recognize,
    revoke: () => {
      allowed = false;
    },
    logout: () => {
      loggedIn = false;
    },
    unblock: () => {
      unblocked = true;
      unblock.resolve();
    },
  };
}

async function evictByFillingCache() {
  const previews = ['filler1', 'filler2'].map((id) => {
    const document = source(id);
    return new ImportPreview(
      document,
      clock(),
      () => true,
      clock,
      () =>
        Promise.resolve({
          pages: [{ index: 0, width: 1, height: 1, png: Buffer.alloc(64 * 1024 * 1024) }],
          peakRssKiB: 0,
        }),
    );
  });
  for (const [index, preview] of previews.entries()) {
    const document = source(`filler${index + 1}`);
    const release = await importPreviewPixels.acquire(
      preview,
      () => preview.restore(document, Buffer.from('fixture')),
      () => true,
    );
    release?.();
  }
  for (const preview of previews) importPreviewPixels.discard(preview);
}

/** 同意前須先預覽並檢查。回傳檢查後的畫面，供同意時使用新版號。 */
async function checkedPage(intake: ImportIntakeService, scope: DocumentScope) {
  const { revision } = await intake.page(scope, actor, 1);
  return intake.page(scope, actor, 1, { kind: 'check', value: true, revision });
}

/** 辨識尚未回覆時，另一份文件應可進入預覽處理。 */
describe('匯入文件並行操作', () => {
  it('A 等待辨識回覆期間，B 已開始查詢預覽', async () => {
    const { intake, add, staging, started, unblock, completed } = await fixture();
    add('A');
    const page = await checkedPage(intake, scopeA);
    const consent = intake.consent(scopeA, actor, {
      revision: page.revision,
      reviewedPages: [1],
      consent: true,
    });
    await started.promise;
    add('B');
    const before = staging.collection.mock.calls.length;
    const other = intake.page(scopeB, actor, 1);
    // 交棒一次即可判斷 B 是否進入暫存查詢，不依賴經過的時間。
    const count = await new Promise<number>((resolve) =>
      setImmediate(() => resolve(staging.collection.mock.calls.length)),
    );
    unblock();
    try {
      await Promise.all([consent, other, completed.promise]);
      expect(count).toBeGreaterThan(before);
    } finally {
      intake.onModuleDestroy();
    }
  });

  it.each(['尚未解碼', '已釋放像素'])(
    'A 等待辨識期間，B %s仍可核對，表格也可套用',
    async (state) => {
      const { intake, add, staging, started, unblock, completed, recognize, written } =
        await fixture();
      const table = source('table');
      try {
        let before: Awaited<ReturnType<typeof intake.page>> | undefined;
        if (state === '已釋放像素') {
          add('B');
          const first = await intake.page(scopeB, actor, 1);
          const masked = await intake.page(scopeB, actor, 1, {
            kind: 'replace',
            revision: first.revision,
            rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
          });
          before = await intake.page(scopeB, actor, 1, {
            kind: 'check',
            value: true,
            revision: masked.revision,
          });
          await evictByFillingCache();
        }
        add('A');
        const pageA = await checkedPage(intake, scopeA);
        await intake.consent(scopeA, actor, {
          revision: pageA.revision,
          reviewedPages: [1],
          consent: true,
        });
        await started.promise;
        if (!before) add('B');

        const pageB = await intake.page(scopeB, actor, 1);
        if (before)
          expect(pageB).toMatchObject({
            checked: true,
            masked: true,
            revision: before.revision,
            image: before.image,
          });
        const maskedB = await intake.page(scopeB, actor, 1, {
          kind: 'replace',
          revision: pageB.revision,
          rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
        });
        const checkedB = await checkedPage(intake, scopeB);
        await intake.consent(scopeB, actor, {
          revision: checkedB.revision,
          reviewedPages: [1],
          consent: true,
        });
        add('table', 'CSV');
        const columns = await intake.columns(table, actor, {});
        expect(columns.columns).toEqual(['Day', 'Value']);
        await expect(
          intake.applyColumns(table, actor, {
            revision: columns.revision,
            fields: {
              date: 'Day',
              amount: 'Value',
              title: '',
              direction: '',
              currency: '',
              transfer: '',
            },
          }),
        ).resolves.toEqual({ published: true });
        expect(recognize).toHaveBeenCalledTimes(1);
        expect(written).toEqual(['table']);

        await evictByFillingCache();
        unblock();
        await completed.promise;
        expect(recognize).toHaveBeenCalledTimes(2);
        expect(recognize.mock.calls[1]?.[0].pages[0]?.png.toString('base64')).toBe(
          maskedB.image.pngBase64,
        );
        expect(written).toEqual(['table', 'A', 'B']);
        expect(
          staging.readPreviewOriginal.mock.calls.some(([scope]) => scope.documentId === 'B'),
        ).toBe(true);
      } finally {
        unblock();
        intake.onModuleDestroy();
      }
    },
  );

  it.each(['撤權', '登出'])('辨識中%s時，已同意的文件不再交付或寫入', async (failure) => {
    const { intake, add, started, unblock, completed, recognize, written, logout, revoke } =
      await fixture();
    try {
      add('A');
      const pageA = await checkedPage(intake, scopeA);
      await intake.consent(scopeA, actor, {
        revision: pageA.revision,
        reviewedPages: [1],
        consent: true,
      });
      await started.promise;
      add('B');
      const pageB = await checkedPage(intake, scopeB);
      await intake.consent(scopeB, actor, {
        revision: pageB.revision,
        reviewedPages: [1],
        consent: true,
      });
      if (failure === '撤權') revoke();
      else logout();
      await expect(intake.page(scopeB, actor, 1)).rejects.toMatchObject({
        errorCode: failure === '撤權' ? 'NOT_FOUND' : 'UNAUTHORIZED',
      });
      unblock();
      await completed.promise;
      expect(recognize).toHaveBeenCalledTimes(1);
      expect(written).toEqual([]);
      await expect(intake.page(scopeA, actor, 1)).rejects.toMatchObject({
        errorCode: failure === '撤權' ? 'NOT_FOUND' : 'UNAUTHORIZED',
      });
    } finally {
      unblock();
      intake.onModuleDestroy();
    }
  });

  it('模型回覆已到，等候寫入期間登出也不發布', async () => {
    const publishing = deferred();
    const releaseWrite = deferred();
    const { intake, add, started, unblock, completed, written, logout } = await fixture(() => {
      publishing.resolve();
      return releaseWrite.promise;
    });
    try {
      add('A');
      const page = await checkedPage(intake, scopeA);
      await intake.consent(scopeA, actor, {
        revision: page.revision,
        reviewedPages: [1],
        consent: true,
      });
      await started.promise;
      unblock();
      await publishing.promise;
      logout();
      releaseWrite.resolve();
      await completed.promise;
      expect(written).toEqual([]);
    } finally {
      unblock();
      releaseWrite.resolve();
      intake.onModuleDestroy();
    }
  });
});

/** 用本機替身及實際暫存工作執行緒驗收合送。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { PrismaService } from '../prisma/prisma.service';
import {
  ImportDocumentService,
  type OfflineDocumentBatchRecognizer,
} from './import-document.service';
import type { ImportPreviewCopy } from './import-preview';
import { ImportStagingService } from './import-staging.service';
import type { BatchScope, Collection, DocumentScope, ImportPage } from './import-staging.types';
import { makePdf } from './import-test-pdf.fixture-spec';

jest.setTimeout(45_000);

type BatchInput = Parameters<OfflineDocumentBatchRecognizer>[0];

function fakePdf(count: number): Buffer {
  return makePdf(
    Array.from({ length: count }, (_, index) => ({
      box: '0 0 48 20',
      paint: `1 0 0 rg ${index} 0 8 10 re f`,
    })),
  );
}

function recognized({ pages }: BatchInput): ImportPage[] {
  const money = { currency: 'TWD', amountMinor: '-12500' };
  return pages.map(({ page }, index) => ({
    page,
    rows: [1, 2].map((row) => ({
      ordinal: index * 2 + row,
      reference: `${page}-${row}`,
      disposition: 'keep',
      positions: [{ page, row }],
      ...money,
    })),
    drafts: [{ rowOrdinals: [index * 2 + 2], date: '2026-01-01', issueCodes: [], ...money }],
  }));
}

const malformed: Record<string, (reply: ImportPage[]) => ImportPage[]> = {
  缺頁: ([first]) => [first!],
  多頁: ([first, second]) => [first!, second!, { ...second!, page: 4 }],
  重複頁: ([first]) => [first!, first!],
  頁序錯誤: ([first, second]) => [second!, first!],
  頁碼越界: ([first, second]) => [first!, { ...second!, page: 99 }],
  列位置錯誤: (reply) => {
    reply[1]!.rows[0]!.positions = [{ page: 99, row: 1 }];
    return reply;
  },
  列序不連續: (reply) => {
    reply[1]!.rows[0]!.ordinal = 4;
    return reply;
  },
  引用本次以外的列: (reply) => {
    reply[1]!.drafts![0]!.rowOrdinals = [5];
    return reply;
  },
};

// 每個案例使用獨立的 SQLite 暫存。帳本權限及辨識輸出由測試控制。
describe('T14f 文件合送', () => {
  const owner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
  const testTime = Date.UTC(2026, 11, 21);
  let now: number;
  const clock = () => now;
  let root: string;
  let staging: ImportStagingService;
  let service: ImportDocumentService;
  let prisma: PrismaService;
  let role: 'OWNER' | 'VIEWER';
  let recognize: jest.Mock<ReturnType<OfflineDocumentBatchRecognizer>, [BatchInput]>;

  function start(limit = 100): void {
    service = new ImportDocumentService(
      staging,
      prisma,
      undefined,
      limit,
      clock,
      (input, expiresAt) => staging.decodePreview(input, expiresAt),
      recognize,
      undefined,
      true,
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-t14f-'));
    role = 'OWNER';
    prisma = {
      ledgerMember: { findUnique: () => ({ role }) },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    recognize = jest.fn(recognized);
    initializeGenerationMarker({ root, generation: 't14f' });
    staging = new ImportStagingService({ root, generation: 't14f', clock }, prisma);
    now = testTime - 86_400_000;
    await staging.onModuleInit();
    now = testTime;
    start();
  });

  afterEach(async () => {
    service.close();
    await staging.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });

  async function batchVersion(scope: BatchScope): Promise<number> {
    return ((await staging.batch(scope)) as { version: number }).version;
  }

  async function upload(
    scope: BatchScope,
    count: number,
    replacement?: { id: string; version: number },
  ): Promise<DocumentScope> {
    const incoming = await staging.receive(scope, Readable.from([fakePdf(count)]));
    try {
      const { documentId } = (await staging.upload(
        scope,
        await batchVersion(scope),
        'PDF',
        incoming,
        randomUUID(),
        replacement,
      )) as { documentId: string };
      return { ...scope, documentId };
    } finally {
      await staging.discard(incoming.fileId);
    }
  }

  async function prepare(count: number): Promise<DocumentScope> {
    const { id: batchId } = (await staging.mutate(
      { action: 'create', scope: owner },
      randomUUID(),
    )) as { id: string };
    const scope = await upload({ ...owner, batchId }, count);
    expect(await service.drain()).toBe(1);
    return scope;
  }

  function confirm(
    scope: DocumentScope,
    copy: ImportPreviewCopy,
    plan?: readonly number[],
    stillAuthorized?: () => Promise<boolean>,
    reviewed = copy.pages.map((_, index) => index),
  ): Promise<boolean> {
    return service.confirm(scope, copy.version, reviewed, true, stillAuthorized, plan);
  }

  async function approve(
    scope: DocumentScope,
    plan: readonly number[],
    stillAuthorized?: () => Promise<boolean>,
  ): Promise<ImportPreviewCopy> {
    const copy = (await service.preview(scope))!;
    expect(await confirm(scope, copy, plan, stillAuthorized)).toBe(true);
    return copy;
  }

  async function items<T>(scope: DocumentScope, collection: Collection): Promise<T[]> {
    const { items } = (await staging.collection(scope, collection, { page: 1, limit: 100 })) as {
      items: T[];
    };
    return items;
  }

  async function contents(scope: DocumentScope) {
    return {
      rows: await items<{ ordinal: number; reference: string }>(scope, 'source-rows'),
      drafts: await items<{ sourceOrdinals: number[] }>(scope, 'drafts'),
    };
  }

  async function expectNoDelivery(scope: DocumentScope): Promise<void> {
    expect(recognize).not.toHaveBeenCalled();
    expect(await service.usage(scope)).toBe(0);
    expect(await contents(scope)).toEqual({ rows: [], drafts: [] });
  }

  it('依核可交付 1、2、4 頁，清除副本後停在第 7 頁，再確認從第 8 頁續辦', async () => {
    // 定時清理可能在暫停寫入後才驗證工作，並中止已完成的訊號。只看辨識返回當下的狀態。
    const abortedOnReturn: boolean[] = [];
    recognize.mockImplementation((input) => {
      abortedOnReturn.push(input.signal.aborted);
      return recognized(input);
    });
    const scope = await prepare(33);
    expect(await service.setRedactions(scope, 2, [{ left: 1, top: 1, right: 4, bottom: 4 }])).toBe(
      true,
    );
    const preview = (await service.preview(scope))!;
    const checks = jest.fn(() => Promise.resolve(true));
    const plan = [1, 2, 4];
    const confirmation = confirm(scope, preview, plan, checks);
    plan[0] = 4;
    expect(await confirmation).toBe(true);
    plan.length = 0;
    const [review] = service['reviews'].values();
    const priorPreview = review?.preview;
    const accept = jest.fn((): undefined => undefined);
    const drain = staging.drain.bind(staging);
    const verifyCleanup = jest.spyOn(staging, 'drain').mockImplementation((processor) =>
      drain(async function* (input) {
        for await (const result of processor(input)) {
          if (Array.isArray(result) && result.at(-1)?.page === 7) {
            expect(service['reviews'].size).toBe(0);
            expect(review?.approved).toBeUndefined();
            expect(review?.preview).toBeUndefined();
            expect(await service.preview(scope)).toBeUndefined();
            expect(await priorPreview?.simulateSend(scope, preview, accept)).toBe(false);
          }
          yield result;
        }
      }),
    );
    expect(await service.drain()).toBe(1);
    verifyCleanup.mockRestore();
    expect(accept).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(await items(scope, 'documents')).toEqual([
      expect.objectContaining({ pageCount: 33, pagesDone: 7, status: 'PAUSED' }),
    ]);
    expect(recognize.mock.calls.map(([{ pages }]) => pages.map(({ page }) => page))).toEqual([
      [1],
      [2, 3],
      [4, 5, 6, 7],
    ]);
    expect(abortedOnReturn).toEqual([false, false, false]);
    for (const [input] of recognize.mock.calls) {
      expect(Object.keys(input).sort()).toEqual(['effort', 'model', 'pages', 'signal']);
      for (const item of input.pages) {
        expect(Object.keys(item).sort()).toEqual(['page', 'png']);
        expect(item.png).toEqual(preview.pages[item.page - 1]);
      }
    }
    // 保留逐頁查驗。每次呼叫另在扣頁前後、辨識回覆後與寫入草稿前各驗權一次。
    expect(checks).toHaveBeenCalledTimes(19);
    expect(await service.usage(scope)).toBe(7);
    await service.resume(scope);
    expect(await service.drain()).toBe(1);
    expect(recognize).toHaveBeenCalledTimes(3);
    const nextPreview = (await service.preview(scope))!;
    expect(nextPreview.version).not.toBe(preview.version);
    expect(await confirm(scope, preview, [1])).toBe(false);
    expect(await confirm(scope, nextPreview, [1])).toBe(true);
    expect(await service.drain()).toBe(1);
    expect(recognize.mock.calls[3]![0].pages).toEqual([{ page: 8, png: nextPreview.pages[7] }]);
    const { rows, drafts } = await contents(scope);
    expect(rows.map(({ ordinal }) => ordinal)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect(
      drafts.map(({ sourceOrdinals }) => rows[sourceOrdinals[0]! - 1]!.reference).sort(),
    ).toEqual(Array.from({ length: 8 }, (_, i) => `${i + 1}-2`));
    expect(await service.usage(scope)).toBe(8);
  });

  it('拒絕無效計畫、舊確認和漏審，僅有合送替身時也拒絕逐頁確認', async () => {
    const scope = await prepare(4);
    const old = (await service.preview(scope))!;
    await service.setRedactions(scope, 0, [{ left: 1, top: 1, right: 4, bottom: 4 }]);
    const preview = (await service.preview(scope))!;
    for (const plan of [[], [0], [3], [NaN], new Array<number>(1), [4, 1]]) {
      expect(await confirm(scope, preview, plan)).toBe(false);
    }
    expect(await confirm(scope, old, [4])).toBe(false);
    expect(await confirm(scope, preview, [4], undefined, [0, 1, 3])).toBe(false);
    expect(await confirm(scope, preview)).toBe(false);
    expect(await service.drain()).toBe(0);
    await service.resume(scope);
    expect(await service.drain()).toBe(1);
    await expectNoDelivery(scope);
  });

  it('只有逐頁替身時拒絕合送計畫', async () => {
    service.close();
    const single = jest.fn(({ page }: { page: number }) => ({ page, rows: [] }));
    service = new ImportDocumentService(staging, prisma, single, 100, clock);
    const scope = await prepare(2);
    expect(await confirm(scope, (await service.preview(scope))!, [2])).toBe(false);
    await service.resume(scope);
    expect(await service.drain()).toBe(1);
    expect(single).not.toHaveBeenCalled();
    await expectNoDelivery(scope);
  });

  it.each([1, 2, 4])('在第 %i 頁重查成員權限失敗，整次交付 0 頁', async (lostAt) => {
    const scope = await prepare(4);
    const credential = jest.fn(() => Promise.resolve(true));
    await approve(scope, [4], credential);
    let reads = 0;
    const collect = staging.recognitionDocument.bind(staging);
    const observation = jest
      .spyOn(staging, 'recognitionDocument')
      .mockImplementation(async (...args) => {
        const reply = await collect(...args);
        // 領件後先讀文件一次。逐頁檢查時在讀到狀態後撤銷編輯權。
        if (++reads === lostAt + 1) role = 'VIEWER';
        return reply;
      });
    try {
      expect(await service.drain()).toBe(1);
      expect(credential).toHaveBeenCalledTimes(lostAt);
      expect(reads).toBe(lostAt + 1);
    } finally {
      observation.mockRestore();
      role = 'OWNER';
    }
    await expectNoDelivery(scope);
  });

  it('憑證在本次最後一頁失效，整次交付 0 頁', async () => {
    const scope = await prepare(4);
    let checks = 0;
    await approve(scope, [4], () => Promise.resolve(++checks < 4));
    expect(await service.drain()).toBe(1);
    expect(checks).toBe(4);
    await expectNoDelivery(scope);
  });

  it('內容在本次驗權中換版，整次交付 0 頁', async () => {
    const scope = await prepare(4);
    await approve(scope, [4], async () => {
      await upload(scope, 4, { id: scope.documentId, version: 1 });
      return true;
    });
    expect(await service.drain()).toBe(2);
    expect(await items(scope, 'documents')).toEqual([
      expect.objectContaining({ contentVersion: 2, pagesDone: 0 }),
    ]);
    await expectNoDelivery(scope);
  });

  it('最後一頁驗權回來前取消文件，整次交付 0 頁', async () => {
    const scope = await prepare(4);
    let checks = 0;
    await approve(scope, [4], async () => {
      if (++checks === 4) {
        await service.cancel(
          { action: 'cancel', scope, version: await batchVersion(scope), documentVersion: 1 },
          randomUUID(),
        );
      }
      return true;
    });
    expect(await service.drain()).toBe(1);
    expect(checks).toBe(4);
    expect(await items(scope, 'documents')).toEqual([]);
    expect(await service.preview(scope)).toBeUndefined();
    await expectNoDelivery(scope);
  });

  it('用量少於整次頁數時交付 0 頁，保留原用量', async () => {
    service.close();
    start(3);
    const scope = await prepare(4);
    await approve(scope, [4]);
    expect(await service.drain()).toBe(1);
    await expectNoDelivery(scope);
  });

  it.each(Object.entries(malformed))('回覆%s時保留上次來源列與草稿', async (_, fault) => {
    const scope = await prepare(3);
    await approve(scope, [1, 2]);
    let prior: Awaited<ReturnType<typeof contents>> | undefined;
    recognize.mockImplementationOnce(recognized).mockImplementationOnce(async (input) => {
      prior = await contents(scope);
      return fault(recognized(input));
    });
    expect(await service.drain()).toBe(1);
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(prior?.rows).toHaveLength(2);
    expect(prior?.drafts).toHaveLength(1);
    expect(await contents(scope)).toEqual(prior);
    expect(await items(scope, 'documents')).toEqual([
      expect.objectContaining({ status: 'FAILED', pagesDone: 1 }),
    ]);
  });

  it('暫存工作執行緒拒絕第 2 頁的草稿時，撤回第 1 頁的來源列與草稿', async () => {
    const scope = await prepare(2);
    await approve(scope, [2]);
    recognize.mockImplementationOnce((input) => {
      const result = recognized(input);
      // 只有暫存工作執行緒查驗問題代碼的格式。
      result[1]!.drafts![0]!.issueCodes = ['invalid code'];
      return result;
    });
    expect(await service.drain()).toBe(1);
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(await service.usage(scope)).toBe(2);
    expect(await contents(scope)).toEqual({ rows: [], drafts: [] });
    expect(await items(scope, 'documents')).toEqual([
      expect.objectContaining({ status: 'FAILED', pagesDone: 0 }),
    ]);
  });

  it('草稿可引用同次其他頁的列。跨次的續行各自保留', async () => {
    const scope = await prepare(3);
    await approve(scope, [1, 2]);
    recognize
      .mockImplementationOnce((input) => {
        const result = recognized(input);
        Object.assign(result[0]!.rows[1]!, { reference: 'B06', disposition: 'continuation' });
        return result;
      })
      .mockImplementationOnce((input) => {
        const result = recognized(input);
        Object.assign(result[0]!.rows[0]!, { reference: 'B06+', disposition: 'continuation' });
        result[0]!.drafts![0]!.rowOrdinals = [1, 3];
        return result;
      });
    expect(await service.drain()).toBe(1);
    const { rows, drafts } = await contents(scope);
    expect(rows.slice(1, 3)).toMatchObject([
      { ordinal: 2, reference: 'B06' },
      { ordinal: 3, reference: 'B06+' },
    ]);
    expect(drafts.map(({ sourceOrdinals }) => sourceOrdinals).sort()).toEqual([[2], [3, 5], [6]]);
  });

  it('回覆後的憑證檢查失敗時採用 0 頁，續辦不重送', async () => {
    const scope = await prepare(2);
    const credential = jest.fn(() => Promise.resolve(recognize.mock.calls.length === 0));
    await approve(scope, [2], credential);
    expect(await service.drain()).toBe(1);
    expect(credential).toHaveBeenCalledTimes(5);
    expect(await contents(scope)).toEqual({ rows: [], drafts: [] });
    expect(await service.usage(scope)).toBe(2);
    await service.resume(scope);
    expect(await service.drain()).toBe(1);
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  it('辨識錯誤只回報固定訊息，保留已用頁數且不重送', async () => {
    const scope = await prepare(2);
    await approve(scope, [2]);
    const error = new Error('離線替身失敗');
    recognize.mockRejectedValueOnce(error);
    const report = jest.fn<void, [unknown]>();
    expect(await service.drain(undefined, { scope, report })).toBe(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'OTHER', message: 'IMPORT_PROCESSING_FAILED' }),
    );
    expect(await service.usage(scope)).toBe(2);
    expect(await contents(scope)).toEqual({ rows: [], drafts: [] });
    await service.resume(scope);
    expect(await service.drain()).toBe(1);
    expect(recognize).toHaveBeenCalledTimes(1);
  });
});

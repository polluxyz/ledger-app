/** 以虛構位元組和暫存替身量測解碼頁面。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaService } from '../prisma/prisma.service';
import type { decodeImportFile } from './import-decode';
import { ImportDocumentService } from './import-document.service';
import { ImportPreview } from './import-preview';
import { ImportPreviewPixels, importPreviewPixels } from './import-preview-pixels';
import type { ImportStagingService, OfflineProcessor } from './import-staging.service';
import type { DocumentScope } from './import-staging.types';

const now = 1_000;
const mib = 1024 * 1024;
const scope = (documentId: string): DocumentScope => ({
  uploaderId: 'uploader',
  ledgerId: 'ledger',
  batchId: 'batch',
  documentId,
});

function setup(decode: typeof decodeImportFile) {
  const documents = new Map<
    string,
    {
      documentId: string;
      status: string;
      expiresAt: number;
      contentVersion: number;
      sourceType: string;
      uploadedAt: number;
    }
  >();
  let pending: DocumentScope | undefined;
  const staging = {
    recognitionDocument: (scope: DocumentScope) => ({
      ...documents.get(scope.documentId),
      originalPageOffset: 0,
      recognitionMaxPages: 4,
    }),
    collection: jest.fn(() => ({ items: [...documents.values()], total: documents.size })),
    drain: jest.fn(async (run: OfflineProcessor) => {
      if (!pending) return 0;
      const job = {
        ...pending,
        contentVersion: 1,
        pageCount: 1,
        originalPageOffset: 0,
        pagesDone: 0,
        generation: 'test',
        executionId: 'test',
      };
      pending = undefined;
      for await (const page of run({
        job,
        original: Buffer.from(job.documentId),
        signal: new AbortController().signal,
      })) {
        throw new Error(`建立預覽時不應發布第 ${page.page} 頁`);
      }
      documents.get(job.documentId)!.status = 'PAUSED';
      return 1;
    }),
    readPreviewOriginal: jest.fn((document: DocumentScope) => Buffer.from(document.documentId)),
  };
  const service = new ImportDocumentService(
    staging as unknown as ImportStagingService,
    {} as PrismaService,
    undefined,
    0,
    () => now,
    decode,
  );
  return {
    service,
    staging,
    documents,
    add: async (documentId: string) => {
      documents.set(documentId, {
        contentVersion: 1,
        sourceType: 'IMAGE',
        uploadedAt: now,
        documentId,
        status: 'PROCESSING',
        expiresAt: now + 60_000,
      });
      pending = scope(documentId);
      await service.drain();
    },
  };
}

function decoded(png: Buffer) {
  return {
    pages: [{ index: 0, width: png.readUInt32BE(16), height: png.readUInt32BE(20), png }],
    peakRssKiB: 0,
  };
}

/** 透過實際頁面大小驗證保留量和逐出後重建。 */
describe('匯入預覽記憶體', () => {
  it('保留的實際頁面不超過 128 MiB，並先釋放最久未用的文件', async () => {
    const decode = jest.fn((input: unknown) =>
      Promise.resolve(decoded(Buffer.alloc(64 * mib, Number(String(input))))),
    );
    const { service, add } = setup(decode);
    try {
      for (const [index, id] of ['1', '2', '3'].entries()) {
        await add(id);
        expect(importPreviewPixels.usedBytes).toBe(Math.min(index + 1, 2) * 64 * mib);
      }
      for (const id of ['2', '3', '1']) {
        expect((await service.preview(scope(id)))?.pages[0]?.length).toBe(64 * mib);
        expect(importPreviewPixels.usedBytes).toBe(128 * mib);
      }
      expect(decode.mock.calls.map(([input]) => String(input))).toEqual(['1', '2', '3', '1']);
    } finally {
      service.close();
    }
    expect(importPreviewPixels.usedBytes).toBe(0);
  });

  it('兩份解碼中先各保留 64 MiB，同一份只解碼一次', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const cache = new ImportPreviewPixels();
    const previews = ['1', '2', '3'].map((id) => {
      const document = scope(id);
      return {
        document,
        preview: new ImportPreview(
          document,
          now,
          () => true,
          () => now,
          async () => {
            await blocked;
            return decoded(Buffer.alloc(64 * mib));
          },
        ),
      };
    });
    const load = jest.fn(({ document, preview }: (typeof previews)[number]) =>
      preview.restore(document, Buffer.from('fake')),
    );
    const acquire = (index: number) => {
      const entry = previews[index]!;
      return cache.acquire(
        entry.preview,
        () => load(entry),
        () => true,
      );
    };
    const first = acquire(0);
    const duplicate = acquire(0);
    const second = acquire(1);
    const third = acquire(2);
    await Promise.resolve();
    expect(cache.usedBytes).toBe(128 * mib);
    expect(load.mock.calls.map(([{ document }]) => document.documentId)).toEqual(['1', '2']);
    finish();
    const release = await Promise.all([first, duplicate, second]);
    expect(cache.usedBytes).toBe(128 * mib);
    release[0]!();
    expect(load).toHaveBeenCalledTimes(2);
    release[1]!();
    (await third)!();
    expect(load.mock.calls.map(([{ document }]) => document.documentId)).toEqual(['1', '2', '3']);
    expect(previews[0]!.preview.pixelBytes).toBe(0);
    expect(cache.usedBytes).toBe(128 * mib);
    release[2]!();
    for (const { preview } of previews) cache.discard(preview);
    expect(cache.usedBytes).toBe(0);
  });

  it('重建後仍可讀取相同遮蔽和摘要，過期及取消後不再讀原檔', async () => {
    const png = await readFile(join(__dirname, 'fixtures', 'preview-files', 'transparent.png'));
    const { service, add, documents, staging } = setup((input) =>
      Promise.resolve(decoded(String(input) === '1' ? png : Buffer.alloc(64 * mib))),
    );
    const document = scope('1');
    try {
      await add('1');
      expect(
        await service.setRedactions(document, 0, [{ left: 0, top: 0, right: 1, bottom: 1 }]),
      ).toBe(true);
      const before = await service.preview(document);
      await add('2');
      await add('3');
      expect((await service.preview(document))?.version).toBe(before?.version);
      const after = await service.preview(document);
      expect(after?.pages).toEqual(before?.pages);
      expect(after?.pages[0]).not.toEqual(png);
      expect(staging.readPreviewOriginal).toHaveBeenCalledTimes(1);
      await add('4');
      await add('5');
      documents.get('1')!.expiresAt = now;
      expect(await service.preview(document)).toBeUndefined();
      documents.get('2')!.status = 'CANCELLED';
      expect(await service.preview(scope('2'))).toBeUndefined();
      expect(staging.readPreviewOriginal).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
    }
  });

  it('重製的頁面摘要變動時必須重新核對', async () => {
    const document = scope('1');
    const preview = new ImportPreview(
      document,
      now,
      () => true,
      () => now,
      (input) => Promise.resolve(decoded(Buffer.alloc(64, Number(String(input))))),
    );
    expect(await preview.restore(document, Buffer.from('1'))).toBe(true);
    const before = (await preview.preview(document))!;
    expect(preview.confirm(document, before.version, [0], true)).toBe(true);
    preview.releasePixels();
    expect(await preview.restore(document, Buffer.from('2'))).toBe(true);
    const after = (await preview.preview(document))!;
    expect(after.version).not.toBe(before.version);
    expect(preview.confirm(document, before.version, [0], true)).toBe(false);
    const send = jest.fn(() => undefined);
    expect(await preview.simulateSend(document, after, send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

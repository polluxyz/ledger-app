/** 用 S1 虛構檔與獨立答案驗收離線辨識及 S2 暫存。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import type { PrismaService } from '../prisma/prisma.service';
import {
  bankContinuation,
  historicalCardAnswer,
  shortAnswers,
  type ExpectedRow,
} from './fixtures/answers.fixture-spec';
import { documents } from './fixtures/sources.fixture-spec';
import { ImportDocumentService, type OfflineDocumentRecognizer } from './import-document.service';
import { ImportStagingService } from './import-staging.service';
import type {
  BatchScope,
  DocumentScope,
  ImportPage,
  SourceRow,
  SourceType,
} from './import-staging.types';
import { previewStagedImportTable, processStagedImportTable } from './import-table';
import {
  xlsxAppRows,
  xlsxFixtureParts,
  xlsxRow,
  xlsxTexts,
  zipFixture,
} from './import-xlsx.fixture-spec';

jest.setTimeout(45_000);

type RecognitionInput = Parameters<OfflineDocumentRecognizer>[0];
type StoredDraft = {
  id: string;
  currency: string;
  amountMinor: string;
  sourceOrdinals: number[];
  recognized: { amountMinor: string };
  correction: { amountMinor?: string };
};

const day = 86_400_000;
const owner = randomUUID();
const editor = randomUUID();
const firstLedger = randomUUID();
const secondLedger = randomUUID();
const sources = new Map(documents().map((source) => [source.file, source]));

function proof(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function minorUnits(value: string): bigint {
  const [whole, fraction = ''] = value.replace(/[-,]/g, '').split('.');
  const amount = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
  return value.startsWith('-') ? -amount : amount;
}

function totalsByCurrency(
  entries: Iterable<readonly [string, string | number]>,
): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const [currency, amount] of entries) {
    totals.set(currency, (totals.get(currency) ?? 0n) + BigInt(amount));
  }
  return totals;
}

/** 替身從 S1 原始欄位建結果。測試另用人工答案核對。 */
function recognizeFixture(file: string, page: number): ImportPage {
  const source = sources.get(file)!;
  const bank = file.startsWith('historical-bank');
  const screenshot = file.startsWith('online-');
  const preceding = source.pages.slice(0, page - 1).reduce((sum, rows) => sum + rows.length, 0);
  const drafts: NonNullable<ImportPage['drafts']> = [];
  const rows = source.pages[page - 1]!.map((cells, offset): SourceRow => {
    const [reference, date] = cells as [string, string];
    const ordinal = preceding + offset + 1;
    const positions: SourceRow['positions'] = screenshot
      ? [
          {
            page,
            region: {
              x: 24,
              y: 96 + offset * 24,
              width: 200,
              height: source.clipLastRow && offset === 3 ? 12 : 24,
            },
          },
        ]
      : [{ page, row: offset + 1 }];
    const currency = (bank || screenshot ? cells[3] : cells[4]) || undefined;
    const amount = bank ? cells[4] || (cells[5] && `-${cells[5]}`) : cells[screenshot ? 4 : 5];
    const amountMinor = offset > 0 && amount ? minorUnits(amount).toString() : undefined;
    let disposition = 'keep';
    if (offset === 0) disposition = 'header';
    else if (reference === 'Opening' || reference === 'Closing') disposition = 'balance';
    else if (reference.startsWith('Page ')) disposition = 'page-footer';
    else if (reference === 'Subtotal') disposition = 'subtotal';
    else if (reference === 'B06') disposition = 'continuation';
    else if (reference === 'B03') disposition = 'recognition-only';
    else if (cells[5] === 'Pending') disposition = 'pending';
    else if (file === 'online-bottom.png' && !amount) disposition = 'clipped';
    else if (
      file === 'online-bottom.png' &&
      cells.join('|') === sources.get('online-top.png')!.pages[0]!.at(-1)!.join('|')
    ) {
      disposition = 'overlap';
    }
    const money = {
      currency: offset === 0 ? undefined : currency,
      amountMinor: offset === 0 ? undefined : amountMinor,
    };
    if (['keep', 'recognition-only'].includes(disposition)) {
      const head = reference.endsWith('+')
        ? source.pages[0]!.findIndex((row) => row[0] === reference.slice(0, -1))
        : -1;
      if (head >= 0) positions.unshift({ page: 1, row: head + 1 });
      drafts.push({
        ...money,
        date: head >= 0 ? source.pages[0]![head]![1] : date,
        ...(!bank && !screenshot ? { purchaseDate: date, postingDate: cells[2] } : {}),
        rowOrdinals: head >= 0 ? [head + 1, ordinal] : [ordinal],
        issueCodes: [],
      });
    }
    return { ordinal, reference, positions, disposition, ...money };
  });
  return { page, rows, drafts };
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

// 使用實際 S2 離線暫存。成員與辨識都用本機替身。
describe('T06 文件離線辨識', () => {
  let root: string;
  let now: number;
  let staging: ImportStagingService;
  let service: ImportDocumentService;
  let prisma: PrismaService;
  let roles: Map<string, string>;
  let recognize: jest.Mock<ReturnType<OfflineDocumentRecognizer>, [RecognitionInput]>;

  async function start(limit = 100): Promise<void> {
    staging = new ImportStagingService({ root, generation: 't06', clock: () => now }, prisma);
    await staging.onModuleInit();
    service = new ImportDocumentService(staging, prisma, recognize, limit, () => now);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-t06-'));
    now = Date.UTC(2026, 11, 16, 15, 55);
    roles = new Map([
      [firstLedger + owner, 'OWNER'],
      [firstLedger + editor, 'EDITOR'],
      [secondLedger + editor, 'OWNER'],
    ]);
    prisma = {
      ledgerMember: {
        findUnique: ({
          where: {
            ledgerId_userId: { ledgerId, userId },
          },
        }: {
          where: { ledgerId_userId: { ledgerId: string; userId: string } };
        }) => {
          const role = roles.get(ledgerId + userId);
          return role ? { role } : null;
        },
      },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    recognize = jest.fn(({ page }) => ({ page, rows: [] }));
    initializeGenerationMarker({ root, generation: 't06' });
    now -= 86_400_000;
    await start();
    now += 86_400_000;
  });

  afterEach(async () => {
    service.close();
    await staging.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });

  async function upload(
    file: string,
    uploaderId = owner,
    ledgerId = firstLedger,
    batch?: BatchScope,
  ): Promise<DocumentScope> {
    const location = file === 'hidden-text.pdf' ? 'preview-files' : 'files';
    const bytes = await readFile(join(__dirname, 'fixtures', location, file));
    const extension = file.split('.').at(-1);
    const sourceType =
      extension === 'pdf'
        ? 'PDF'
        : extension === 'csv'
          ? 'CSV'
          : extension === 'json'
            ? 'JSON'
            : 'IMAGE';
    return uploadBytes(bytes, sourceType, batch ?? { uploaderId, ledgerId });
  }

  async function uploadBytes(
    bytes: Buffer,
    sourceType: SourceType,
    scope: BatchScope | Omit<BatchScope, 'batchId'>,
  ): Promise<DocumentScope> {
    let batch: BatchScope;
    if ('batchId' in scope) {
      const { uploaderId, ledgerId, batchId } = scope;
      batch = { uploaderId, ledgerId, batchId };
    } else {
      const { id } = (await staging.mutate({ action: 'create', scope }, randomUUID())) as {
        id: string;
      };
      batch = { ...scope, batchId: id };
    }
    now += 1;
    const incoming = await staging.receive(batch, Readable.from([bytes]));
    const { version } = (await staging.batch(batch)) as { version: number };
    try {
      const { documentId } = (await staging.upload(
        batch,
        version,
        sourceType,
        incoming,
        randomUUID(),
      )) as { documentId: string };
      return { ...batch, documentId };
    } finally {
      await staging.discard(incoming.fileId);
    }
  }

  async function collect<T>(
    scope: BatchScope,
    kind: 'source-rows' | 'drafts' | 'documents',
  ): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; ; page += 1) {
      const { items, total } = (await staging.collection(scope, kind, { page, limit: 100 })) as {
        items: T[];
        total: number;
      };
      result.push(...items);
      if (result.length >= total) return result;
    }
  }

  async function approve(scope: DocumentScope) {
    const copy = (await service.preview(scope))!;
    expect(
      await service.confirm(
        scope,
        copy.version,
        copy.pages.map((_, index) => index),
        true,
      ),
    ).toBe(true);
    return copy;
  }

  async function cancel(scope: DocumentScope, documentVersion = 1): Promise<void> {
    const { version } = (await staging.batch(scope)) as { version: number };
    await service.cancel({ action: 'cancel', scope, version, documentVersion }, randomUUID());
  }

  async function compareRows(
    scope: DocumentScope,
    answer: ExpectedRow[][],
    expectedDrafts: number,
  ): Promise<SourceRow[]> {
    const rows = (await collect<SourceRow & DocumentScope>(scope, 'source-rows')).filter(
      (row) => row.documentId === scope.documentId,
    );
    expect(
      rows.map(({ reference, currency, amountMinor, disposition }) => [
        reference,
        currency,
        amountMinor,
        disposition,
      ]),
    ).toEqual(
      answer
        .flat()
        .map(([reference, currency, amount, disposition = 'keep']) => [
          reference,
          currency,
          amount?.toString(),
          disposition,
        ]),
    );
    const drafts = (await collect<StoredDraft & DocumentScope>(scope, 'drafts')).filter(
      (draft) => draft.documentId === scope.documentId,
    );
    expect(drafts).toHaveLength(expectedDrafts);
    const expectedOrdinals = rows
      .filter(({ disposition }) => ['keep', 'recognition-only'].includes(disposition))
      .map(({ ordinal }) => ordinal);
    const actual = drafts.sort(
      (first, second) => first.sourceOrdinals.at(-1)! - second.sourceOrdinals.at(-1)!,
    );
    expect(actual.map(({ sourceOrdinals }) => sourceOrdinals.at(-1))).toEqual(expectedOrdinals);
    expect(actual.map(({ currency, amountMinor }) => [currency, amountMinor])).toEqual(
      expectedOrdinals.map((ordinal) => {
        const { currency, amountMinor } = rows[ordinal - 1]!;
        return [currency, amountMinor];
      }),
    );
    const expectedTotals = totalsByCurrency(
      answer
        .flat()
        .flatMap(([, currency, amount, disposition]) =>
          currency && amount !== undefined && [undefined, 'recognition-only'].includes(disposition)
            ? [[currency, amount] as const]
            : [],
        ),
    );
    expect(
      totalsByCurrency(actual.map(({ currency, amountMinor }) => [currency, amountMinor])),
    ).toEqual(expectedTotals);
    return rows;
  }

  it('2 人交錯送 5 份文件，逐列核對 11、1286 筆及重疊來源', async () => {
    const bank = await upload('historical-bank.pdf');
    const scan = await upload('historical-bank-scan.pdf', editor, firstLedger);
    const card = await upload('historical-card.pdf');
    const top = await upload('online-top.png', editor, secondLedger);
    const bottom = await upload('online-bottom.png', editor, secondLedger, top);
    const files = [
      'historical-bank.pdf',
      'historical-bank-scan.pdf',
      'historical-card.pdf',
      'online-top.png',
      'online-bottom.png',
    ];
    const scopes = [bank, scan, card, top, bottom];
    const local = jest.fn(function* () {});
    expect(await service.drain(local)).toBe(5);
    expect(recognize).toHaveBeenCalledTimes(0);
    expect(await service.preview({ ...bank, uploaderId: editor })).toBeUndefined();
    expect(await service.preview({ ...top, ledgerId: firstLedger })).toBeUndefined();
    const requests = new Map<string, ImportPage>();
    const delivered: string[] = [];
    let peak = 0;
    let active = 0;
    const entered = gate();
    const release = gate();
    recognize.mockImplementation(async ({ png }) => {
      active += 1;
      peak = Math.max(peak, active);
      const digest = proof(png);
      delivered.push(digest);
      if (delivered.length === 1) {
        entered.open();
        await release.promise;
      }
      active -= 1;
      return requests.get(digest)!;
    });
    for (const [index, scope] of scopes.entries()) {
      const copy = await approve(scope);
      for (const [page, png] of copy.pages.entries()) {
        requests.set(proof(png), recognizeFixture(files[index]!, page + 1));
      }
    }
    const running = service.drain(local);
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error('首件未交付替身');
      }),
    ]);
    try {
      expect(await service.drain(local)).toBe(0);
    } finally {
      release.open();
    }
    expect(await running).toBe(5);
    expect(peak).toBe(1);
    expect(delivered).toEqual([...requests.keys()]);
    expect(delivered).toHaveLength(39);
    expect(local).toHaveBeenCalledTimes(0);
    expect(await service.usage(bank)).toBe(35);
    expect(await service.usage(top)).toBe(4);
    const bankRows = await compareRows(bank, shortAnswers['historical-bank.pdf'], 11);
    expect(bankRows.find(({ reference }) => reference === 'B06+')?.positions).toEqual(
      bankContinuation.positions,
    );
    await compareRows(scan, shortAnswers['historical-bank.pdf'], 11);
    const cardRows = await compareRows(card, historicalCardAnswer(), 1286);
    expect(cardRows.filter(({ disposition }) => disposition === 'header')).toHaveLength(33);
    expect(cardRows.at(-2)?.reference).toBe('H1286');
    await compareRows(top, shortAnswers['online-top.png'], 3);
    await compareRows(bottom, shortAnswers['online-bottom.png'], 0);
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('只交付核可的遮蔽副本並拒絕漏頁、拒絕與舊確認', async () => {
    const scope = await upload('hidden-text.pdf');
    await service.drain();
    const originalCopy = (await service.preview(scope))!;
    expect(await service.confirm(scope, originalCopy.version, [], true)).toBe(false);
    expect(await service.confirm(scope, originalCopy.version, [0], false)).toBe(false);
    expect(
      await service.setRedactions(scope, 0, [{ left: 8, top: 12, right: 24, bottom: 28 }]),
    ).toBe(true);
    expect(await service.confirm(scope, originalCopy.version, [0], true)).toBe(false);
    await service.resume(scope);
    await service.drain();
    expect(recognize).toHaveBeenCalledTimes(0);
    const approved = await approve(scope);
    expect(approved.pages[0]).not.toEqual(originalCopy.pages[0]);
    await service.drain();
    expect(recognize).toHaveBeenCalledTimes(1);
    const [input] = recognize.mock.calls[0]!;
    expect(Object.keys(input).sort()).toEqual(['effort', 'model', 'page', 'png', 'signal']);
    expect(input.png).toEqual(approved.pages[0]);
    expect(input.png.includes('DEMO-PDF-HIDDEN')).toBe(false);
    expect(input.png.includes('%PDF')).toBe(false);
    const { data, info } = await sharp(input.png).raw().toBuffer({ resolveWithObject: true });
    const color = (x: number, y: number) => [
      ...data.subarray(
        (y * info.width + x) * info.channels,
        (y * info.width + x) * info.channels + 3,
      ),
    ];
    expect(color(16, 20)).toEqual([0, 0, 0]);
    expect(color(24, 50)).toEqual([255, 255, 255]);
    expect(await service.preview(scope)).toBeUndefined();
  });

  it('已核可文件更換版本或再改遮蔽後，必須重新確認才交付', async () => {
    const scope = await upload('hidden-text.pdf');
    await service.drain();
    const approved = await approve(scope);
    const bytes = await readFile(join(__dirname, 'fixtures', 'preview-files', 'hidden-text.pdf'));
    const incoming = await staging.receive(scope, Readable.from([bytes]));
    const { version } = (await staging.batch(scope)) as { version: number };
    try {
      await staging.upload(scope, version, 'PDF', incoming, randomUUID(), {
        id: scope.documentId,
        version: 1,
      });
    } finally {
      await staging.discard(incoming.fileId);
    }
    await service.drain();
    expect(await service.confirm(scope, approved.version, [0], true)).toBe(false);
    const replacement = await approve(scope);
    expect(replacement.version).not.toBe(approved.version);
    expect(
      await service.setRedactions(scope, 0, [{ left: 8, top: 12, right: 24, bottom: 28 }]),
    ).toBe(true);
    await service.drain();
    expect(await service.confirm(scope, replacement.version, [0], true)).toBe(false);
    expect(recognize).toHaveBeenCalledTimes(0);
    const redacted = await approve(scope);
    await service.drain();
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(recognize.mock.calls[0]![0].png).toEqual(redacted.pages[0]);
  });

  it('按人歸屬共用額度，跨日及重啟只續未完成頁並保留人工修正', async () => {
    service.close();
    service = new ImportDocumentService(staging, prisma, recognize, 1, () => now);
    const bank = await upload('historical-bank.pdf');
    const other = await upload('hidden-text.pdf', editor, secondLedger);
    recognize.mockImplementation(({ page }) => recognizeFixture('historical-bank.pdf', page));
    await service.drain();
    await approve(bank);
    await approve(other);
    expect(await service.drain()).toBe(2);
    expect(recognize.mock.calls.map(([input]) => input.page)).toEqual([1]);
    expect(await service.usage(bank)).toBe(1);
    expect(await service.usage(other)).toBe(0);
    const [first] = await collect<StoredDraft>(bank, 'drafts');
    const job = await staging.claim(bank);
    await staging.correctDraft(job, first!.id, { amountMinor: '77' });
    await staging.pause(job);
    now += 5 * 60_000;
    expect(await service.usage(bank)).toBe(0);
    service.close();
    await staging.onModuleDestroy();
    await start(1);
    await service.resume(bank);
    await service.drain();
    expect(recognize).toHaveBeenCalledTimes(1);
    await approve(bank);
    await service.drain();
    expect(recognize.mock.calls.map(([input]) => input.page)).toEqual([1, 2]);
    const drafts = await collect<StoredDraft>(bank, 'drafts');
    expect(drafts).toHaveLength(11);
    expect(drafts.find(({ id }) => id === first!.id)).toMatchObject({
      amountMinor: '77',
      recognized: first!.recognized,
      correction: { amountMinor: '77' },
    });
    expect(await service.usage(bank)).toBe(1);
    expect(await service.usage(other)).toBe(0);
  });

  it('失權不交付，取消中的晚到結果不發布，下一件照常辨識', async () => {
    const denied = await upload('hidden-text.pdf', editor, firstLedger);
    const cancelled = await upload('hidden-text.pdf');
    const success = await upload('hidden-text.pdf', editor, secondLedger);
    await service.drain();
    await approve(denied);
    await approve(cancelled);
    await approve(success);
    roles.set(firstLedger + editor, 'VIEWER');
    await expect(service.preview(denied)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(service.resume(denied)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    const entered = gate();
    const release = gate();
    // 定時清理可能在發布完成後才驗證工作，並中止已完成的訊號。只看辨識返回當下的狀態。
    const abortedOnReturn: boolean[] = [];
    recognize.mockImplementationOnce(async ({ page, signal }) => {
      entered.open();
      await release.promise;
      abortedOnReturn.push(signal.aborted);
      return {
        page,
        rows: [
          { ordinal: 1, reference: 'late', disposition: 'keep', positions: [{ page, row: 1 }] },
        ],
      };
    });
    recognize.mockImplementationOnce(({ page, signal }) => {
      abortedOnReturn.push(signal.aborted);
      return { page, rows: [] };
    });
    const draining = service.drain();
    await Promise.race([
      entered.promise,
      draining.then(() => {
        throw new Error('取消案例未交付替身');
      }),
    ]);
    try {
      await cancel(cancelled);
    } finally {
      release.open();
    }
    expect(await draining).toBe(3);
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(abortedOnReturn).toEqual([true, false]);
    expect(await collect(success, 'documents')).toMatchObject([
      { status: 'REVIEW_READY', pagesDone: 1, pageCount: 1 },
    ]);
    expect(await collect(cancelled, 'source-rows')).toEqual([]);
    expect(await service.preview(cancelled)).toBeUndefined();
    expect(await service.usage(cancelled)).toBe(1);
    expect(await service.usage(success)).toBe(1);
  });

  it('辨識中被移除會作廢核可，恢復權限也要重新確認', async () => {
    const scan = await upload('historical-bank-scan.pdf', editor, firstLedger);
    await service.drain();
    const previous = await approve(scan);
    const entered = gate();
    const release = gate();
    recognize.mockImplementationOnce(async ({ page }) => {
      entered.open();
      await release.promise;
      return recognizeFixture('historical-bank-scan.pdf', page);
    });
    const running = service.drain();
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error('失權案例未交付替身');
      }),
    ]);
    roles.delete(firstLedger + editor);
    try {
      await staging.sweep();
      await expect(collect(scan, 'drafts')).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    } finally {
      release.open();
    }
    expect(await running).toBe(1);
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(recognize.mock.calls[0]![0].signal.aborted).toBe(true);
    roles.set(firstLedger + editor, 'EDITOR');
    expect(await collect(scan, 'drafts')).toEqual([]);
    await service.resume(scan);
    await service.drain();
    expect(await service.confirm(scan, previous.version, [0, 1], true)).toBe(false);
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  it('供應商錯誤只對同範圍操作者回報固定原因，其他文件及本機表格照常完成', async () => {
    const failed = await upload('hidden-text.pdf');
    const next = await upload('hidden-text.pdf', editor, secondLedger);
    await service.drain();
    await approve(failed);
    await approve(next);
    const csv = await upload('bank-export.csv');
    const providerError = new Error('虛構供應商暫停');
    recognize.mockRejectedValueOnce(providerError);
    const report = jest.fn<void, [unknown]>();
    expect(await service.drain(undefined, { scope: failed, report })).toBe(3);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0]).toMatchObject({
      kind: 'OTHER',
      message: 'IMPORT_PROCESSING_FAILED',
    });
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(await service.drain()).toBe(0);
    expect(await collect(failed, 'documents')).toEqual([
      expect.objectContaining({ status: 'FAILED', failureCode: 'IMPORT_PROCESSING_FAILED' }),
    ]);
    expect(await collect(next, 'documents')).toEqual([
      expect.objectContaining({ status: 'REVIEW_READY' }),
    ]);
    expect(await collect(csv, 'documents')).toEqual([
      expect.objectContaining({ status: 'REVIEW_READY' }),
    ]);
    await compareRows(csv, [shortAnswers['bank-export.csv'][0]!.slice(1)], 3);
    now += day;
    await staging.sweep();
    expect(await service.preview(failed)).toBeUndefined();
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('同批辨識只收核可文件，既知表格入草稿，壞表不阻塞且未知表可人工續辦', async () => {
    const approvedFile = await upload('hidden-text.pdf');
    expect(await service.drain()).toBe(1);
    const unknown = await uploadBytes(
      Buffer.from('序號,日期,金額\nM01,2025-02-13,-12.34\n'),
      'CSV',
      approvedFile,
    );
    const broken = await uploadBytes(Buffer.from('欄一,欄二\n"未閉合,2\n'), 'CSV', approvedFile);
    const csv = await upload('bank-export.csv', owner, firstLedger, approvedFile);
    const json = await upload('app-export.json', owner, firstLedger, approvedFile);
    const unapproved = await upload('hidden-text.pdf', owner, firstLedger, approvedFile);
    const approvedCopy = await approve(approvedFile);
    recognize.mockReturnValueOnce({
      page: 1,
      rows: [
        {
          ordinal: 1,
          reference: 'TOTAL',
          disposition: 'keep',
          positions: [{ page: 1, row: 1 }],
          currency: 'TWD',
          amountMinor: '12500',
        },
      ],
      drafts: [
        {
          rowOrdinals: [1],
          date: '2025-02-13',
          currency: 'TWD',
          amountMinor: '12500',
          issueCodes: [],
        },
      ],
    });
    const publish = jest.spyOn(staging, 'publishPage');
    const claim = jest.spyOn(staging, 'claim');

    expect(await service.drain()).toBe(6);
    await compareRows(csv, [shortAnswers['bank-export.csv'][0]!.slice(1)], 3);
    await compareRows(json, [shortAnswers['app-export.json'][0]!.slice(1)], 3);
    await compareRows(approvedFile, [[['TOTAL', 'TWD', 12500]]], 1);
    expect(await collect(approvedFile, 'documents')).toEqual([
      expect.objectContaining({
        documentId: approvedFile.documentId,
        status: 'REVIEW_READY',
        pagesDone: 1,
      }),
      expect.objectContaining({ documentId: unknown.documentId, status: 'PAUSED', pagesDone: 0 }),
      expect.objectContaining({ documentId: broken.documentId, status: 'FAILED', pagesDone: 0 }),
      expect.objectContaining({ documentId: csv.documentId, status: 'REVIEW_READY', pagesDone: 1 }),
      expect.objectContaining({
        documentId: json.documentId,
        status: 'REVIEW_READY',
        pagesDone: 1,
      }),
      expect.objectContaining({
        documentId: unapproved.documentId,
        status: 'PAUSED',
        pagesDone: 0,
      }),
    ]);
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(recognize.mock.calls[0]![0].png).toEqual(approvedCopy.pages[0]);
    expect(await service.preview(unapproved)).toBeDefined();
    expect(await service.usage(approvedFile)).toBe(1);
    expect(claim).toHaveBeenCalledTimes(0);
    expect(publish.mock.calls.map(([job, page]) => [job.documentId, page.page])).toEqual([
      [approvedFile.documentId, 1],
      [csv.documentId, 1],
      [json.documentId, 1],
    ]);

    await expect(collect({ ...unknown, uploaderId: editor }, 'drafts')).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    await expect(
      collect({ ...unknown, uploaderId: editor, ledgerId: secondLedger }, 'source-rows'),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    const preview = await previewStagedImportTable(staging, await staging.claim(unknown), 'CSV');
    expect(preview).toMatchObject({
      documentId: unknown.documentId,
      contentVersion: 1,
      rowCount: 1,
      suggestedMapping: undefined,
    });
    const selection = {
      documentId: preview.documentId,
      contentVersion: preview.contentVersion,
      mapping: {
        reference: 1,
        dates: { single: 2 },
        currency: { fixed: 'TWD' },
        amount: { signed: 3, positive: 'CREDIT' },
        numberFormat: { decimal: 'DOT', grouping: false },
      },
    };
    const stale = await staging.claim(unknown);
    await expect(
      processStagedImportTable(staging, stale, 'CSV', { ...selection, contentVersion: 0 }),
    ).rejects.toThrow('TABLE_MAPPING');
    expect(publish).toHaveBeenCalledTimes(3);
    const current = await staging.claim(unknown);
    expect(await processStagedImportTable(staging, current, 'CSV', selection)).toEqual({
      status: 'PUBLISHED',
    });
    await expect(
      processStagedImportTable(staging, current, 'CSV', selection),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
    await compareRows(unknown, [[['M01', 'TWD', -1234]]], 1);
    expect(await service.drain()).toBe(0);
    expect(await collect(approvedFile, 'drafts')).toHaveLength(8);
    expect(publish).toHaveBeenCalledTimes(4);
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  it('XLSX 經單件排隊轉成草稿，拒收偽裝檔並讓其他工作表可續辦', async () => {
    const ownerScope = { uploaderId: owner, ledgerId: firstLedger };
    const broken = await uploadBytes(
      zipFixture({ 'disguise.xml': '<anything/>' }),
      'XLSX',
      ownerScope,
    );
    await expect(
      uploadBytes(Buffer.from('id,amount\n01,5\n'), 'XLSX', broken),
    ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    const knownBook = zipFixture(xlsxFixtureParts([{ name: 'App', rows: xlsxAppRows(11) }]));
    const known = await uploadBytes(knownBook, 'XLSX', broken);
    const manualBook = zipFixture(
      xlsxFixtureParts([
        { name: '封面', rows: xlsxRow(1, xlsxTexts(1, '說明')) },
        {
          name: '資料',
          rows:
            xlsxRow(5, xlsxTexts(5, '流水號', '日期', '收支')) +
            xlsxRow(
              7,
              xlsxTexts(7, '0007', '2024-02-29') + '<c r="C7"><f>10+2</f><v>98765.43</v></c>',
            ) +
            xlsxRow(8, xlsxTexts(8, '0008', '2024-02-29') + '<c r="C8"><v>-4.25</v></c>'),
        },
      ]),
    );
    const manual = await uploadBytes(manualBook, 'XLSX', broken);
    const publish = jest.spyOn(staging, 'publishPage');
    const customTableProcessor = jest.fn((): ImportPage[] => []);
    expect(await service.drain(customTableProcessor)).toBe(3);
    expect(customTableProcessor).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    expect(await service.usage(known)).toBe(0);
    expect(await collect(broken, 'documents')).toEqual([
      expect.objectContaining({ documentId: broken.documentId, status: 'FAILED', pagesDone: 0 }),
      expect.objectContaining({
        documentId: known.documentId,
        status: 'REVIEW_READY',
        pagesDone: 1,
      }),
      expect.objectContaining({ documentId: manual.documentId, status: 'PAUSED', pagesDone: 0 }),
    ]);

    const expected = Array.from({ length: 11 }, (_, index) => ({
      reference: String(index + 1).padStart(6, '0'),
      amountMinor: String(-(BigInt(index + 1) * 100n + 25n)),
      positions: [{ sheet: 'App', row: 4 + index * 2 }],
    }));
    expect(await collect(known, 'source-rows')).toMatchObject(expected);
    expect(publish).toHaveBeenCalledTimes(1);
    const xlsx = { sheet: '資料', headerRow: 5 };
    const preview = await previewStagedImportTable(
      staging,
      await staging.claim(manual),
      'XLSX',
      xlsx,
    );
    expect(preview).toMatchObject({
      availableSheets: ['封面', '資料'],
      sheet: '資料',
      headerRow: 5,
      formulaPreviews: [{ row: 7, column: 3, value: { numberText: '98765.43' } }],
      rows: [{ row: 7, formulaColumns: [3] }, { row: 8 }],
    });
    expect(JSON.stringify(preview.rows)).not.toContain('98765.43');

    const selection = {
      documentId: preview.documentId,
      contentVersion: preview.contentVersion,
      xlsx,
      mapping: {
        reference: 1,
        dates: { single: 2 },
        currency: { fixed: 'USD' },
        amount: { signed: 3, positive: 'CREDIT' },
        numberFormat: { decimal: 'DOT', grouping: false },
      },
    };
    const job = await staging.claim(manual);
    await expect(processStagedImportTable(staging, job, 'XLSX', selection)).resolves.toEqual({
      status: 'PUBLISHED',
    });
    await expect(processStagedImportTable(staging, job, 'XLSX', selection)).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    const drafts = await collect<{
      documentId: string;
      status: string;
      sourceOrdinals: number[];
      issueCodes: string[];
    }>(manual, 'drafts');
    const manualDrafts = drafts
      .filter(({ documentId }) => documentId === manual.documentId)
      .sort((a, b) => a.sourceOrdinals[0]! - b.sourceOrdinals[0]!);
    expect(drafts).toHaveLength(13);
    expect(manualDrafts).toMatchObject([
      {
        status: 'NEEDS_REVIEW',
        issueCodes: [
          'TABLE_FORMULA_REVIEW_REQUIRED',
          'TABLE_AMOUNT_MISSING',
          'MISSING_DRAFT_VALUE',
        ],
      },
      { status: 'READY', amountMinor: '-425', issueCodes: [] },
    ]);
    expect(JSON.stringify(drafts)).not.toContain('98765');
    expect(await service.drain()).toBe(0);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it.each([1286, 2000])('XLSX 排隊後仍可逐列核對 %d 筆來源及草稿', async (count) => {
    const bytes = zipFixture(xlsxFixtureParts([{ name: '長表', rows: xlsxAppRows(count) }]));
    const scope = await uploadBytes(bytes, 'XLSX', { uploaderId: owner, ledgerId: firstLedger });
    expect(await service.drain()).toBe(1);
    const expected = Array.from({ length: count }, (_, index) => ({
      amountMinor: String(-(BigInt(index + 1) * 100n + 25n)),
      reference: String(index + 1).padStart(6, '0'),
      positions: [{ sheet: '長表', row: 4 + index * 2 }],
    }));
    expect(await collect(scope, 'source-rows')).toMatchObject(expected);
    const drafts = await collect<StoredDraft>(scope, 'drafts');
    drafts.sort((a, b) => a.sourceOrdinals[0]! - b.sourceOrdinals[0]!);
    expect(drafts.map(({ amountMinor }) => amountMinor)).toEqual(
      expected.map(({ amountMinor }) => amountMinor),
    );
    expect(await service.drain()).toBe(0);
    expect(recognize).not.toHaveBeenCalled();
  });
});

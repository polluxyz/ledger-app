/** 用既有隔離暫存服務核對本機表格的完整讀寫及權限。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Test, type TestingModule } from '@nestjs/testing';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { historicalCardAnswer } from './fixtures/answers.fixture-spec';
import { documents } from './fixtures/sources.fixture-spec';
import { ImportStagingTestModule } from './import-staging-test.module';
import { ImportStagingService } from './import-staging.service';
import type {
  BatchScope,
  Collection,
  ImportJob,
  ProposalInput,
  SourceRow,
} from './import-staging.types';
import type { ImportTableFormat } from './import-table-reader';
import {
  previewStagedImportTable,
  processStagedImportTable,
  type ImportTableMapping,
} from './import-table';

interface StoredDraft {
  sourceOrdinals: number[];
  amountMinor: string;
  date: string;
  purchaseDate?: string;
  postingDate?: string;
  dateBasis?: string;
  matches: { role: string; proposalId: string; selected: boolean }[];
}

function totals(rows: SourceRow[]): Record<string, bigint> {
  const result: Record<string, bigint> = {};
  for (const { currency, amountMinor } of rows) {
    if (currency && amountMinor !== undefined) {
      result[currency] = (result[currency] ?? 0n) + BigInt(amountMinor);
    }
  }
  return result;
}

// 不連正式庫。用虛構帳本成員及實際暫存執行緒檢查授權和持久化結果。
describe('本機讀表接入隔離暫存', () => {
  jest.setTimeout(30_000);
  const ledgerId = randomUUID();
  const otherLedgerId = randomUUID();
  const uploaderId = randomUUID();
  const otherUser = randomUUID();
  let members: Map<string, string>;
  let root: string;
  let moduleRef: TestingModule;
  let staging: ImportStagingService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-import-table-'));
    initializeGenerationMarker({ root, generation: 'test-import-table' });
    members = new Map([
      [ledgerId + uploaderId, 'OWNER'],
      [ledgerId + otherUser, 'EDITOR'],
      [otherLedgerId + otherUser, 'OWNER'],
    ]);
    moduleRef = await Test.createTestingModule({
      imports: [
        ImportStagingTestModule.register(
          root,
          () => Date.UTC(2026, 11, 17),
          {
            ledgerMember: {
              findUnique: ({ where: { ledgerId_userId: key } }) => {
                const role = members.get(key.ledgerId + key.userId);
                return role ? { role } : null;
              },
            },
            ledger: { findUnique: () => ({ archivedAt: null }) },
          },
          'test-import-table',
        ),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => false })
      .compile();
    await moduleRef.init();
    staging = moduleRef.get(ImportStagingService);
  });

  afterEach(async () => {
    await moduleRef?.close();
    await rm(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  async function stage(
    format: ImportTableFormat,
    bytes: Buffer,
    batchId?: string,
  ): Promise<ImportJob> {
    const owner = { ledgerId, uploaderId };
    const id =
      batchId ??
      ((await staging.mutate({ action: 'create', scope: owner }, randomUUID())) as { id: string })
        .id;
    const scope = { ...owner, batchId: id };
    const { version } = (await staging.batch(scope)) as { version: number };
    const file = await staging.receive(scope, Readable.from([bytes]));
    try {
      const { documentId } = (await staging.upload(scope, version, format, file, randomUUID())) as {
        documentId: string;
      };
      return await staging.claim({ ...scope, documentId });
    } finally {
      await staging.discard(file.fileId);
    }
  }

  async function list<T>(scope: BatchScope, collection: Collection): Promise<T[]> {
    const items: T[] = [];
    const limit = 100;
    for (let page = 1; ; page++) {
      const result = (await staging.collection(scope, collection, { page, limit })) as {
        total: number;
        items: T[];
      };
      items.push(...result.items);
      if (page * limit >= result.total) return items;
    }
  }

  function resume({ ledgerId, uploaderId, batchId, documentId }: ImportJob): Promise<ImportJob> {
    return staging.claim({ ledgerId, uploaderId, batchId, documentId });
  }

  it('逐列儲存 11 筆 CSV，保留跨行、重複表頭與同日等額的不同位置', async () => {
    const header = 'Ref,Date,Details,CCY,Debit,Credit';
    const input = [
      header,
      '001,2024-02-29,"Demo, split\nline",TWD,5,',
      '002,2024-02-29,Demo,TWD,5,',
      '003,2024-03-01,Demo,TWD,,380',
      '004,2024-03-02,Demo,USD,1.25,',
      '005,2024-03-03,Demo,TWD,,15',
      '006,2024-03-04,Demo,TWD,75,',
      header,
      '007,2024-03-05,Demo,USD,,2.05',
      '008,2024-03-06,Demo,TWD,800,',
      '009,2024-03-07,Demo,TWD,,1200',
      '010,2024-03-08,Demo,TWD,25,',
      '011,2024-03-09,Demo,TWD,,60',
    ].join('\n');
    let job = await stage('CSV', Buffer.from(input));
    expect(await previewStagedImportTable(staging, job, 'CSV')).toMatchObject({
      rowCount: 12,
      documentId: job.documentId,
      contentVersion: job.contentVersion,
    });
    job = await resume(job);
    await expect(processStagedImportTable(staging, job, 'CSV')).resolves.toEqual({
      status: 'PUBLISHED',
    });
    const rows = await list<SourceRow>(job, 'source-rows');
    expect(rows.filter(({ disposition }) => disposition === 'header')).toEqual([
      {
        documentId: job.documentId,
        disposition: 'header',
        ordinal: 7,
        reference: 'Ref',
        positions: [{ sheet: '1', row: 9 }],
      },
    ]);
    const transactions = rows.filter(({ disposition }) => disposition === 'keep');
    expect(
      transactions.map(({ reference, positions, currency, amountMinor }) => [
        reference,
        positions[0],
        currency,
        amountMinor,
      ]),
    ).toEqual([
      ['001', { sheet: '1', row: 2 }, 'TWD', '-500'],
      ['002', { sheet: '1', row: 4 }, 'TWD', '-500'],
      ['003', { sheet: '1', row: 5 }, 'TWD', '38000'],
      ['004', { sheet: '1', row: 6 }, 'USD', '-125'],
      ['005', { sheet: '1', row: 7 }, 'TWD', '1500'],
      ['006', { sheet: '1', row: 8 }, 'TWD', '-7500'],
      ['007', { sheet: '1', row: 10 }, 'USD', '205'],
      ['008', { sheet: '1', row: 11 }, 'TWD', '-80000'],
      ['009', { sheet: '1', row: 12 }, 'TWD', '120000'],
      ['010', { sheet: '1', row: 13 }, 'TWD', '-2500'],
      ['011', { sheet: '1', row: 14 }, 'TWD', '6000'],
    ]);
    const drafts = (await list<StoredDraft>(job, 'drafts')).sort(
      (a, b) => a.sourceOrdinals[0]! - b.sourceOrdinals[0]!,
    );
    expect(drafts.map(({ sourceOrdinals, amountMinor }) => [sourceOrdinals, amountMinor])).toEqual(
      transactions.map(({ ordinal, amountMinor }) => [[ordinal], amountMinor]),
    );
    expect(drafts[0]?.date).toBe('2024-02-29');
    expect(drafts[1]?.date).toBe('2024-02-29');
    expect(totals(transactions)).toEqual({ TWD: 74_500n, USD: 80n });
    await expect(processStagedImportTable(staging, job, 'CSV')).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
  });

  it('人工指定未知 JSON 欄位後，分頁核對完整 1,286 筆與日期基準', async () => {
    const card = documents().find(({ file }) => file === 'historical-card.pdf')!;
    const input = card.pages
      .flatMap((page) => page.slice(1, -1))
      .map(([seq, used, booked, , ccy, net]) => ({
        seq,
        used,
        booked,
        ccy,
        net,
      }));
    const independent = historicalCardAnswer().flatMap((page) => page.slice(1, -1));
    let job = await stage('JSON', Buffer.from(JSON.stringify(input)));
    const waiting = await processStagedImportTable(staging, job, 'JSON');
    expect(waiting).toMatchObject({
      status: 'NEEDS_MAPPING',
      preview: { rowCount: 1286 },
      documentId: job.documentId,
      contentVersion: job.contentVersion,
    });
    expect(await list(job, 'documents')).toMatchObject([{ status: 'PAUSED', pagesDone: 0 }]);
    const bankFile = await readFile(join(__dirname, 'fixtures', 'files', 'bank-export.csv'));
    const unrelated = await stage('CSV', bankFile);
    await expect(processStagedImportTable(staging, unrelated, 'CSV')).resolves.toEqual({
      status: 'PUBLISHED',
    });
    const { documentId, contentVersion } = job;
    job = await resume(job);
    await expect(
      processStagedImportTable(staging, job, 'JSON', {
        documentId,
        contentVersion,
        mapping: { reference: 10 },
      }),
    ).rejects.toThrow('TABLE_MAPPING');
    expect(await list(job, 'source-rows')).toEqual([]);
    expect(await list(job, 'drafts')).toEqual([]);
    const mapping: ImportTableMapping = {
      reference: 1,
      dates: { purchase: 2, posting: 3, basis: 'PURCHASE' },
      currency: { column: 4 },
      amount: { signed: 5, positive: 'CREDIT' },
      numberFormat: { decimal: 'DOT', grouping: false },
    };
    job = await resume(job);
    await expect(
      processStagedImportTable(staging, job, 'JSON', {
        documentId,
        contentVersion: contentVersion - 1,
        mapping,
      }),
    ).rejects.toThrow('TABLE_MAPPING');
    job = await resume(job);
    await expect(
      processStagedImportTable(staging, job, 'JSON', { documentId, contentVersion, mapping }),
    ).resolves.toEqual({
      status: 'PUBLISHED',
    });
    const rows = await list<SourceRow>(job, 'source-rows');
    expect(rows).toHaveLength(1286);
    expect(
      rows.map(({ reference, positions, currency, amountMinor, ordinal }) => [
        reference,
        positions[0],
        currency,
        amountMinor,
        ordinal,
      ]),
    ).toEqual(
      independent.map(([reference, currency, amount], index) => [
        reference,
        { sheet: '1', row: index + 2 },
        currency,
        String(amount),
        index + 1,
      ]),
    );
    const drafts = (await list<StoredDraft>(job, 'drafts')).sort(
      (a, b) => a.sourceOrdinals[0]! - b.sourceOrdinals[0]!,
    );
    expect(
      drafts.map(({ sourceOrdinals, amountMinor, date, purchaseDate, postingDate, dateBasis }) => [
        sourceOrdinals,
        amountMinor,
        date,
        purchaseDate,
        postingDate,
        dateBasis,
      ]),
    ).toEqual(
      independent.map(([, , amount], index) => [
        [index + 1],
        String(amount),
        '2021-07-14',
        '2021-07-14',
        '2021-07-16',
        'PURCHASE',
      ]),
    );
    expect(totals(rows)).toEqual({ TWD: -95_357_400n });
  });

  it('將原帳戶、分類和轉入帳戶存為候選，並拒絕跨成員及跨帳本讀寫', async () => {
    const original = await readFile(join(__dirname, 'fixtures', 'files', 'app-export.json'));
    const job = await stage('JSON', original);
    await expect(
      previewStagedImportTable(staging, { ...job, uploaderId: otherUser }, 'JSON'),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await expect(
      processStagedImportTable(staging, { ...job, ledgerId: otherLedgerId }, 'JSON'),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await expect(processStagedImportTable(staging, job, 'JSON')).resolves.toEqual({
      status: 'PUBLISHED',
    });
    const drafts = await list<StoredDraft>(job, 'drafts');
    const proposals = await list<ProposalInput & { id: string }>(job, 'proposals');
    const byId = new Map(proposals.map((item) => [item.id, item]));
    const matches = drafts.find(({ sourceOrdinals }) => sourceOrdinals[0] === 2)?.matches;
    expect(
      matches?.map(({ role, proposalId, selected }) => [
        role,
        byId.get(proposalId)?.name,
        byId.get(proposalId)?.kind,
        selected,
      ]),
    ).toEqual([
      ['ACCOUNT', 'Cash', 'ACCOUNT', false],
      ['CATEGORY', 'Transfer', 'CATEGORY', false],
      ['TRANSFER_ACCOUNT', 'Savings', 'ACCOUNT', false],
    ]);
    expect(proposals.filter(({ name }) => name === 'Cash')).toHaveLength(1);
    expect(drafts).toHaveLength(3);
  });

  it('讀檔後失去編輯權時拒絕發布', async () => {
    const original = await readFile(join(__dirname, 'fixtures', 'files', 'bank-export.csv'));
    const job = await stage('CSV', original);
    const readOriginal = staging.readOriginal.bind(staging);
    jest.spyOn(staging, 'readOriginal').mockImplementationOnce(async (input) => {
      const bytes = await readOriginal(input);
      members.set(ledgerId + uploaderId, 'VIEWER');
      return bytes;
    });
    await expect(processStagedImportTable(staging, job, 'CSV')).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    members.set(ledgerId + uploaderId, 'OWNER');
    expect(await list(job, 'source-rows')).toEqual([]);
    expect(await list(job, 'drafts')).toEqual([]);
  });

  it('拒絕危險表格並保留失敗狀態，沒有部分草稿', async () => {
    const job = await stage('JSON', Buffer.from('[{"id":"0001"},{"id":{"nested":1}}]'));
    await expect(processStagedImportTable(staging, job, 'JSON')).rejects.toMatchObject({
      code: 'TABLE_STRUCTURE',
      row: 3,
    });
    expect(await list(job, 'source-rows')).toEqual([]);
    expect(await list(job, 'drafts')).toEqual([]);
    expect(await list(job, 'documents')).toMatchObject([
      { status: 'FAILED', failureCode: 'IMPORT_DECODE_FAILED', pagesDone: 0 },
    ]);
  });

  it('整批已有 2,000 來源列時拒收下一件，已存的草稿仍只有原先 1 筆', async () => {
    const header = 'Ref,Date,Details,CCY,Debit,Credit\n';
    const first = await stage(
      'CSV',
      Buffer.from(header.repeat(2000) + '01,2024-01-01,Demo,TWD,1,\n'),
    );
    await processStagedImportTable(staging, first, 'CSV');
    const second = await stage(
      'CSV',
      Buffer.from(header + '02,2024-01-01,Demo,TWD,2,\n'),
      first.batchId,
    );
    await expect(processStagedImportTable(staging, second, 'CSV')).rejects.toMatchObject({
      errorCode: 'IMPORT_CAPACITY',
    });
    expect(await list(first, 'drafts')).toMatchObject([
      { sourceOrdinals: [2000], amountMinor: '-100' },
    ]);
    const docs = await list(first, 'documents');
    expect(docs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ documentId: first.documentId, status: 'REVIEW_READY' }),
        expect.objectContaining({
          documentId: second.documentId,
          status: 'FAILED',
          failureCode: 'IMPORT_PROCESSING_FAILED',
          pagesDone: 0,
        }),
      ]),
    );
  });
});

/** 以虛構實檔及隔離暫存驗證欄位建議、確認和草稿。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { AppException } from '../common/exceptions/app.exception';
import type { PrismaService } from '../prisma/prisma.service';
import { ImportDocumentService } from './import-document.service';
import { ImportStagingService } from './import-staging.service';
import {
  DAY,
  type BatchScope,
  type DocumentScope,
  type ImportPage,
  type SourceRow,
  type SourceType,
} from './import-staging.types';
import {
  buildImportTableAssistCopy,
  type ImportTableAssistSelection,
} from './import-table-assist-copy';
import type { ImportTableAssistMapping } from './import-table-assist-mapping';
import { ImportTableAssistStaging } from './import-table-assist-staging';
import { ImportTableAssist, type ImportTableAssistTransport } from './import-table-assist';
import { readLocalImportTable } from './import-table';
import {
  xlsxAppRows,
  xlsxFixtureParts,
  xlsxRow,
  xlsxTexts,
  zipFixture,
} from './import-xlsx.fixture-spec';

const headers = [
  'Recorded',
  'Flow',
  'Amount',
  'Currency',
  'Account',
  'Destination',
  'Group',
  'Ref',
  'Details',
];
const excelSelection = { sheet: '明細', headerRow: 5 };
const sharing: ImportTableAssistSelection = {
  columns: [1, 2, 3, 4, 5, 6, 7, 8, 9],
  samples: [
    {
      row: 6,
      cells: [
        { column: 1, kind: 'DATE' },
        { column: 2, kind: 'TYPE' },
        { column: 3, kind: 'NUMBER' },
        { column: 4, kind: 'CURRENCY' },
        { column: 8, kind: 'NUMBER' },
        { column: 9, kind: 'TYPE' },
      ],
    },
  ],
};
const mapping: ImportTableAssistMapping = {
  dates: { column: 1, format: 'ISO' },
  amount: {
    unsigned: 3,
    type: 2,
    income: ['income'],
    expense: ['expense'],
    transfer: ['transfer'],
  },
  currency: { column: 4 },
  numberFormat: { decimal: 'DOT', grouping: false },
  account: 5,
  transferAccount: 6,
  category: 7,
};

function textCell(ref: string, text: string): string {
  return '<c r="' + ref + '" t="inlineStr"><is><t>' + text + '</t></is></c>';
}

function excelFixture(amountFormula = false): Buffer {
  const detail =
    xlsxRow(2, xlsxTexts(2, '虛構報表')) +
    xlsxRow(4, '') +
    xlsxRow(5, xlsxTexts(5, ...headers)) +
    xlsxRow(
      6,
      '<c r="A6" s="1"><v>45351</v></c>' +
        textCell('B6', 'income') +
        '<c r="C6"><v>1.25</v></c>' +
        textCell('D6', 'USD') +
        textCell('E6', 'Wallet') +
        textCell('G6', 'Sales') +
        '<c r="H6" s="2"><v>6</v></c>' +
        '<c r="I6" t="str"><f>20+2</f><v>private-cache</v></c>',
    ) +
    xlsxRow(
      8,
      '<c r="A8" s="1"><v>45352</v></c>' +
        textCell('B8', 'expense') +
        (amountFormula ? '<c r="C8"><f>8+9</f><v>98765.43</v></c>' : '<c r="C8"><v>5</v></c>') +
        textCell('D8', 'TWD') +
        textCell('E8', 'Cash') +
        textCell('G8', 'Food') +
        '<c r="H8" s="2"><v>8</v></c>',
    ) +
    xlsxRow(
      9,
      '<c r="A9" s="1"><v>45353</v></c>' +
        textCell('B9', 'transfer') +
        '<c r="C9"><v>12.34</v></c>' +
        textCell('D9', 'TWD') +
        textCell('E9', 'Cash') +
        textCell('F9', 'Savings') +
        '<c r="H9" s="2"><v>9</v></c>',
    );
  const styles =
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="000000"/></numFmts>' +
    '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs>';
  return zipFixture(
    xlsxFixtureParts(
      [
        {
          name: '封面',
          rows: xlsxRow(3, xlsxTexts(3, 'Column', 'Other')) + xlsxRow(4, xlsxTexts(4, 'A', 'B')),
        },
        { name: '明細', rows: detail },
        { name: '隱藏', state: 'hidden', rows: detail },
      ],
      { styles },
    ),
  );
}

// 讀取實際 Excel 儲存格，檢查日期形狀和遮蔽副本。
describe('XLSX 欄位建議副本', () => {
  it('辨識 Excel 日期的形狀並排除數字原文、編號與公式快取', async () => {
    const { table, preview } = await readLocalImportTable(excelFixture(), 'XLSX', excelSelection);
    expect(preview?.headerRow).toBe(5);
    const formulas = table.rows.flatMap(({ row, formulaColumns }) =>
      (formulaColumns ?? []).map((column) => ({ row, column })),
    );
    const copy = buildImportTableAssistCopy(table, formulas, sharing);
    expect(copy?.text).toContain('"column":1,"value":"0000-00-00"');
    expect(copy?.text).not.toMatch(/45351|000006|private-cache|20\+2|"column":8|"column":9/);
  });
});

const expiryScope: DocumentScope = {
  uploaderId: 'synthetic-uploader',
  ledgerId: 'synthetic-ledger',
  batchId: 'synthetic-batch',
  documentId: 'synthetic-document',
};
const expiryMapping: ImportTableAssistMapping = {
  dates: { column: 1, format: 'ISO' },
  currency: { fixed: 'USD' },
  amount: { signed: 2, positive: 'CREDIT' },
  numberFormat: { decimal: 'DOT', grouping: false },
};
const expirySharing = { columns: [1, 2] };
const expiryResponse = JSON.stringify({ status: 'MAPPING', mapping: expiryMapping });

function expirySetup(fixed = true, duration = 300) {
  const state = { expiresAt: Date.now() + duration };
  const summary = () => ({
    items: [
      {
        documentId: expiryScope.documentId,
        sourceType: 'CSV',
        status: 'PAUSED',
        pagesDone: 0,
        pageCount: 1,
        contentVersion: 1,
        ...state,
      },
    ],
    total: 1,
  });
  const publish = jest
    .fn<Promise<void>, [scope: DocumentScope, page: ImportPage]>()
    .mockResolvedValue(undefined);
  const staging = {
    deliverRecognition: async (
      _target: unknown,
      _limit: unknown,
      current: () => boolean,
      authorized: () => Promise<boolean>,
      send: () => unknown,
    ) => ((await authorized()) && current() ? { result: send() } : undefined),
    collection: jest.fn(() => Promise.resolve(summary())),
    readPreviewOriginal: () =>
      Promise.resolve(
        Buffer.from(
          fixed
            ? 'Ref,Date,Details,CCY,Debit,Credit\nB01,2024-02-29,Demo,USD,,1.25\n'
            : 'Day,Value\n2024-02-29,1.25\n',
        ),
      ),
    publishMappedTable: async (
      scope: DocumentScope,
      _version: number,
      readPage: () => ImportPage | undefined,
      stillAuthorized: () => Promise<boolean>,
    ) => {
      const page = (await stillAuthorized()) ? readPage() : undefined;
      if (!page)
        throw new AppException(409, 'IMPORT_VERSION_CONFLICT', 'Test confirmation is stale.');
      await publish(scope, page);
    },
  };
  const suggest = jest
    .fn<Promise<string>, Parameters<ImportTableAssistTransport['suggest']>>()
    .mockResolvedValue(expiryResponse);
  const accessVersion = jest.fn(() => Promise.resolve(1));
  const assist = new ImportTableAssistStaging({
    staging: staging as unknown as ImportStagingService,
    transport: { suggest },
    accessVersion,
    clock: Date.now,
  });
  return { assist, state, publish, suggest, staging, summary, accessVersion };
}

function deferredExpiry<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 不讀資料庫。用假時鐘直接觀察沒有後續操作時，外層是否釋放暫存引用。
describe('欄位建議暫存到期清理', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 1000 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(['REVIEW', 'FIXED', 'MANUAL', 'SUGGESTED'] as const)(
    '%s 到期主動釋放引用，不再接受發布',
    async (status) => {
      const start = Date.now();
      const duration = status === 'SUGGESTED' ? DAY : 300;
      const { assist, publish, suggest } = expirySetup(status === 'FIXED', duration);
      const opened =
        status === 'MANUAL'
          ? await assist.manuallyMap(expiryScope, expiryMapping)
          : await assist.prepare(expiryScope, { share: expirySharing });
      const approval = opened.status === 'REVIEW' ? opened.approval : undefined;
      if (status === 'SUGGESTED' && !approval) throw new Error('測試需要核可副本');
      if (status === 'SUGGESTED') jest.advanceTimersByTime(100);
      const result =
        status === 'SUGGESTED' && approval ? await assist.suggest(expiryScope, approval) : opened;
      expect(result.status).toBe(status);
      const attempt = assist['attempts'].values().next().value;
      const confirmationId = attempt?.confirmation?.id;
      const deadline = start + (status === 'SUGGESTED' ? 600_000 : duration);
      expect(attempt?.expiresAt).toBe(deadline);
      if (status === 'REVIEW') {
        expect(attempt?.approval).toBeDefined();
        expect(attempt?.assist['attempts'].size).toBe(1);
      } else {
        expect(attempt?.confirmation?.page.drafts).toHaveLength(1);
      }
      jest.advanceTimersByTime(deadline - Date.now() - 1);
      expect(assist['attempts'].size).toBe(1);
      jest.advanceTimersByTime(1);
      expect(assist['attempts'].size).toBe(0);
      expect(attempt?.approval).toBeUndefined();
      expect(attempt?.confirmation).toBeUndefined();
      expect(attempt?.source).toBeUndefined();
      expect(attempt?.assist['attempts'].size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
      if (confirmationId)
        await expect(assist.confirm(expiryScope, confirmationId)).resolves.toEqual({
          status: 'DENIED',
        });
      if (approval)
        await expect(assist.suggest(expiryScope, approval)).resolves.toEqual({ status: 'DENIED' });
      expect(publish).not.toHaveBeenCalled();
      expect(suggest).toHaveBeenCalledTimes(status === 'SUGGESTED' ? 1 : 0);
    },
  );

  it('舊計時器回呼晚到時保留同文件的新確認', async () => {
    const timer = jest.spyOn(globalThis, 'setTimeout');
    const { assist, state, publish } = expirySetup();
    const old = await assist.prepare(expiryScope);
    const expireOld = timer.mock.calls.at(-1)?.[0];
    if (old.status !== 'FIXED' || !old.confirmationId || !expireOld)
      throw new Error('測試需要舊確認及其到期回呼');
    state.expiresAt = Date.now() + 1000;
    const latest = await assist.prepare(expiryScope);
    if (latest.status !== 'FIXED' || !latest.confirmationId) throw new Error('測試需要新確認');
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(300);
    expireOld();
    expect(assist['attempts'].size).toBe(1);
    await expect(assist.confirm(expiryScope, old.confirmationId)).resolves.toEqual({
      status: 'DENIED',
    });
    await expect(assist.confirm(expiryScope, latest.confirmationId)).resolves.toEqual({
      status: 'PUBLISHED',
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('送件中到期會中止替身並清除外層核可', async () => {
    const { assist, suggest, publish } = expirySetup(false);
    const started = deferredExpiry<AbortSignal>();
    const reply = deferredExpiry<string>();
    suggest.mockImplementationOnce((_request, signal) => {
      started.resolve(signal);
      return reply.promise;
    });
    const opened = await assist.prepare(expiryScope, { share: expirySharing });
    if (opened.status !== 'REVIEW') throw new Error('測試需要核可副本');
    const pending = assist.suggest(expiryScope, opened.approval);
    const signal = await started.promise;
    const attempt = assist['attempts'].values().next().value;
    jest.advanceTimersByTime(300);
    const retained = assist['attempts'].size;
    const approval = attempt?.approval;
    const aborted = signal.aborted;
    reply.resolve(expiryResponse);
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
    expect(retained).toBe(0);
    expect(approval).toBeUndefined();
    expect(aborted).toBe(true);
    expect(publish).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['取消', '關閉'] as const)('%s立即釋放草稿及計時器', async (action) => {
    const { assist, publish } = expirySetup();
    const opened = await assist.prepare(expiryScope);
    if (opened.status !== 'FIXED' || !opened.confirmationId) throw new Error('測試需要指定確認');
    const attempt = assist['attempts'].values().next().value;
    expect(jest.getTimerCount()).toBe(1);
    if (action === '取消') assist.cancel(expiryScope, opened.confirmationId);
    else assist.close();
    expect(assist['attempts'].size).toBe(0);
    expect(attempt?.confirmation).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
    await expect(assist.confirm(expiryScope, opened.confirmationId)).resolves.toEqual({
      status: 'DENIED',
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(['到期', '取消'] as const)('最後一次驗權等待中%s也不能發布', async (action) => {
    const { assist, publish, accessVersion } = expirySetup();
    const opened = await assist.prepare(expiryScope);
    if (opened.status !== 'FIXED' || !opened.confirmationId) throw new Error('測試需要指定確認');
    const started = deferredExpiry<undefined>();
    const permission = deferredExpiry<number>();
    accessVersion
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockImplementationOnce(() => {
        started.resolve(undefined);
        return permission.promise;
      });
    const pending = assist.confirm(expiryScope, opened.confirmationId);
    await started.promise;
    if (action === '到期') jest.advanceTimersByTime(300);
    else assist.cancel(expiryScope, opened.confirmationId);
    const retained = assist['attempts'].size;
    permission.resolve(1);
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
    expect(retained).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('時鐘跳過期限時，即使回呼尚未執行也拒絕發布', async () => {
    const { assist, publish, state } = expirySetup();
    const opened = await assist.prepare(expiryScope);
    if (opened.status !== 'FIXED' || !opened.confirmationId) throw new Error('測試需要指定確認');
    jest.setSystemTime(state.expiresAt);
    expect(assist['attempts'].size).toBe(1);
    await expect(assist.confirm(expiryScope, opened.confirmationId)).resolves.toEqual({
      status: 'DENIED',
    });
    expect(assist['attempts'].size).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['prepare', 'manuallyMap', 'suggest', 'confirm'] as const)(
    '%s 發生例外後清除當次紀錄及計時器',
    async (operation) => {
      const { assist, publish } = expirySetup(operation === 'confirm');
      const error = new Error('synthetic assist error');
      const opened =
        operation === 'suggest'
          ? await assist.prepare(expiryScope, { share: expirySharing })
          : operation === 'confirm'
            ? await assist.prepare(expiryScope)
            : undefined;
      if (operation === 'confirm') publish.mockRejectedValueOnce(error);
      else jest.spyOn(ImportTableAssist.prototype, operation).mockRejectedValueOnce(error);
      let pending: Promise<unknown>;
      if (operation === 'prepare') pending = assist.prepare(expiryScope);
      else if (operation === 'manuallyMap')
        pending = assist.manuallyMap(expiryScope, expiryMapping);
      else if (opened?.status === 'REVIEW') pending = assist.suggest(expiryScope, opened.approval);
      else if (opened?.status === 'FIXED' && opened.confirmationId)
        pending = assist.confirm(expiryScope, opened.confirmationId);
      else throw new Error('測試需要核可或確認');
      await expect(pending).rejects.toBe(error);
      expect(assist['attempts'].size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('等待來源時也有期限，晚回覆不會重建已到期的紀錄', async () => {
    const { assist, staging, summary } = expirySetup();
    const reply = deferredExpiry<ReturnType<typeof summary>>();
    staging.collection.mockReturnValueOnce(reply.promise);
    const pending = assist.prepare(expiryScope);
    jest.advanceTimersByTime(DAY);
    const retained = assist['attempts'].size;
    reply.resolve(summary());
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
    expect(retained).toBe(0);
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });
});

interface StoredDraft {
  sourceOrdinals: number[];
  date: string;
  amountMinor?: string;
  status: string;
  issueCodes: string[];
  matches: { role: string }[];
}

// 只有權限與送件使用替身。原檔、領件、暫停和發布走 S2。
describe('從欄位建議到 S2 草稿', () => {
  jest.setTimeout(30_000);
  const uploaderId = randomUUID();
  const other = randomUUID();
  const ledgerId = randomUUID();
  const owner = { uploaderId, ledgerId };
  let root: string;
  let now: number;
  let access: { enabled: boolean; version: number };
  let prisma: PrismaService;
  let staging: ImportStagingService;
  let assist: ImportTableAssistStaging;
  let send: jest.Mock<Promise<string>, Parameters<ImportTableAssistTransport['suggest']>>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-assist-staging-'));
    now = Date.UTC(2026, 11, 17);
    access = { enabled: true, version: 1 };
    prisma = {
      ledgerMember: {
        findUnique: ({
          where,
        }: {
          where: { ledgerId_userId: { ledgerId: string; userId: string } };
        }) => {
          const key = where.ledgerId_userId;
          if (key.ledgerId !== ledgerId) return null;
          return key.userId === other || (key.userId === uploaderId && access.enabled)
            ? { role: 'EDITOR' }
            : null;
        },
      },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    initializeGenerationMarker({ root, generation: 'assist-test' });
    staging = new ImportStagingService(
      { root, generation: 'assist-test', clock: () => now },
      prisma,
    );
    now -= 86_400_000;
    await staging.onModuleInit();
    now += 86_400_000;
    send = jest
      .fn<Promise<string>, Parameters<ImportTableAssistTransport['suggest']>>()
      .mockResolvedValue(JSON.stringify({ status: 'MAPPING', mapping }));
    assist = new ImportTableAssistStaging({
      staging,
      clock: () => now,
      transport: { suggest: send },
      accessVersion: (scope) =>
        Promise.resolve(
          scope.uploaderId === uploaderId ? (access.enabled ? access.version : undefined) : 1,
        ),
    });
  });

  afterEach(async () => {
    assist?.close();
    await staging?.onModuleDestroy();
    await rm(root, { force: true, recursive: true });
  });

  async function stage(
    bytes: Buffer,
    format: SourceType,
    replace?: DocumentScope,
  ): Promise<DocumentScope> {
    const scope: BatchScope = replace ?? {
      ...owner,
      batchId: (
        (await staging.mutate({ action: 'create', scope: owner }, randomUUID())) as { id: string }
      ).id,
    };
    const { version } = (await staging.batch(scope)) as { version: number };
    const incoming = await staging.receive(scope, Readable.from([bytes]));
    try {
      const document = replace ? { id: replace.documentId, version: 1 } : undefined;
      const result = (await staging.upload(
        scope,
        version,
        format,
        incoming,
        randomUUID(),
        document,
      )) as {
        documentId: string;
      };
      return { ...scope, documentId: result.documentId };
    } finally {
      await staging.discard(incoming.fileId);
    }
  }

  async function collect<T>(
    scope: DocumentScope,
    collection: 'drafts' | 'source-rows',
  ): Promise<T[]> {
    const { items } = (await staging.collection(scope, collection, { page: 1, limit: 100 })) as {
      items: T[];
    };
    return items;
  }

  async function review(scope: DocumentScope, xlsx = excelSelection, share = sharing) {
    const result = await assist.prepare(scope, { xlsx, share });
    if (result.status !== 'REVIEW') throw new Error('測試需要可核可的副本');
    return result;
  }

  it('只送選定的實檔副本，確認後才儲存收支及轉帳草稿', async () => {
    const scope = await stage(excelFixture(), 'XLSX');
    const recognize = jest.fn();
    const documentQueue = new ImportDocumentService(staging, prisma, recognize, 100, () => now);
    try {
      expect(await documentQueue.drain()).toBe(1);
      expect(recognize).not.toHaveBeenCalled();
    } finally {
      documentQueue.close();
    }
    const otherFile = await stage(Buffer.from('Date,Value\n2024-02-29,1'), 'CSV');
    await expect(assist.prepare(scope, { share: sharing })).resolves.toEqual({ status: 'DENIED' });
    await expect(
      assist.prepare(scope, { xlsx: { sheet: '明細', headerRow: 4 }, share: sharing }),
    ).resolves.toEqual({ status: 'DENIED' });
    const { approval, copy } = await review(scope);
    expect(send).not.toHaveBeenCalled();
    expect(await collect(scope, 'drafts')).toEqual([]);
    send.mockImplementationOnce(async () => {
      await staging.pause(await staging.claim(otherFile));
      return JSON.stringify({ status: 'MAPPING', mapping });
    });
    const responses = await Promise.all([
      assist.suggest(scope, approval),
      assist.suggest(scope, approval),
    ]);
    expect(responses[1]).toEqual({ status: 'DENIED' });
    const result = responses[0];
    if (result?.status !== 'SUGGESTED' || !result.confirmationId)
      throw new Error('測試需要欄位建議');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium', copy });
    expect(copy).not.toMatch(/明細|Wallet|2024|45351|000006|private-cache|20\+2/);
    expect(result.preview.rows.map(({ row, kind }) => [row, kind])).toEqual([
      [6, 'INCOME'],
      [8, 'EXPENSE'],
      [9, 'TRANSFER'],
    ]);
    expect(result.preview.reconciliation).toMatchObject({
      status: 'MATCHED',
      sourceRows: 3,
      draftRows: 3,
      currencies: [
        {
          currency: 'TWD',
          expenseMinor: '500',
          transferMinor: '1234',
          drafts: { netMinor: '-1734' },
        },
        { currency: 'USD', incomeMinor: '125', drafts: { netMinor: '125' } },
      ],
    });
    expect(await collect(scope, 'drafts')).toEqual([]);
    result.preview.page.drafts![0]!.amountMinor = '9999999';
    const outcomes = await Promise.all([
      assist.confirm(scope, result.confirmationId),
      assist.confirm(scope, result.confirmationId),
    ]);
    expect(outcomes).toEqual([{ status: 'PUBLISHED' }, { status: 'DENIED' }]);
    const drafts = await collect<StoredDraft>(scope, 'drafts');
    drafts.sort((left, right) => left.sourceOrdinals[0]! - right.sourceOrdinals[0]!);
    expect(drafts.map(({ date, amountMinor }) => [date, amountMinor])).toEqual([
      ['2024-02-29', '125'],
      ['2024-03-01', '-500'],
      ['2024-03-02', '-1234'],
    ]);
    expect(drafts[2]?.matches.map(({ role }) => role)).toEqual(['ACCOUNT', 'TRANSFER_ACCOUNT']);
  });

  it('交易欄有公式時回退人工，保留日期及前置零，公式交易金額留空', async () => {
    const scope = await stage(excelFixture(true), 'XLSX');
    const { approval, copy } = await review(scope);
    expect(copy).not.toMatch(/"column":3|98765|8\+9|private-cache/);
    await expect(assist.suggest(scope, approval)).resolves.toMatchObject({
      status: 'NEEDS_MAPPING',
      reason: 'MAPPING_INVALID',
    });
    expect(await collect(scope, 'drafts')).toEqual([]);
    const manual = await assist.manuallyMap(scope, { ...mapping, reference: 8 }, excelSelection);
    if (manual.status !== 'MANUAL' || !manual.confirmationId) throw new Error('測試需要人工結果');
    expect(manual.preview.page.rows.map(({ reference }) => reference)).toEqual([
      '000006',
      '000008',
      '000009',
    ]);
    expect(JSON.stringify(manual.preview)).not.toMatch(/98765|private-cache/);
    expect(manual.preview.reconciliation.status).toBe('INCOMPLETE');
    await expect(assist.confirm(scope, manual.confirmationId)).resolves.toEqual({
      status: 'PUBLISHED',
    });
    const rows = await collect<SourceRow>(scope, 'source-rows');
    expect(
      rows.map(({ reference, positions, amountMinor }) => [reference, positions[0], amountMinor]),
    ).toEqual([
      ['000006', { sheet: '明細', row: 6 }, '125'],
      ['000008', { sheet: '明細', row: 8 }, undefined],
      ['000009', { sheet: '明細', row: 9 }, '-1234'],
    ]);
    const drafts = await collect<StoredDraft>(scope, 'drafts');
    const formulaDraft = drafts.find(({ sourceOrdinals }) => sourceOrdinals[0] === 2);
    expect(formulaDraft).toMatchObject({
      status: 'NEEDS_REVIEW',
      date: '2024-03-01',
    });
    expect(formulaDraft?.issueCodes).toContain('TABLE_FORMULA_REVIEW');
    expect(formulaDraft?.amountMinor).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('換表、換表頭、補件版本及取消使舊核可失效', async () => {
    const bytes = excelFixture();
    const scope = await stage(bytes, 'XLSX');
    const sheet = await review(scope);
    await review(scope, { sheet: '封面', headerRow: 3 }, { columns: [1] });
    await expect(assist.suggest(scope, sheet.approval)).resolves.toEqual({ status: 'DENIED' });
    const header = await review(scope);
    await review(scope, { sheet: '明細', headerRow: 2 }, { columns: [1] });
    await expect(assist.suggest(scope, header.approval)).resolves.toEqual({ status: 'DENIED' });
    const file = await review(scope);
    now++;
    await stage(bytes, 'XLSX', scope);
    await expect(assist.suggest(scope, file.approval)).resolves.toEqual({ status: 'DENIED' });
    const cancelled = await review(scope);
    assist.cancel(scope, cancelled.approval.reviewId);
    await expect(assist.suggest(scope, cancelled.approval)).resolves.toEqual({ status: 'DENIED' });
    const staged = await review(scope);
    const batch = (await staging.batch(scope)) as { version: number };
    await staging.mutate(
      { action: 'cancel', scope, version: batch.version, documentVersion: 2 },
      randomUUID(),
    );
    await expect(assist.suggest(scope, staged.approval)).resolves.toEqual({ status: 'DENIED' });
    expect(send).not.toHaveBeenCalled();
    expect(await collect(scope, 'drafts')).toEqual([]);
  });

  it('拒絕同帳本其他編輯者，失權再授權後也要重新核可', async () => {
    const scope = await stage(excelFixture(), 'XLSX');
    const { approval } = await review(scope);
    const otherScope = { ...scope, uploaderId: other };
    await expect(
      assist.prepare(otherScope, { xlsx: excelSelection, share: sharing }),
    ).resolves.toEqual({ status: 'DENIED' });
    await expect(assist.suggest(otherScope, approval)).resolves.toEqual({ status: 'DENIED' });
    access = { enabled: false, version: 2 };
    await expect(assist.suggest(scope, approval)).resolves.toEqual({ status: 'DENIED' });
    access = { enabled: true, version: 3 };
    const reapproved = await review(scope);
    send.mockImplementationOnce(() => {
      access = { enabled: true, version: 5 };
      return Promise.resolve(JSON.stringify({ status: 'MAPPING', mapping }));
    });
    await expect(assist.suggest(scope, reapproved.approval)).resolves.toEqual({ status: 'DENIED' });
    const verified = await review(scope);
    const result = await assist.suggest(scope, verified.approval);
    if (result.status !== 'SUGGESTED' || !result.confirmationId)
      throw new Error('測試需要欄位建議');
    await expect(assist.confirm(otherScope, result.confirmationId)).resolves.toEqual({
      status: 'DENIED',
    });
    access = { enabled: true, version: 7 };
    await expect(assist.confirm(scope, result.confirmationId)).resolves.toEqual({
      status: 'DENIED',
    });
    expect(await collect(scope, 'drafts')).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('關閉服務時中止進行中的替身送件，晚到的建議不能保存草稿', async () => {
    const scope = await stage(excelFixture(), 'XLSX');
    const { approval } = await review(scope);
    let started!: (signal: AbortSignal) => void;
    const sending = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    let finish!: (response: string) => void;
    const reply = new Promise<string>((resolve) => {
      finish = resolve;
    });
    send.mockImplementationOnce((_request, signal) => {
      started(signal);
      return reply;
    });
    const pending = assist.suggest(scope, approval);
    const signal = await sending;
    assist.close();
    expect(signal.aborted).toBe(true);
    finish(JSON.stringify({ status: 'MAPPING', mapping }));
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
    await expect(assist.suggest(scope, approval)).resolves.toEqual({ status: 'DENIED' });
    expect(await collect(scope, 'drafts')).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { format: 'CSV', file: 'bank-export.csv' },
    { format: 'JSON', file: 'app-export.json' },
    { format: 'XLSX', file: undefined },
  ] as const)('固定 $format 格式不送件，確認後才能儲存草稿', async ({ format, file }) => {
    const bytes = file
      ? await readFile(join(__dirname, 'fixtures', 'files', file))
      : zipFixture(xlsxFixtureParts([{ name: '明細', rows: xlsxAppRows(3) }]));
    const scope = await stage(bytes, format);
    const result = await assist.prepare(scope, { xlsx: { sheet: '明細' }, share: sharing });
    if (result.status !== 'FIXED' || !result.confirmationId)
      throw new Error('測試需要固定格式結果');
    expect(await collect(scope, 'drafts')).toEqual([]);
    await expect(assist.confirm(scope, result.confirmationId)).resolves.toEqual({
      status: 'PUBLISHED',
    });
    expect(await collect(scope, 'drafts')).toHaveLength(3);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { format: 'CSV', input: 'Day,Value\n29/02/2024,"1,25"\n01/03/2024,"-2,50"\n' },
    {
      format: 'JSON',
      input: '[{"Day":"29/02/2024","Value":1.25},{"Day":"01/03/2024","Value":-2.50}]',
    },
  ] as const)('陌生 $format 實檔共用遮蔽與確認流程', async ({ format, input }) => {
    const scope = await stage(Buffer.from(input), format);
    const review = await assist.prepare(scope, {
      share: {
        columns: [1, 2],
        samples: [
          {
            row: 2,
            cells: [
              { column: 1, kind: 'DATE' },
              { column: 2, kind: 'NUMBER' },
            ],
          },
        ],
      },
    });
    if (review.status !== 'REVIEW') throw new Error('測試需要可核可的副本');
    expect(review.copy).not.toMatch(/29\/02|1[.,]25/);
    send.mockResolvedValueOnce(
      JSON.stringify({
        status: 'MAPPING',
        mapping: {
          dates: { column: 1, format: 'DMY' },
          currency: { fixed: 'USD' },
          amount: { signed: 2, positive: 'CREDIT' },
          numberFormat: { decimal: 'COMMA', grouping: false },
        },
      }),
    );
    const result = await assist.suggest(scope, review.approval);
    if (result.status !== 'SUGGESTED' || !result.confirmationId)
      throw new Error('測試需要欄位建議');
    expect(await collect(scope, 'drafts')).toEqual([]);
    expect(send.mock.calls.map(([request]) => request.copy)).toEqual([review.copy]);
    await expect(assist.confirm(scope, result.confirmationId)).resolves.toEqual({
      status: 'PUBLISHED',
    });
    const drafts = await collect<StoredDraft>(scope, 'drafts');
    drafts.sort((a, b) => a.sourceOrdinals[0]! - b.sourceOrdinals[0]!);
    expect(drafts.map(({ date, amountMinor }) => [date, amountMinor])).toEqual([
      ['2024-02-29', '125'],
      ['2024-03-01', '-250'],
    ]);
  });
});

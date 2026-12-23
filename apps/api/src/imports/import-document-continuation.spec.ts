/** 用本機辨識替身及實際 SQLite 暫存驗收跨次續行。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type { PrismaService } from '../prisma/prisma.service';
import { documents } from './fixtures/sources.fixture-spec';
import {
  ImportDocumentService,
  type OfflineDocumentBatchRecognizer,
} from './import-document.service';
import { reviewDigest } from './import-review-session-digest';
import { ImportStagingService } from './import-staging.service';
import type {
  BatchScope,
  Collection,
  DocumentScope,
  DraftInput,
  DraftValues,
  ImportPage,
  SourceRow,
} from './import-staging.types';
import { makePdf } from './import-test-pdf.fixture-spec';

jest.setTimeout(45_000);

type RecognitionInput = Parameters<OfflineDocumentBatchRecognizer>[0];
type StoredDraft = DraftValues & {
  id: string;
  sourceOrdinals: number[];
  recognized: DraftValues;
  correction: DraftValues;
  issueCodes: string[];
  status: string;
};

const continuationIssue = 'CONTINUATION_REVIEW_REQUIRED';
const headDate = '2020-03-06';
const tailAmount = '-80000';

function fragments({ pages }: RecognitionInput): ImportPage[] {
  return pages.map(({ page }, index) => {
    const ordinal = index + 1;
    const values: DraftValues = {
      currency: 'TWD',
      ...(page === 1 ? { date: headDate } : { amountMinor: tailAmount }),
    };
    return {
      page,
      rows: [
        {
          ordinal,
          reference: page === 1 ? 'B06' : 'B06+',
          disposition: 'continuation',
          positions: [{ page, row: 1 }],
          currency: values.currency,
          amountMinor: values.amountMinor,
        },
      ],
      drafts: [{ ...values, rowOrdinals: [ordinal], issueCodes: [] }],
    };
  });
}

/** 同次看見 B06 的兩處位置時，替身直接回傳一份完整草稿。 */
function fixtureReply(file: string, { pages }: RecognitionInput): ImportPage[] {
  const bank = file === 'historical-bank.pdf';
  const fixture = documents().find((item) => item.file === file)!;
  let ordinal = 0;
  let head: DraftInput | undefined;
  return pages.map(({ page }) => {
    const drafts: DraftInput[] = [];
    const rows = fixture.pages[page - 1]!.map((cells, offset): SourceRow => {
      const [reference, date] = cells as [string, string];
      const disposition =
        offset === 0
          ? 'header'
          : reference === 'Opening' || reference === 'Closing'
            ? 'balance'
            : reference === 'Subtotal'
              ? 'subtotal'
              : reference.startsWith('Page ')
                ? 'page-footer'
                : reference === 'B06' || reference === 'B06+'
                  ? 'continuation'
                  : 'keep';
      const sign = bank && !cells[4] ? -1n : 1n;
      const amount = ((bank && cells[4]) || cells[5] || '').replaceAll(',', '');
      const money = {
        currency: offset === 0 ? undefined : cells[bank ? 3 : 4] || undefined,
        amountMinor: offset !== 0 && amount ? (BigInt(amount) * 100n * sign).toString() : undefined,
      };
      ordinal += 1;
      if (reference === 'B06+' && head) {
        head.rowOrdinals.push(ordinal);
        Object.assign(head, money);
      } else if (disposition === 'keep' || disposition === 'continuation') {
        const draft: DraftInput = {
          rowOrdinals: [ordinal],
          date: date || undefined,
          issueCodes: [],
          ...money,
        };
        drafts.push(draft);
        if (reference === 'B06') head = draft;
      }
      return { ordinal, reference, disposition, positions: [{ page, row: offset + 1 }], ...money };
    });
    return { page, rows, drafts };
  });
}

const faults: Record<string, (page: ImportPage) => void> = {
  頭列漏標: (page) => {
    page.rows[0]!.disposition = 'keep';
  },
  尾列漏標: (page) => {
    page.rows[0]!.disposition = 'keep';
  },
  頭列已有金額: (page) => {
    page.rows[0]!.amountMinor = '-70000';
    page.drafts![0]!.amountMinor = '-70000';
  },
  尾列已有日期: (page) => {
    page.drafts![0]!.date = headDate;
  },
  尾列缺金額: (page) => {
    delete page.rows[0]!.amountMinor;
    delete page.drafts![0]!.amountMinor;
  },
  幣別衝突: (page) => {
    page.rows[0]!.currency = 'USD';
    page.drafts![0]!.currency = 'USD';
  },
  編號不同: (page) => {
    page.rows[0]!.reference = 'B07+';
  },
  頭列編號空白: (page) => {
    page.rows[0]!.reference = '';
  },
  尾列編號空白: (page) => {
    page.rows[0]!.reference = '';
  },
  編號結尾有兩個加號: (page) => {
    page.rows[0]!.reference = 'B06++';
  },
  另有交易列隔開: (page) => {
    page.rows[0]!.ordinal = 2;
    page.rows[0]!.positions = [{ page: 2, row: 2 }];
    page.rows.unshift({
      ordinal: 1,
      reference: 'OTHER',
      disposition: 'keep',
      positions: [{ page: 2, row: 1 }],
      currency: 'TWD',
      amountMinor: '-100',
    });
    page.drafts![0]!.rowOrdinals = [2];
  },
};

// 前後兩次都經過正式的暫存工作執行緒。修改資料的測項只用獨立的測試資料庫。
describe('T14g 跨次續行', () => {
  const owner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
  const testTime = Date.UTC(2026, 11, 21);
  let now: number;
  const clock = () => now;
  let root: string;
  let staging: ImportStagingService;
  let service: ImportDocumentService;
  let recognize: jest.Mock<ReturnType<OfflineDocumentBatchRecognizer>, [RecognitionInput]>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-t14g-'));
    const prisma = {
      ledgerMember: { findUnique: () => ({ role: 'OWNER' }) },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    recognize = jest.fn(fragments);
    initializeGenerationMarker({ root, generation: 't14g' });
    staging = new ImportStagingService({ root, generation: 't14g', clock }, prisma);
    now = testTime - 86_400_000;
    await staging.onModuleInit();
    now = testTime;
    service = new ImportDocumentService(
      staging,
      prisma,
      undefined,
      64,
      clock,
      (input, expiresAt) => staging.decodePreview(input, expiresAt),
      recognize,
      undefined,
      true,
    );
  });

  afterEach(async () => {
    service.close();
    await staging.onModuleDestroy();
    await rm(root, { recursive: true, force: true });
  });

  async function prepare(file?: string): Promise<DocumentScope> {
    const bytes = file
      ? await readFile(join(__dirname, 'fixtures', 'files', file))
      : makePdf([{}, {}]);
    const { id: batchId } = (await staging.mutate(
      { action: 'create', scope: owner },
      randomUUID(),
    )) as { id: string };
    const scope: BatchScope = { ...owner, batchId };
    const { version } = (await staging.batch(scope)) as { version: number };
    const incoming = await staging.receive(scope, Readable.from([bytes]));
    try {
      const { documentId } = (await staging.upload(
        scope,
        version,
        'PDF',
        incoming,
        randomUUID(),
      )) as { documentId: string };
      expect(await service.drain()).toBe(1);
      return { ...scope, documentId };
    } finally {
      await staging.discard(incoming.fileId);
    }
  }

  async function approve(scope: DocumentScope, plan: number[]): Promise<void> {
    if (!(await service.preview(scope))) {
      await service.resume(scope);
      expect(await service.drain()).toBe(1);
    }
    const preview = (await service.preview(scope))!;
    expect(
      await service.confirm(
        scope,
        preview.version,
        preview.pages.map((_, index) => index),
        true,
        undefined,
        plan,
      ),
    ).toBe(true);
  }

  async function collected<T>(scope: DocumentScope, kind: Collection): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; ; page += 1) {
      const result = (await staging.collection(scope, kind, { page, limit: 100 })) as {
        items: T[];
        total: number;
      };
      items.push(...result.items);
      if (items.length >= result.total) return items;
    }
  }

  it.each([[1, 1], [2]].map((plan) => [plan]))(
    '銀行呼叫計畫 %j 保留 11 筆草稿與 B06 的兩處位置',
    async (plan) => {
      const file = 'historical-bank.pdf';
      const scope = await prepare(file);
      recognize.mockImplementation((input) => fixtureReply(file, input));
      await approve(scope, plan);
      expect(await service.drain()).toBe(1);
      const drafts = await collected<StoredDraft>(scope, 'drafts');
      const rows = await collected<SourceRow>(scope, 'source-rows');
      expect(drafts).toHaveLength(11);
      const found = drafts.filter((draft) =>
        draft.sourceOrdinals.some((ordinal) => rows[ordinal - 1]!.reference.startsWith('B06')),
      );
      expect(found).toEqual([
        expect.objectContaining({ date: headDate, currency: 'TWD', amountMinor: tailAmount }),
      ]);
      const [draft] = found;
      expect(draft!.issueCodes).not.toContain(continuationIssue);
      expect(draft!.sourceOrdinals.flatMap((ordinal) => rows[ordinal - 1]!.positions)).toEqual([
        { page: 1, row: 8 },
        { page: 2, row: 2 },
      ]);
      expect(recognize.mock.calls.map(([{ pages }]) => pages.length)).toEqual(plan);
      for (const [input] of recognize.mock.calls) {
        expect(Object.keys(input).sort()).toEqual(['effort', 'model', 'pages', 'signal']);
        for (const page of input.pages) expect(Object.keys(page).sort()).toEqual(['page', 'png']);
      }
      expect(rows.every((row) => !Object.hasOwn(row, 'callEndPage'))).toBe(true);
    },
  );

  it('卡單前 7 頁以 1、2、4 頁交付，280 筆草稿皆只引用一列', async () => {
    const file = 'historical-card.pdf';
    const scope = await prepare(file);
    recognize.mockImplementation((input) => fixtureReply(file, input));
    await approve(scope, [1, 2, 4]);
    expect(await service.drain()).toBe(1);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    expect(drafts).toHaveLength(280);
    expect(
      drafts.filter(
        ({ sourceOrdinals, issueCodes }) =>
          sourceOrdinals.length !== 1 || issueCodes.includes(continuationIssue),
      ),
    ).toEqual([]);
  });

  it('同日同額的獨立交易保留兩份草稿', async () => {
    const scope = await prepare();
    recognize.mockImplementation((input) =>
      fragments(input).map((page) => {
        Object.assign(page.rows[0]!, {
          reference: 'SAME',
          disposition: 'keep',
          amountMinor: tailAmount,
        });
        Object.assign(page.drafts![0]!, { date: headDate, amountMinor: tailAmount });
        return page;
      }),
    );
    await approve(scope, [1, 1]);
    expect(await service.drain()).toBe(1);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    expect(drafts).toHaveLength(2);
    expect(drafts.every((draft) => draft.status === 'READY')).toBe(true);
  });

  it.each(Object.entries(faults))('%s時保留 2 份待核對草稿', async (name, fault) => {
    const scope = await prepare();
    recognize.mockImplementation((input) =>
      fragments(input).map((page) => {
        if (page.page === (name.startsWith('頭列') ? 1 : 2)) fault(page);
        return page;
      }),
    );
    await approve(scope, [1, 1]);
    expect(await service.drain()).toBe(1);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    expect(drafts).toHaveLength(2);
    for (const draft of drafts) {
      expect(draft.sourceOrdinals).toHaveLength(1);
      expect(draft.issueCodes).toContain(continuationIssue);
    }
  });

  it('停在頭列後保留草稿。續辦時分開保留已更正的頭列與尾列', async () => {
    const scope = await prepare();
    recognize.mockImplementationOnce((input) => {
      const pages = fragments(input);
      pages[0]!.drafts![0]!.issueCodes = ['KEEP_THIS_ISSUE'];
      return pages;
    });
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const [head] = await collected<StoredDraft>(scope, 'drafts');
    expect(head).toMatchObject({ date: headDate, sourceOrdinals: [1], status: 'NEEDS_REVIEW' });
    expect(head!.issueCodes).toContain(continuationIssue);
    const job = await staging.claim(scope);
    await staging.correctDraft(job, head!.id, { amountMinor: '-79900' });
    await staging.pause(job);
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const drafts = (await collected<StoredDraft>(scope, 'drafts')).sort(
      (left, right) => left.sourceOrdinals[0]! - right.sourceOrdinals[0]!,
    );
    expect(drafts).toMatchObject([
      {
        id: head!.id,
        date: headDate,
        amountMinor: '-79900',
        sourceOrdinals: [1],
        correction: { amountMinor: '-79900' },
        recognized: head!.recognized,
        issueCodes: ['KEEP_THIS_ISSUE', 'MISSING_DRAFT_VALUE', continuationIssue],
      },
      { sourceOrdinals: [2], amountMinor: tailAmount, status: 'NEEDS_REVIEW' },
    ]);
    expect(drafts[1]!.issueCodes).toContain(continuationIssue);
  });

  it('已刪除頭列草稿時保留單獨的尾列草稿', async () => {
    const scope = await prepare();
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const [head] = await collected<StoredDraft>(scope, 'drafts');
    const db = new DatabaseSync(join(root, 'staging.sqlite'));
    try {
      db.prepare('DELETE FROM drafts WHERE id = ?').run(head!.id);
    } finally {
      db.close();
    }
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    expect(drafts).toMatchObject([{ amountMinor: tailAmount, sourceOrdinals: [2] }]);
    expect(drafts[0]!.issueCodes).toContain(continuationIssue);
  });

  it('尾列只有來源列時，分開保存兩筆待核對草稿', async () => {
    const scope = await prepare();
    recognize.mockImplementation((input) =>
      fragments(input).map((page) => {
        if (page.page === 2) delete page.drafts;
        return page;
      }),
    );
    await approve(scope, [1, 1]);
    expect(await service.drain()).toBe(1);
    const drafts = (await collected<StoredDraft>(scope, 'drafts')).sort(
      (left, right) => left.sourceOrdinals[0]! - right.sourceOrdinals[0]!,
    );
    expect(drafts).toMatchObject([
      { sourceOrdinals: [1], date: headDate, status: 'NEEDS_REVIEW' },
      { sourceOrdinals: [2], amountMinor: tailAmount, status: 'NEEDS_REVIEW' },
    ]);
    expect(drafts[0]!.amountMinor).toBeUndefined();
    for (const draft of drafts) expect(draft.issueCodes).toContain(continuationIssue);
  });

  it('逐頁寫入仍拒絕替既有草稿新增來源列', async () => {
    const scope = await prepare();
    const job = await staging.claim(scope);
    const [first, second] = fragments({
      pages: [1, 2].map((page) => ({ page, png: Buffer.alloc(0) })),
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      signal: new AbortController().signal,
    });
    await staging.publishPage(job, first!);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    Object.assign(second!.drafts![0]!, { draftId: drafts[0]!.id, rowOrdinals: [1, 2] });
    await expect(staging.publishPage(job, second!)).rejects.toMatchObject({
      errorCode: 'VALIDATION_FAILED',
    });
    expect(await collected<StoredDraft>(scope, 'drafts')).toEqual(drafts);
    expect(await collected<SourceRow>(scope, 'source-rows')).toHaveLength(1);
  });

  it('已有入帳證據的頭列草稿維持原樣，尾列獨立待核對', async () => {
    const scope = await prepare();
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const [head] = await collected<StoredDraft>(scope, 'drafts');
    const group = reviewDigest([head!.id]);
    await staging.syncPostingProgress(scope, [group]);
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    expect(drafts).toHaveLength(2);
    expect(drafts.find((draft) => draft.id === head!.id)).toEqual(head);
    const tail = drafts.find((draft) => draft.id !== head!.id);
    expect(tail?.sourceOrdinals).toEqual([2]);
    expect(tail?.issueCodes).toContain(continuationIssue);
  });

  it('寫入合併來源關聯遭拒時，撤回新頁及頭列草稿的修改', async () => {
    const scope = await prepare();
    await approve(scope, [1]);
    expect(await service.drain()).toBe(1);
    const drafts = await collected<StoredDraft>(scope, 'drafts');
    const rows = await collected<SourceRow>(scope, 'source-rows');
    const db = new DatabaseSync(join(root, 'staging.sqlite'));
    try {
      db.exec(`CREATE TRIGGER reject_link BEFORE INSERT ON draft_sources
        WHEN NEW.ordinal = 2 AND EXISTS (SELECT 1 FROM draft_sources WHERE draftId = NEW.draftId)
        BEGIN SELECT RAISE(ABORT, 'reject continuation link'); END;`);
    } finally {
      db.close();
    }
    await approve(scope, [1]);
    await expect(service.drain()).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    expect(await collected<StoredDraft>(scope, 'drafts')).toEqual(drafts);
    expect(await collected<SourceRow>(scope, 'source-rows')).toEqual(rows);
  });
});

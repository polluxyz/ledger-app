/** 以虛構 PDF 驗收逐頁確認、文件辨識替身及草稿暫存。 */
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { AppException } from '../src/common/exceptions/app.exception';
import { documents, type FixtureDocument } from '../src/imports/fixtures/sources.fixture-spec';
import {
  ImportDocumentService,
  type OfflineDocumentRecognizer,
} from '../src/imports/import-document.service';
import { ImportStagingService } from '../src/imports/import-staging.service';
import type {
  BatchScope,
  Collection,
  DocumentScope,
  DraftInput,
  DraftValues,
  ImportPage,
  OwnerScope,
  SourceRow,
} from '../src/imports/import-staging.types';
import type { PrismaService } from '../src/prisma/prisma.service';
import { money, parseSourceCents, scoreDocumentPages, type ScoredPage } from './import-t14-score';

export const samples = {
  BANK_PDF: 'historical-bank.pdf',
  CARD_PDF: 'historical-card.pdf',
  BANK_SCAN_PDF: 'historical-bank-scan.pdf',
} as const;
type Sample = keyof typeof samples;
const sampleIds = Object.keys(samples) as Sample[];

const faultSamples = {
  'missing-page-end': 'CARD_PDF',
  'header-as-row': 'BANK_PDF',
  'duplicate-continuation': 'BANK_PDF',
  'shift-row': 'BANK_PDF',
} as const;
type Fault = keyof typeof faultSamples;

type StoredSource = SourceRow & { documentId: string };
type StoredDraft = DraftValues & { documentId: string; sourceOrdinals: number[] };
interface StoredDocument {
  documentId: string;
  pagesDone: number;
  status: string;
  failureCode: string | null;
}

async function withStaging<T>(
  run: (
    staging: ImportStagingService,
    service: ImportDocumentService,
    ledgers: readonly [OwnerScope, OwnerScope],
  ) => Promise<T>,
  recognize: OfflineDocumentRecognizer,
  deniedLedgers = new Set<string>(),
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'ledger-t14d-'));
  const uploaderId = randomUUID();
  const ledgers = [
    { ledgerId: randomUUID(), uploaderId },
    { ledgerId: randomUUID(), uploaderId },
  ] as const;
  const prisma = {
    ledgerMember: {
      findUnique: ({
        where: { ledgerId_userId },
      }: {
        where: { ledgerId_userId: OwnerScopeKey };
      }) =>
        ledgers.some(({ ledgerId }) => ledgerId === ledgerId_userId.ledgerId) &&
        ledgerId_userId.userId === uploaderId
          ? { role: deniedLedgers.has(ledgerId_userId.ledgerId) ? 'VIEWER' : 'OWNER' }
          : null,
    },
    ledger: { findUnique: () => ({ archivedAt: null }) },
  } as unknown as PrismaService;
  let initializingUsage = true;
  const clock = () => Date.now() - (initializingUsage ? 86_400_000 : 0);
  initializeGenerationMarker({ root, generation: 't14d' });
  const staging = new ImportStagingService({ root, generation: 't14d', clock }, prisma);
  const service = new ImportDocumentService(
    staging,
    prisma,
    recognize,
    64,
    clock,
    (input, expiresAt) => staging.decodePreview(input, expiresAt),
  );
  try {
    await staging.onModuleInit();
    initializingUsage = false;
    return await run(staging, service, ledgers);
  } finally {
    service.close();
    try {
      await staging.onModuleDestroy();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

interface OwnerScopeKey {
  ledgerId: string;
  userId: string;
}

export async function upload(
  staging: ImportStagingService,
  owner: OwnerScope,
  file: string,
  directory: 'files' | 'preview-files' = 'files',
): Promise<DocumentScope> {
  const bytes = await readFile(join(__dirname, '../src/imports/fixtures', directory, file));
  const { id: batchId } = (await staging.mutate(
    { action: 'create', scope: owner },
    randomUUID(),
  )) as {
    id: string;
  };
  const scope = { ...owner, batchId };
  const { version } = (await staging.batch(scope)) as { version: number };
  const incoming = await staging.receive(scope, Readable.from([bytes]));
  try {
    const sourceType = file.endsWith('.pdf') ? 'PDF' : 'IMAGE';
    const { documentId } = (await staging.upload(
      scope,
      version,
      sourceType,
      incoming,
      randomUUID(),
    )) as {
      documentId: string;
    };
    return { ...scope, documentId };
  } finally {
    await staging.discard(incoming.fileId);
  }
}

export async function collect<T>(
  staging: ImportStagingService,
  scope: BatchScope,
  collection: Collection,
): Promise<T[]> {
  const items: T[] = [];
  const limit = 100;
  for (let page = 1; ; page++) {
    const result = (await staging.collection(scope, collection, { page, limit })) as {
      items: T[];
      total: number;
    };
    items.push(...result.items);
    if (page * limit >= result.total) return items;
  }
}

/** 替身只在比對已確認的圖片後讀該頁。跨頁交易等金額所在頁才建立。 */
function fixtureRecognition(source: FixtureDocument, fault?: Fault): (page: number) => ImportPage {
  const bank = source.file !== samples.CARD_PDF;
  const pending = new Map<string, { ordinal: number; date: string }>();
  let ordinal = 0;
  return (page) => {
    const rows: SourceRow[] = [];
    const drafts: DraftInput[] = [];
    const entries = source.pages[page - 1]!;
    for (const [offset, cells] of entries.entries()) {
      const [reference, date] = cells as [string, string];
      const lastTransaction = offset === entries.length - 2;
      if (fault === 'missing-page-end' && page === 1 && lastTransaction) continue;
      const row = fault === 'shift-row' && reference === 'B01' ? offset : offset + 1;
      const header = offset === 0;
      const currency = header ? undefined : cells[bank ? 3 : 4] || undefined;
      const amount = bank ? cells[4] || (cells[5] && `-${cells[5]}`) : cells[5];
      const amountMinor = header ? undefined : parseSourceCents(amount)?.toString();
      const head = reference.endsWith('+') ? pending.get(reference.slice(0, -1)) : undefined;
      const disposition = header
        ? 'header'
        : reference === 'Opening' || reference === 'Closing'
          ? 'balance'
          : reference.startsWith('Page ')
            ? 'page-footer'
            : reference === 'Subtotal'
              ? 'subtotal'
              : date && amountMinor === undefined
                ? 'continuation'
                : reference === 'B03'
                  ? 'recognition-only'
                  : 'keep';
      ordinal++;
      rows.push({
        ordinal,
        reference,
        positions: [{ page, row }],
        disposition,
        currency,
        amountMinor,
      });
      if (disposition === 'continuation') pending.set(reference, { ordinal, date });
      if (!(head || (date && !header && amountMinor !== undefined))) continue;
      const draft: DraftInput = {
        date: head?.date ?? date,
        ...(!bank ? { purchaseDate: date, postingDate: cells[2], dateBasis: 'PURCHASE' } : {}),
        currency,
        amountMinor,
        rowOrdinals: head ? [head.ordinal, ordinal] : [ordinal],
        issueCodes: [],
      };
      drafts.push(draft);
      if (fault === 'duplicate-continuation' && head)
        drafts.push({ ...draft, rowOrdinals: [ordinal] });
    }
    if (fault === 'header-as-row' && page === 1) {
      const [header] = rows;
      const [transaction] = drafts;
      if (!header || !transaction) throw new Error('T14D_FAULT_NOT_APPLIED');
      header.currency = transaction.currency;
      header.amountMinor = transaction.amountMinor;
      drafts.unshift({ ...transaction, rowOrdinals: [header.ordinal] });
    }
    return { page, rows, drafts };
  };
}

function stagedPages(
  pageCount: number,
  sources: StoredSource[],
  drafts: StoredDraft[],
): ScoredPage[] {
  const pages = Array.from({ length: pageCount }, (_, index): ScoredPage => ({
    page: index + 1,
    rows: [],
  }));
  const sourcesByOrdinal = new Map(sources.map((row) => [row.ordinal, row]));
  // 暫存依草稿識別碼分頁。用來源序號還原順序，保留辨識回報的頁碼與列號給評分器。
  for (const draft of drafts.sort(
    (left, right) => left.sourceOrdinals[0]! - right.sourceOrdinals[0]!,
  )) {
    const positions = draft.sourceOrdinals.flatMap((ordinal) => {
      const source = sourcesByOrdinal.get(ordinal);
      if (!source) throw new Error('T14D_SOURCE_MISSING');
      return source.positions;
    });
    const [origin, continuation] = positions;
    if (
      !origin ||
      !('page' in origin && 'row' in origin) ||
      positions.length > 2 ||
      (continuation && !('page' in continuation && 'row' in continuation))
    ) {
      throw new Error('T14D_POSITION_INVALID');
    }
    const page = pages[origin.page - 1];
    if (!page) throw new Error('T14D_PAGE_MISSING');
    page.rows.push({
      row: origin.row,
      date: draft.date,
      ...(draft.amountMinor === undefined
        ? { currency: draft.currency }
        : money(BigInt(draft.amountMinor), draft.currency)),
      ...(continuation ? { continuesAt: continuation } : {}),
    });
  }
  return pages;
}

function proof(png: Buffer): string {
  return createHash('sha256').update(png).digest('hex');
}

interface Delivery {
  sample: Sample;
  page: number;
  png: Buffer;
  recognize: (page: number) => ImportPage;
}

async function wrongLedgerReads(
  staging: ImportStagingService,
  scope: BatchScope,
): Promise<number[]> {
  const totals: number[] = [];
  for (const collection of ['drafts', 'source-rows'] as const) {
    try {
      const { total } = (await staging.collection(scope, collection, { page: 1, limit: 1 })) as {
        total: number;
      };
      totals.push(total);
    } catch (error) {
      if (!(error instanceof AppException && error.errorCode === 'NOT_FOUND')) throw error;
    }
  }
  return totals;
}

async function scoreDocuments(
  fault: Fault | undefined,
  write: (line: string) => void,
): Promise<number> {
  const sources = new Map(documents().map((document) => [document.file, document]));
  const requested = new Map<string, Delivery>();
  const delivered: Delivery[] = [];
  let active = 0;
  let peak = 0;
  const recognize: OfflineDocumentRecognizer = async ({ page, png }) => {
    active++;
    peak = Math.max(peak, active);
    try {
      const expected = requested.get(proof(png));
      if (!expected || expected.page !== page || !expected.png.equals(png)) {
        throw new Error('T14D_PREVIEW_MISMATCH');
      }
      delivered.push(expected);
      await setImmediate();
      return expected.recognize(page);
    } finally {
      active--;
    }
  };

  return withStaging(async (staging, service, [primary, secondary]) => {
    const selected: readonly Sample[] = fault ? [faultSamples[fault]] : sampleIds;
    const scopes = new Map<Sample, DocumentScope>();
    for (const sample of selected) {
      const scope = await upload(
        staging,
        sample === 'BANK_SCAN_PDF' ? secondary : primary,
        samples[sample],
      );
      scopes.set(sample, scope);
    }
    await service.drain();
    const previewPages = new Map<Sample, number>();
    for (const [sample, scope] of scopes) {
      const source = sources.get(samples[sample]);
      const copy = await service.preview(scope);
      if (!copy || !source) throw new Error('T14D_PREVIEW_MISSING');
      const reply = fixtureRecognition(source, fault);
      for (const [index, png] of copy.pages.entries()) {
        const digest = proof(png);
        if (requested.has(digest)) throw new Error('T14D_PREVIEW_AMBIGUOUS');
        requested.set(digest, { sample, page: index + 1, png, recognize: reply });
      }
      if (
        !(await service.confirm(
          scope,
          copy.version,
          copy.pages.map((_, index) => index),
          true,
        ))
      ) {
        throw new Error('T14D_CONFIRMATION_FAILED');
      }
      previewPages.set(sample, copy.pages.length);
    }
    await service.drain();
    let failed = peak !== 1;
    let mixed = 0;
    let foreignReads = 0;
    let primaryDrafts = 0;
    for (const [sample, scope] of scopes) {
      const [document] = await collect<StoredDocument>(staging, scope, 'documents');
      const storedSources = await collect<StoredSource>(staging, scope, 'source-rows');
      const storedDrafts = await collect<StoredDraft>(staging, scope, 'drafts');
      const ownSources = storedSources.filter((row) => row.documentId === scope.documentId);
      const ownDrafts = storedDrafts.filter((draft) => draft.documentId === scope.documentId);
      mixed += storedSources.length + storedDrafts.length - ownSources.length - ownDrafts.length;
      const wrongLedger = scope.ledgerId === primary.ledgerId ? secondary : primary;
      const foreign = await wrongLedgerReads(staging, { ...scope, ...wrongLedger });
      mixed += foreign.reduce((sum, count) => sum + count, 0);
      foreignReads += foreign.length;
      if (sample !== 'BANK_SCAN_PDF') primaryDrafts += ownDrafts.length;
      const pages = stagedPages(document?.pagesDone ?? 0, ownSources, ownDrafts);
      const stats = scoreDocumentPages(sample === 'CARD_PDF' ? sample : 'BANK_PDF', pages);
      const sent = delivered.filter((delivery) => delivery.sample === sample);
      const confirmedPageCount = previewPages.get(sample)!;
      const previewMatch = sent.filter(({ page }, index) => page === index + 1).length;
      const continued = pages
        .flatMap(({ rows }) => rows)
        .filter(({ continuesAt }) => continuesAt).length;
      write(`${sample} PAGES ${pages.length}`);
      write(`${sample} DELIVERIES ${sent.length}`);
      write(`${sample} PREVIEW_MATCH ${previewMatch}`);
      write(`${sample} PEAK ${peak}`);
      write(`${sample} DRAFTS ${ownDrafts.length}`);
      write(`${sample} CONTINUED_DRAFTS ${continued}`);
      write(`${sample} MERCHANT UNVERIFIED ${ownDrafts.length}`);
      for (const [check, { total, correct, incorrect }] of Object.entries(stats)) {
        write(`${sample} ${check} ${total} ${correct} ${incorrect}`);
        if (incorrect) failed = true;
      }
      if (
        document?.status !== 'REVIEW_READY' ||
        previewMatch !== confirmedPageCount ||
        sent.length !== confirmedPageCount ||
        pages.length !== confirmedPageCount
      )
        failed = true;
    }
    if (!fault) write(`PRIMARY DRAFTS ${primaryDrafts}`);
    write(`ALL CROSS_LEDGER ${mixed}`);
    write(`ALL WRONG_LEDGER_READS ${foreignReads}`);
    return failed || mixed > 0 || foreignReads > 0 ? 1 : 0;
  }, recognize);
}

/** 驗證漏審、舊確認與失權各自無法交付。錯誤結果不得進入暫存。 */
export async function runDocumentGuards() {
  const deniedLedgers = new Set<string>();
  let deliveries = 0;
  let outOfBounds = false;
  const recognize: OfflineDocumentRecognizer = ({ page, png }) => {
    deliveries++;
    return {
      page: outOfBounds ? page : page + 1,
      rows: [
        {
          ordinal: 1,
          reference: 'T14D',
          disposition: 'keep',
          positions: outOfBounds
            ? [{ page, region: { x: png.readUInt32BE(16), y: 0, width: 1, height: 1 } }]
            : [{ page, row: 1 }],
        },
      ],
      drafts: [{ rowOrdinals: [1], issueCodes: [] }],
    };
  };
  return withStaging(
    async (staging, service, [owner]) => {
      async function preview(scope: DocumentScope) {
        const copy = await service.preview(scope);
        if (!copy) throw new Error('T14D_PREVIEW_MISSING');
        return copy;
      }

      async function counts(scope: DocumentScope) {
        const [document] = await collect<StoredDocument>(staging, scope, 'documents');
        const drafts = await collect<StoredDraft>(staging, scope, 'drafts');
        if (!document) throw new Error('T14D_DOCUMENT_MISSING');
        return {
          pagesDone: document.pagesDone,
          drafts: drafts.length,
          failureCode: document.failureCode,
        };
      }

      const bank = await upload(staging, owner, samples.BANK_PDF);
      await service.drain();
      const original = await preview(bank);
      const incomplete = await service.confirm(bank, original.version, [0], true);
      await service.resume(bank);
      await service.drain();
      const unreviewed = { confirmed: incomplete, deliveries };

      if (
        !(await service.confirm(bank, original.version, [0, 1], true)) ||
        !(await service.setRedactions(bank, 0, [{ left: 8, top: 12, right: 24, bottom: 28 }]))
      ) {
        throw new Error('T14D_GUARD_SETUP_FAILED');
      }
      const redacted = await preview(bank);
      if (redacted.pages[0]?.equals(original.pages[0]!)) throw new Error('T14D_REDACTION_MISSING');
      const stale = await service.confirm(bank, original.version, [0, 1], true);
      const beforeStale = deliveries;
      await service.drain();
      const staleRedaction = { confirmed: stale, deliveries: deliveries - beforeStale };

      if (!(await service.confirm(bank, redacted.version, [0, 1], true))) {
        throw new Error('T14D_GUARD_SETUP_FAILED');
      }
      deniedLedgers.add(bank.ledgerId);
      const beforeRevocation = deliveries;
      await service.drain();
      deniedLedgers.delete(bank.ledgerId);
      const { pagesDone, drafts } = await counts(bank);
      const revoked = { deliveries: deliveries - beforeRevocation, pagesDone, drafts };

      async function rejection(file: string) {
        const scope = await upload(staging, owner, file, 'preview-files');
        await service.drain();
        const copy = await preview(scope);
        if (!(await service.confirm(scope, copy.version, [0], true)))
          throw new Error('T14D_GUARD_SETUP_FAILED');
        const before = deliveries;
        await service.drain();
        return { deliveries: deliveries - before, ...(await counts(scope)) };
      }

      const wrongPage = await rejection('hidden-text.pdf');
      outOfBounds = true;
      return {
        unreviewed,
        staleRedaction,
        revoked,
        wrongPage,
        outOfBounds: await rejection('transparent.png'),
      };
    },
    recognize,
    deniedLedgers,
  );
}

export async function runDocumentCli(
  args: readonly string[],
  write: (line: string) => void,
): Promise<number> {
  const [fault] = args;
  if (args.length > 1 || (fault !== undefined && !Object.hasOwn(faultSamples, fault))) {
    write('T14D_INVALID_ARGUMENT');
    return 2;
  }
  try {
    return await scoreDocuments(fault as Fault | undefined, write);
  } catch {
    write('T14D_DOCUMENT_FAILED');
    return 2;
  }
}

if (require.main === module) {
  void runDocumentCli(process.argv.slice(2), console.log).then((code) => {
    process.exitCode = code;
  });
}

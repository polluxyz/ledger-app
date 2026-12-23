/** 以本機 HTTP、虛構資料與獨立暫存驗證離線介面。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import workerThreads from 'node:worker_threads';
import { PassThrough, Readable } from 'node:stream';
import type { Server } from 'node:http';
import {
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SwaggerModule } from '@nestjs/swagger';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { validateEnv } from '../config/env.validation';
import { LLM_PROVIDER } from '../ai/llm-provider';
import request from 'supertest';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ImportStagingTestModule } from './import-staging-test.module';
import { ImportStagingService } from './import-staging.service';
import { makePdf } from './import-test-pdf.fixture-spec';
import { xlsxAppRows, xlsxFixtureParts, zipFixture } from './import-xlsx.fixture-spec';
import {
  MAX_IMPORT_BYTES,
  type DocumentScope,
  type DraftInput,
  type DraftMatch,
  type ImportJob,
  type Operation,
  type SourcePosition,
  type SourceRow,
  type SourceType,
  type StagingCapacity,
} from './import-staging.types';
import {
  historicalCardAnswer,
  shortAnswers,
  bankContinuation,
} from './fixtures/answers.fixture-spec';

// 同一案例可能啟動多個實際的解碼程序，與其他單元測試併跑時保留等候時間。
jest.setTimeout(30_000);

const first = randomUUID();
const second = randomUUID();
const ledger = randomUUID();
const otherLedger = randomUUID();
const base = '/api/ledgers/' + ledger + '/import-batches';
const other = '/api/ledgers/' + otherLedger + '/import-batches';
const initial = Date.UTC(2026, 11, 15);
const day = 86_400_000;
const bankFile = join(__dirname, 'fixtures/files/historical-bank.pdf');
const cardFile = join(__dirname, 'fixtures/files/historical-card.pdf');

interface SourceResult {
  reference: string;
  disposition: string;
  amountMinor?: string;
}

function payload<T = unknown>(response: { body: unknown }) {
  return response.body as {
    id: string;
    documentId: string;
    errorCode: string;
    version: number;
    contentVersion: number;
    total: number;
    expiringDraftCount: number;
    items: T[];
  };
}

function headers(version?: number, document?: number, key: string = randomUUID()) {
  return {
    'Idempotency-Key': key,
    ...(version === undefined ? {} : { 'Import-Batch-Version': String(version) }),
    ...(document === undefined ? {} : { 'Import-Document-Version': String(document) }),
  };
}

// 使用既有驗權程式與可改變的成員替身，不連正式庫。
describe('離線匯入批次', () => {
  let root: string;
  let app: INestApplication | undefined;
  let now: number;
  let archived: boolean;
  let members: Map<string, string>;
  const http = () => request(app!.getHttpServer() as Server);
  const authorization = (user = first) => ({ Authorization: 'Bearer ' + user });
  const stopApp = async (): Promise<void> => {
    await app?.close();
    app = undefined;
  };

  async function start(generation = 't04-original', capacity?: StagingCapacity): Promise<void> {
    const module = await Test.createTestingModule({
      imports: [
        ImportStagingTestModule.register(
          root,
          () => now,
          {
            ledgerMember: {
              findUnique: ({
                where,
              }: {
                where: { ledgerId_userId: { userId: string; ledgerId: string } };
              }) => {
                const { userId, ledgerId } = where.ledgerId_userId;
                const role = members.get(ledgerId + userId);
                return role ? { role } : null;
              },
            },
            ledger: { findUnique: () => ({ archivedAt: archived ? new Date(now) : null }) },
          },
          generation,
          capacity,
        ),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context
            .switchToHttp()
            .getRequest<{ headers: { authorization?: string }; user?: { sub: string } }>();
          const sub = req.headers.authorization?.slice(7);
          if (sub !== first && sub !== second) throw new UnauthorizedException();
          req.user = { sub };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
  }

  beforeEach(async () => {
    now = initial;
    archived = false;
    members = new Map([
      [ledger + first, 'OWNER'],
      [ledger + second, 'EDITOR'],
      [otherLedger + second, 'OWNER'],
    ]);
    root = await mkdtemp(join(tmpdir(), 'ledger-t03-'));
    initializeGenerationMarker({ root, generation: 't04-original' });
    await start();
  });

  afterEach(async () => {
    await stopApp();
    await rm(root, { recursive: true, force: true });
  });

  async function create(path = base, user = first) {
    const response = await http()
      .post(path)
      .set(authorization(user))
      .set(headers())
      .send({})
      .expect(201);
    return response.body as { id: string; version: number };
  }

  function upload(
    id: string,
    version: number,
    file = bankFile,
    user = first,
    documentId?: string,
    header = headers(version),
    ledgerPath = base,
  ) {
    const query = http()
      .post(ledgerPath + '/' + id + '/documents')
      .set(authorization(user))
      .set(header)
      .field('sourceType', 'PDF');
    if (documentId) query.field('documentId', documentId);
    return query.attach('file', file);
  }

  function uploadSynthetic(
    id: string,
    content: Buffer | string,
    type: SourceType,
    version = 1,
    replacement?: { id: string; version: number; key?: string },
  ) {
    const form = http()
      .post(base + '/' + id + '/documents')
      .set(authorization())
      .set(headers(version, replacement?.version, replacement?.key))
      .field('sourceType', type);
    if (replacement) form.field('documentId', replacement.id);
    return Buffer.isBuffer(content)
      ? form.attach('file', content, 'synthetic.pdf')
      : form.attach('file', content);
  }

  it('重啟先清除孤立檔及到期原檔，並釋放全區處理名額', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const { id: secondBatch } = await create(base, second);
    const next = await upload(secondBatch, 1, bankFile, second).expect(201);
    const scope = {
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    };
    const otherScope = {
      ledgerId: ledger,
      uploaderId: second,
      batchId: secondBatch,
      documentId: payload(next).documentId,
    };
    const service = app!.get(ImportStagingService);
    const jobs = await Promise.allSettled([service.claim(scope), service.claim(otherScope)]);
    expect(jobs.filter((job) => job.status === 'fulfilled')).toHaveLength(1);
    await app!.close();
    app = undefined;
    await writeFile(join(root, 'work', randomUUID()), 'SYNTHETIC_ORPHAN_T04');
    now += day;
    await start();
    expect(await readdir(join(root, 'files'))).toEqual([]);
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it.each([10, 31])('模擬第 %i 天還原，拒用且不改寫舊世代', async (restoreDay) => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const service = app!.get(ImportStagingService);
    const job = await service.claim({
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    });
    const marker = Buffer.from('SYNTHETIC_RESTORE_T04');
    await service.publishPage(job, {
      page: 1,
      rows: [
        {
          ordinal: 1,
          reference: marker.toString(),
          disposition: 'keep',
          positions: [{ page: 1, row: 1 }],
        },
      ],
    });
    const formalFixture = Buffer.from(
      JSON.stringify({ amountMinor: '50', source: 'confirmed', undo: false }),
    );
    const restoredFixture = JSON.parse(formalFixture.toString()) as object;
    await app!.close();
    app = undefined;
    const before = await readFile(join(root, 'staging.sqlite'));
    expect(before.includes(marker)).toBe(true);
    now += restoreDay * day;
    await expect(start('t04-restored')).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    expect(await readFile(join(root, 'staging.sqlite'))).toEqual(before);
    await app!.close();
    app = undefined;
    const oldRoot = root;
    const freshRoot = await mkdtemp(join(tmpdir(), 'ledger-t04-restore-'));
    try {
      root = freshRoot;
      initializeGenerationMarker({ root, generation: 't04-restored' });
      await start('t04-restored');
      await http()
        .get(base + '/' + id)
        .set(authorization())
        .expect(404);
      await expect(
        app!.get(ImportStagingService).publishPage(job, { page: 2, rows: [] }),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      expect(await readdir(join(root, 'work'))).toEqual([]);
      expect(await readdir(join(root, 'files'))).toEqual([]);
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isFile())
          expect((await readFile(join(root, entry.name))).includes(marker)).toBe(false);
      }
      expect(formalFixture.includes(marker)).toBe(false);
      expect(restoredFixture).toEqual({ amountMinor: '50', source: 'confirmed', undo: false });
    } finally {
      await stopApp();
      root = oldRoot;
      await rm(freshRoot, { recursive: true, force: true });
    }
  });

  it('只執行全區最早的文件，失權時丟棄晚到結果', async () => {
    const { id } = await create();
    const firstFile = await upload(id, 1).expect(201);
    now += 1;
    const { id: secondBatch } = await create(other, second);
    const secondFile = await upload(
      secondBatch,
      1,
      bankFile,
      second,
      undefined,
      headers(1),
      other,
    ).expect(201);
    const service = app!.get(ImportStagingService);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const firstRun = service.processNext(async function* ({ job, signal }) {
      expect(job.documentId).toBe(payload(firstFile).documentId);
      markStarted();
      await resumed;
      expect(signal.aborted).toBe(true);
      yield {
        page: 1,
        rows: [
          {
            ordinal: 1,
            reference: 'SYNTHETIC_LATE_T04',
            disposition: 'keep',
            positions: [{ page: 1, row: 1 }],
          },
        ],
      };
    });
    const processor = function* () {
      yield { page: 1, rows: [] };
      yield { page: 2, rows: [] };
    };
    await started;
    try {
      expect(await service.processNext(processor)).toBe(false);
      members.delete(ledger + first);
      await service.sweep();
    } finally {
      resume();
    }
    expect(await firstRun).toBe(true);
    expect(
      await service.processNext(function* ({ job }) {
        expect(job.documentId).toBe(payload(secondFile).documentId);
        yield* processor();
      }),
    ).toBe(true);
    expect(await service.processNext(processor)).toBe(false);
    members.set(ledger + first, 'EDITOR');
    const rows = await http()
      .get(base + '/' + id + '/source-rows')
      .set(authorization())
      .expect(200);
    expect(payload(rows).total).toBe(0);
    expect(await readdir(join(root, 'files'))).toHaveLength(1);
  });

  it('混合文件重啟保留成功、失敗及已接續頁次，重送不增加文件', async () => {
    const { id } = await create();
    const keys = [headers(1), headers(2), headers(3)];
    const docs = [];
    for (const [index, key] of keys.entries()) {
      now += 1;
      docs.push(await upload(id, index + 1, bankFile, first, undefined, key).expect(201));
    }
    const [complete, damaged, interrupted] = docs.map((doc) => ({
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(doc).documentId,
    }));
    const service = app!.get(ImportStagingService);
    const completedJob = await service.claim(complete!);
    await service.publishPage(completedJob, { page: 1, rows: [] });
    await service.publishPage(completedJob, { page: 2, rows: [] });
    await service.fail(await service.claim(damaged!), 'IMPORT_DECODE_FAILED');
    const oldJob = await service.claim(interrupted!);
    await service.publishPage(oldJob, { page: 1, rows: [] });
    await stopApp();
    await start();
    for (const [index, key] of keys.entries()) {
      await upload(id, index + 1, bankFile, first, undefined, key).expect(201, docs[index]!.body);
    }
    const path = base + '/' + id + '/documents';
    const list = await http().get(path).set(authorization()).expect(200);
    expect(payload(list).items).toMatchObject([
      { status: 'REVIEW_READY', pagesDone: 2 },
      { status: 'FAILED', failureCode: 'IMPORT_DECODE_FAILED' },
      { status: 'QUEUED', pagesDone: 1 },
    ]);
    const restarted = app!.get(ImportStagingService);
    await expect(restarted.publishPage(oldJob, { page: 2, rows: [] })).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    expect(
      await restarted.processNext(function* ({ job }) {
        expect(job.documentId).toBe(interrupted!.documentId);
        yield { page: 2, rows: [] };
      }),
    ).toBe(true);
    expect(await readdir(join(root, 'files'))).toHaveLength(1);
  });

  it('單件辨識失敗後繼續排空，等人工重試才重新領件', async () => {
    const { id } = await create();
    const source = Buffer.from('name,amount\nsynthetic,50\n');
    const damaged = payload(await uploadSynthetic(id, source, 'CSV').expect(201)).documentId;
    now += 1;
    const valid = payload(await uploadSynthetic(id, source, 'CSV', 2).expect(201)).documentId;
    const path = base + '/' + id + '/documents';
    const service = app!.get(ImportStagingService);
    const visited: string[] = [];
    const drain = service.drain(function* ({ job }) {
      visited.push(job.documentId);
      if (job.documentId === damaged) throw new Error('SYNTHETIC_PROCESSING_ERROR');
      yield { page: 1, rows: [] };
    });
    const outcome = await drain.catch((error: unknown) => error);
    const after = payload(await http().get(path).set(authorization()).expect(200));
    expect(after.items).toMatchObject([
      { status: 'FAILED', failureCode: 'IMPORT_PROCESSING_FAILED' },
      { status: 'REVIEW_READY', pagesDone: 1 },
    ]);
    expect(outcome).toBe(2);
    expect(visited).toEqual([damaged, valid]);
    expect(
      await service.drain(() => {
        throw new Error('無可重試的工作');
      }),
    ).toBe(0);
    const retry = () =>
      http()
        .post(path + '/' + damaged + '/retries')
        .set(authorization())
        .set(headers(after.version, 1))
        .send({})
        .expect(202);
    await retry();
    await expect(
      service.processNext(() => {
        throw new Error('SYNTHETIC_PROCESSING_ERROR');
      }),
    ).rejects.toMatchObject({
      errorCode: 'IMPORT_PROCESSING_FAILED',
      message: 'Offline import processing failed.',
    });
    const failedAgain = payload(await http().get(path).set(authorization()).expect(200));
    await http()
      .post(path + '/' + damaged + '/retries')
      .set(authorization())
      .set(headers(failedAgain.version, 1))
      .send({})
      .expect(202);
    expect(
      await service.drain(function* ({ job }) {
        expect(job.documentId).toBe(damaged);
        yield { page: 1, rows: [] };
      }),
    ).toBe(1);
  });

  it('只剩入帳鎖定批次時，解鎖後繼續領取排隊文件', async () => {
    const { id } = await create();
    const source = Buffer.from('name,amount\nsynthetic,50\n');
    await uploadSynthetic(id, source, 'CSV').expect(201);
    const service = app!.get(ImportStagingService);
    let signalLocked!: () => void;
    let unlock!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const canFinish = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const posting = service.withPostingLock(
      { ledgerId: ledger, uploaderId: first, batchId: id },
      () => {
        signalLocked();
        return canFinish;
      },
    );
    await Promise.race([locked, posting]);

    // next 與解鎖送到同一個執行緒。next 會先看到仍在入帳的批次。
    const draining = service.drain(() => [{ page: 1, rows: [] }]);
    unlock();
    await posting;
    await expect(draining).resolves.toBe(1);
  });

  it.each(['storage', 'permission'])('排空遇到 %s 故障時回報錯誤並停止領件', async (fault) => {
    const { id } = await create();
    const source = Buffer.from('name,amount\nsynthetic,50\n');
    await uploadSynthetic(id, source, 'CSV').expect(201);
    now += 1;
    await uploadSynthetic(id, source, 'CSV', 2).expect(201);
    const service = app!.get(ImportStagingService);
    const unavailable = new Error('SYNTHETIC_AUTH_LOOKUP_FAILED');
    const visited: string[] = [];
    const blocker = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(
      join(root, 'staging.sqlite'),
    );
    const read = jest.spyOn(service, 'readOriginal');
    if (fault === 'permission') read.mockRejectedValueOnce(unavailable);
    const draining = service.drain(({ job }) => {
      visited.push(job.documentId);
      blocker.exec('BEGIN IMMEDIATE');
      throw new Error('SYNTHETIC_PROCESSING_ERROR');
    });
    try {
      if (fault === 'storage')
        await expect(draining).rejects.toMatchObject({ errorCode: 'IMPORT_STORAGE_UNAVAILABLE' });
      else await expect(draining).rejects.toBe(unavailable);
    } finally {
      blocker.close();
      read.mockRestore();
    }
    expect(visited).toHaveLength(fault === 'storage' ? 1 : 0);
    const docs = await http()
      .get(base + '/' + id + '/documents')
      .set(authorization())
      .expect(200);
    expect(payload(docs).items).toMatchObject([
      { status: fault === 'storage' ? 'PROCESSING' : 'PAUSED', failureCode: null },
      { status: 'QUEUED', failureCode: null },
    ]);
    await expect(service.drain(() => [{ page: 1, rows: [] }])).resolves.toBe(1);
    const recovered = await http()
      .get(base + '/' + id + '/documents')
      .set(authorization())
      .expect(200);
    expect(payload(recovered).items).toMatchObject([
      { status: 'PAUSED', pagesDone: 0 },
      { status: 'REVIEW_READY', pagesDone: 1 },
    ]);
  });

  it.each(['cancel', 'expiry', 'maintenance-expiry'])(
    '提案 %s 時只標記實際失去選擇的存續草稿',
    async (action) => {
      const { id } = await create();
      const rootScope = { ledgerId: ledger, uploaderId: first, batchId: id };
      const service = app!.get(ImportStagingService);
      const marker = 'SYNTHETIC_REMOVED_PROPOSAL_T04';
      const csv = Buffer.from('name,amount\nsynthetic,50\n');
      const a = payload(await uploadSynthetic(id, csv, 'CSV').expect(201)).documentId;
      await service.publishPage(await service.claim({ ...rootScope, documentId: a }), {
        page: 1,
        rows: [],
        proposals: [{ kind: 'ACCOUNT', name: marker }],
      });
      const path = base + '/' + id;
      const proposals = payload<{ id: string }>(
        await http()
          .get(path + '/proposals')
          .set(authorization())
          .expect(200),
      );
      const candidate = { target: { proposalId: proposals.items[0]!.id }, reason: '共用提案' };
      now += day;
      const b = payload(await upload(id, proposals.version).expect(201)).documentId;
      const job = await service.claim({ ...rootScope, documentId: b });
      const account = randomUUID();
      const local = {
        target: { kind: 'ACCOUNT' as const, id: account, ownerId: first },
        reason: '本人帳戶',
      };
      const selection = { candidateIndex: 0, reason: '人工選擇' };
      const draft = {
        rowOrdinals: [1],
        currency: 'TWD',
        date: '2026-12-15',
        amountMinor: '50',
        issueCodes: [],
      };
      await service.publishPage(job, {
        page: 1,
        rows: [
          {
            ordinal: 1,
            reference: 'B01',
            disposition: 'keep',
            positions: [{ page: 1, row: 1 }],
            currency: 'TWD',
            amountMinor: '50',
          },
        ],
        drafts: [
          {
            ...draft,
            candidateGroups: [
              { role: 'ACCOUNT', candidates: [candidate, local], selection },
              { role: 'TRANSFER_ACCOUNT', candidates: [local], selection },
            ],
          },
          {
            ...draft,
            amountMinor: '51',
            candidateGroups: [{ role: 'ACCOUNT', candidates: [local, candidate], selection }],
          },
        ],
      });
      const draftPath = path + '/drafts';
      const before = payload<{ id: string; amountMinor: string }>(
        await http().get(draftPath).set(authorization()).expect(200),
      );
      const affected = before.items.find((item) => item.amountMinor === '50')!.id;
      const unaffected = before.items.find((item) => item.amountMinor === '51')!.id;
      await service.correctDraft(job, affected, { amountMinor: '55' });
      await service.publishPage(job, { page: 2, rows: [] });
      const otherBatch = await create();
      const c = payload(await uploadSynthetic(otherBatch.id, csv, 'CSV').expect(201)).documentId;
      const unrelated = await service.claim({
        ...rootScope,
        batchId: otherBatch.id,
        documentId: c,
      });
      const rows = [
        {
          ordinal: 1,
          reference: 'C01',
          disposition: 'keep',
          positions: [{ sheet: 'synthetic', row: 1 }],
          currency: 'TWD',
          amountMinor: '50',
        },
      ];
      await expect(
        service.publishPage(unrelated, {
          page: 1,
          rows,
          drafts: [
            {
              ...draft,
              candidateGroups: [{ role: 'ACCOUNT', candidates: [candidate], selection }],
            },
          ],
        }),
      ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
      await service.publishPage(unrelated, {
        page: 1,
        rows,
        drafts: [
          { ...draft, candidateGroups: [{ role: 'ACCOUNT', candidates: [local], selection }] },
        ],
      });
      const unrelatedPath = base + '/' + otherBatch.id + '/drafts';
      const baseline: unknown = (await http().get(unrelatedPath).set(authorization()).expect(200))
        .body;
      const snapshot = payload(await http().get(path).set(authorization()).expect(200));
      const cancellation = headers(snapshot.version, 1);
      const remove = () =>
        http()
          .delete(path + '/documents/' + a)
          .set(authorization())
          .set(cancellation)
          .expect(204);
      if (action === 'cancel') {
        await remove();
        const afterCancel = payload<{ id: string; status: string }>(
          await http().get(draftPath).set(authorization()).expect(200),
        );
        expect(afterCancel.items.find((item) => item.id === affected)?.status).toBe('NEEDS_REVIEW');
      } else if (action === 'maintenance-expiry') {
        await stopApp();
        now = initial + 30 * day;
        const generation = 't04-original';
        const maintenance = new ImportStagingService(
          {
            root,
            generation,
            clock: () => now,
            policy: {
              disk: { root, generation },
              enabled: false,
              invalid: false,
              allowedUserIds: [first],
              mount: () => ({ device: 'test-disk', inode: '1' }),
            },
          },
          {} as PrismaService,
        );
        try {
          await maintenance.onModuleInit();
          expect(await maintenance.allows(first)).toBe(false);
        } finally {
          await maintenance.onModuleDestroy();
        }
      } else {
        now = initial + 30 * day;
        await service.sweep();
      }
      await stopApp();
      await start();
      if (action === 'cancel') await remove();
      const after = await http().get(draftPath).set(authorization()).expect(200);
      if (action === 'cancel') expect(payload(after).version).toBe(snapshot.version + 1);
      expect(payload(after).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: affected,
            amountMinor: '55',
            correction: { amountMinor: '55' },
            status: 'NEEDS_REVIEW',
            issueCodes: ['MATCH_SELECTION_CHANGED'],
            matches: [
              expect.objectContaining({ role: 'ACCOUNT', targetId: account, selected: false }),
              expect.objectContaining({
                role: 'TRANSFER_ACCOUNT',
                targetId: account,
                selected: true,
              }),
            ],
          }),
          expect.objectContaining({
            id: unaffected,
            status: 'READY',
            issueCodes: [],
            matches: [
              expect.objectContaining({ role: 'ACCOUNT', targetId: account, selected: true }),
            ],
          }),
        ]),
      );
      await http().get(unrelatedPath).set(authorization()).expect(200, baseline);
      expect(
        payload(
          await http()
            .get(path + '/proposals')
            .set(authorization())
            .expect(200),
        ).total,
      ).toBe(0);
      for (const name of (await readdir(root)).filter((entry) =>
        entry.startsWith('staging.sqlite'),
      )) {
        expect((await readFile(join(root, name))).includes(Buffer.from(marker))).toBe(false);
      }
    },
  );

  it('24 小時邊界清除排隊、失敗、暫停和重試原檔', async () => {
    const service = app!.get(ImportStagingService);
    const batchIds = [];
    for (const state of ['queued', 'failed', 'paused', 'retry']) {
      const { id } = await create();
      batchIds.push(id);
      const path = join(root, 'sample-' + state + '.csv');
      await writeFile(path, 'name,amount\nSYNTHETIC_EXPIRY_T04,50\n');
      const added = await uploadSynthetic(id, path, 'CSV').expect(201);
      await rm(path);
      const scope = {
        ledgerId: ledger,
        uploaderId: first,
        batchId: id,
        documentId: payload(added).documentId,
      };
      if (state !== 'queued') {
        const job = await service.claim(scope);
        if (state === 'failed') await service.fail(job, 'IMPORT_DECODE_FAILED');
        else await service.pause(job);
      }
      if (state === 'retry')
        await service.mutate(
          { action: 'retry', scope, version: 4, documentVersion: 1 },
          randomUUID(),
        );
    }
    now += day - 1;
    await service.sweep();
    expect(await readdir(join(root, 'files'))).toHaveLength(4);
    now += 1;
    await service.sweep();
    for (const id of batchIds) {
      const list = await http()
        .get(base + '/' + id + '/documents')
        .set(authorization())
        .expect(200);
      expect(payload(list).items).toMatchObject([
        { status: 'PAUSED', failureCode: 'IMPORT_DOCUMENT_REQUIRED' },
      ]);
    }
    expect(await readdir(join(root, 'files'))).toEqual([]);
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('清除排程在期限終止仍開啟的上傳串流', async () => {
    const { id } = await create();
    const service = app!.get(ImportStagingService);
    const stream = new PassThrough();
    const flowing = once(stream, 'resume');
    const reading = service.receive({ ledgerId: ledger, uploaderId: first, batchId: id }, stream);
    const expired = expect(reading).rejects.toMatchObject({
      errorCode: 'IMPORT_DOCUMENT_REQUIRED',
    });
    stream.write('SYNTHETIC_OPEN_UPLOAD_T04');
    await flowing;
    now += day - 1;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'performance'] });
    const sweep = jest.spyOn(service, 'sweep');
    try {
      await service.sweep();
      now += 1;
      await jest.advanceTimersByTimeAsync(1);
      const scheduled = sweep.mock.results[1];
      expect(scheduled?.type).toBe('return');
      await scheduled?.value;
      await expired;
      expect(stream.destroyed).toBe(true);
      expect(await readdir(join(root, 'work'))).toEqual([]);
    } finally {
      stream.destroy();
      sweep.mockRestore();
      jest.useRealTimers();
      await reading.catch(() => undefined);
    }
  });

  it('日誌暫時被鎖時清理可重試，釋放讀取後同一服務清空日誌', async () => {
    const { id } = await create();
    await upload(id, 1).expect(201);
    const blocker = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(
      join(root, 'staging.sqlite'),
    );
    blocker.exec('BEGIN');
    blocker.prepare('SELECT * FROM files').all();
    try {
      now += day;
      await expect(app!.get(ImportStagingService).sweep()).rejects.toMatchObject({
        errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
      });
      await http()
        .get(base + '/' + id)
        .set(authorization())
        .expect(503);
    } finally {
      blocker.close();
    }
    await app!.get(ImportStagingService).sweep();
    expect(await readdir(join(root, 'files'))).toEqual([]);
    expect((await stat(join(root, 'staging.sqlite-wal'))).size).toBe(0);
    await http()
      .get(base + '/' + id)
      .set(authorization())
      .expect(200);
  });

  it.each([-1, 0, 1])('在解碼預留上限差 %i 位元組時拒收或發布', async (delta) => {
    await app!.close();
    app = undefined;
    const limit = MAX_IMPORT_BYTES + 64 * 1024 * 1024;
    await start('t04-original', {
      batch: limit + delta,
      uploader: 512 * 1024 * 1024,
      total: 1024 * 1024 * 1024,
    });
    const { id } = await create();
    await upload(id, 1).expect(delta < 0 ? 413 : 201);
    expect(await readdir(join(root, 'files'))).toHaveLength(delta < 0 ? 0 : 1);
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it.each([-1, 0, 1])('單件原檔及工作副本預留在上限差 %i 位元組', async (delta) => {
    await stopApp();
    const document = 80 * 1024 * 1024 + delta;
    await start('t04-original', {
      batch: 256 * 1024 * 1024,
      uploader: 512 * 1024 * 1024,
      total: 1024 * 1024 * 1024,
      document,
    });
    const { id } = await create();
    await upload(id, 1).expect(delta < 0 ? 413 : 201);
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('重啟核對檔案摘要，保留已提交頁次並要求補件', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const scope = {
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    };
    const service = app!.get(ImportStagingService);
    const job = await service.claim(scope);
    await service.publishPage(job, { page: 1, rows: [] });
    await app!.close();
    app = undefined;
    const [fileId] = await readdir(join(root, 'files'));
    const path = join(root, 'files', fileId!);
    const original = await readFile(path);
    original[0] = original[0]! ^ 1;
    await writeFile(path, original);
    await start();
    expect(await readdir(join(root, 'files'))).toEqual([]);
    const after = await http()
      .get(base + '/' + id + '/documents')
      .set(authorization())
      .expect(200);
    expect(payload(after).items).toMatchObject([
      { status: 'PAUSED', pagesDone: 1, failureCode: 'IMPORT_DOCUMENT_REQUIRED' },
    ]);
    await upload(
      id,
      payload(after).version,
      bankFile,
      first,
      scope.documentId,
      headers(payload(after).version, 1),
    ).expect(201);
    const next = await app!.get(ImportStagingService).claim(scope);
    expect(next.pagesDone).toBe(1);
  });

  it('工作中缺檔會釋放名額，排隊可續辦及補件', async () => {
    const { id } = await create();
    const content = Buffer.from('name,amount\nsynthetic,50\n');
    const firstDoc = await uploadSynthetic(id, content, 'CSV').expect(201);
    const [firstFile] = await readdir(join(root, 'files'));
    now += 1;
    const secondDoc = await uploadSynthetic(id, content, 'CSV', 2).expect(201);
    const service = app!.get(ImportStagingService);
    const processed: string[] = [];
    let oldJob: ImportJob | undefined;
    const processor = async function* ({ job }: { job: ImportJob }) {
      processed.push(job.documentId);
      if (job.documentId === payload(firstDoc).documentId) {
        oldJob = job;
        await rm(join(root, 'files', firstFile!));
      }
      yield { page: 1, rows: [] };
    };
    expect(await service.drain(processor)).toBe(2);
    expect(processed).toEqual([payload(firstDoc).documentId, payload(secondDoc).documentId]);
    const path = base + '/' + id + '/documents';
    const docs = await http().get(path).set(authorization()).expect(200);
    expect(payload(docs).items).toMatchObject([
      { status: 'PAUSED', failureCode: 'IMPORT_DOCUMENT_REQUIRED' },
      { status: 'REVIEW_READY' },
    ]);
    await uploadSynthetic(id, content, 'CSV', payload(docs).version, {
      id: payload(firstDoc).documentId,
      version: 1,
    }).expect(201);
    await expect(service.publishPage(oldJob!, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    expect(
      await service.processNext(function* ({ job }) {
        expect(job).toMatchObject({ documentId: payload(firstDoc).documentId, contentVersion: 2 });
        yield { page: 1, rows: [] };
      }),
    ).toBe(true);
  });

  it('排空略過缺檔首件，且每份都複查當下權限', async () => {
    const firstBatch = await create();
    const content = Buffer.from('name,amount\nsynthetic,50\n');
    await uploadSynthetic(firstBatch.id, content, 'CSV').expect(201);
    const [firstFile] = await readdir(join(root, 'files'));
    now += 1;
    const valid = await uploadSynthetic(firstBatch.id, content, 'CSV', 2).expect(201);
    now += 1;
    const secondBatch = await create(other, second);
    await upload(secondBatch.id, 1, bankFile, second, undefined, headers(1), other).expect(201);
    await rm(join(root, 'files', firstFile!));
    const visited: string[] = [];
    const service = app!.get(ImportStagingService);
    expect(
      await service.drain(function* ({ job }) {
        visited.push(job.documentId);
        members.delete(otherLedger + second);
        yield { page: 1, rows: [] };
      }),
    ).toBe(3);
    expect(visited).toEqual([payload(valid).documentId]);
    expect(await readdir(join(root, 'files'))).toHaveLength(1);
    members.set(otherLedger + second, 'OWNER');
    const result = await http()
      .get(other + '/' + secondBatch.id + '/documents')
      .set(authorization(second))
      .expect(200);
    expect(payload(result).items).toMatchObject([{ status: 'PAUSED' }]);
  });

  async function attemptCapacityCreates() {
    const storageBytes = async (): Promise<number> => {
      let bytes = 0;
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isFile()) bytes += (await stat(join(root, entry.name))).size;
      }
      return bytes;
    };
    let peak = await storageBytes();
    let accepted = 0;
    for (let index = 0; index < 101; index += 1) {
      const result = await http().post(base).set(authorization()).set(headers()).send({});
      if (result.status === 201) accepted += 1;
      else expect(result.status).toBe(413);
      peak = Math.max(peak, await storageBytes());
    }
    return { accepted, peak };
  }

  it('101 次建立空批次期間，資料庫與日誌合計從未超過 1 MiB', async () => {
    await stopApp();
    const mebibyte = 1_048_576;
    // 提交前的保守預估會隨亂數編號造成的分頁與日誌大小浮動，最後幾批可達 1 MiB 的 99.7%。
    // 上限另留 256 KiB，實際用量仍以 1 MiB 驗證。
    const total = mebibyte + 262_144;
    await start('t04-original', { batch: 262_144, uploader: 524_288, total });
    const original = await create();
    const ordinary = await attemptCapacityCreates();
    expect(ordinary.accepted).toBe(101);
    expect(ordinary.peak).toBeLessThanOrEqual(mebibyte);
    const reader = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(
      join(root, 'staging.sqlite'),
    );
    let held;
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT * FROM batches').get();
      held = await attemptCapacityCreates();
      expect(held.accepted).toBeGreaterThan(0);
      expect(held.accepted).toBeLessThan(101);
      expect(held.peak).toBeLessThanOrEqual(mebibyte);
    } finally {
      reader.close();
    }
    await http()
      .delete(base + '/' + original.id)
      .set(authorization())
      .set(headers(1))
      .expect(204);
    await create();
    console.info('T04 SQLite 容量', { ordinary, held });
  });

  it('設定 1 MiB 時保守拒絕寫入，讀取交易結束後恢復建立空批次', async () => {
    await stopApp();
    const total = 1_048_576;
    await start('t04-original', { batch: 262_144, uploader: 524_288, total });
    await create();
    const ordinary = await attemptCapacityCreates();
    expect(ordinary.peak).toBeLessThanOrEqual(total);
    const reader = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(
      join(root, 'staging.sqlite'),
    );
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT * FROM batches').get();
      const held = await attemptCapacityCreates();
      expect(held.accepted).toBeLessThan(101);
      expect(held.peak).toBeLessThanOrEqual(total);
    } finally {
      reader.close();
    }
    await create();
    const resumed = await attemptCapacityCreates();
    expect(resumed.peak).toBeLessThanOrEqual(total);
  });

  it.each([-1, 0, 1])('並行上傳可用額度與每人上限差 %i 位元組', async (delta) => {
    await stopApp();
    await start('t04-original', {
      batch: MAX_IMPORT_BYTES,
      uploader: 2 * MAX_IMPORT_BYTES + delta,
      total: 1024 * 1024 * 1024,
    });
    const firstBatch = await create();
    const secondBatch = await create();
    const otherBatch = await create(base, second);
    const service = app!.get(ImportStagingService);
    const reserve = (batchId: string, uploaderId = first) =>
      service.receive(
        { ledgerId: ledger, uploaderId, batchId },
        Readable.from([Buffer.from('synthetic')]),
      );
    const accepted = await reserve(firstBatch.id);
    const results = await Promise.allSettled([
      reserve(firstBatch.id),
      reserve(secondBatch.id),
      reserve(otherBatch.id, second),
    ]);
    expect(results[0]).toMatchObject({
      status: 'rejected',
      reason: { errorCode: 'IMPORT_CAPACITY' },
    });
    expect(results[1]?.status).toBe(delta < 0 ? 'rejected' : 'fulfilled');
    expect(results[2]?.status).toBe('fulfilled');
    await service.discard(accepted.fileId);
    for (const result of results)
      if (result.status === 'fulfilled') await service.discard(result.value.fileId);
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('量測 2,000 筆虛構資料與單件原檔上限', async () => {
    const { id } = await create();
    const marker = 'SYNTHETIC_CAPACITY_T04';
    const input = Buffer.alloc(MAX_IMPORT_BYTES, 0x20);
    Buffer.from('name,amount\n' + marker + ',50\n').copy(input);
    const added = await uploadSynthetic(id, input, 'CSV').expect(201);
    const scope = {
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    };
    const service = app!.get(ImportStagingService);
    const job = await service.claim(scope);
    const rows = Array.from({ length: 2001 }, (_, index) => ({
      ordinal: index + 1,
      reference: marker + index,
      disposition: 'keep',
      positions: [{ sheet: 'synthetic', row: index + 1 }],
    }));
    await expect(service.publishPage(job, { page: 1, rows })).rejects.toMatchObject({
      errorCode: 'IMPORT_CAPACITY',
    });
    const directorySize = async (path: string): Promise<number> => {
      let total = 0;
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const name = join(path, entry.name);
        total += entry.isDirectory() ? await directorySize(name) : (await stat(name)).size;
      }
      return total;
    };
    const before = await directorySize(root);
    await service.publishPage(job, { page: 1, rows: rows.slice(0, 2000) });
    const after = await directorySize(root);
    expect(before).toBeGreaterThanOrEqual(MAX_IMPORT_BYTES);
    expect(after).toBeLessThan(before);
    const list = await http()
      .get(base + '/' + id + '/source-rows?page=20&limit=100')
      .set(authorization())
      .expect(200);
    expect(payload(list).total).toBe(2000);
    expect(payload(list).items.at(-1)).toMatchObject({ reference: marker + '1999' });
    const batchPath = base + '/' + id;
    const snapshot = await http().get(batchPath).set(authorization()).expect(200);
    await http()
      .delete(batchPath)
      .set(authorization())
      .set(headers(payload(snapshot).version))
      .expect(204);
    for (const name of (await readdir(root)).filter((entry) =>
      entry.startsWith('staging.sqlite'),
    )) {
      expect((await readFile(join(root, name))).includes(Buffer.from(marker))).toBe(false);
    }
    console.info('T04 容量樣本', {
      rows: 2000,
      bytesBeforePublish: before,
      bytesAfterPublish: after,
      testProcessPeakRssKiB: process.resourceUsage().maxRSS,
    });
  });

  it('驗證驗權、複合範圍、同鍵重送與併行版本', async () => {
    await http().get(base).expect(401);
    await http()
      .post(base)
      .set(authorization())
      .set(headers())
      .send({ uploaderId: second })
      .expect(400);
    const key = randomUUID();
    const send = (path: string, replayKey: string) =>
      http()
        .post(path)
        .set(authorization(second))
        .set(headers(undefined, undefined, replayKey))
        .send({});
    const result = await send(base, key).expect(201);
    await send(base, key.toUpperCase()).expect(201, result.body);
    await send(other, key)
      .expect(409)
      .expect((response) => expect(payload(response).errorCode).toBe('IDEMPOTENCY_KEY_REUSED'));
    const id = payload(result).id;
    const path = base + '/' + id;
    const firstBatch = await create();
    const secondLedgerBatch = await create(other, second);
    const firstDocument = payload(await upload(firstBatch.id, 1).expect(201)).documentId;
    const secondLedgerDocument = payload(
      await upload(secondLedgerBatch.id, 1, bankFile, second, undefined, headers(1), other).expect(
        201,
      ),
    ).documentId;
    for (const collection of ['documents', 'source-rows', 'drafts', 'proposals']) {
      await http()
        .get(base + '/' + firstBatch.id + '/' + collection)
        .set(authorization(second))
        .expect(404);
      await http()
        .get(other + '/' + secondLedgerBatch.id + '/' + collection)
        .set(authorization())
        .expect(404);
    }
    await http()
      .delete(other + '/' + secondLedgerBatch.id + '/documents/' + firstDocument)
      .set(authorization(second))
      .set(headers(2, 1))
      .expect(404);
    await http()
      .post(base + '/' + firstBatch.id + '/documents/' + secondLedgerDocument + '/retries')
      .set(authorization())
      .set(headers(2, 1))
      .send({})
      .expect(404);
    await http()
      .get(other + '/' + id)
      .set(authorization(second))
      .expect(404);
    await http().get(other).set(authorization()).expect(404);
    await http().get(path).set(authorization()).expect(404);
    members.set(ledger + first, 'EDITOR');
    members.set(ledger + second, 'OWNER');
    await http().delete(path).set(authorization()).set(headers(1)).expect(404);
    await http()
      .get(base + '/' + firstBatch.id + '/documents')
      .set(authorization(second))
      .expect(404);
    const another = await create(base, second);
    const results = await Promise.all([
      upload(id, 1, bankFile, second),
      upload(id, 1, bankFile, second),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([201, 409]);
    const uploaded = results.find(({ status }) => status === 201)!.body as {
      documentId: string;
      version: number;
    };
    await http()
      .delete(base + '/' + another.id + '/documents/' + uploaded.documentId)
      .set(authorization(second))
      .set(headers(1, 1))
      .expect(404);
    const service = app!.get(ImportStagingService);
    const scope = {
      ledgerId: ledger,
      uploaderId: second,
      batchId: id,
      documentId: uploaded.documentId,
    };
    const job = await service.claim(scope);
    members.set(ledger + second, 'VIEWER');
    await send(base, key).expect(403);
    await expect(service.readOriginal(job)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(service.publishPage(job, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    members.delete(ledger + second);
    await send(base, key).expect(404);
    await expect(service.claim(scope)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await expect(service.publishPage(job, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    members.set(ledger + second, 'EDITOR');
    await expect(service.fail(job, 'IMPORT_PROCESSING_FAILED')).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    await service.fail(await service.claim(scope), 'IMPORT_PROCESSING_FAILED');
    await http()
      .get(path + '/documents?status=FAILED')
      .set(authorization(second))
      .expect(200)
      .expect((response) =>
        expect(payload(response).items[0]).toMatchObject({
          failureCode: 'IMPORT_PROCESSING_FAILED',
        }),
      );
    archived = true;
    await http()
      .get(path)
      .set(authorization(second))
      .expect(409)
      .expect((response) => expect(payload(response).errorCode).toBe('LEDGER_ARCHIVED'));
  });

  it('驗證上傳、封存前的重送、補件、重試、取消與所有清單', async () => {
    const { id } = await create();
    const path = base + '/' + id;
    const key = headers(1);
    const firstUpload = await upload(id, 1, bankFile, first, undefined, key).expect(201);
    await upload(id, 1, bankFile, first, undefined, key).expect(201, firstUpload.body);
    await upload(id, 1, cardFile, first, undefined, key).expect(409);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    const docId = payload(firstUpload).documentId;
    const doc = path + '/documents/' + docId;
    const retryKey = headers(2, 1);
    const retry = await http()
      .post(doc + '/retries')
      .set(authorization())
      .set(retryKey)
      .send({})
      .expect(202);
    await http()
      .post(doc + '/retries')
      .set(authorization())
      .set(retryKey)
      .send({})
      .expect(202, retry.body);
    for (const suffix of ['', '/documents', '/source-rows', '/drafts', '/proposals']) {
      await http()
        .get(path + suffix)
        .set(authorization())
        .expect(200);
    }
    await http()
      .get(base + '?limit=0')
      .set(authorization())
      .expect(400);
    await http()
      .get(base)
      .set(authorization())
      .expect(200)
      .expect((response) => expect(payload(response).total).toBe(1));
    now += day;
    await http()
      .post(doc + '/retries')
      .set(authorization())
      .set(headers(4, 1))
      .send({})
      .expect(409)
      .expect((response) => expect(payload(response).errorCode).toBe('IMPORT_DOCUMENT_REQUIRED'));
    const replacement = await upload(id, 4, bankFile, first, docId, headers(4, 1)).expect(201);
    expect(payload(replacement).contentVersion).toBe(2);
    const cancel = headers(5, 2);
    await http().delete(doc).set(authorization()).set(cancel).expect(204);
    await http().delete(doc).set(authorization()).set(cancel).expect(204);
    expect(await readdir(join(root, 'files'))).toEqual([]);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    const empty = await create();
    const emptyPath = base + '/' + empty.id;
    const remove = headers(1);
    await http().delete(emptyPath).set(authorization()).set(remove).expect(204);
    await http().delete(emptyPath).set(authorization()).set(remove).expect(204);
    now += day;
    await http().delete(emptyPath).set(authorization()).set(remove).expect(404);
  });

  it('只讀取服務登記的工作檔，且清除操作略過未登記的檔案', async () => {
    const { id } = await create();
    const service = app!.get(ImportStagingService);
    const scope = { ledgerId: ledger, uploaderId: first, batchId: id };
    const work = join(root, 'work');
    const file = await service.receive(scope, Readable.from([Buffer.from('{}')]));
    const unregisteredId = randomUUID();
    const unregistered = join(work, unregisteredId);
    await writeFile(unregistered, '[]');

    // 只允許用識別碼查詢登記一次，後續處理必須沿用登記的檔案。
    const fileId = jest.fn().mockReturnValueOnce(file.fileId).mockReturnValue(unregisteredId);
    const uploaded = await service.upload(
      scope,
      1,
      'JSON',
      {
        ...file,
        get fileId() {
          return fileId() as string;
        },
      },
      randomUUID(),
    );
    expect(uploaded).toHaveProperty('documentId');
    expect(fileId).toHaveBeenCalledTimes(1);

    await service.discard(file.fileId);
    await service.discard(unregisteredId);
    expect(await readdir(work)).toEqual([unregisteredId]);
    expect(await readFile(unregistered, 'utf8')).toBe('[]');
  });

  it('拒絕錯誤標頭、未知欄位、錯誤格式與超量串流，且清除工作檔', async () => {
    const { id } = await create();
    const path = base + '/' + id;
    const docs = path + '/documents';
    const send = (body: Buffer, filename: string) =>
      http()
        .post(docs)
        .set(authorization())
        .set(headers(1))
        .field('sourceType', 'PDF')
        .attach('file', body, filename);
    await http()
      .post(base)
      .set(authorization())
      .set({ 'Idempotency-Key': [randomUUID(), randomUUID()] })
      .send({})
      .expect(400)
      .expect((response) => expect(payload(response).errorCode).toBe('IDEMPOTENCY_KEY_INVALID'));
    await http()
      .delete(path)
      .set(authorization())
      .set(headers())
      .set({ 'Import-Batch-Version': ['1', '1'] })
      .expect(400);
    await http()
      .get(docs + '?status[]=QUEUED')
      .set(authorization())
      .expect(400);
    await http()
      .post(docs)
      .set(authorization())
      .set(headers(1))
      .field('sourceType', 'PDF')
      .field('path', 'fixture-secret')
      .attach('file', bankFile)
      .expect(400);
    await http().post(base).set(authorization()).set(headers()).send([]).expect(400);
    await send(Buffer.from('fixture-secret'), 'fixture-secret.pdf')
      .expect(400)
      .expect(({ body }) => expect(JSON.stringify(body)).not.toContain('fixture-secret'));
    await send(Buffer.alloc(16 * 1024 * 1024 + 1), 'large.pdf').expect(413);
    expect(await readdir(join(root, 'files'))).toEqual([]);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    await http()
      .get(path)
      .set(authorization())
      .expect(200)
      .expect((response) => expect(payload(response).version).toBe(1));
  });

  it('描述全部 11 個離線操作及上傳表單', () => {
    const api = SwaggerModule.createDocument(app!, {
      info: { title: 'Offline import', version: '1' },
      openapi: '3.0.0',
    });
    const operations = Object.values(api.paths).flatMap((path) =>
      [path.get, path.post, path.delete].filter(Boolean),
    );
    expect(operations).toHaveLength(11);
    const upload = api.paths['/api/ledgers/{ledgerId}/import-batches/{id}/documents']?.post;
    const body = upload?.requestBody;
    const response = upload?.responses['201'];
    expect(body && 'content' in body && body.content['multipart/form-data']?.schema).toBeTruthy();
    expect(
      response && 'content' in response && response.content?.['application/json']?.schema,
    ).toBeTruthy();
  });

  it('讓寫入鎖在 1 秒逾時，保留原版本並允許鎖釋放後重送', async () => {
    const { id } = await create();
    const path = base + '/' + id;
    const sqlite = process.getBuiltinModule('node:sqlite');
    const blocker = new sqlite.DatabaseSync(join(root, 'staging.sqlite'));
    const key = headers(1);
    blocker.exec('BEGIN IMMEDIATE');
    try {
      const started = performance.now();
      const response = await http().delete(path).set(authorization()).set(key).expect(503);
      expect(performance.now() - started).toBeGreaterThanOrEqual(900);
      expect(payload(response).errorCode).toBe('IMPORT_STORAGE_UNAVAILABLE');
      expect(JSON.stringify(response.body)).not.toMatch(/SQLITE|staging.sqlite|locked/i);
    } finally {
      blocker.close();
    }
    await http().get(path).set(authorization()).expect(200);
    await http().delete(path).set(authorization()).set(key).expect(204);
  });

  it('用可控制時鐘拒絕到期原檔，並隔開進度版本與草稿期限', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const scope = {
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    };
    const jobPath = base + '/' + id;
    const service = app!.get(ImportStagingService);
    const job = await service.claim(scope);
    now = initial + day - 1;
    expect((await service.readOriginal(job)).length).toBeGreaterThan(0);
    await service.publishPage(job, { page: 1, rows: [] });
    await http()
      .get(jobPath + '/documents')
      .set(authorization())
      .expect(200)
      .expect((response) => {
        const body = payload(response);
        expect(body.version).toBe(3);
        expect(body.items[0]).toMatchObject({ pagesDone: 1, progressVersion: 1 });
      });
    now += 1;
    await expect(service.readOriginal(job)).rejects.toMatchObject({
      errorCode: 'IMPORT_DOCUMENT_REQUIRED',
    });
    await expect(service.publishPage(job, { page: 2, rows: [] })).rejects.toMatchObject({
      errorCode: 'IMPORT_DOCUMENT_REQUIRED',
    });
    expect(await readdir(join(root, 'files'))).toEqual([]);
    await upload(id, 4, bankFile, first, scope.documentId, headers(4, 1)).expect(201);
    const again = await service.claim(scope);
    const createdAt = now;
    await expect(
      service.publishPage(again, {
        page: 2,
        rows: [],
        drafts: [
          {
            rowOrdinals: [1],
            date: '2026-12-16',
            currency: 'TWD',
            amountMinor: '6000',
            issueCodes: [],
          },
        ],
      }),
    ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    await service.publishPage(again, {
      page: 2,
      rows: [
        {
          ordinal: 1,
          reference: 'B09',
          positions: [{ page: 2, row: 5 }],
          disposition: 'keep',
          currency: 'TWD',
          amountMinor: '6000',
        },
      ],
      proposals: [{ kind: 'CATEGORY', name: '測試分類' }],
      drafts: [
        {
          rowOrdinals: [1],
          date: '2026-12-16',
          currency: 'TWD',
          amountMinor: '6000',
          issueCodes: [],
          matches: [{ role: 'CATEGORY', proposalIndex: 0 }],
        },
      ],
    });
    const draftDeadline = createdAt + 30 * day;
    const draftList = jobPath + '/drafts?status=READY';
    const proposalList = jobPath + '/proposals?status=PENDING';
    now = createdAt + 27 * day - 1;
    await http()
      .get(jobPath)
      .set(authorization())
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'REVIEW_READY',
          nextDraftExpiryAt: draftDeadline,
          expiringDraftCount: 0,
        });
      });
    now += 1;
    await http()
      .get(jobPath)
      .set(authorization())
      .expect(200)
      .expect((response) => expect(payload(response).expiringDraftCount).toBe(1));
    now = draftDeadline - 1;
    const proposals = await http().get(proposalList).set(authorization()).expect(200);
    const drafts = await http().get(draftList).set(authorization()).expect(200);
    expect(payload(drafts).items).toEqual([
      expect.objectContaining({
        amountMinor: '6000',
        expiresAt: draftDeadline,
        sourceOrdinals: [1],
        matches: [
          {
            role: 'CATEGORY',
            proposalId: payload<{ id: string }>(proposals).items[0]?.id,
            targetKind: 'PROPOSAL',
            targetId: payload<{ id: string }>(proposals).items[0]?.id,
            reason: 'PROPOSED',
            selected: true,
            selectionReason: 'PROPOSED',
          },
        ],
      }),
    ]);
    const marker = Buffer.from('測試分類');
    expect(
      (await readFile(join(root, 'staging.sqlite'))).includes(marker) ||
        (await readFile(join(root, 'staging.sqlite-wal'))).includes(marker),
    ).toBe(true);
    now += 1;
    for (const path of [draftList, proposalList, jobPath + '/source-rows']) {
      await http().get(path).set(authorization()).expect(404);
    }
    for (const name of await readdir(root)) {
      if (name.startsWith('staging.sqlite')) {
        expect((await readFile(join(root, name))).includes(marker)).toBe(false);
      }
    }
  });

  it('一般啟動未接入匯入路由或建立工作執行緒', async () => {
    const initialization = jest.spyOn(ImportStagingService.prototype, 'onModuleInit');
    const config = jest
      .spyOn(ConfigModule, 'forRoot')
      .mockResolvedValue({ module: ConfigModule, global: true });
    const { AppModule } = jest.requireActual<typeof import('../app.module')>('../app.module');
    const ordinary = (
      await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(PrismaService)
        .useValue({})
        .overrideProvider(LLM_PROVIDER)
        .useValue({})
        .overrideProvider(ConfigService)
        .useValue(
          new ConfigService(
            validateEnv({
              DATABASE_URL: 'unused-test-only',
              JWT_SECRET: 'test-seed-only-not-a-real-secret',
            }),
          ),
        )
        .compile()
    ).createNestApplication({ logger: false });
    try {
      ordinary.setGlobalPrefix('api');
      await ordinary.init();
      await request(ordinary.getHttpServer() as Server)
        .get(base)
        .expect(404);
      await request(ordinary.getHttpServer() as Server)
        .post(base)
        .send({})
        .expect(404);
      expect(initialization).not.toHaveBeenCalled();
    } finally {
      await ordinary.close();
      config.mockRestore();
      initialization.mockRestore();
    }
  });

  it('補件拒絕異格式，同份原檔仍可補回', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const documentId = payload(added).documentId;
    const scope = { ledgerId: ledger, uploaderId: first, batchId: id, documentId };
    const service = app!.get(ImportStagingService);
    const job = await service.claim(scope);
    await service.publishPage(job, {
      page: 1,
      rows: [
        {
          ordinal: 1,
          reference: 'B01',
          disposition: 'keep',
          positions: [{ page: 1, row: 3 }],
          currency: 'TWD',
          amountMinor: '50',
        },
      ],
    });
    now += day;
    const target = base + '/' + id;
    await http()
      .post(target + '/documents')
      .set(authorization())
      .set(headers(5, 1))
      .field('sourceType', 'CSV')
      .field('documentId', documentId)
      .attach('file', join(__dirname, 'fixtures/files/bank-export.csv'))
      .expect(409);
    const prior = await http()
      .get(target + '/documents')
      .set(authorization())
      .expect(200);
    expect(payload(prior).version).toBe(5);
    expect(payload(prior).items[0]).toMatchObject({ contentVersion: 1, pagesDone: 1 });
    await upload(id, 5, bankFile, first, documentId, headers(5, 1)).expect(201);
  });

  it('偵測降權後作廢舊工作，恢復權限仍需重領', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const scope = {
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    };
    let service = app!.get(ImportStagingService);
    const old = await service.claim(scope);
    members.set(ledger + first, 'VIEWER');
    await expect(service.publishPage(old, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    await app!.close();
    app = undefined;
    await start();
    service = app!.get(ImportStagingService);
    members.set(ledger + first, 'EDITOR');
    await expect(service.readOriginal(old)).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    await expect(service.publishPage(old, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    const current = await service.claim(scope);
    expect(current.executionId).not.toBe(old.executionId);
    members.set(ledger + first, 'VIEWER');
    await expect(service.readOriginal(old)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    members.set(ledger + first, 'EDITOR');
    expect((await service.readOriginal(current)).length).toBeGreaterThan(0);
    archived = true;
    await expect(service.readOriginal(current)).rejects.toMatchObject({
      errorCode: 'LEDGER_ARCHIVED',
    });
    archived = false;
    await expect(service.publishPage(current, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'IMPORT_VERSION_CONFLICT',
    });
    await service.publishPage(await service.claim(scope), { page: 1, rows: [] });
  });

  it('相異結算幣別保留草稿並標為待補', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const service = app!.get(ImportStagingService);
    const job = await service.claim({
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    });
    await service.publishPage(job, {
      page: 1,
      rows: [
        {
          ordinal: 1,
          reference: 'B01',
          disposition: 'keep',
          positions: [{ page: 1, row: 3 }],
          currency: 'TWD',
          amountMinor: '50',
        },
      ],
      drafts: [
        {
          rowOrdinals: [1],
          date: '2026-12-15',
          currency: 'USD',
          amountMinor: '50',
          issueCodes: [],
        },
      ],
    });
    const result = await http()
      .get(base + '/' + id + '/drafts')
      .set(authorization())
      .expect(200);
    expect(payload(result).items[0]).toMatchObject({
      status: 'NEEDS_REVIEW',
      issueCodes: ['SETTLEMENT_CURRENCY_MISMATCH'],
    });
  });

  it('跨日建立的草稿保留來源至草稿期限', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const service = app!.get(ImportStagingService);
    const job = await service.claim({
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    });
    await service.publishPage(job, {
      page: 1,
      rows: [
        {
          ordinal: 1,
          reference: 'B01',
          disposition: 'keep',
          positions: [{ page: 1, row: 3 }],
          currency: 'TWD',
          amountMinor: '50',
        },
      ],
    });
    now += day - 1;
    const createdAt = now;
    await service.publishPage(job, {
      page: 2,
      rows: [],
      drafts: [
        {
          rowOrdinals: [1],
          date: '2026-12-15',
          currency: 'TWD',
          amountMinor: '50',
          issueCodes: [],
        },
      ],
    });
    now = initial + 30 * day;
    for (const collection of ['source-rows', 'drafts']) {
      const result = await http()
        .get(base + '/' + id + '/' + collection)
        .set(authorization())
        .expect(200);
      expect(payload(result).items).toHaveLength(1);
      if (collection === 'drafts')
        expect(payload(result).items[0]).toMatchObject({
          createdAt,
          expiresAt: createdAt + 30 * day,
        });
    }
    now = createdAt + 30 * day;
    for (const collection of ['source-rows', 'drafts']) {
      await http()
        .get(base + '/' + id + '/' + collection)
        .set(authorization())
        .expect(404);
    }
  });

  it('比對完整檔案與剩餘頁摘要，拒絕同頁數的異檔', async () => {
    const { id } = await create();
    const red = { paint: '1 0 0 rg 0 0 10 10 re f' };
    const blue = { paint: '0 0 1 rg 0 0 10 10 re f' };
    const original = makePdf([red, blue]);
    const added = await uploadSynthetic(id, original, 'PDF').expect(201);
    const documentId = payload(added).documentId;
    const scope = { ledgerId: ledger, uploaderId: first, batchId: id, documentId };
    const service = app!.get(ImportStagingService);
    const job = await service.claim(scope);
    await service.publishPage(job, {
      page: 1,
      rows: [{ ordinal: 1, reference: 'A', disposition: 'keep', positions: [{ page: 1, row: 1 }] }],
    });
    now += day;
    const replacement = { id: documentId, version: 1, key: randomUUID() };
    for (const wrong of [makePdf([red, red]), makePdf([red])]) {
      await uploadSynthetic(id, wrong, 'PDF', 5, replacement).expect(409);
    }
    expect(await readdir(join(root, 'files'))).toEqual([]);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    const success = await uploadSynthetic(id, makePdf([blue]), 'PDF', 5, replacement).expect(201);
    await uploadSynthetic(id, makePdf([blue]), 'PDF', 5, replacement).expect(201, success.body);
    await uploadSynthetic(id, makePdf([red]), 'PDF', 5, replacement).expect(409);
    const next = await service.claim(scope);
    expect(next).toMatchObject({
      contentVersion: 2,
      pagesDone: 1,
      originalPageOffset: 1,
      pageCount: 2,
    });
  });

  it.each<{ type: SourceType; file: string | Buffer; position: SourcePosition }>([
    { type: 'CSV', file: 'bank-export.csv', position: { sheet: '測試工作表', row: 4 } },
    {
      type: 'IMAGE',
      file: 'receipt.png',
      position: { page: 1, region: { x: 2, y: 3, width: 4, height: 5 } },
    },
    {
      type: 'XLSX',
      file: zipFixture(xlsxFixtureParts([{ name: '測試工作表', rows: xlsxAppRows(1) }])),
      position: { sheet: '測試工作表', row: 4 },
    },
  ])('保存 $type 的來源位置並拒絕無效座標', async ({ type, file, position }) => {
    const { id } = await create();
    const content = typeof file === 'string' ? join(__dirname, 'fixtures/files', file) : file;
    const added = await uploadSynthetic(id, content, type).expect(201);
    const service = app!.get(ImportStagingService);
    const job = await service.claim({
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    });
    const row = {
      ordinal: 1,
      reference: 'T1',
      description: '  虛構摘要  ',
      disposition: 'keep',
      positions: [position],
    };
    await expect(
      service.publishPage(job, { page: 1, rows: [{ ...row, positions: [{ page: 1, row: 0 }] }] }),
    ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    for (const description of [42 as unknown as string, '長'.repeat(301)]) {
      await expect(
        service.publishPage(job, { page: 1, rows: [{ ...row, description }] }),
      ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    }
    if (type === 'XLSX') {
      await expect(
        service.publishPage(job, {
          page: 1,
          rows: [{ ...row, positions: [{ sheet: '測試工作表', row: 1_048_577 }] }],
        }),
      ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    }
    await service.publishPage(job, {
      page: 1,
      rows: [row, { ...row, ordinal: 2, description: '  ' }],
    });
    const review = (await service.reviewCollection(job, 'source-rows', { page: 1, limit: 2 })) as {
      items: SourceRow[];
    };
    expect(review.items[0]).toHaveProperty('description', '虛構摘要');
    expect(review.items[1]).not.toHaveProperty('description');
    const list = await http()
      .get(base + '/' + id + '/source-rows')
      .set(authorization())
      .expect(200);
    expect(payload(list).items[0]).toMatchObject({ positions: [position] });
    expect(payload(list).items[0]).not.toHaveProperty('description');
  });

  it('有效來源與欠缺、精度衝突、金額超界的草稿一併保存', async () => {
    const { id } = await create();
    const added = await upload(id, 1).expect(201);
    const service = app!.get(ImportStagingService);
    const job = await service.claim({
      ledgerId: ledger,
      uploaderId: first,
      batchId: id,
      documentId: payload(added).documentId,
    });
    const source = {
      ordinal: 1,
      reference: 'B01',
      disposition: 'keep',
      positions: [{ page: 1, row: 2 }],
      currency: 'TWD',
      amountMinor: '50',
      minorUnitDigits: 2,
    };
    const draft = {
      rowOrdinals: [1],
      date: '2026-12-15',
      currency: 'TWD',
      amountMinor: '50',
      issueCodes: [],
    };
    await expect(
      service.publishPage(job, {
        page: 1,
        rows: [source],
        drafts: [{ ...draft, date: '2026-02-30' }],
      }),
    ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    await service.publishPage(job, {
      page: 1,
      rows: [source],
      drafts: [
        { ...draft, minorUnitDigits: 3 },
        { ...draft, amountMinor: '2147483648' },
        { rowOrdinals: [1], issueCodes: [] },
      ],
    });
    const res = await http()
      .get(base + '/' + id + '/drafts?status=NEEDS_REVIEW')
      .set(authorization())
      .expect(200);
    const items = payload<{ issueCodes: string[]; amountMinor?: string }>(res).items;
    expect(items).toHaveLength(3);
    expect(items.flatMap((item) => item.issueCodes).sort()).toEqual([
      'AMOUNT_OUT_OF_RANGE',
      'AMOUNT_PRECISION_MISMATCH',
      'MISSING_DRAFT_VALUE',
    ]);
    expect(items.some((item) => item.amountMinor === '2147483648')).toBe(true);
  });

  it.each(['same', 'reordered', 'missing', 'unavailable'])(
    '候選更新 %s 後保留人工修正與有效選擇',
    async (change) => {
      const { id } = await create();
      const added = await upload(id, 1).expect(201);
      const scope = {
        ledgerId: ledger,
        uploaderId: first,
        batchId: id,
        documentId: payload(added).documentId,
      };
      let service = app!.get(ImportStagingService);
      const job = await service.claim(scope);
      const localAccount = randomUUID();
      const group: DraftMatch = {
        role: 'ACCOUNT',
        candidates: [
          { target: { proposalIndex: 0 }, reason: '新帳戶提案' },
          { target: { kind: 'ACCOUNT', id: localAccount, ownerId: first }, reason: '同一帳戶' },
        ],
        selection: { candidateIndex: 1, reason: '人工選擇' },
      };
      const draft: DraftInput = {
        rowOrdinals: [1],
        purchaseDate: '2026-12-14',
        postingDate: '2026-12-15',
        dateBasis: 'POSTING',
        currency: 'TWD',
        amountMinor: '50',
        issueCodes: [],
      };
      const rows = [
        {
          ordinal: 1,
          reference: 'B01',
          disposition: 'keep',
          positions: [{ page: 1, row: 3 }],
          currency: 'TWD',
          amountMinor: '50',
        },
      ];
      const proposals = [{ kind: 'ACCOUNT' as const, name: '測試帳戶' }];
      const foreignGroup: DraftMatch = {
        role: 'CATEGORY',
        candidates: [
          {
            target: { kind: 'CATEGORY', id: randomUUID(), ledgerId: otherLedger },
            reason: '別本帳本',
          },
        ],
      };
      for (const candidateGroups of [
        [group, group],
        [group, foreignGroup],
      ]) {
        await expect(
          service.publishPage(job, {
            page: 1,
            rows,
            proposals,
            drafts: [{ ...draft, candidateGroups }],
          }),
        ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
      }
      await service.publishPage(job, {
        page: 1,
        rows,
        proposals,
        drafts: [{ ...draft, candidateGroups: [group] }],
      });
      const drafts = base + '/' + id + '/drafts';
      const before = await http().get(drafts).set(authorization()).expect(200);
      const draftId = payload<{ id: string }>(before).items[0]!.id;
      await service.correctDraft(job, draftId, { dateBasis: 'PURCHASE', amountMinor: '55' });
      now += day;
      await upload(id, 6, bankFile, first, scope.documentId, headers(6, 1)).expect(201);
      await app!.close();
      app = undefined;
      await start();
      service = app!.get(ImportStagingService);
      const next = await service.claim(scope);
      const otherAccount = randomUUID();
      const newCandidate = {
        target: { kind: 'ACCOUNT' as const, id: otherAccount, ownerId: first },
        reason: '新增候選',
      };
      const candidates =
        change === 'same'
          ? [group.candidates[1]!]
          : change === 'reordered'
            ? [newCandidate, group.candidates[1]!]
            : [newCandidate];
      const needsReview = change === 'missing' || change === 'unavailable';
      if (change === 'unavailable')
        candidates.push({
          target: { kind: 'ACCOUNT', id: localAccount, ownerId: second },
          reason: '已失去帳戶權限',
        });
      await service.publishPage(next, {
        page: 2,
        rows: [],
        drafts: [
          {
            ...draft,
            draftId,
            candidateGroups: [
              {
                role: 'ACCOUNT',
                candidates,
                selection:
                  change === 'same' ? undefined : { candidateIndex: 0, reason: '重辨識建議' },
              },
            ],
          },
        ],
      });
      const after = await http().get(drafts).set(authorization()).expect(200);
      const [item] = payload<{
        matches: { selected: boolean; targetId: string; selectionReason: string | null }[];
      }>(after).items;
      expect(item).toMatchObject({
        id: draftId,
        date: '2026-12-14',
        purchaseDate: '2026-12-14',
        postingDate: '2026-12-15',
        amountMinor: '55',
        createdAt: initial,
        expiresAt: initial + 30 * day,
        issueCodes: needsReview ? ['MATCH_SELECTION_CHANGED'] : [],
        status: needsReview ? 'NEEDS_REVIEW' : 'READY',
        recognized: { amountMinor: '50', dateBasis: 'POSTING' },
        correction: { amountMinor: '55', dateBasis: 'PURCHASE' },
      });
      expect(item?.matches).toHaveLength(candidates.length - (change === 'unavailable' ? 1 : 0));
      expect(item?.matches.filter((candidate) => candidate.selected)).toMatchObject([
        ...(!needsReview ? [{ targetId: localAccount, selectionReason: '人工選擇' }] : []),
      ]);
      expect(item?.matches.filter((candidate) => candidate.selected)).toHaveLength(
        needsReview ? 0 : 1,
      );
    },
  );

  it.each([
    {
      name: '銀行',
      file: bankFile,
      pages: shortAnswers['historical-bank.pdf'],
      count: 11,
      last: 'B11',
    },
    { name: '信用卡', file: cardFile, pages: historicalCardAnswer(), count: 1286, last: 'H1286' },
  ])(
    '跨重啟保存 $name 的所有來源位置與整數分',
    async ({ file, pages, count, last }) => {
      const { id } = await create();
      const added = await upload(id, 1, file).expect(201);
      const scope = {
        ledgerId: ledger,
        uploaderId: first,
        batchId: id,
        documentId: payload(added).documentId,
      };
      let service = app!.get(ImportStagingService);
      let job = await service.claim(scope);
      expect((await service.readOriginal(job)).subarray(0, 5).toString()).toBe('%PDF-');
      let ordinal = 0;
      const expected: object[] = [];
      for (const [pageIndex, input] of pages.entries()) {
        const rows = input.flatMap(([reference, currency, amount, fate], index) => {
          if (reference === 'B06+') return [];
          const continued = reference === 'B06';
          const row = {
            ordinal: ++ordinal,
            reference,
            positions: continued
              ? bankContinuation.positions
              : [{ page: pageIndex + 1, row: index + 1 }],
            disposition: continued ? 'keep' : (fate ?? 'keep'),
            currency,
            amountMinor: continued ? String(bankContinuation.amount) : amount?.toString(),
          };
          expected.push(JSON.parse(JSON.stringify(row)) as object);
          return [row];
        });
        await service.publishPage(job, { page: pageIndex + 1, rows });
        if (pageIndex === 0) {
          await app!.close();
          app = undefined;
          await start();
          service = app!.get(ImportStagingService);
          const oldJob = job;
          await expect(service.pause(oldJob)).rejects.toMatchObject({
            errorCode: 'IMPORT_VERSION_CONFLICT',
          });
          job = await service.claim(scope);
          expect(job.pagesDone).toBe(1);
          await expect(service.publishPage(oldJob, { page: 2, rows: [] })).rejects.toMatchObject({
            errorCode: 'IMPORT_VERSION_CONFLICT',
          });
        }
      }
      const output: SourceResult[] = [];
      for (let page = 1; output.length < expected.length; page += 1) {
        const res = await http()
          .get(base + '/' + id + '/source-rows')
          .query({ page, limit: 100 })
          .set(authorization())
          .expect(200);
        expect(payload(res).total).toBe(expected.length);
        output.push(...payload<SourceResult>(res).items);
      }
      expect(output).toHaveLength(expected.length);
      for (const [index, row] of output.entries()) expect(row).toMatchObject(expected[index]!);
      const transactions = output.filter(({ reference }) => /^[BH][0-9]+$/.test(reference));
      expect(transactions).toHaveLength(count);
      expect(transactions.at(-1)?.reference).toBe(last);
      expect(transactions.reduce((sum, row) => sum + BigInt(row.amountMinor!), 0n)).toBe(
        count === 11 ? -12345678947700n : -95357400n,
      );
      expect(await readdir(join(root, 'files'))).toEqual([]);
    },
    60000,
  );
});

// 讓權限查詢與入帳鎖依指定順序完成，並核對下一批是否可領件。
describe('匯入暫存入帳鎖', () => {
  const first = { ledgerId: 'ledger', uploaderId: 'first', batchId: 'first', documentId: 'first' };
  const second = { ...first, uploaderId: 'second', batchId: 'second', documentId: 'second' };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  interface StagedDocument {
    scope: DocumentScope;
    status: 'QUEUED' | 'PROCESSING' | 'PAUSED' | 'FAILED' | 'REVIEW_READY';
    pagesDone: number;
  }

  /** 模擬 SQLite 的領件條件與入帳鎖，保留實際服務的送件順序。 */
  class StagingWorkerStub extends EventEmitter {
    readonly documents: StagedDocument[] = [first, second].map((scope) => ({
      scope,
      status: 'QUEUED',
      pagesDone: 0,
    }));
    private readonly locks = new Set<string>();
    rejectNextInvalidation = false;

    postMessage({ id, request }: { id: number; request: Operation | null }): void {
      queueMicrotask(() => {
        const scope =
          request && ('job' in request ? request.job : 'scope' in request && request.scope);
        if (
          request &&
          scope &&
          'batchId' in scope &&
          typeof scope.batchId === 'string' &&
          this.locks.has(scope.batchId) &&
          ['publish', 'pause', 'fail', 'invalidate', 'claim', 'skip'].includes(request.operation)
        ) {
          this.emit('message', {
            id,
            error: {
              status: 409,
              code: 'IMPORT_POSTING_LOCKED',
              message: 'Import confirmation is active.',
            },
          });
          return;
        }
        if (
          request?.operation === 'claim' &&
          this.documents.some(({ status }) => status === 'PROCESSING')
        ) {
          this.emit('message', {
            id,
            error: {
              status: 409,
              code: 'IMPORT_VERSION_CONFLICT',
              message: 'An import is already processing.',
            },
          });
          return;
        }
        if (request?.operation === 'invalidate' && this.rejectNextInvalidation) {
          this.rejectNextInvalidation = false;
          this.emit('message', {
            id,
            error: {
              status: 503,
              code: 'IMPORT_STORAGE_UNAVAILABLE',
              message: 'Import storage unavailable.',
            },
          });
          return;
        }
        this.emit('message', { id, value: this.handle(request) });
      });
    }

    terminate(): Promise<number> {
      return Promise.resolve(0);
    }

    private handle(request: Operation | null): unknown {
      switch (request?.operation) {
        case 'queued':
          return [];
        case 'next':
          if (this.documents.some(({ status }) => status === 'PROCESSING')) return null;
          return (
            this.documents.find(
              ({ scope, status }) => status === 'QUEUED' && !this.locks.has(scope.batchId),
            )?.scope ?? null
          );
        case 'lockPosting':
          this.locks.add(request.scope.batchId);
          return null;
        case 'unlockPosting':
          this.locks.delete(request.scope.batchId);
          return null;
        case 'claim': {
          const document = this.document(request.scope);
          document.status = 'PROCESSING';
          return {
            ...document.scope,
            generation: 'test',
            executionId: document.scope.documentId,
            contentVersion: 1,
            pageCount: 1,
            pagesDone: document.pagesDone,
            originalPageOffset: 0,
          } satisfies ImportJob;
        }
        case 'read':
          return Buffer.from('synthetic');
        case 'publish': {
          const document = this.document(request.job);
          document.pagesDone += request.pages.length;
          document.status = 'REVIEW_READY';
          return null;
        }
        case 'fail':
          this.document(request.job).status = 'FAILED';
          return null;
        case 'pause':
        case 'invalidate': {
          const document = this.document(request.job);
          if (document.status === 'PROCESSING') document.status = 'PAUSED';
          return null;
        }
        case 'skip':
          this.document(request.scope).status = 'PAUSED';
          return null;
        default:
          return null;
      }
    }

    private document(scope: DocumentScope): StagedDocument {
      return this.documents.find(
        ({ scope: document }) => document.documentId === scope.documentId,
      )!;
    }
  }

  const page = { page: 1, rows: [] };
  const recognize = () => [page];

  let staging: ImportStagingService;
  let worker: StagingWorkerStub;
  let firstRole: 'EDITOR' | 'VIEWER';
  const membership = jest.fn(({ where }: { where: { ledgerId_userId: { userId: string } } }) =>
    Promise.resolve({
      role: where.ledgerId_userId.userId === first.uploaderId ? firstRole : 'EDITOR',
    }),
  );
  const ledger = jest.fn(() => Promise.resolve({ archivedAt: null }));

  function holdAccess() {
    const started = deferred<void>();
    const result = deferred<{ archivedAt: null }>();
    ledger.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    return { started: started.promise, allow: () => result.resolve({ archivedAt: null }) };
  }

  async function holdPosting() {
    const started = deferred<void>();
    const release = deferred<void>();
    const posting = staging.withPostingLock(first, () => {
      started.resolve();
      return release.promise;
    });
    await Promise.race([started.promise, posting]);
    return async () => {
      release.resolve();
      await posting;
    };
  }

  beforeEach(async () => {
    firstRole = 'EDITOR';
    worker = new StagingWorkerStub();
    jest.spyOn(workerThreads, 'Worker').mockReturnValue(worker as unknown as workerThreads.Worker);
    const prisma = { ledgerMember: { findUnique: membership }, ledger: { findUnique: ledger } };
    staging = new ImportStagingService(
      { root: 'unused', generation: 'test', clock: () => 0 },
      prisma as unknown as PrismaService,
    );
    await staging.onModuleInit();
  });

  afterEach(async () => {
    await staging.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it.each([
    ['publish', 'REVIEW_READY', 1],
    ['pause', 'PAUSED', 0],
    ['fail', 'FAILED', 0],
  ] as const)('驗權期間鎖定入帳，解鎖後才送出 %s', async (operation, status, pagesDone) => {
    const checking = deferred<ReturnType<typeof holdAccess>>();
    const result = staging
      .processNext(() => {
        checking.resolve(holdAccess());
        if (operation === 'fail') throw new Error('Synthetic recognition error');
        return operation === 'publish' ? [page] : [];
      })
      .catch((error: unknown) => error);
    const access = await checking.promise;
    await access.started;
    const unlock = await holdPosting();
    access.allow();
    // 讓已完成的查詢走完 Promise 回呼，同時保留入帳鎖。
    await setImmediate();
    expect(worker.documents[0]).toMatchObject({ status: 'PROCESSING', pagesDone: 0 });
    await unlock();
    if (operation === 'fail') {
      expect(await result).toMatchObject({ errorCode: 'IMPORT_PROCESSING_FAILED' });
    } else {
      expect(await result).toBe(true);
    }
    expect(worker.documents[0]).toMatchObject({ status, pagesDone });
    await expect(staging.processNext(recognize)).resolves.toBe(true);
    expect(worker.documents[1]).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
  });

  it('入帳期間偵測撤權，解鎖後作廢工作並讓另一位使用者領件', async () => {
    const job = await staging.claim(first);
    const unlock = await holdPosting();
    firstRole = 'VIEWER';
    const result = staging.readOriginal(job).catch((error: unknown) => error);
    await setImmediate();
    await unlock();
    expect(await result).toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(worker.documents[0]).toMatchObject({ status: 'PAUSED', pagesDone: 0 });
    await expect(staging.processNext(recognize)).resolves.toBe(true);
    expect(worker.documents[1]).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
  });

  it('驗權完成後等入帳解鎖，期間撤權時保存 0 頁', async () => {
    const checking = deferred<ReturnType<typeof holdAccess>>();
    const result = staging
      .processNext(() => {
        checking.resolve(holdAccess());
        return [page];
      })
      .catch((error: unknown) => error);
    const access = await checking.promise;
    await access.started;
    const unlock = await holdPosting();
    access.allow();
    await setImmediate();
    firstRole = 'VIEWER';
    await unlock();
    expect(await result).toBe(true);
    expect(worker.documents[0]).toMatchObject({ status: 'PAUSED', pagesDone: 0 });
    await expect(staging.processNext(recognize)).resolves.toBe(true);
    expect(worker.documents[1]).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
  });

  it('領件後查權限短暫失敗，釋放文件且不重送辨識', async () => {
    const unavailable = new Error('Synthetic authorization lookup failed');
    const processor = jest.fn(() => {
      ledger.mockRejectedValueOnce(unavailable);
      return [page];
    });
    await expect(staging.processNext(processor)).rejects.toBe(unavailable);
    expect(worker.documents[0]).toMatchObject({ status: 'PAUSED', pagesDone: 0 });
    await expect(staging.processNext(recognize)).resolves.toBe(true);
    expect(worker.documents[1]).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
    expect(processor).toHaveBeenCalledTimes(1);
  });

  it.each(['pause', 'fail'] as const)(
    '直接領件後 %s 驗權失敗，佇列仍能領取下一份',
    async (operation) => {
      const job = await staging.claim(first);
      const unavailable = new Error('Synthetic authorization lookup failed');
      ledger.mockRejectedValueOnce(unavailable);
      const release =
        operation === 'pause' ? staging.pause(job) : staging.fail(job, 'IMPORT_PROCESSING_FAILED');
      await expect(release).rejects.toBe(unavailable);

      await expect(staging.processNext(recognize)).resolves.toBe(true);
      expect(worker.documents[0]).toMatchObject({ status: 'PAUSED', pagesDone: 0 });
      expect(worker.documents[1]).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
    },
  );

  it('第一次作廢中斷的工作失敗，直接領件前會再釋放一次', async () => {
    const job = await staging.claim(first);
    const unavailable = new Error('Synthetic authorization lookup failed');
    ledger.mockRejectedValueOnce(unavailable);
    worker.rejectNextInvalidation = true;
    await expect(staging.pause(job)).rejects.toBe(unavailable);
    expect(worker.documents[0]).toMatchObject({ status: 'PROCESSING', pagesDone: 0 });

    await expect(staging.claim(second)).resolves.toMatchObject(second);
    expect(worker.rejectNextInvalidation).toBe(false);
    expect(worker.documents[0]).toMatchObject({ status: 'PAUSED', pagesDone: 0 });
    expect(worker.documents[1]).toMatchObject({ status: 'PROCESSING', pagesDone: 0 });
  });

  it.each(['claim', 'skip'] as const)('排隊驗權期間鎖定入帳，解鎖後執行 %s', async (operation) => {
    const started = deferred<void>();
    const access = deferred<{ role: 'EDITOR' | 'VIEWER' }>();
    membership.mockImplementationOnce(() => {
      started.resolve();
      return access.promise;
    });
    const result = staging.drain(recognize).catch((error: unknown) => error);
    await started.promise;
    const unlock = await holdPosting();
    if (operation === 'skip') firstRole = 'VIEWER';
    access.resolve({ role: firstRole });
    await setImmediate();
    expect(worker.documents[0]).toMatchObject({ status: 'QUEUED' });
    await unlock();

    expect(await result).toBe(2);
    expect(worker.documents[0]).toMatchObject({
      status: operation === 'skip' ? 'PAUSED' : 'REVIEW_READY',
      pagesDone: operation === 'skip' ? 0 : 1,
    });
    expect(worker.documents[1]).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
  });
});

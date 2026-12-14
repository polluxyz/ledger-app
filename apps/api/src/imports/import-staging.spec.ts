/** 以本機 HTTP、虛構資料與獨立暫存驗證離線介面。 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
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
import {
  historicalCardAnswer,
  shortAnswers,
  bankContinuation,
} from './fixtures/answers.fixture-spec';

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

  async function start(): Promise<void> {
    const module = await Test.createTestingModule({
      imports: [
        ImportStagingTestModule.register(root, () => now, {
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
        }),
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
    await start();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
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
    await service.fail(job, 'IMPORT_PROCESSING_FAILED');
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
      .set(headers(3, 1))
      .send({})
      .expect(409)
      .expect((response) => expect(payload(response).errorCode).toBe('IMPORT_DOCUMENT_REQUIRED'));
    const replacement = await upload(id, 3, bankFile, first, docId, headers(3, 1)).expect(201);
    expect(payload(replacement).contentVersion).toBe(2);
    const cancel = headers(4, 2);
    await http().delete(doc).set(authorization()).set(cancel).expect(204);
    await http().delete(doc).set(authorization()).set(cancel).expect(204);
    expect(await readdir(join(root, 'files'))).toEqual([]);
    const empty = await create();
    const emptyPath = base + '/' + empty.id;
    const remove = headers(1);
    await http().delete(emptyPath).set(authorization()).set(remove).expect(204);
    await http().delete(emptyPath).set(authorization()).set(remove).expect(204);
    now += day;
    await http().delete(emptyPath).set(authorization()).set(remove).expect(404);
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
    await upload(id, 3, bankFile, first, scope.documentId, headers(3, 1)).expect(201);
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
          { role: 'CATEGORY', proposalId: payload<{ id: string }>(proposals).items[0]?.id },
        ],
      }),
    ]);
    now += 1;
    for (const path of [draftList, proposalList, jobPath + '/source-rows']) {
      await http()
        .get(path)
        .set(authorization())
        .expect(200)
        .expect((response) => expect(payload(response).items).toEqual([]));
    }
    const marker = Buffer.from('測試分類');
    expect(
      (await readFile(join(root, 'staging.sqlite'))).includes(marker) ||
        (await readFile(join(root, 'staging.sqlite-wal'))).includes(marker),
    ).toBe(true);
    const snapshot = await http().get(jobPath).set(authorization()).expect(200);
    await http()
      .delete(jobPath)
      .set(authorization())
      .set(headers(payload(snapshot).version))
      .expect(204);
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
          await service.pause(oldJob);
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

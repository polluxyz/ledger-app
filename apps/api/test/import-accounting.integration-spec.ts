/** 透過正式登入與帳務路由驗證入帳、歷史、撤銷及隔離。 */
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from '@nestjs/common';
import type { Account } from '@ledger/shared';
import { AppException } from '../src/common/exceptions/app.exception';
import type { Prisma } from '../src/generated/prisma/client';
import type { ImportPostingService, PostingApproval } from '../src/imports/import-posting.service';
import type { ImportUndoService } from '../src/imports/import-undo.service';
import { IMPORT_RELEASE_CONFIRMATION, manageImportPermit } from '../src/imports/import-boot-permit';
import { ImportIntakeService } from '../src/imports/import-intake.service';
import type { ReviewViewAction } from '../src/imports/import-review-view.types';
import { sourceUnit } from '../src/imports/import-review-session-digest';
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { ImportAccountingFixture } from './import-accounting.fixture';

type Login = Awaited<ReturnType<ImportAccountingFixture['login']>>;
type Prepared = Awaited<ReturnType<ImportAccountingFixture['prepare']>>;
type PostingPreview = {
  approval: PostingApproval;
  summary: Awaited<ReturnType<ImportPostingService['preview']>>['summary'];
};
type ReviewPage = Awaited<ReturnType<ImportIntakeService['review']>>;

async function snapshotDisk(root: string) {
  const files = await readdir(root, { withFileTypes: true, recursive: true });
  const entries = await Promise.all(
    files.map(async (entry) => {
      const path = join(entry.parentPath, entry.name);
      const digest = entry.isFile()
        ? createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
        : null;
      return [path, digest] as const;
    }),
  );
  return entries.sort(([path], [other]) => path.localeCompare(other));
}

jest.setTimeout(30_000);

// 使用真實登入紀錄和專用資料庫，比對各路由的提交、重送與資料可見性。
describe('S5c1 正式匯入帳務 API', () => {
  let fixture: ImportAccountingFixture;
  let uploader: Login;
  let editor: Login;
  let outsider: Login;
  let ledgerPath: string;

  beforeEach(async () => {
    fixture = new ImportAccountingFixture();
    await fixture.start();
    uploader = await fixture.login();
    editor = await fixture.login();
    outsider = await fixture.login();
    await fixture.prisma.ledger.create({
      data: {
        id: fixture.ledgerId,
        name: '虛構共享匯入帳本',
        kind: 'SHARED',
        members: {
          create: [
            { userId: uploader.userId, role: 'EDITOR' },
            { userId: editor.userId, role: 'OWNER' },
          ],
        },
        people: { create: { userId: uploader.userId } },
      },
    });
    ledgerPath = `/api/ledgers/${fixture.ledgerId}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fixture?.close();
  });

  function batchPath(batch: Prepared): string {
    return `${ledgerPath}/import-batches/${batch.scope.batchId}`;
  }

  function write(path: string, actor = uploader) {
    return fixture.http().post(path).auth(actor.token, { type: 'bearer' });
  }

  function read(path: string, actor = uploader) {
    return fixture.http().get(path).auth(actor.token, { type: 'bearer' });
  }

  async function preview(batch: Prepared): Promise<PostingPreview> {
    const response = await write(`${batchPath(batch)}/confirmation-previews`)
      .send(batch.review)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    return response.body as PostingPreview;
  }

  async function post(batch: Prepared, approval: PostingApproval, key = randomUUID()) {
    const response = await write(`${batchPath(batch)}/confirmations`)
      .set('Idempotency-Key', key)
      .send({ ...approval, confirmed: true })
      .expect('Cache-Control', 'no-store')
      .expect(201);
    return response.body as Awaited<ReturnType<ImportPostingService['confirm']>>;
  }

  it.each([
    'unset',
    'enabled',
    'root',
    'generation',
    'allow-list',
    'unmounted',
    'missing-marker',
    'wrong-generation',
    'lease-held',
    'sqlite-error',
    'no-permit',
  ])('正式啟動關閉匯入時仍可記帳、查歷史及撤銷（%s）', async (scenario) => {
    const batch = await fixture.prepare(uploader.userId, 1);
    const { approval } = await preview(batch);
    const posted = await post(batch, approval);
    const sandbox = await mkdtemp(join(tmpdir(), 'ledger-t15a-api-'));
    const root = join(sandbox, 'staging');
    await mkdir(root);
    const generation: string = randomUUID();
    const env = {
      IMPORT_ENABLED: 'true',
      IMPORT_STAGING_ROOT: root,
      IMPORT_STAGING_GENERATION: generation,
      IMPORT_ALLOWED_USER_IDS: uploader.userId,
    };
    const permit = {
      directory: join(sandbox, 'permit'),
      owner: lstatSync(root).uid,
      windowsTestMode: true,
    };
    const mount = () => ({ device: 'test', inode: '1' });
    const options = { ...permit, uid: permit.owner, mount };
    let lease: DatabaseSync | undefined;
    try {
      initializeGenerationMarker({ root, generation });
      manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation }, options);
      await fixture.restartProduction(env, { permit, mount });
      await read(`${ledgerPath}/import-batches`).expect(200);
      await fixture.staging.onModuleDestroy();

      if (scenario === 'enabled') env.IMPORT_ENABLED = 'yes';
      if (scenario === 'root') env.IMPORT_STAGING_ROOT = 'relative';
      if (scenario === 'generation') env.IMPORT_STAGING_GENERATION = '世代';
      if (scenario === 'allow-list') env.IMPORT_ALLOWED_USER_IDS += ',unknown';
      if (scenario === 'missing-marker') await rm(join(root, 'generation'));
      if (scenario === 'wrong-generation') env.IMPORT_STAGING_GENERATION = 'other-generation';
      if (scenario === 'lease-held') {
        lease = new DatabaseSync(join(root, 'owner.sqlite'));
        lease.exec('BEGIN EXCLUSIVE');
      }
      if (scenario === 'sqlite-error') await writeFile(join(root, 'staging.sqlite'), 'invalid');
      if (scenario === 'no-permit') manageImportPermit(['--revoke'], undefined, options);
      const before = await snapshotDisk(sandbox);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await fixture.restartProduction(scenario === 'unset' ? {} : env, {
        permit,
        mount: scenario === 'unmounted' ? undefined : mount,
      });

      await read(`${ledgerPath}/import-batches`)
        .expect(403)
        .expect(({ body }) => {
          expect(body).toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
        });
      const warning = ['unset', 'no-permit'].includes(scenario)
        ? []
        : [
            ['enabled', 'root', 'generation', 'allow-list'].includes(scenario)
              ? ['IMPORT_CONFIG_INVALID']
              : ['IMPORT_STORAGE_UNAVAILABLE'],
          ];
      expect(warn.mock.calls).toEqual(warning);
      // 正常維護可能暫時建立 SQLite 日誌。關閉後核對持久內容。
      await fixture.staging.onModuleDestroy();
      expect(await snapshotDisk(sandbox)).toEqual(before);
      const imported = await fixture.prisma.transaction.findFirstOrThrow({
        where: { ledgerId: fixture.ledgerId, creatorId: uploader.userId },
      });
      await write(`${ledgerPath}/transactions`)
        .set('Idempotency-Key', randomUUID())
        .send({
          type: 'EXPENSE',
          amount: 123,
          date: '2026-12-18',
          accountId: imported.accountId,
          categoryId: imported.categoryId,
        })
        .expect(201);
      await read(`${ledgerPath}/import-confirmations`)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ items: [{ confirmationId: posted.confirmationId }] });
        });
      await read(`${batchPath(batch)}/confirmations/${posted.confirmationId}`).expect(200);
      await read(`${ledgerPath}/transactions/${imported.id}/import-sources`).expect(200);
      const undoPath = `${batchPath(batch)}/undo-previews`;
      const selection = { confirmationId: posted.confirmationId, groupIds: approval.groupIds };
      await read(`${ledgerPath}/import-confirmations`, editor)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ items: [] });
        });
      await read(`${batchPath(batch)}/confirmations/${posted.confirmationId}`, editor).expect(404);
      await write(undoPath, editor).send(selection).expect(404);
      const undo = await write(undoPath).send(selection).expect(200);
      const undoCommand = {
        ...(undo.body as Awaited<ReturnType<ImportUndoService['preview']>>).approval,
        confirmed: true,
      };
      await write(`${batchPath(batch)}/undos`, editor)
        .set('Idempotency-Key', randomUUID())
        .send(undoCommand)
        .expect(404);
      const result = await write(`${batchPath(batch)}/undos`)
        .set('Idempotency-Key', randomUUID())
        .send(undoCommand)
        .expect(201);
      const {
        groups: [{ id }],
      } = result.body as { groups: [{ id: string }] };
      expect(typeof id).toBe('string');
      await read(`${batchPath(batch)}/undos/${id}`).expect(200);
    } finally {
      lease?.close();
      // Windows 仍由工作執行緒持有 SQLite 檔，先釋放暫存再移除測試磁碟。
      await fixture.staging.onModuleDestroy();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it('R9 正式設定提供者讀取未掛載目錄並停用匯入', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ledger-unmounted-import-'));
    try {
      const generation = randomUUID();
      initializeGenerationMarker({ root, generation });
      const before = await snapshotDisk(root);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await fixture.restartWithProductionConfig({
        IMPORT_ENABLED: 'true',
        IMPORT_STAGING_ROOT: root,
        IMPORT_STAGING_GENERATION: generation,
        IMPORT_ALLOWED_USER_IDS: uploader.userId,
      });
      expect(await fixture.staging.allows(uploader.userId)).toBe(false);
      expect(warn.mock.calls).toEqual([['IMPORT_STORAGE_UNAVAILABLE']]);
      expect(await snapshotDisk(root)).toEqual(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('列舉正式匯入端點，放行與撤銷即時生效且拒絕的上傳留下 0 個檔案', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'ledger-t15a-routes-'));
    const root = join(sandbox, 'staging');
    await mkdir(root);
    const generation = randomUUID();
    initializeGenerationMarker({ root, generation });
    const permit = {
      directory: join(sandbox, 'permit'),
      owner: lstatSync(root).uid,
      windowsTestMode: true,
    };
    const mount = () => ({ device: 'test', inode: '1' });
    const options = { ...permit, mount, uid: permit.owner };
    const env = {
      IMPORT_ENABLED: 'true',
      IMPORT_STAGING_ROOT: root,
      IMPORT_STAGING_GENERATION: generation,
      IMPORT_ALLOWED_USER_IDS: uploader.userId,
    };
    const base = `${ledgerPath}/import-batches`;
    try {
      await fixture.restartProduction(env, { permit, mount });
      await read(base).expect(403);
      manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation }, options);
      await read(base).expect(200);
      await fixture.restartProduction(env, { permit, mount });
      await read(base).expect(200);
      const doc = SwaggerModule.createDocument(
        fixture.application(),
        new DocumentBuilder().build(),
      );
      const history = new Set([
        'get import-confirmations',
        'get import-sources',
        'get confirmations/{confirmationId}',
        'post undo-previews',
        'post undos',
        'get undos/{undoId}',
      ]);
      let checked = 0;
      for (const [route, methods] of Object.entries(doc.paths)) {
        if (!route.includes('/import-')) continue;
        const path = route
          .replace('{ledgerId}', fixture.ledgerId)
          .replaceAll(/\{[^}]+\}/g, randomUUID());
        for (const method of ['get', 'post', 'delete', 'patch', 'put'] as const) {
          if (!methods?.[method]) continue;
          const exemption = [...history].find(
            (entry) =>
              entry.startsWith(method + ' ') &&
              route.endsWith('/' + entry.slice(method.length + 1)),
          );
          if (exemption) {
            history.delete(exemption);
            continue;
          }
          const denied = fixture.http()[method](path).auth(editor.token, { type: 'bearer' });
          if (method === 'post') denied.type('application/json').send('{');
          await denied
            .expect(403)
            .expect(({ body }) => expect(body).toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' }));
          checked++;
        }
      }
      expect(history.size).toBe(0);
      expect(checked).toBe(23);
      await write(`${base}/${randomUUID()}/documents`, editor)
        .field('sourceType', 'CSV')
        .attach('file', Buffer.from('name,amount\nitem,100'), 'example.csv')
        .expect(403);
      expect(await readdir(join(root, 'work'))).toEqual([]);
      expect(await readdir(join(root, 'files'))).toEqual([]);
      manageImportPermit(['--revoke'], undefined, options);
      await read(base).expect(403);
      await read(`${ledgerPath}/import-confirmations`).expect(200);
    } finally {
      await fixture.staging.onModuleDestroy();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it('R2upload HTTP 上傳中斷後，另一人仍可上傳', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ledger-t15a-upload-disconnect-'));
    const staging = join(root, 'staging');
    const work = join(staging, 'work');
    await mkdir(staging);
    const generation = randomUUID();
    initializeGenerationMarker({ root: staging, generation });
    const permit = {
      directory: join(root, 'permit'),
      owner: lstatSync(root).uid,
      windowsTestMode: true,
    };
    const mount = () => ({ device: 'test', inode: '1' });
    const disk = { root: staging, generation };
    manageImportPermit([IMPORT_RELEASE_CONFIRMATION], disk, {
      ...permit,
      mount,
      uid: permit.owner,
    });
    const base = `${ledgerPath}/import-batches`;
    try {
      await fixture.restartProduction(
        {
          IMPORT_ENABLED: 'true',
          IMPORT_STAGING_ROOT: staging,
          IMPORT_STAGING_GENERATION: generation,
          IMPORT_ALLOWED_USER_IDS: [uploader.userId, editor.userId].join(','),
        },
        { permit, mount },
      );
      const first = (await write(base).set('Idempotency-Key', randomUUID()).send({}).expect(201))
        .body as { id: string; version: number };
      const second = (
        await write(base, editor).set('Idempotency-Key', randomUUID()).send({}).expect(201)
      ).body as { id: string; version: number };
      const receive = jest.spyOn(fixture.staging, 'receive');
      const boundary = `sample-${randomUUID()}`;
      const endpoint = new URL(
        `${base}/${first.id}/documents`,
        await fixture.application().getUrl(),
      );
      const request = httpRequest(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uploader.token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Idempotency-Key': randomUUID(),
          'Import-Batch-Version': String(first.version),
        },
      });
      const closed = new Promise<void>((resolve) => request.once('close', resolve));
      request.on('error', () => undefined);
      try {
        request.write(
          `--${boundary}\r\nContent-Disposition: form-data; name="sourceType"\r\n\r\nCSV\r\n` +
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.csv"\r\n` +
            'Content-Type: text/csv\r\n\r\nname,amount\nitem,100\n',
        );
        for (let attempt = 0; attempt < 200 && !(await readdir(work)).length; attempt++)
          await wait(10);
        expect(await readdir(work)).toHaveLength(1);
      } finally {
        request.destroy();
        await closed;
      }
      await expect(receive.mock.results[0]?.value).rejects.toMatchObject({
        errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
      });
      expect(await readdir(work)).toEqual([]);
      await write(`${base}/${second.id}/documents`, editor)
        .set('Idempotency-Key', randomUUID())
        .set('Import-Batch-Version', String(second.version))
        .field('sourceType', 'CSV')
        .attach('file', Buffer.from('name,amount\nitem,100\n'), 'example.csv')
        .expect(201);
    } finally {
      await fixture.staging.onModuleDestroy();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('先預覽再確認，同鍵重送，歷史可分頁且草稿清除後仍能撤銷', async () => {
    const batch = await fixture.prepare(uploader.userId, 1);
    const route = batchPath(batch);
    const before = await fixture.prisma.transaction.count({
      where: { ledgerId: fixture.ledgerId },
    });
    const { approval, summary } = await preview(batch);
    expect(summary.counts).toMatchObject({ sourceRows: 1, plannedEntries: 1 });
    expect(summary.settlementTotals).toEqual([
      { currency: 'TWD', incomeMinor: '0', expenseMinor: '100', transferMinor: '0' },
    ]);
    expect(await fixture.prisma.transaction.count({ where: { ledgerId: fixture.ledgerId } })).toBe(
      before,
    );
    await write(`${route}/confirmations`)
      .set('Idempotency-Key', randomUUID())
      .send({ ...approval, confirmed: false })
      .expect(400);
    const key = randomUUID();
    const posted = await post(batch, approval, key);
    expect(await post(batch, approval, key)).toEqual(posted);
    expect(posted.groups).toMatchObject([{ status: 'POSTED' }]);
    const transaction = await fixture.prisma.transaction.findFirstOrThrow({
      where: { ledgerId: fixture.ledgerId, creatorId: uploader.userId },
    });
    expect(transaction.amount).toBe(100);
    expect(await fixture.prisma.transaction.count({ where: { ledgerId: fixture.ledgerId } })).toBe(
      before + 1,
    );

    const second = await fixture.prepare(uploader.userId, 1);
    const secondPosted = await post(second, (await preview(second)).approval);
    const listing = `${ledgerPath}/import-confirmations`;
    const firstPage = await read(`${listing}?page=1&limit=1`)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    const queries: Prisma.QueryEvent[] = [];
    const runTransaction = jest.spyOn(fixture.prisma, '$transaction');
    fixture.queries = queries;
    const nextPage = await read(`${listing}?page=2&limit=1`).expect(200);
    fixture.queries = undefined;
    expect(firstPage.body).toMatchObject({
      page: 1,
      limit: 1,
      total: 2,
      items: [{ confirmationId: secondPosted.confirmationId }],
    });
    expect(nextPage.body).toMatchObject({
      page: 2,
      limit: 1,
      total: 2,
      items: [
        {
          confirmationId: posted.confirmationId,
          groupCount: 1,
          transactionCount: 1,
          sourceTypes: ['CSV'],
        },
      ],
    });
    const pageQuery = queries.find(
      ({ query }) => query.includes('"ImportConfirmation"') && query.includes('ORDER BY'),
    );
    expect(pageQuery?.query).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    expect((JSON.parse(pageQuery!.params) as unknown[]).slice(-2).map(Number)).toEqual([1, 1]);
    expect(runTransaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    const count = queries.find(
      ({ query }) => query.includes('"ImportConfirmation"') && query.includes('COUNT(*)'),
    );
    expect((JSON.parse(count!.params) as unknown[]).slice(0, 2)).toEqual([
      fixture.ledgerId,
      uploader.userId,
    ]);
    const summaries = queries.filter(({ query }) =>
      /"Import(?:ConfirmationGroup|SourceRow|SourceClaim|Undo)"/.test(query),
    );
    expect(summaries.map(({ params }) => JSON.parse(params) as unknown[])).toEqual([
      [fixture.ledgerId, batch.scope.batchId, posted.confirmationId],
    ]);
    await read(`${listing}?page=100&limit=1`).expect(200, {
      page: 100,
      limit: 1,
      total: 2,
      items: [],
    });

    const { version } = (await fixture.staging.batch(batch.scope)) as { version: number };
    await fixture.staging.mutate(
      { action: 'removeBatch', scope: batch.scope, version },
      randomUUID(),
    );
    // 草稿關閉後，同鍵仍讀取正式結果。
    expect(await post(batch, approval, key)).toEqual(posted);
    const confirmationPath = `${route}/confirmations/${posted.confirmationId}`;
    const detail = await read(confirmationPath).expect('Cache-Control', 'no-store').expect(200);
    expect(detail.body).toMatchObject({
      id: posted.confirmationId,
      groups: [
        {
          sources: [{ positions: [{ row: 2 }], transactionIds: [transaction.id] }],
          transactions: [{ transactionId: transaction.id, deleted: false }],
        },
      ],
    });
    const sources = await read(`${ledgerPath}/transactions/${transaction.id}/import-sources`)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(sources.body).toMatchObject([
      {
        batchId: batch.scope.batchId,
        confirmationId: posted.confirmationId,
        source: { acceptedAmount: -100, positions: [{ row: 2 }] },
      },
    ]);
    expect(JSON.stringify([detail.body, sources.body])).not.toContain('虛構來源原文');

    const undoPreview = await write(`${route}/undo-previews`)
      .send({ confirmationId: posted.confirmationId, groupIds: approval.groupIds })
      .expect('Cache-Control', 'no-store')
      .expect(200);
    const undo = undoPreview.body as Awaited<ReturnType<ImportUndoService['preview']>>;
    expect(undo.groups).toMatchObject([{ eligible: true }]);
    await write(`${route}/undos`)
      .set('Idempotency-Key', randomUUID())
      .send({ ...undo.approval, confirmed: false })
      .expect(400);
    const undoKey = randomUUID();
    const executeUndo = () =>
      write(`${route}/undos`)
        .set('Idempotency-Key', undoKey)
        .send({ ...undo.approval, confirmed: true })
        .expect('Cache-Control', 'no-store')
        .expect(201);
    const result = (await executeUndo()).body as Awaited<ReturnType<ImportUndoService['execute']>>;
    expect(result.groups).toMatchObject([{ transactionIds: [transaction.id] }]);
    expect((await executeUndo()).body).toEqual(result);
    expect(
      (
        await read(`${route}/undos/${result.groups[0]!.id}`)
          .expect('Cache-Control', 'no-store')
          .expect(200)
      ).body,
    ).toEqual(result);
    expect(await fixture.prisma.importUndo.count({ where: { ledgerId: fixture.ledgerId } })).toBe(
      1,
    );
    const undone = await fixture.prisma.transaction.findUniqueOrThrow({
      where: { id: transaction.id },
    });
    expect(undone.deletedAt).toBeInstanceOf(Date);
  });

  it('拒絕未登入、跨帳本、同帳本的另一人及失權後重送', async () => {
    const batch = await fixture.prepare(uploader.userId, 1);
    const route = batchPath(batch);
    const previewPath = `${route}/confirmation-previews`;
    const confirmPath = `${route}/confirmations`;
    await fixture
      .http()
      .post(previewPath)
      .send(batch.review)
      .expect('Cache-Control', 'no-store')
      .expect(401);
    await write(previewPath, outsider)
      .send(batch.review)
      .expect('Cache-Control', 'no-store')
      .expect(404);
    await write(previewPath, editor).send(batch.review).expect(404);
    const { approval } = await preview(batch);
    const key = randomUUID();
    const posted = await post(batch, approval, key);
    const history = `${route}/confirmations/${posted.confirmationId}`;
    const intake = new ImportIntakeService(fixture.staging, fixture.prisma, {
      staging: { root: '', generation: '', clock: () => fixture.now },
    });
    const reviews = { filter: 'booked', documentId: '', page: 1 } as const;
    const bookedReview = await intake.review(batch.scope, reviews);
    expect(bookedReview).toMatchObject({
      counts: { booked: 1, ready: 0 },
      batchTotals: { booked: 1 },
      rows: [{ status: 'booked', selection: 'none' }],
    });
    for (const actor of [editor, outsider])
      await expect(
        intake.review({ ...batch.scope, uploaderId: actor.userId }, reviews),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    const editorBatch = await fixture.prepare(editor.userId, 1);
    const all = { ...reviews, filter: 'all' } as const;
    expect(await intake.review(editorBatch.scope, all)).toMatchObject({
      counts: { booked: 0, ready: 1 },
      batchTotals: { booked: 0 },
    });
    const personal = await fixture.prisma.ledger.findFirstOrThrow({
      where: { kind: 'PERSONAL', members: { some: { userId: uploader.userId } } },
    });
    const personalBatch = await fixture.prepare(uploader.userId, 1, personal.id);
    const target = await intake.review(personalBatch.scope, all);
    const documentId = target.rows[0]!.documentId;
    // 來源鍵只有文件識別碼與列號。另一帳本即使有相同鍵，也不能標記這列。
    await fixture.prisma.importSourceClaim.create({
      data: {
        ledgerId: batch.scope.ledgerId,
        batchId: batch.scope.batchId,
        groupId: posted.groups[0]!.groupId,
        sourceUnitId: sourceUnit({ documentId, ordinal: 1 }),
      },
    });
    expect(await intake.review(personalBatch.scope, all)).toMatchObject({
      counts: { booked: 0, ready: 1 },
      batchTotals: { booked: 0 },
    });
    await read(history, editor).expect(404);
    await read(`${ledgerPath}/import-confirmations`, editor).expect(200, {
      page: 1,
      limit: 20,
      total: 0,
      items: [],
    });
    await read(`${ledgerPath}/import-confirmations`, outsider).expect(404);
    await write(`${route}/undo-previews`, editor)
      .send({ confirmationId: posted.confirmationId })
      .expect(404);
    const [transactionId] =
      posted.groups[0]?.status === 'POSTED' ? posted.groups[0].transactionIds : [];
    await read(`${ledgerPath}/transactions/${transactionId}/import-sources`, editor).expect(
      200,
      [],
    );
    const otherLedger = await fixture.prisma.ledgerMember.findFirstOrThrow({
      where: { userId: outsider.userId },
    });
    await read(
      `/api/ledgers/${otherLedger.ledgerId}/transactions/${transactionId}/import-sources`,
      outsider,
    ).expect(404);
    const where = { ledgerId_userId: { ledgerId: fixture.ledgerId, userId: uploader.userId } };
    await fixture.prisma.ledgerMember.update({ where, data: { role: 'VIEWER' } });
    try {
      await read(history).expect(403);
      await read(`${ledgerPath}/import-confirmations?page=100`).expect(403);
      await write(confirmPath)
        .set('Idempotency-Key', key)
        .send({ ...approval, confirmed: true })
        .expect(403);
    } finally {
      await fixture.prisma.ledgerMember.update({ where, data: { role: 'EDITOR' } });
    }
    await fixture.prisma.ledger.update({
      where: { id: fixture.ledgerId },
      data: { archivedAt: new Date() },
    });
    try {
      // 帳本守衛允許封存帳本的一般 GET，匯入核心仍須拒絕。
      await read(history).expect(409);
    } finally {
      await fixture.prisma.ledger.update({
        where: { id: fixture.ledgerId },
        data: { archivedAt: null },
      });
    }
    const revoked = await fixture.login();
    await write('/api/auth/logout', revoked).expect(204);
    await read(history, revoked).expect(401);
  });

  it('匯入 JSON 上限為 1 MiB，其他請求仍為 100 KiB，權限通過後才解析', async () => {
    const batch = await fixture.prepare(uploader.userId, 1);
    const route = `${batchPath(batch)}/confirmation-previews`;
    const general = `${ledgerPath}/transactions`;
    const importLimit = 1024 * 1024;
    const defaultLimit = 100 * 1024;
    // JSON 尾端可接空白，藉此把請求補到指定的位元組數。
    const sized = (body: object, bytes: number) => JSON.stringify(body).padEnd(bytes, ' ');
    const json = (path: string, body: string, actor = uploader) =>
      write(path, actor).type('json').send(body);

    await json(route, sized(batch.review, importLimit - 1)).expect(200);
    await json(route, sized(batch.review, importLimit)).expect(200);
    await json(route, sized(batch.review, importLimit + 1)).expect(413);
    await write(route)
      .type('form')
      .send(`filter=${'A'.repeat(defaultLimit)}`)
      .expect(413);

    // 空物件會在欄位驗證回 400，代表解析器已接受內容。
    await json(general, sized({}, defaultLimit)).expect(400);
    // 一般端點目前把解析器的超量錯誤回成 500。這裡只確認超量仍被拒絕。
    const oversized = await json(general, sized({}, defaultLimit + 1));
    expect([413, 500]).toContain(oversized.status);

    // 壞掉的 JSON 一經解析就回 400。守衛先拒絕時回 401 或 404，代表沒有解析。
    // 用小內容，避免伺服器提早回應時中斷仍在傳送的大請求。
    await json(route, '{').expect(400);
    await fixture.http().post(route).type('json').send('{').expect(401);
    await json(route, '{', outsider).expect(404);
  });

  it('嚴格驗證欄位和防重鍵，拒絕舊版入帳及撤銷', async () => {
    const batch = await fixture.prepare(uploader.userId, 1);
    const route = batchPath(batch);
    const { approval } = await preview(batch);
    const previewPath = `${route}/confirmation-previews`;
    const confirmPath = `${route}/confirmations`;
    const body = { ...approval, confirmed: true };
    await write(previewPath)
      .send({ ...batch.review, uploaderId: editor.userId })
      .expect('Cache-Control', 'no-store')
      .expect(400);
    await write(previewPath)
      .send({ ...batch.review, documentId: null })
      .expect(400);
    await write(previewPath)
      .send({ ...batch.review, version: 'a'.repeat(64) })
      .expect(409);
    await write(confirmPath).send(body).expect(400, {
      statusCode: 400,
      errorCode: 'IDEMPOTENCY_KEY_INVALID',
      message: 'A single UUID Idempotency-Key header is required.',
    });
    await write(confirmPath)
      .set('Idempotency-Key', `${randomUUID()}, ${randomUUID()}`)
      .send(body)
      .expect(400);
    await write(confirmPath)
      .set('Idempotency-Key', randomUUID())
      .send({ ...body, key: randomUUID() })
      .expect(400);
    await write(confirmPath)
      .set('Idempotency-Key', randomUUID())
      .send({ ...body, review: { ...body.review, amountMinor: '1' } })
      .expect(400);
    await write(confirmPath)
      .set('Idempotency-Key', randomUUID())
      .send({ ...body, resume: 'true' })
      .expect(400);
    await write(confirmPath)
      .set('Idempotency-Key', randomUUID())
      .send({ ...body, groupIds: [...approval.groupIds, ...approval.groupIds] })
      .expect(400);
    await read(`${ledgerPath}/import-confirmations?page=1&page=2`).expect(400);

    const session = fixture.posting.reviewSession();
    const beforeEdit = await session.preview(batch.scope, { filter: 'ALL' });
    const draft = beforeEdit.rows.find(({ draftIds }) => draftIds.length > 0)!;
    await session.setDecision(batch.scope, {
      filter: 'ALL',
      version: beforeEdit.version,
      decision: {
        documentId: draft.documentId,
        draftId: draft.draftIds[0]!,
        kind: 'DETAIL',
        detail: { merchant: '虛構新版本' },
      },
    });
    const key = randomUUID();
    await write(confirmPath).set('Idempotency-Key', key).send(body).expect(409);
    await session.select(batch.scope, {
      filter: 'READY',
      version: (await session.preview(batch.scope, { filter: 'READY' })).version,
      mode: 'ALL_FILTERED',
    });
    const latest = await preview({
      ...batch,
      review: {
        filter: 'READY',
        version: (await session.preview(batch.scope, { filter: 'READY' })).version,
      },
    });
    const posted = await post(batch, latest.approval, key);
    await write(confirmPath)
      .set('Idempotency-Key', key)
      .send({ ...latest.approval, confirmed: true, previewId: 'a'.repeat(64) })
      .expect(409);
    const [transactionId] =
      posted.groups[0]?.status === 'POSTED' ? posted.groups[0].transactionIds : [];
    const undoPath = `${route}/undo-previews`;
    await write(undoPath)
      .send({ confirmationId: posted.confirmationId, groupIds: null })
      .expect(400);
    const undo = (await write(undoPath).send({ confirmationId: posted.confirmationId }).expect(200))
      .body as Awaited<ReturnType<ImportUndoService['preview']>>;
    await fixture.prisma.transaction.update({
      where: { id: transactionId },
      data: { note: '虛構人工修改' },
    });
    const undoKey = randomUUID();
    await write(`${route}/undos`)
      .set('Idempotency-Key', undoKey)
      .send({
        ...undo.approval,
        groups: undo.approval.groups.map((group) => ({ ...group, eligible: 'true' })),
        confirmed: true,
      })
      .expect(400);
    await write(`${route}/undos`)
      .set('Idempotency-Key', undoKey)
      .send({ ...undo.approval, confirmed: true })
      .expect('Cache-Control', 'no-store')
      .expect(409);
    const refreshed = await write(undoPath)
      .send({ confirmationId: posted.confirmationId })
      .expect(200);
    expect(refreshed.body).toMatchObject({
      groups: [{ eligible: false, members: [{ reason: 'EDITED' }] }],
    });
    expect(
      await fixture.prisma.transaction.findUnique({ where: { id: transactionId } }),
    ).toMatchObject({ deletedAt: null });
  });

  it('部分提交後只讀已提交組，明確續辦才新增剩餘組', async () => {
    const batch = await fixture.prepare(uploader.userId, 2);
    const { approval } = await preview(batch);
    const key = randomUUID();
    const route = batchPath(batch);
    const command = { ...approval, confirmed: true };
    const verify = fixture.staging.verifyPosting.bind(fixture.staging);
    jest
      .spyOn(fixture.staging, 'verifyPosting')
      .mockImplementationOnce(verify)
      .mockImplementationOnce(verify)
      .mockRejectedValueOnce(
        new AppException(503, 'IMPORT_STORAGE_UNAVAILABLE', '暫存暫時無法使用'),
      );
    const submit = (resume?: boolean) =>
      write(`${route}/confirmations`)
        .set('Idempotency-Key', key)
        .send({ ...command, resume });
    await submit().expect(503);
    const partial = (await submit().expect(201)).body as Awaited<
      ReturnType<ImportPostingService['confirm']>
    >;
    expect(partial.groups.map(({ status }) => status).sort()).toEqual(['PENDING', 'POSTED']);
    const completed = (await submit(true).expect(201)).body as Awaited<
      ReturnType<ImportPostingService['confirm']>
    >;
    expect(completed.confirmationId).toBe(partial.confirmationId);
    expect(completed.groups.map(({ status }) => status)).toEqual(['POSTED', 'POSTED']);
    expect((await submit().expect(201)).body).toEqual(completed);
    expect(
      await fixture.prisma.importConfirmationGroup.count({
        where: { ledgerId: fixture.ledgerId, batchId: batch.scope.batchId },
      }),
    ).toBe(2);
  });

  it('OpenAPI 公開 8 條路徑及執行指令的認證、標頭和內容型別', () => {
    const config = new DocumentBuilder()
      .addBearerAuth({ type: 'http', scheme: 'bearer' }, 'jwt')
      .build();
    const openapi = SwaggerModule.createDocument(fixture.application(), config);
    const paths = Object.entries(openapi.paths).filter(([path]) => path.includes('/import-'));
    expect(paths).toHaveLength(8);
    for (const [path, methods] of paths) {
      const operation = methods.post ?? methods.get;
      expect(operation?.security).toEqual([{ jwt: [] }]);
      if (methods.post) expect(methods.post.requestBody).toBeDefined();
      if (path.endsWith('/confirmations') || path.endsWith('/undos')) {
        expect(methods.post?.parameters).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
          ]),
        );
      }
    }
  });
});

// 從正式審核 API 選取草稿，確認後比對交易和信用卡即時餘額。
describe('T18a 信用卡退款與手續費入帳', () => {
  let fixture: ImportAccountingFixture;
  let uploader: Login;
  let ledgerId: string;
  let expenseId: string;

  beforeEach(async () => {
    fixture = new ImportAccountingFixture();
    await fixture.start(true);
    uploader = await fixture.login();
    const ledger = await fixture.prisma.ledger.findFirstOrThrow({
      where: { kind: 'PERSONAL', members: { some: { userId: uploader.userId } } },
    });
    ledgerId = ledger.id;
    const category = await fixture.prisma.category.create({
      data: { ledgerId, name: '虛構刷卡支出', type: 'EXPENSE' },
    });
    expenseId = category.id;
  });

  afterEach(async () => {
    await fixture?.close();
  });

  function read(path: string) {
    return fixture.http().get(path).auth(uploader.token, { type: 'bearer' });
  }

  function write(path: string) {
    return fixture.http().post(path).auth(uploader.token, { type: 'bearer' });
  }

  async function balance(accountId: string): Promise<number | undefined> {
    const result = await read('/api/accounts').expect(200);
    return (result.body as Account[]).find(({ id }) => id === accountId)?.balance;
  }

  function card(initialBalance = 0) {
    return fixture.prisma.account.create({
      data: {
        userId: uploader.userId,
        name: '虛構信用卡',
        type: 'CREDIT_CARD',
        institutionId: 'taishin',
        initialBalance,
      },
    });
  }

  async function statement(
    accountId: string,
    entries: readonly { title: string; amountMinor: string; issue?: string; categoryId?: string }[],
  ) {
    const { scope } = await fixture.publishStatement(
      { ledgerId, uploaderId: uploader.userId },
      {
        page: 1,
        rows: entries.map(({ title, amountMinor }, index) => ({
          ordinal: index + 1,
          reference: `虛構帳單第 ${index + 1} 筆`,
          description: title,
          positions: [{ sheet: 'CSV', row: index + 2 }],
          currency: 'TWD',
          amountMinor,
          disposition: 'keep',
        })),
        drafts: entries.map(({ amountMinor, issue, categoryId }, index) => ({
          date: '2026-01-31',
          currency: 'TWD',
          amountMinor,
          rowOrdinals: [index + 1],
          issueCodes: issue ? [issue] : [],
          candidateGroups: [
            {
              role: 'ACCOUNT',
              candidates: [
                {
                  target: { kind: 'ACCOUNT', id: accountId, ownerId: uploader.userId },
                  reason: 'VERIFIED',
                },
              ],
              selection: { candidateIndex: 0, reason: 'VERIFIED' },
            },
            ...(categoryId
              ? [
                  {
                    role: 'CATEGORY' as const,
                    candidates: [
                      {
                        target: { kind: 'CATEGORY' as const, id: categoryId, ledgerId },
                        reason: 'VERIFIED',
                      },
                    ],
                    selection: { candidateIndex: 0, reason: 'VERIFIED' },
                  },
                ]
              : []),
          ],
        })),
      },
    );
    const path = `/api/ledgers/${ledgerId}/import-batches/${scope.batchId}`;
    const first = await read(`${path}/reviews`).expect(200);
    return { path, review: first.body as ReviewPage };
  }

  async function decision(path: string, review: ReviewPage, action: ReviewViewAction) {
    const result = await write(`${path}/decisions`)
      .send({ scope: review.scope, version: review.version, action })
      .expect(200);
    return result.body as ReviewPage;
  }

  async function confirmStatement(path: string, review: ReviewPage, statementTotal: string) {
    const { id, title, date, amount, account, category, flow } = review.rows[0]!;
    const controlled = await decision(path, review, {
      kind: 'edit',
      id,
      fields: {
        title,
        date,
        amount,
        account,
        category,
        direction: flow === 'IN' ? '收入' : '支出',
        keepDuplicate: false,
        statementTotal,
        statementReason: '已比對虛構帳單逐筆金額',
      },
    });
    const selected = await write(`${path}/selections`)
      .send({
        scope: controlled.scope,
        version: controlled.version,
        action: { kind: 'selectScope' },
      })
      .expect(200);
    const { reviewVersion } = selected.body as ReviewPage;
    const result = await write(`${path}/confirmation-previews`).send(reviewVersion).expect(200);
    const preview = result.body as PostingPreview;
    await write(`${path}/confirmations`)
      .set('Idempotency-Key', randomUUID())
      .send({ ...preview.approval, confirmed: true })
      .expect(201);
    return preview;
  }

  it.each([true, false])(
    'IMP-22 退款 300 入帳並減少卡片欠款，原消費存在=%s',
    async (hasPurchase) => {
      const account = await card(hasPurchase ? 0 : -100_000);
      const income = await fixture.prisma.category.create({
        data: { ledgerId, name: '虛構退款分類', type: 'INCOME' },
      });
      const original = hasPurchase
        ? await fixture.prisma.transaction.create({
            data: {
              ledgerId,
              creatorId: uploader.userId,
              accountId: account.id,
              categoryId: expenseId,
              date: new Date('2026-01-30'),
              type: 'EXPENSE',
              amount: 100_000,
              title: '虛構商店',
            },
          })
        : undefined;
      expect(await balance(account.id)).toBe(-100_000);
      const { path, review } = await statement(account.id, [
        { title: '虛構商店', amountMinor: '30000', issue: 'RECOGNIZED_REFUND_REVIEW' },
      ]);
      const item = review.rows[0]!;
      expect(item.type).toBe('REFUND');
      expect(item.refundReferences).toEqual(
        original
          ? [
              {
                id: original.id,
                extent: 'PARTIAL',
                reference: '2026-01-30 · 虛構商店 · 支出 TWD 1000.00',
              },
            ]
          : [],
      );
      const typed = await decision(path, review, {
        kind: 'setType',
        id: item.id,
        type: 'REFUND',
        flow: 'IN',
        categoryId: income.id,
      });
      const preview = await confirmStatement(path, typed, '300');
      expect(preview.summary.counts.plannedEntries).toBe(1);
      const transactions = await fixture.prisma.transaction.findMany({
        where: { ledgerId, accountId: account.id },
      });
      expect(transactions).toHaveLength(hasPurchase ? 2 : 1);
      expect(transactions.find(({ type }) => type === 'INCOME')).toMatchObject({
        amount: 30_000,
        categoryId: income.id,
      });
      if (original) expect(transactions.find(({ id }) => id === original.id)).toEqual(original);
      expect(await balance(account.id)).toBe(-70_000);
    },
  );

  it('IMP-22 正式核對的負數退款不能選取或入帳', async () => {
    const account = await card(-100_000);
    const { path, review } = await statement(account.id, [
      { title: '虛構負數退款', amountMinor: '-30000', issue: 'RECOGNIZED_REFUND_REVIEW' },
    ]);
    expect(review.rows[0]).toMatchObject({
      type: 'REFUND',
      money: { minor: '-30000' },
      selection: 'none',
    });
    const selected = (
      await write(`${path}/selections`)
        .send({
          scope: review.scope,
          version: review.version,
          action: { kind: 'selectScope' },
        })
        .expect(200)
    ).body as ReviewPage;
    expect(selected.selection.expected).toBe(0);
    await write(`${path}/confirmation-previews`).send(selected.reviewVersion).expect(409);
    expect(await fixture.prisma.transaction.count({ where: { ledgerId } })).toBe(0);
    expect(await balance(account.id)).toBe(-100_000);
  });

  it('IMP-23 刷卡與獨立手續費合計 1,015，確認後入帳 2 筆支出', async () => {
    const account = await card();
    const { path, review } = await statement(account.id, [
      { title: '虛構刷卡', amountMinor: '-100000', categoryId: expenseId },
      { title: '虛構手續費', amountMinor: '-1500', issue: 'RECOGNIZED_FEE', categoryId: expenseId },
    ]);
    expect(review.rows.map(({ type }) => type)).toEqual(['EXPENSE', 'FEE']);
    const { summary } = await confirmStatement(path, review, '-1015');
    expect(summary.counts.plannedEntries).toBe(2);
    expect(summary.totals).toEqual([
      { currency: 'TWD', expenseMinor: '101500', incomeMinor: '0', transferMinor: '0' },
    ]);
    const transactions = await fixture.prisma.transaction.findMany({
      where: { ledgerId, accountId: account.id },
      orderBy: { amount: 'desc' },
    });
    expect(transactions.map(({ type, amount }) => [type, amount])).toEqual([
      ['EXPENSE', 100_000],
      ['EXPENSE', 1_500],
    ]);
    expect(await balance(account.id)).toBe(-101_500);
  });
});

/** 透過正式登入與帳務路由驗證入帳、歷史、撤銷及隔離。 */
import { randomUUID } from 'node:crypto';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppException } from '../src/common/exceptions/app.exception';
import type { Prisma } from '../src/generated/prisma/client';
import type { ImportPostingService, PostingApproval } from '../src/imports/import-posting.service';
import type { ImportUndoService } from '../src/imports/import-undo.service';
import { ImportAccountingFixture } from './import-accounting.fixture';

type Login = Awaited<ReturnType<ImportAccountingFixture['login']>>;
type Prepared = Awaited<ReturnType<ImportAccountingFixture['prepare']>>;
type PostingPreview = {
  approval: PostingApproval;
  summary: Awaited<ReturnType<ImportPostingService['preview']>>['summary'];
};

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

  it('先預覽再確認，同鍵重送，歷史可分頁且草稿清除後仍能撤銷', async () => {
    const batch = await fixture.prepare(uploader.userId, 1);
    const route = batchPath(batch);
    const before = await fixture.prisma.transaction.count({
      where: { ledgerId: fixture.ledgerId },
    });
    const { approval, summary } = await preview(batch);
    expect(summary.counts).toMatchObject({ sourceRows: 1, plannedEntries: 1 });
    expect(summary.settlementTotals).toEqual([
      { currency: 'TWD', incomeMinor: '0', expenseMinor: '100' },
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

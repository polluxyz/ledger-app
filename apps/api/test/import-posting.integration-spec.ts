/** 驗證實際 PostgreSQL 入帳、SQLite 續辦及跨庫中斷。 */
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import type { Server } from 'node:http';
import { ValidationPipe, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AccountsService } from '../src/accounts/accounts.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { CategoriesService } from '../src/categories/categories.service';
import { AppException } from '../src/common/exceptions/app.exception';
import type { Prisma } from '../src/generated/prisma/client';
import { IdempotencyService } from '../src/idempotency/idempotency.service';
import { IMPORT_RELEASE_CONFIRMATION, manageImportPermit } from '../src/imports/import-boot-permit';
import { ImportIntakeController } from '../src/imports/import-intake.controller';
import { ImportIntakeService } from '../src/imports/import-intake.service';
import {
  ImportAccountingBatchController,
  ImportAccountingLedgerController,
} from '../src/imports/import-accounting.controller';
import { ImportAccountingService } from '../src/imports/import-accounting.service';
import { ImportPostingService, type PostingApproval } from '../src/imports/import-posting.service';
import { ImportStagingService } from '../src/imports/import-staging.service';
import { ImportStagingController } from '../src/imports/import-staging.controller';
import { PrismaService } from '../src/prisma/prisma.service';
import type { OwnerScope } from '../src/imports/import-staging.types';
import * as postingData from '../src/imports/import-posting-data';
import { postingCatalog, postingReferences } from '../src/imports/import-posting-data';
import {
  postingCandidateFields,
  postingDuplicateReferences,
} from '../src/imports/import-posting-duplicates';
import {
  catalogTargets,
  postingGroups,
  type PostingGroup,
} from '../src/imports/import-posting-plan';
import { reviewDigest } from '../src/imports/import-review-session-digest';
import { createStagedReviewSession } from '../src/imports/import-review-staging';
import { reviewRowView } from '../src/imports/import-review-view';
import { ImportReviewViewService } from '../src/imports/import-review-view.service';
import { ImportUndoService } from '../src/imports/import-undo.service';
import { ImportHistoryService } from '../src/imports/import-history.service';
import { convertImportTable, readLocalImportTable } from '../src/imports/import-table';
import { applyImportTableAssistMapping } from '../src/imports/import-table-assist-mapping';
import { readImportXlsx } from '../src/imports/import-xlsx';
import { xlsxAppRows, xlsxFixtureParts, zipFixture } from '../src/imports/import-xlsx.fixture-spec';
import { makePdf } from '../src/imports/import-test-pdf.fixture-spec';
import { DAY } from '../src/imports/import-staging.types';
import { transferProbe } from '../src/imports/import-transfer-probes';
import { LedgerPeopleService } from '../src/ledger-people/ledger-people.service';
import { SplitsService } from '../src/splits/splits.service';
import { TransactionsService } from '../src/transactions/transactions.service';
import { TransactionsController } from '../src/transactions/transactions.controller';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { deferred, holdLock, waitForBlockedQueries } from './concurrency-utils';
import type { ReconciliationReference } from '../src/imports/import-reconciliation.types';
import { ImportPostingFixture, postingSource } from './import-posting.fixture';

// 每案使用獨立暫存及虛構帳本，驗證確認後的正式資料。
describe('T10c 匯入確認（兩個實際資料庫，虛構來源）', () => {
  let fixture: ImportPostingFixture;

  // 啟動真實資料庫與發佈樣本各有獨立上限。案例本身沿用 Jest 預設上限。
  const preparationTimeout = 20_000;

  // 首次查詢會載入 Prisma 查詢引擎。每案都要啟動 SQLite 工作執行緒。
  beforeEach(async () => {
    fixture = new ImportPostingFixture();
    await fixture.start();
  }, preparationTimeout);

  afterEach(async () => {
    await fixture?.close();
  });

  const receiptPage = { filter: 'all', page: 1, documentId: '' } as const;

  const allTransfers = { filter: 'ALL' } as const;

  function transactionService() {
    const { prisma } = fixture;
    return new TransactionsService(
      prisma,
      new IdempotencyService(prisma),
      new LedgerPeopleService(prisma),
      new CategoriesService(prisma),
    );
  }

  async function ledgerState() {
    const { prisma, ledgerId, otherLedgerId, uploaderId, strangerId } = fixture;
    const [rows, accounts] = await Promise.all([
      prisma.transaction.findMany({ where: { ledgerId: { in: [ledgerId, otherLedgerId] } } }),
      prisma.account.findMany({ where: { userId: { in: [uploaderId, strangerId] } } }),
    ]);
    const { balances } = await new AccountsService(prisma).calculateBalances(accounts);
    return {
      transactions: Object.fromEntries(
        rows.map((row) => [
          row.id,
          {
            ledgerId: row.ledgerId,
            type: row.type,
            accountId: row.accountId,
            toAccountId: row.toAccountId,
            amount: row.amount,
            date: row.date,
            deleted: !!row.deletedAt,
          },
        ]),
      ),
      balances: Object.fromEntries(balances),
    };
  }

  type LedgerState = Awaited<ReturnType<typeof ledgerState>>;

  async function expectLedgerState(
    before: LedgerState,
    transactions: LedgerState['transactions'] = {},
    balanceDelta: LedgerState['balances'] = {},
  ) {
    expect(await ledgerState()).toEqual({
      transactions: { ...before.transactions, ...transactions },
      balances: Object.fromEntries(
        Object.entries(before.balances).map(([id, balance]) => [
          id,
          balance + (balanceDelta[id] ?? 0),
        ]),
      ),
    });
  }

  function transferRow(accountId: string, toAccountId: string, amount: number, date: string) {
    return {
      ledgerId: fixture.ledgerId,
      type: 'TRANSFER' as const,
      accountId,
      toAccountId,
      amount,
      date: new Date(date),
      deleted: false,
    };
  }

  async function publishTransferLeg({
    accountId,
    amount,
    date = '2026-02-01',
    categoryId,
    pdf,
    reference,
  }: {
    accountId: string;
    amount: number;
    date?: string;
    categoryId?: string;
    pdf?: Buffer;
    reference?: string;
  }) {
    const rows = [postingSource(1, amount), postingSource(2, amount, 'subtotal')];
    if (reference) rows[0]!.reference = reference;
    if (pdf) for (const row of rows) row.positions = [{ page: 1, row: row.ordinal }];
    return fixture.publish(
      {
        page: 1,
        rows,
        drafts: [
          {
            date,
            currency: 'TWD',
            amountMinor: String(amount),
            rowOrdinals: [1],
            issueCodes: [],
            candidateGroups: [
              fixture.match(accountId),
              ...(categoryId ? [fixture.categoryMatch(categoryId)] : []),
            ],
          },
        ],
      },
      pdf,
    );
  }

  async function transferLeg(
    input: Parameters<typeof publishTransferLeg>[0] & { otherAccountId?: string },
  ) {
    const { otherAccountId, amount } = input;
    const documentId = await publishTransferLeg(input);
    await fixture.control(documentId, 2);
    const session = fixture.posting.reviewSession();
    const before = await session.preview(fixture.scope, { ...allTransfers, documentId });
    const draftId = before.rows[0]!.draftIds[0]!;
    if (otherAccountId)
      await session.setType(
        fixture.scope,
        { ...allTransfers, documentId, version: before.version },
        {
          documentId,
          draftId,
          type: 'TRANSFER',
          flow: amount < 0 ? 'OUT' : 'IN',
          transferAccountId: otherAccountId,
        },
      );
    return { documentId, ordinal: 1, draftId };
  }

  async function formalTransfer(
    from: string,
    to: string,
    amount: number,
    date = '2026-02-04T00:00:00+08:00',
  ) {
    return transactionService().create(
      fixture.ledgerId,
      fixture.uploaderId,
      {
        type: 'TRANSFER',
        accountId: from,
        toAccountId: to,
        amount,
        date,
      },
      randomUUID(),
    );
  }

  async function savedLeg(target: { documentId: string; ordinal: number }) {
    const session = fixture.posting.reviewSession();
    const version = await session.preview(fixture.scope, {
      ...allTransfers,
      documentId: target.documentId,
    });
    return {
      session,
      request: { ...allTransfers, documentId: target.documentId, version: version.version },
      row: version.rows.find(({ ordinal }) => ordinal === target.ordinal)!,
    };
  }

  async function formalApi() {
    const { prisma, posting, uploaderId, root, generation } = fixture;
    const stage = fixture.stage();
    const intake = new ImportIntakeService(stage, prisma, {
      staging: { root: root!, generation, clock: () => fixture.now },
    });
    const history = new ImportHistoryService(prisma);
    const login = {
      canActivate(context: ExecutionContext) {
        const request = context.switchToHttp().getRequest<{
          headers: Record<string, string | undefined>;
          user: { sub: string };
        }>();
        request.user = {
          sub:
            request.headers['x-test-actor'] === 'second-editor' ? fixture.strangerId : uploaderId,
        };
        return true;
      },
    };
    const module = await Test.createTestingModule({
      controllers: [
        ImportIntakeController,
        ImportAccountingBatchController,
        ImportAccountingLedgerController,
        TransactionsController,
        ImportStagingController,
      ],
      providers: [
        { provide: ImportIntakeService, useValue: intake },
        {
          provide: ImportStagingService,
          useValue: { allows: stage.allows.bind(stage), collection: stage.collection.bind(stage) },
        },
        {
          provide: ImportAccountingService,
          useValue: new ImportAccountingService(posting, history),
        },
        { provide: ImportHistoryService, useValue: history },
        { provide: ImportPostingService, useValue: posting },
        { provide: ImportUndoService, useValue: new ImportUndoService(prisma) },
        { provide: TransactionsService, useValue: transactionService() },
        {
          provide: PrismaService,
          useValue: { ledgerMember: prisma.ledgerMember, ledger: prisma.ledger },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(login)
      .compile();
    const app = module.createNestApplication<INestApplication<Server>>();
    app.useGlobalGuards(login);
    app.useGlobalFilters(new AllExceptionsFilter());
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    const client = request(app.getHttpServer());
    const ledgerPath = `/api/ledgers/${fixture.ledgerId}`;
    const batchPath = (batchId = fixture.scope.batchId) =>
      `/api/ledgers/${fixture.scope.ledgerId}/import-batches/${batchId}`;
    type View = Awaited<ReturnType<ImportIntakeService['review']>>;
    const read = async (documentId?: string, filter?: View['scope']['filter']): Promise<View> =>
      (
        await client
          .get(`${batchPath()}/reviews`)
          .query({ ...(documentId && { documentId }), ...(filter && { filter }) })
          .expect(200)
      ).body as View;
    const apply = async (
      view: View,
      action: object,
      endpoint = 'decisions',
      status = 200,
    ): Promise<View> =>
      (
        await client
          .post(`${batchPath()}/${endpoint}`)
          .send({
            scope: view.scope,
            version: view.version,
            action,
          })
          .expect((response) => {
            if (response.status !== status)
              throw new Error(
                `預期 ${endpoint} 回 ${status}，實得 ${response.status}：${JSON.stringify(response.body)}`,
              );
          })
      ).body as View;
    const preview = async (view: View) =>
      (
        await client
          .post(`${batchPath()}/confirmation-previews`)
          .send(view.reviewVersion)
          .expect(200)
      ).body as Awaited<ReturnType<ImportAccountingService['preview']>>;
    const confirm = async (
      approval: PostingApproval,
      status = 201,
      key = randomUUID(),
      resume?: boolean,
    ) =>
      (
        await client
          .post(`${batchPath()}/confirmations`)
          .set('Idempotency-Key', key)
          .send({ ...approval, confirmed: true, ...(resume && { resume }) })
          .expect(status)
      ).body as Awaited<ReturnType<ImportPostingService['confirm']>>;
    const leg = async (input: Parameters<typeof publishTransferLeg>[0]) => {
      const documentId = await publishTransferLeg(input);
      const view = await read(documentId);
      const { id, title, date, amount, direction, account, category } = view.rows[0]!;
      await apply(view, {
        kind: 'edit',
        id,
        fields: {
          title,
          date,
          amount,
          direction,
          account,
          category,
          keepDuplicate: false,
          statementTotal: `${input.amount < 0 ? '-' : ''}${amount}`,
          statementReason: '已核對虛構帳單合計',
        },
      });
      const { items } = (await client.get(`${batchPath()}/drafts?limit=100`).expect(200)).body as {
        items: { documentId: string; id: string }[];
      };
      const draft = items.find((item) => item.documentId === documentId);
      expect(draft).toBeDefined();
      return { documentId, ordinal: 1, draftId: draft!.id };
    };
    const transfer = (from: string, to: string, amount: number, secondEditor = false) =>
      client
        .post(`${ledgerPath}/transactions`)
        .set('Idempotency-Key', randomUUID())
        .set('X-Test-Actor', secondEditor ? 'second-editor' : 'uploader')
        .send({
          type: 'TRANSFER',
          accountId: from,
          toAccountId: to,
          amount,
          date: '2026-02-04T00:00:00+08:00',
        });
    const remove = (transactionId: string) =>
      client
        .delete(`${ledgerPath}/transactions/${transactionId}`)
        .set('X-Test-Actor', 'second-editor')
        .expect(204);
    return {
      app,
      client,
      ledgerPath,
      batchPath,
      read,
      apply,
      preview,
      confirm,
      leg,
      transfer,
      remove,
    };
  }

  const pointerId = ({ documentId, ordinal }: { documentId: string; ordinal: number }) =>
    `${documentId}:${ordinal}`;

  async function makeSecondEditor() {
    await fixture.prisma.ledgerMember.update({
      where: { ledgerId_userId: { ledgerId: fixture.ledgerId, userId: fixture.strangerId } },
      data: { role: 'EDITOR' },
    });
  }

  it('正式控制器先標記一般支出並更正摘要，再將兩端配對入帳', async () => {
    const bank = await fixture.createAccount('虛構轉出帳戶');
    const card = await fixture.createAccount('虛構轉入帳戶', true);
    const expense = await fixture.createCategory('虛構支出');
    const income = await fixture.prisma.category.create({
      data: { ledgerId: fixture.ledgerId, name: '虛構收入', type: 'INCOME' },
    });
    const debit = await transferLeg({ accountId: bank.id, amount: -100, categoryId: expense.id });
    const credit = await transferLeg({ accountId: card.id, amount: 100, categoryId: income.id });
    const api = await formalApi();
    try {
      let view = await api.read(undefined, 'ready');
      const original = view.rows.find(({ id }) => id === pointerId(debit))!;
      expect(original).toMatchObject({ type: 'EXPENSE', status: 'ready' });
      expect(original.transferCandidates ?? []).toHaveLength(0);
      expect(view.rows.find(({ id }) => id === pointerId(credit))).toMatchObject({
        type: 'INCOME',
        status: 'ready',
      });
      view = await api.apply(view, {
        kind: 'setType',
        id: original.id,
        type: 'TRANSFER',
        flow: 'OUT',
      });
      expect(view.rows.some(({ id }) => id === original.id)).toBe(false);
      expect((await api.read()).rows.find(({ id }) => id === original.id)?.category).toBe('');
      await api.apply(view, {
        kind: 'edit',
        id: original.id,
        fields: {
          title: '虛構繳款更正摘要',
          date: original.date,
          amount: original.amount,
          direction: '轉帳',
          account: original.account,
          category: '',
          keepDuplicate: false,
        },
      });
      view = await api.read();
      const named = view.rows.find(({ id }) => id === original.id)!;
      expect(named).toMatchObject({ title: '虛構繳款更正摘要', type: 'TRANSFER' });
      expect(named.transferAccountId).toBeUndefined();
      expect(named.transferCandidates).toEqual([
        expect.objectContaining({ kind: 'PAIR', id: credit.draftId }),
      ]);
      view = await api.apply(view, {
        kind: 'pairTransfer',
        id: original.id,
        otherDraftId: credit.draftId,
      });
      view = await api.apply(
        view,
        {
          kind: 'selectGroup',
          id: original.id,
          selected: true,
        },
        'selections',
      );
      const { approval, summary } = await api.preview(view);
      expect(summary.entries).toMatchObject([
        {
          kind: 'TRANSFER',
          movements: [
            { accountId: bank.id, amountMinor: '-100' },
            { accountId: card.id, amountMinor: '100' },
          ],
        },
      ]);
      expect((await api.confirm(approval)).groups).toMatchObject([{ status: 'POSTED' }]);
      expect(await fixture.transactions()).toMatchObject([
        {
          type: 'TRANSFER',
          accountId: bank.id,
          toAccountId: card.id,
          title: '虛構繳款更正摘要',
          amount: 100,
        },
      ]);
    } finally {
      await api.app.close();
    }
  });

  it('正式配對拒絕其他帳本、其他批次、已略過與已入帳的目標', async () => {
    const bank = await fixture.createAccount('虛構銀行');
    const card = await fixture.createAccount('虛構卡片', true);
    const ownBatch = fixture.scope;
    const api = await formalApi();
    try {
      const posted = await api.leg({ accountId: card.id, amount: 100, reference: '已入帳繳款' });
      let view = await api.read(posted.documentId);
      view = await api.apply(view, {
        kind: 'setType',
        id: pointerId(posted),
        type: 'TRANSFER',
        flow: 'IN',
        transferAccountId: bank.id,
      });
      view = await api.apply(
        view,
        { kind: 'select', id: pointerId(posted), selected: true },
        'selections',
      );
      expect((await api.confirm((await api.preview(view)).approval)).groups).toMatchObject([
        { status: 'POSTED' },
      ]);
      const skipped = await api.leg({ accountId: card.id, amount: 100, reference: '略過繳款' });
      view = await api.read(skipped.documentId);
      expect(
        (await api.apply(view, { kind: 'skip', id: pointerId(skipped), skipped: true })).rows[0]
          ?.status,
      ).toBe('skipped');
      await fixture.newBatch();
      const anotherBatch = await api.leg({
        accountId: card.id,
        amount: 100,
        reference: '其他批次繳款',
      });
      await fixture.prisma.ledgerMember.create({
        data: { ledgerId: fixture.otherLedgerId, userId: fixture.uploaderId, role: 'EDITOR' },
      });
      await fixture.newBatch(fixture.otherLedgerId);
      const anotherLedger = await api.leg({
        accountId: card.id,
        amount: 100,
        reference: '其他帳本繳款',
      });
      fixture.scope = ownBatch;
      const debit = await api.leg({ accountId: bank.id, amount: -100, reference: '新的扣款' });
      view = await api.read(debit.documentId);
      view = await api.apply(view, {
        kind: 'setType',
        id: pointerId(debit),
        type: 'TRANSFER',
        flow: 'OUT',
      });
      const before = await fixture.stage().readReviewState(ownBatch);
      const expected = await api.apply(
        view,
        {
          kind: 'pairTransfer',
          id: pointerId(debit),
          otherDraftId: randomUUID(),
        },
        'decisions',
        400,
      );
      for (const target of [anotherLedger, anotherBatch, skipped, posted]) {
        const candidates = view.rows[0]?.transferCandidates ?? [];
        expect(candidates.some(({ id }) => id === target.draftId)).toBe(false);
        expect(
          await api.apply(
            view,
            {
              kind: 'pairTransfer',
              id: pointerId(debit),
              otherDraftId: target.draftId,
            },
            'decisions',
            400,
          ),
        ).toEqual(expected);
      }
      expect(await fixture.stage().readReviewState(ownBatch)).toEqual(before);
    } finally {
      await api.app.close();
    }
  });

  it('IMP-15、18：正式控制器列出日差、明選跨文件配對並入帳', async () => {
    const bank = await fixture.createAccount('虛構銀行');
    const card = await fixture.createAccount('虛構卡片', true);
    const cash = await fixture.createAccount('虛構收支帳戶');
    const category = await fixture.createCategory('虛構支出');
    const api = await formalApi();
    try {
      const debit = await api.leg({ accountId: bank.id, amount: -1500000, date: '2026-01-30' });
      const credits = [];
      // 同額候選是不同扣款的繳款列，沒有共用來源編號。
      for (const date of ['2026-01-30', '2026-02-02', '2026-02-04', '2026-02-05'])
        credits.push(
          await api.leg({ accountId: card.id, amount: 1500000, date, reference: `卡片-${date}` }),
        );
      const day = '2026-02-01';
      const expense = await api.leg({
        accountId: cash.id,
        categoryId: category.id,
        amount: -80,
        date: day,
      });
      await fixture.prisma.transaction.createMany({
        data: [
          [day, '同日支出'],
          ['2026-02-02', '隔日支出'],
        ].map(([date, title]) => ({
          ledgerId: fixture.ledgerId,
          creatorId: fixture.uploaderId,
          accountId: cash.id,
          type: 'EXPENSE',
          amount: 80,
          title,
          date: new Date(date!),
        })),
      });
      const ordinary = (await api.read(expense.documentId)).rows[0]!;
      expect(ordinary.duplicateReference).toContain('同日支出');
      expect(ordinary.duplicateReference).not.toContain('隔日支出');
      expect(ordinary.transferCandidates ?? []).toHaveLength(0);
      let view = await api.read(debit.documentId);
      view = await api.apply(view, {
        kind: 'setType',
        id: pointerId(debit),
        type: 'TRANSFER',
        flow: 'OUT',
      });
      expect(
        view.rows[0]?.transferCandidates
          ?.filter(({ kind }) => kind === 'PAIR')
          .map(({ id, dayGap }) => [id, dayGap]),
      ).toEqual([
        [credits[0]!.draftId, 0],
        [credits[1]!.draftId, 3],
        [credits[2]!.draftId, 5],
      ]);
      expect(view.selection.expected).toBe(0);
      const pair = {
        kind: 'pairTransfer',
        id: pointerId(debit),
        otherDraftId: credits[1]!.draftId,
      };
      await api.apply(view, { ...pair, otherDraftId: credits[3]!.draftId }, 'decisions', 400);
      const paired = await api.apply(view, pair);
      await api.apply(view, pair, 'decisions', 409);
      expect(paired.rows[0]?.groupMembers?.map(({ id }) => id)).toEqual(
        expect.arrayContaining([pointerId(debit), pointerId(credits[1]!)]),
      );
      expect(paired.selection.expected).toBe(0);
      const all = await api.read();
      const selected = await api.apply(
        all,
        { kind: 'selectGroup', id: pointerId(debit), selected: true },
        'selections',
      );
      const { approval, summary } = await api.preview(selected);
      expect(summary.entries).toMatchObject([
        {
          kind: 'TRANSFER',
          movements: [
            { accountId: bank.id, amountMinor: '-1500000' },
            { accountId: card.id, amountMinor: '1500000' },
          ],
        },
      ]);
      const total = {
        currency: 'TWD',
        incomeMinor: '0',
        expenseMinor: '0',
        transferMinor: '1500000',
      };
      expect(summary.totals).toEqual([total]);
      expect(summary.settlementTotals).toEqual([total]);
      const before = new Set((await fixture.transactions()).map(({ id }) => id));
      expect((await api.confirm(approval)).groups).toMatchObject([{ status: 'POSTED' }]);
      const transfers = (await fixture.transactions()).filter(({ id }) => !before.has(id));
      expect(transfers).toMatchObject([
        { type: 'TRANSFER', accountId: bank.id, toAccountId: card.id, amount: 1500000 },
      ]);
      expect(transfers.filter(({ type }) => type === 'INCOME' || type === 'EXPENSE')).toHaveLength(
        0,
      );
      expect(summary.totals[0]?.transferMinor).toBe(
        String(transfers.reduce((sum, { amount }) => sum + amount, 0)),
      );
      expect((await ledgerState()).balances).toMatchObject({
        [bank.id]: -1500000,
        [card.id]: 1500000,
      });
    } finally {
      await api.app.close();
    }
  });

  it.each(['IN', 'OUT'] as const)(
    'IMP-16、17：正式控制器單列 %s 入帳，下一批可只連結來源',
    async (flow) => {
      const bank = await fixture.createAccount('虛構銀行');
      const card = await fixture.createAccount('虛構卡片', true);
      const inbound = flow === 'IN';
      const api = await formalApi();
      try {
        const first = await api.leg({
          accountId: inbound ? card.id : bank.id,
          amount: inbound ? 1500000 : -1500000,
        });
        const firstScope = fixture.scope;
        const income = await fixture.prisma.category.create({
          data: { ledgerId: fixture.ledgerId, name: '虛構一般收入', type: 'INCOME' },
        });
        await fixture.newBatch();
        const secondScope = fixture.scope;
        const second = await api.leg({
          accountId: inbound ? bank.id : card.id,
          amount: inbound ? -1500000 : 1500000,
          categoryId: inbound ? undefined : income.id,
        });
        const secondSelect = { kind: 'select', id: pointerId(second), selected: true };
        if (!inbound) {
          const ordinary = await api.read();
          expect(ordinary.rows[0]).toMatchObject({
            status: 'ready',
            category: income.name,
            type: 'INCOME',
          });
          const selected = await api.apply(ordinary, secondSelect, 'selections');
          expect(selected.selection.expected).toBe(1);
          await api.apply(selected, { ...secondSelect, selected: false }, 'selections');
        }
        fixture.scope = firstScope;
        let view = await api.read();
        view = await api.apply(view, {
          kind: 'setType',
          id: pointerId(first),
          flow,
          type: 'TRANSFER',
          transferAccountId: inbound ? bank.id : card.id,
        });
        expect(view.rows[0]?.transfer).toMatchObject({
          kind: 'ACCOUNT',
          from: bank.name,
          to: card.name,
        });
        const bulk = await api.apply(view, { kind: 'selectScope' }, 'selections');
        expect(bulk.selection.expected).toBe(0);
        view = await api.apply(
          bulk,
          { kind: 'select', id: pointerId(first), selected: true },
          'selections',
        );
        const firstPreview = await api.preview(view);
        expect(firstPreview.summary.entries[0]?.movements).toEqual([
          { accountId: bank.id, amountMinor: '-1500000' },
          { accountId: card.id, amountMinor: '1500000' },
        ]);
        const created = await api.confirm(firstPreview.approval);
        const createdPath = api.batchPath();
        const transactions = await fixture.transactions();
        expect(transactions).toMatchObject([
          { type: 'TRANSFER', accountId: bank.id, toAccountId: card.id, amount: 1500000 },
        ]);
        const [original] = transactions;
        const afterFirstPosting = await ledgerState();
        expect(afterFirstPosting.balances).toEqual({ [bank.id]: -1500000, [card.id]: 1500000 });
        fixture.scope = secondScope;
        view = await api.read();
        if (inbound)
          view = await api.apply(view, {
            kind: 'setType',
            id: pointerId(second),
            type: 'TRANSFER',
            flow: 'OUT',
          });
        expect(view.rows[0]?.transferCandidates).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: original!.id, canLink: true })]),
        );
        expect(view.rows[0]?.selection).toBe('none');
        await api.apply(view, secondSelect, 'selections', 400);
        view = await api.apply(view, {
          kind: 'linkTransfer',
          id: pointerId(second),
          existingId: original!.id,
        });
        view = await api.apply(
          view,
          { kind: 'select', id: pointerId(second), selected: true },
          'selections',
        );
        const link = await api.preview(view);
        expect(link.summary.entries).toHaveLength(0);
        expect(link.summary.totals).toEqual([]);
        expect(link.summary.settlementTotals).toEqual([]);
        expect(link.summary.links).toMatchObject([{ transactionId: original!.id }]);
        const linked = await api.confirm(link.approval);
        expect(await fixture.transactions()).toHaveLength(1);
        await expectLedgerState(afterFirstPosting);
        await api.client
          .get(`${api.ledgerPath}/transactions/${original!.id}/import-sources`)
          .expect(200)
          .expect((response) => {
            const sources = response.body as Awaited<ReturnType<ImportHistoryService['sources']>>;
            expect(sources.map(({ source }) => source.documentId).sort()).toEqual(
              [first.documentId, second.documentId].sort(),
            );
          });
        for (const [path, confirmationId] of [
          [createdPath, created.confirmationId],
          [api.batchPath(), linked.confirmationId],
        ]) {
          const response = await api.client
            .post(`${path}/undo-previews`)
            .send({ confirmationId })
            .expect(200);
          expect(response.body).toMatchObject({ groups: [{ eligible: false }] });
        }
      } finally {
        await api.app.close();
      }
    },
  );

  it.each(['撤銷', '改金額'] as const)(
    'IMP-19、26：正式控制器拒絕同批連結，交易%s後恢復待核對',
    async (change) => {
      const from = await fixture.createAccount('虛構銀行');
      const to = await fixture.createAccount('虛構卡片', true);
      const stranger = await fixture.prisma.account.create({
        data: { userId: fixture.strangerId, name: '虛構他人帳戶', type: 'CASH' },
      });
      const temporary = await fixture.createTemporaryAccount();
      const api = await formalApi();
      try {
        const first = await api.leg({ accountId: from.id, amount: -100 });
        let view = await api.read();
        const base = { kind: 'setType', id: pointerId(first), flow: 'OUT', type: 'TRANSFER' };
        expect(view.accountOptions?.map(({ id }) => id)).toEqual(
          expect.arrayContaining([from.id, to.id]),
        );
        const empty = await ledgerState();
        for (const account of [stranger, temporary]) {
          expect(view.accountOptions?.map(({ id }) => id)).not.toContain(account.id);
          await api.apply(view, { ...base, transferAccountId: account.id }, 'decisions', 400);
          await expectLedgerState(empty);
        }
        view = await api.apply(view, { ...base, transferAccountId: to.id });
        view = await api.apply(
          view,
          { kind: 'select', id: pointerId(first), selected: true },
          'selections',
        );
        const { approval } = await api.preview(view);
        const posted = await api.confirm(approval);
        const [created] = await fixture.transactions();
        const hidden = await fixture.prisma.transaction.createManyAndReturn({
          data: [
            { ledgerId: fixture.otherLedgerId, accountId: from.id },
            { ledgerId: fixture.ledgerId, accountId: stranger.id },
            { ledgerId: fixture.ledgerId, accountId: temporary.id },
          ].map((data) => ({
            ...data,
            creatorId: fixture.uploaderId,
            type: 'TRANSFER',
            toAccountId: to.id,
            amount: 100,
            date: new Date('2026-02-01'),
          })),
        });
        const second = await api.leg({ accountId: to.id, amount: 100 });
        view = await api.read(second.documentId);
        const select = { kind: 'select', id: pointerId(second), selected: true };
        const assertBlocked = async () => {
          const before = await ledgerState();
          await api.apply(view, select, 'selections', 400);
          await expectLedgerState(before);
          await api.client
            .post(`${api.batchPath()}/confirmation-previews`)
            .send(view.reviewVersion)
            .expect(409);
          await expectLedgerState(before);
          expect((await fixture.counts()).groups).toBe(1);
        };
        expect(view.rows[0]?.transferCandidates).toEqual([
          expect.objectContaining({ id: created!.id, canLink: false, canSkipDuplicate: true }),
        ]);
        const beforeSkip = await ledgerState();
        for (const { id } of [created!, ...hidden]) {
          await api.apply(
            view,
            { kind: 'linkTransfer', id: pointerId(second), existingId: id },
            'decisions',
            400,
          );
          await expectLedgerState(beforeSkip);
        }
        await assertBlocked();
        view = await api.apply(view, {
          kind: 'skip',
          id: pointerId(second),
          skipped: true,
          existingId: created!.id,
        });
        expect(view.rows[0]?.status).toBe('skipped');
        await expectLedgerState(beforeSkip);
        await assertBlocked();
        const prior = beforeSkip.transactions[created!.id]!;
        if (change === '改金額') {
          await api.client
            .patch(`${api.ledgerPath}/transactions/${created!.id}`)
            .send({ amount: 101 })
            .expect(200);
          await expectLedgerState(
            beforeSkip,
            { [created!.id]: { ...prior, amount: 101 } },
            {
              [from.id]: -1,
              [to.id]: 1,
            },
          );
        } else {
          const undo = (
            await api.client
              .post(`${api.batchPath()}/undo-previews`)
              .send({ confirmationId: posted.confirmationId })
              .expect(200)
          ).body as Awaited<ReturnType<ImportUndoService['preview']>>;
          await api.client
            .post(`${api.batchPath()}/undos`)
            .set('Idempotency-Key', randomUUID())
            .send({ ...undo.approval, confirmed: true })
            .expect(201);
          await expectLedgerState(
            beforeSkip,
            { [created!.id]: { ...prior, deleted: true } },
            {
              [from.id]: 100,
              [to.id]: -100,
            },
          );
        }
        view = await api.read(second.documentId);
        expect(view.rows[0]?.status).toBe('match');
        expect(view.selection.expected).toBe(0);
        await assertBlocked();
        await fixture.prisma.ledgerMember.update({
          where: { ledgerId_userId: { ledgerId: fixture.ledgerId, userId: fixture.uploaderId } },
          data: { role: 'VIEWER' },
        });
        const afterChange = await ledgerState();
        await api.client.get(`${api.batchPath()}/reviews`).expect(403);
        await expectLedgerState(afterChange);
        await api.apply(
          view,
          { kind: 'pairTransfer', id: pointerId(second), otherDraftId: first.draftId },
          'decisions',
          403,
        );
        await expectLedgerState(afterChange);
      } finally {
        await api.app.close();
      }
    },
  );

  it('IMP-20：正式確認中斷後用同一鍵續辦，已提交的轉帳不重記', async () => {
    const bank = await fixture.createAccount('虛構銀行');
    const card = await fixture.createAccount('虛構卡片', true);
    const api = await formalApi();
    try {
      const rows = [
        await api.leg({
          accountId: bank.id,
          amount: -100,
          date: '2026-02-01',
          reference: '扣款甲',
        }),
        await api.leg({
          accountId: bank.id,
          amount: -100,
          date: '2026-02-04',
          reference: '扣款乙',
        }),
      ];
      let view = await api.read();
      for (const row of rows)
        view = await api.apply(view, {
          kind: 'setType',
          id: pointerId(row),
          type: 'TRANSFER',
          flow: 'OUT',
          transferAccountId: card.id,
        });
      for (const row of rows)
        view = await api.apply(
          view,
          { kind: 'select', id: pointerId(row), selected: true },
          'selections',
        );
      const { approval, summary } = await api.preview(view);
      const before = await ledgerState();
      fixture.interrupt('afterCommit');
      const key = randomUUID();
      await api.confirm(approval, 500, key);
      expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 1 });
      const interrupted = await ledgerState();
      const replay = await api.confirm(approval, 201, key);
      const firstPosted = replay.groups[0]!;
      if (firstPosted.status !== 'POSTED') throw new Error('第一組應已提交');
      const [firstId] = firstPosted.transactionIds;
      await expectLedgerState(
        before,
        { [firstId!]: transferRow(bank.id, card.id, 100, summary.entries[0]!.date) },
        {
          [bank.id]: -100,
          [card.id]: 100,
        },
      );
      await expectLedgerState(interrupted);
      const result = await api.confirm(approval, 201, key, true);
      expect(result.groups).toMatchObject([{ status: 'POSTED' }, { status: 'POSTED' }]);
      expect(await fixture.counts()).toMatchObject({ transactions: 2, groups: 2, claims: 2 });
    } finally {
      await api.app.close();
    }
  });

  it('IMP-20：正式送出遇到新轉入候選而停止，重預覽後只入帳一筆', async () => {
    const from = await fixture.createAccount('虛構銀行');
    const to = await fixture.createAccount('虛構卡片', true);
    const alternate = await fixture.createAccount('虛構另一銀行');
    await makeSecondEditor();
    const api = await formalApi();
    try {
      const row = await api.leg({ accountId: to.id, amount: 100 });
      let view = await api.read();
      view = await api.apply(view, {
        kind: 'setType',
        id: pointerId(row),
        type: 'TRANSFER',
        flow: 'IN',
        transferAccountId: from.id,
      });
      view = await api.apply(
        view,
        { kind: 'select', id: pointerId(row), selected: true },
        'selections',
      );
      const first = await api.preview(view);
      const before = await ledgerState();
      let candidate: string | undefined;
      fixture.at('beforeGroupLock', async () => {
        candidate = (
          (await api.transfer(alternate.id, to.id, 100).expect(201)).body as { id: string }
        ).id;
      });
      expect((await api.confirm(first.approval)).groups).toMatchObject([
        { status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' },
      ]);
      expect(await fixture.counts()).toMatchObject({ groups: 0 });
      await expectLedgerState(
        before,
        {
          [candidate!]: transferRow(alternate.id, to.id, 100, '2026-02-04T00:00:00+08:00'),
        },
        { [alternate.id]: -100, [to.id]: 100 },
      );
      await api.remove(candidate!);
      await expectLedgerState(before, {
        [candidate!]: {
          ...transferRow(alternate.id, to.id, 100, '2026-02-04T00:00:00+08:00'),
          deleted: true,
        },
      });
      const second = await api.preview(view);
      expect(second.approval.previewId).not.toBe(first.approval.previewId);
      expect((await api.confirm(second.approval)).groups).toMatchObject([{ status: 'POSTED' }]);
      expect((await fixture.transactions()).filter(({ deletedAt }) => !deletedAt)).toHaveLength(1);
    } finally {
      await api.app.close();
    }
  });

  it.each(['新增', '刪除'] as const)(
    'IMP-20：正式預覽後、確認前另一請求%s轉入候選，整批新增 0 筆',
    async (change) => {
      const from = await fixture.createAccount('虛構匯入銀行');
      const other = await fixture.createAccount('虛構候選銀行');
      const to = await fixture.createAccount('虛構卡片', true);
      await makeSecondEditor();
      const api = await formalApi();
      try {
        const credit = await api.leg({ accountId: to.id, amount: 100 });
        const addCandidate = async () =>
          (await api.transfer(other.id, to.id, 100).expect(201)).body as { id: string };
        if (change === '新增') {
          const empty = await ledgerState();
          const denied = await api.transfer(other.id, to.id, 100, true).expect(404);
          expect(denied.body).toMatchObject({ errorCode: 'NOT_FOUND' });
          await expectLedgerState(empty);
        }
        const prior = change === '刪除' ? await addCandidate() : undefined;
        const id = pointerId(credit);
        let view = await api.apply(await api.read(), {
          kind: 'setType',
          id,
          type: 'TRANSFER',
          flow: 'IN',
          transferAccountId: from.id,
        });
        if (prior) {
          expect(view.rows[0]?.transferCandidates).toEqual(
            expect.arrayContaining([expect.objectContaining({ id: prior.id })]),
          );
          const { title, date, amount, account, category } = view.rows[0]!;
          view = await api.apply(view, {
            kind: 'edit',
            id,
            fields: {
              title,
              date,
              amount,
              account,
              category,
              direction: '轉帳',
              keepDuplicate: true,
            },
          });
        }
        view = await api.apply(view, { kind: 'select', id, selected: true }, 'selections');
        const { approval } = await api.preview(view);
        const before = await ledgerState();
        const candidate = prior ?? (await addCandidate());
        if (prior) await api.remove(prior.id);
        expect(await api.confirm(approval, 409)).toMatchObject({
          errorCode: 'IMPORT_SNAPSHOT_CHANGED',
        });
        expect(await fixture.counts()).toMatchObject({ groups: 0, sourceLinks: 0 });
        const amount = prior ? -100 : 100;
        await expectLedgerState(
          before,
          {
            [candidate.id]: {
              ...transferRow(other.id, to.id, 100, '2026-02-04T00:00:00+08:00'),
              deleted: !!prior,
            },
          },
          { [other.id]: -amount, [to.id]: amount },
        );
      } finally {
        await api.app.close();
      }
    },
  );

  it.each(['CSV', 'PDF'] as const)(
    'IMP-21：正式控制器逐一切換 %s 的 5 種交易種類',
    async (sourceType) => {
      const bank = await fixture.createAccount('虛構銀行');
      const card = await fixture.createAccount('虛構卡片', true);
      const expense = await fixture.createCategory('房租');
      const income = await fixture.prisma.category.create({
        data: { ledgerId: fixture.ledgerId, name: '虛構收入', type: 'INCOME' },
      });
      const pdf = sourceType === 'PDF' ? makePdf([{}]) : undefined;
      const api = await formalApi();
      try {
        const debit = await api.leg({
          accountId: bank.id,
          amount: -100,
          categoryId: expense.id,
          pdf,
        });
        const credit = await api.leg({
          accountId: card.id,
          amount: 100,
          categoryId: income.id,
          pdf,
        });
        const options = [
          { type: 'EXPENSE', flow: 'OUT', categoryId: expense.id },
          { type: 'INCOME', flow: 'IN', categoryId: income.id },
          { type: 'TRANSFER', flow: 'OUT', transferAccountId: card.id },
          { type: 'REFUND', flow: 'IN', categoryId: income.id },
          { type: 'FEE', flow: 'OUT', categoryId: expense.id },
        ] as const;
        const change = (id: string, entry: (typeof options)[number]) => ({
          kind: 'setType',
          id,
          ...entry,
        });
        for (const end of [debit, credit]) {
          let view = await api.read();
          view = await api.apply(view, {
            kind: 'setType',
            id: pointerId(debit),
            type: 'TRANSFER',
            flow: 'OUT',
          });
          view = await api.apply(view, {
            kind: 'pairTransfer',
            id: pointerId(debit),
            otherDraftId: credit.draftId,
          });
          for (const leg of [debit, credit])
            view = await api.apply(view, { kind: 'reviewIndividually', id: pointerId(leg) });
          const reviews = async () =>
            (await fixture.stage().readReviewState(fixture.scope)).decisions.filter(
              ({ decisionKind }) => decisionKind === 'REVIEWED',
            );
          expect(await reviews()).toHaveLength(2);
          view = await api.apply(
            view,
            { kind: 'selectGroup', id: pointerId(debit), selected: true },
            'selections',
          );
          expect(view.selection.expected).toBe(1);
          const changed = await api.apply(view, change(pointerId(end), options[0]));
          expect(changed.rows.find(({ id }) => id === pointerId(end))?.type).toBe('EXPENSE');
          expect(changed.rows.every(({ transfer }) => transfer?.kind !== 'PAIR')).toBe(true);
          expect(changed.selection.selected).toBe(0);
          expect(await reviews()).toHaveLength(0);
        }
        let view = await api.read();
        const id = pointerId(debit);
        for (const previous of options)
          for (const next of options) {
            view = await api.apply(view, change(id, previous));
            view = await api.apply(view, change(id, next));
            const row = view.rows.find((item) => item.id === id)!;
            expect(row).toMatchObject({ type: next.type, flow: next.flow });
            expect(row.transferAccountId).toBe(next.type === 'TRANSFER' ? card.id : undefined);
            expect(row.category).toBe(
              next.type === 'TRANSFER' ? '' : next.flow === 'OUT' ? expense.name : income.name,
            );
          }
        view = await api.apply(view, change(id, options[0]));
        await api.apply(view, { ...change(id, options[0]), flow: 'IN' }, 'decisions', 400);
        view = await api.read();
        const row = view.rows.find((item) => item.id === id)!;
        expect(row).toMatchObject({ type: 'EXPENSE', money: { minor: '-100' }, category: '房租' });
        await api.apply(
          view,
          {
            kind: 'edit',
            id,
            fields: {
              title: row.title,
              account: row.account,
              amount: row.amount,
              category: row.category,
              date: row.date,
              direction: '轉帳',
              keepDuplicate: false,
            },
          },
          'decisions',
          400,
        );
        expect(await fixture.transactions()).toHaveLength(0);
      } finally {
        await api.app.close();
      }
    },
    25_000,
  );

  it('IMP-17、27：一般收入連結前批轉帳，重啟後餘額相同且兩批都不能撤銷', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const original = await transferLeg({
      accountId: from.id,
      amount: -1500000,
      otherAccountId: to.id,
    });
    const createdScope = { ...fixture.scope };
    const created = await fixture.confirm(await fixture.pick([original]));
    const transactionId = (await fixture.transactions())[0]!.id;
    const before = await ledgerState();
    expect(before.balances).toEqual({ [from.id]: -1500000, [to.id]: 1500000 });
    await fixture.newBatch();
    const income = await fixture.prisma.category.create({
      data: { ledgerId: fixture.ledgerId, name: '虛構收入', type: 'INCOME' },
    });
    const credit = await transferLeg({
      accountId: to.id,
      amount: 1500000,
      date: '2026-02-04',
      categoryId: income.id,
    });
    const pending = await savedLeg(credit);
    expect(pending.row.existingTransferCandidates).toEqual([transactionId]);
    expect(pending.row.status).toBe('DUPLICATE');
    await pending.session.linkTransfer(fixture.scope, pending.request, {
      ...credit,
      existingId: transactionId,
    });
    await fixture.restart();
    const preview = await fixture.pick([credit]);
    expect(preview.summary.counts).toMatchObject({ linkOnly: 1, plannedEntries: 0 });
    const linked = await fixture.confirm(preview);
    expect(linked.groups).toMatchObject([{ status: 'POSTED', transactionIds: [transactionId] }]);
    expect(await fixture.transactions()).toHaveLength(1);
    await expectLedgerState(before);
    const history = new ImportHistoryService(fixture.prisma);
    expect(await history.sources(fixture.uploaderId, fixture.ledgerId, transactionId)).toHaveLength(
      2,
    );
    const undo = new ImportUndoService(fixture.prisma);
    for (const [scope, id] of [
      [createdScope, created.confirmationId],
      [fixture.scope, linked.confirmationId],
    ] as const)
      expect((await undo.preview(fixture.uploaderId, scope, id!)).groups).toMatchObject([
        { eligible: false },
      ]);
  });

  it.each(['撤銷', '刪除', '改金額'] as const)(
    'IMP-19、27：同批轉帳略過可續辦，原交易%s後回待核對',
    async (change) => {
      const from = await fixture.createAccount('付款');
      const to = await fixture.createAccount('信用卡', true);
      if (change === '改金額') await fixture.createTemporaryAccount();
      let api = await formalApi();
      try {
        const debit = await api.leg({ accountId: from.id, amount: -100 });
        let view = await api.apply(await api.read(), {
          kind: 'setType',
          id: pointerId(debit),
          type: 'TRANSFER',
          flow: 'OUT',
          transferAccountId: to.id,
        });
        view = await api.apply(
          view,
          { kind: 'select', id: pointerId(debit), selected: true },
          'selections',
        );
        const created = await api.confirm((await api.preview(view)).approval);
        const [prior] = await fixture.transactions();
        const credit = await api.leg({ accountId: to.id, amount: 100, date: '2026-02-04' });
        const creditId = pointerId(credit);
        const select = { kind: 'select', id: creditId, selected: true };
        const before = await ledgerState();
        view = await api.read(credit.documentId);
        expect(view.rows[0]?.transferCandidates?.map(({ id }) => id)).toEqual([prior!.id]);
        await api.apply(
          view,
          { kind: 'linkTransfer', id: creditId, existingId: prior!.id },
          'decisions',
          400,
        );
        await expectLedgerState(before);
        await api.apply(view, select, 'selections', 400);
        await expectLedgerState(before);
        await api.apply(view, { kind: 'skip', id: creditId, skipped: true, existingId: prior!.id });
        await expectLedgerState(before);
        await api.app.close();
        await fixture.restart();
        api = await formalApi();
        view = await api.read(credit.documentId);
        expect(view.rows[0]?.status).toBe('skipped');
        await api.apply(view, select, 'selections', 400);
        await expectLedgerState(before);
        if (change === '撤銷') {
          const undo = (
            await api.client
              .post(api.batchPath() + '/undo-previews')
              .send({ confirmationId: created.confirmationId })
              .expect(200)
          ).body as { approval: object };
          await api.client
            .post(api.batchPath() + '/undos')
            .set('Idempotency-Key', randomUUID())
            .send({ ...undo.approval, confirmed: true })
            .expect(201);
        } else if (change === '刪除') {
          await api.client.delete(api.ledgerPath + '/transactions/' + prior!.id).expect(204);
        } else {
          await api.client
            .patch(api.ledgerPath + '/transactions/' + prior!.id)
            .send({ amount: 101 })
            .expect(200);
        }
        const edited = change === '改金額';
        const delta = edited ? 1 : -100;
        await expectLedgerState(
          before,
          {
            [prior!.id]: {
              ...before.transactions[prior!.id]!,
              amount: edited ? 101 : 100,
              deleted: !edited,
            },
          },
          { [from.id]: -delta, [to.id]: delta },
        );
        const changed = await ledgerState();
        const reopened = (await savedLeg(credit)).row;
        expect(reopened.issues).toContain('TRANSFER_DUPLICATE_CHANGED');
        view = await api.read(credit.documentId);
        await api.apply(view, select, 'selections', 400);
        await expectLedgerState(changed);
        expect((await fixture.counts()).groups).toBe(1);
      } finally {
        await api.app.close();
      }
    },
  );

  it.each(['afterLock', 'beforeGroupLock'] as const)(
    'IMP-20：%s 新增只符合轉入端的候選後匯入 0 筆',
    async (point) => {
      const from = await fixture.createAccount('付款');
      const to = await fixture.createAccount('信用卡', true);
      const income = await fixture.prisma.category.create({
        data: { ledgerId: fixture.ledgerId, name: '虛構收入', type: 'INCOME' },
      });
      const credit = await transferLeg({ accountId: to.id, amount: 100, categoryId: income.id });
      expect((await savedLeg(credit)).row.existingTransferCandidates).toEqual([]);
      const preview = await fixture.pick([credit]);
      const before = await ledgerState();
      let candidate: string | undefined;
      fixture.at(point, async () => {
        candidate = (await formalTransfer(from.id, to.id, 100)).id;
      });
      if (point === 'afterLock')
        await expect(fixture.confirm(preview)).rejects.toMatchObject({
          errorCode: 'IMPORT_SNAPSHOT_CHANGED',
        });
      else
        expect((await fixture.confirm(preview)).groups).toMatchObject([
          {
            status: 'FAILED',
            code: 'IMPORT_MATCH_CONFLICT',
          },
        ]);
      expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 0 });
      await expectLedgerState(
        before,
        {
          [candidate!]: transferRow(from.id, to.id, 100, '2026-02-04T00:00:00+08:00'),
        },
        { [from.id]: -100, [to.id]: 100 },
      );
    },
  );

  it.each(['改日期', '刪除'] as const)(
    'IMP-20：已核對的轉入候選在各組鎖前%s會停止',
    async (change) => {
      const from = await fixture.createAccount('付款');
      const to = await fixture.createAccount('信用卡', true);
      await makeSecondEditor();
      const api = await formalApi();
      try {
        const prior = (await api.transfer(from.id, to.id, 100).expect(201)).body as { id: string };
        const credit = await api.leg({ accountId: to.id, amount: 100 });
        const id = pointerId(credit);
        let view = await api.apply(await api.read(), {
          kind: 'setType',
          id,
          type: 'TRANSFER',
          flow: 'IN',
          transferAccountId: from.id,
        });
        const { title, date, amount, account, category } = view.rows[0]!;
        view = await api.apply(view, {
          kind: 'edit',
          id,
          fields: {
            title,
            date,
            amount,
            account,
            category,
            direction: '轉帳',
            keepDuplicate: true,
          },
        });
        view = await api.apply(view, { kind: 'select', id, selected: true }, 'selections');
        const { approval } = await api.preview(view);
        if (change === '改日期')
          await fixture.prisma.account.create({
            data: { userId: fixture.strangerId, name: '虛構編輯者臨時帳戶', isTemporary: true },
          });
        const before = await ledgerState();
        fixture.at('beforeGroupLock', async () => {
          if (change === '刪除') await api.remove(prior.id);
          else
            await api.client
              .patch(`${api.ledgerPath}/transactions/${prior.id}`)
              .set('X-Test-Actor', 'second-editor')
              .send({ date: '2026-03-01T00:00:00.000Z' })
              .expect(200);
        });
        expect((await api.confirm(approval)).groups).toMatchObject([
          { status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' },
        ]);
        expect((await fixture.counts()).groups).toBe(0);
        await expectLedgerState(
          before,
          {
            [prior.id]: {
              ...before.transactions[prior.id]!,
              ...(change === '刪除' ? { deleted: true } : { date: new Date('2026-03-01') }),
            },
          },
          change === '刪除' ? { [from.id]: 100, [to.id]: -100 } : {},
        );
      } finally {
        await api.app.close();
      }
    },
  );

  it('B5：候選恢復後重新預覽可送出，舊編號仍遭拒', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('收款');
    const debit = await transferLeg({ accountId: from.id, amount: -100, otherAccountId: to.id });
    const preview = await fixture.pick([debit]);
    const before = await ledgerState();
    let duplicateId: string | undefined;
    fixture.at('beforeGroupLock', async () => {
      duplicateId = (await formalTransfer(from.id, to.id, 100)).id;
    });
    expect((await fixture.confirm(preview)).groups).toMatchObject([
      { status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' },
    ]);
    await expect(fixture.confirm(preview)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    await transactionService().remove(fixture.ledgerId, duplicateId!);
    await expectLedgerState(before, {
      [duplicateId!]: {
        ...transferRow(from.id, to.id, 100, '2026-02-04T00:00:00+08:00'),
        deleted: true,
      },
    });
    const fresh = await fixture.posting.preview(fixture.uploaderId, fixture.scope, preview.review);
    expect(fresh.previewId).not.toBe(preview.previewId);
    await expect(fixture.confirm(preview)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    expect((await fixture.confirm(fresh)).groups).toMatchObject([{ status: 'POSTED' }]);
    expect(await fixture.counts()).toMatchObject({ transactions: 2, groups: 1 });
    expect(
      (await fixture.transactions()).filter(({ deletedAt }) => deletedAt === null),
    ).toHaveLength(1);
  });

  it.each(['IN', 'OUT'] as const)('C5：%s 候選跨月且以台灣午夜界定第 5 天', async (flow) => {
    const main = await fixture.createAccount('來源帳戶');
    const chosen = await fixture.createAccount('選定對方');
    const different = await fixture.createAccount('既有交易的對方');
    const target = await transferLeg({
      accountId: main.id,
      otherAccountId: chosen.id,
      amount: flow === 'IN' ? 100 : -100,
    });
    const [from, to] = flow === 'IN' ? [different.id, main.id] : [main.id, different.id];
    const previousSix = await formalTransfer(from, to, 100, '2026-01-26T15:59:59.999Z');
    const previousFive = await formalTransfer(from, to, 100, '2026-01-26T16:00:00.000Z');
    const nextFive = await formalTransfer(from, to, 100, '2026-02-06T15:59:59.999Z');
    const nextSix = await formalTransfer(from, to, 100, '2026-02-06T16:00:00.000Z');
    const hits = (await savedLeg(target)).row.existingTransferCandidates;
    expect(hits).toHaveLength(2);
    expect(hits).toEqual(expect.arrayContaining([previousFive.id, nextFive.id]));
    expect(hits).not.toContain(previousSix.id);
    expect(hits).not.toContain(nextSix.id);
  });

  it('B2：外幣轉帳用台幣結算額比對，鎖內重查採用同一金額', async () => {
    const from = await fixture.createAccount('外幣來源');
    const to = await fixture.createAccount('台幣帳戶');
    const amountMinor = '-3000';
    const documentId = await fixture.publish({
      page: 1,
      rows: [{ ...postingSource(1, Number(amountMinor)), currency: 'USD' }],
      drafts: [
        {
          date: '2026-02-01',
          currency: 'USD',
          amountMinor,
          rowOrdinals: [1],
          issueCodes: [],
          candidateGroups: [fixture.match(from.id)],
        },
      ],
    });
    await fixture.decide({
      kind: 'CONTROL',
      documentId,
      origin: 'MANUAL',
      reason: '虛構外幣來源合計',
      control: { kind: 'NET', currency: 'USD', expectedMinor: amountMinor },
    });
    const before = await savedLeg({ documentId, ordinal: 1 });
    const target = { documentId, ordinal: 1, draftId: before.row.draftIds[0]! };
    const prior = await formalTransfer(from.id, to.id, 91_000);
    expect((await savedLeg(target)).row.existingTransferCandidates).toEqual([]);
    await fixture.decide({
      ...target,
      kind: 'DETAIL',
      detail: { settlement: { currency: 'TWD', amountMinor: '-91000' } },
    });
    const current = await savedLeg(target);
    await current.session.setType(fixture.scope, current.request, {
      ...target,
      type: 'TRANSFER',
      flow: 'OUT',
      transferAccountId: to.id,
    });
    expect((await savedLeg(target)).row.existingTransferCandidates).toEqual([prior.id]);
    await fixture.decide({ ...target, kind: 'DUPLICATE', keep: true });
    const approval = await fixture.pick([target]);
    const beforeDelete = await ledgerState();
    fixture.at('beforeGroupLock', () => transactionService().remove(fixture.ledgerId, prior.id));
    expect((await fixture.confirm(approval)).groups).toMatchObject([
      { status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' },
    ]);
    await expectLedgerState(
      beforeDelete,
      { [prior.id]: { ...beforeDelete.transactions[prior.id]!, deleted: true } },
      { [from.id]: 91_000, [to.id]: -91_000 },
    );
  });

  it.each(['金額', '日期', '種類', '略過'] as const)(
    'C5：連結後改%s，另一列可連結原交易',
    async (change) => {
      const from = await fixture.createAccount('付款');
      const to = await fixture.createAccount('收款');
      const prior = await formalTransfer(from.id, to.id, 100);
      const first = await transferLeg({ accountId: to.id, amount: 100 });
      const opening = await savedLeg(first);
      await opening.session.linkTransfer(fixture.scope, opening.request, {
        ...first,
        existingId: prior.id,
      });
      expect((await savedLeg(first)).row.selectable.explicit).toBe(true);
      if (change === '略過') await fixture.decide({ ...first, kind: 'SKIP', skipped: true });
      else if (change === '種類') {
        const current = await savedLeg(first);
        await current.session.setType(fixture.scope, current.request, {
          ...first,
          type: 'FEE',
          flow: 'OUT',
        });
      } else
        await fixture.decide({
          ...first,
          kind: 'CORRECTION',
          values: change === '金額' ? { amountMinor: '99' } : { date: '2026-03-01' },
        });
      await fixture.restart();
      expect((await savedLeg(first)).row.selectable.explicit).toBe(false);
      const second = await transferLeg({ accountId: from.id, amount: -100 });
      const next = await savedLeg(second);
      await next.session.linkTransfer(fixture.scope, next.request, {
        ...second,
        existingId: prior.id,
      });
      const approval = await fixture.pick([second]);
      expect(approval.summary.links).toEqual([
        { transactionId: prior.id, sources: [{ documentId: second.documentId, ordinal: 1 }] },
      ]);
      expect((await fixture.confirm(approval)).groups).toMatchObject([{ status: 'POSTED' }]);
      expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 1 });
    },
  );

  it('IMP-20：鎖內首次查無候選，第二次查詢仍可發現轉入端', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const credit = await transferLeg({ accountId: to.id, amount: 100, otherAccountId: from.id });
    const preview = await fixture.pick([credit]);
    const before = await ledgerState();
    const originalRecheck = postingData.recheckCandidates;
    const recheck = jest
      .spyOn(postingData, 'recheckCandidates')
      .mockImplementationOnce(async (tx, ...rest) => {
        const findMany = tx.transaction.findMany.bind(tx.transaction);
        const reads = jest
          .spyOn(tx.transaction, 'findMany')
          .mockImplementationOnce(findMany)
          .mockImplementationOnce(
            (query) =>
              findMany(query).then(async (rows) => {
                expect(rows).toHaveLength(0);
                // 同一測試交易內注入，驗證沒有舊候選可鎖時也會執行第二次查詢。
                await tx.transaction.create({
                  data: {
                    ledgerId: fixture.ledgerId,
                    creatorId: fixture.uploaderId,
                    accountId: from.id,
                    toAccountId: to.id,
                    type: 'TRANSFER',
                    amount: 100,
                    date: new Date('2026-02-04'),
                  },
                });
                return rows;
              }) as ReturnType<typeof findMany>,
          );
        try {
          await originalRecheck(tx, ...rest);
        } finally {
          reads.mockRestore();
        }
      });
    try {
      expect((await fixture.confirm(preview)).groups).toMatchObject([
        { status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' },
      ]);
      expect(await fixture.counts()).toMatchObject({ transactions: 0, groups: 0 });
      await expectLedgerState(before);
    } finally {
      recheck.mockRestore();
    }
  });

  it('IMP-20：第一組提交後出現候選，保留第一組並停止後續', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const api = await formalApi();
    try {
      const rows = [];
      for (const amount of [100, 200, 300]) rows.push(await api.leg({ accountId: to.id, amount }));
      let view = await api.read();
      for (const row of rows)
        view = await api.apply(view, {
          kind: 'setType',
          id: pointerId(row),
          type: 'TRANSFER',
          flow: 'IN',
          transferAccountId: from.id,
        });
      for (const row of rows)
        view = await api.apply(
          view,
          { kind: 'select', id: pointerId(row), selected: true },
          'selections',
        );
      const { approval, summary } = await api.preview(view);
      const before = await ledgerState();
      const first = summary.entries[0]!;
      const second = summary.entries[1]!;
      let candidateId: string | undefined;
      fixture.at('afterCommit', async () => {
        candidateId = (
          (await api.transfer(from.id, to.id, Number(second.amountMinor)).expect(201)).body as {
            id: string;
          }
        ).id;
      });
      const key = randomUUID();
      const result = await api.confirm(approval, 201, key);
      expect(result.groups.map(({ status }) => status)).toEqual(['POSTED', 'FAILED', 'PENDING']);
      expect(await fixture.counts()).toMatchObject({ transactions: 2, groups: 1 });
      const posted = result.groups[0]!;
      if (posted.status !== 'POSTED') throw new Error('第一組應已提交');
      const [postedId] = posted.transactionIds;
      const total = Number(first.amountMinor) + Number(second.amountMinor);
      await expectLedgerState(
        before,
        {
          [postedId!]: transferRow(from.id, to.id, Number(first.amountMinor), first.date),
          [candidateId!]: transferRow(
            from.id,
            to.id,
            Number(second.amountMinor),
            '2026-02-04T00:00:00+08:00',
          ),
        },
        { [from.id]: -total, [to.id]: total },
      );
      const beforeResume = await ledgerState();
      expect(await api.confirm(approval, 409, key, true)).toMatchObject({
        errorCode: 'IMPORT_SNAPSHOT_CHANGED',
      });
      await expectLedgerState(beforeResume);
    } finally {
      await api.app.close();
    }
  });

  it('先提交一組後連續兩次候選衝突，重新預覽只入帳剩餘來源', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('收款');
    const rows = await transferLeg({ accountId: from.id, amount: -100, otherAccountId: to.id });
    const other = await transferLeg({ accountId: from.id, amount: -200, otherAccountId: to.id });
    const first = await fixture.pick([rows, other]);
    const before = await ledgerState();
    const firstEntry = first.summary.entries[0]!;
    const failedEntry = first.summary.entries[1]!;
    let candidate: string | undefined;
    const insert = async () => {
      candidate = (await formalTransfer(from.id, to.id, Number(failedEntry.amountMinor))).id;
    };
    fixture.at('afterCommit', insert);
    const firstResult = await fixture.confirm(first);
    expect(firstResult.groups.map(({ status }) => status)).toEqual(['POSTED', 'FAILED']);
    const posted = firstResult.groups[0]!;
    if (posted.status !== 'POSTED') throw new Error('第一組應已提交');
    const [postedId] = posted.transactionIds;
    const firstAmount = Number(firstEntry.amountMinor);
    const candidateAmount = Number(failedEntry.amountMinor);
    const candidateRow = transferRow(from.id, to.id, candidateAmount, '2026-02-04T00:00:00+08:00');
    await expectLedgerState(
      before,
      {
        [postedId!]: transferRow(from.id, to.id, firstAmount, firstEntry.date),
        [candidate!]: candidateRow,
      },
      { [from.id]: -firstAmount - candidateAmount, [to.id]: firstAmount + candidateAmount },
    );
    const initialConflict = await ledgerState();
    await expect(fixture.confirm(first)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    await expectLedgerState(initialConflict);
    await transactionService().remove(fixture.ledgerId, candidate!);
    await expectLedgerState(
      initialConflict,
      { [candidate!]: { ...candidateRow, deleted: true } },
      { [from.id]: candidateAmount, [to.id]: -candidateAmount },
    );
    const remaining = failedEntry.sources;
    const second = await fixture.pick(remaining);
    const beforeSecond = await ledgerState();
    fixture.at('beforeGroupLock', insert);
    expect((await fixture.confirm(second)).groups.map(({ status }) => status)).toEqual(['FAILED']);
    await expectLedgerState(
      beforeSecond,
      { [candidate!]: candidateRow },
      {
        [from.id]: -candidateAmount,
        [to.id]: candidateAmount,
      },
    );
    await transactionService().remove(fixture.ledgerId, candidate!);
    await expectLedgerState(beforeSecond, { [candidate!]: { ...candidateRow, deleted: true } });
    const beforeRetry = await ledgerState();
    await expect(fixture.confirm(second)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    await expectLedgerState(beforeRetry);
    const third = await fixture.posting.preview(fixture.uploaderId, fixture.scope, second.review);
    expect(new Set([first.previewId, second.previewId, third.previewId]).size).toBe(3);
    expect((await fixture.confirm(third)).groups.map(({ status }) => status)).toEqual(['POSTED']);
    expect(await fixture.counts()).toMatchObject({ groups: 2, claims: 2 });
    expect(
      (await fixture.transactions())
        .filter(({ deletedAt }) => !deletedAt)
        .map(({ amount }) => amount)
        .sort((a, b) => a - b),
    ).toEqual([100, 200]);
  });

  it('IMP-27：同帳戶同額轉帳中斷後使用同鍵續辦，排除本次確認的交易', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const rows = [
      await transferLeg({ accountId: from.id, amount: -100, otherAccountId: to.id }),
      await transferLeg({
        accountId: from.id,
        amount: -100,
        otherAccountId: to.id,
        date: '2026-02-04',
      }),
    ];
    const preview = await fixture.pick(rows);
    const key = randomUUID();
    fixture.interrupt('afterCommit');
    await expect(fixture.confirm(preview, key)).rejects.toThrow('中斷驗收');
    await fixture.restart();
    expect((await fixture.confirm(preview, key, true)).groups.map(({ status }) => status)).toEqual([
      'POSTED',
      'POSTED',
    ]);
    expect(await fixture.counts()).toMatchObject({ transactions: 2, groups: 2, keys: 1 });
  });

  it('IMP-20：匯入重讀後的正式日期編輯等到提交才成功', async () => {
    await fixture.createTemporaryAccount();
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const prior = await formalTransfer(from.id, to.id, 100, '2026-01-01T00:00:00.000Z');
    const credit = await transferLeg({ accountId: to.id, amount: 100, otherAccountId: from.id });
    const preview = await fixture.pick([credit]);
    const edits: Promise<unknown>[] = [];
    fixture.at('beforeCommit', async () => {
      const edit = transactionService().update(fixture.ledgerId, prior.id, fixture.uploaderId, {
        date: '2026-02-02T00:00:00.000Z',
      });
      edits.push(edit);
      void edit.catch(() => undefined);
      await waitForBlockedQueries(fixture.prisma, 1);
      expect(
        (await fixture.prisma.transaction.findUniqueOrThrow({ where: { id: prior.id } })).date,
      ).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    });
    try {
      expect((await fixture.confirm(preview)).groups[0]?.status).toBe('POSTED');
    } finally {
      await Promise.all(edits);
    }
    expect(
      (await fixture.prisma.transaction.findUniqueOrThrow({ where: { id: prior.id } })).date,
    ).toEqual(new Date('2026-02-02T00:00:00.000Z'));
  });

  it('IMP-20：正式日期編輯先提交時，匯入重讀後停止', async () => {
    await fixture.createTemporaryAccount();
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const prior = await formalTransfer(from.id, to.id, 100, '2026-01-01T00:00:00.000Z');
    const credit = await transferLeg({ accountId: to.id, amount: 100, otherAccountId: from.id });
    const preview = await fixture.pick([credit]);
    const before = await ledgerState();
    fixture.at('beforeGroupLock', async () => {
      await transactionService().update(fixture.ledgerId, prior.id, fixture.uploaderId, {
        date: '2026-02-02T00:00:00.000Z',
      });
    });
    expect((await fixture.confirm(preview)).groups).toMatchObject([
      { status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' },
    ]);
    expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 0 });
    await expectLedgerState(before, {
      [prior.id]: { ...before.transactions[prior.id]!, date: new Date('2026-02-02') },
    });
  });

  it('C5：分帳移入匯入帳本後，等舊帳本的撤銷改等新帳本', async () => {
    const { prisma, ledgerId, otherLedgerId, uploaderId } = fixture;
    const account = await fixture.createAccount('虛構分帳帳戶');
    const category = await fixture.createCategory('虛構分帳支出');
    const sourceCategory = await prisma.category.create({
      data: { ledgerId: otherLedgerId, name: '虛構原分帳支出', type: 'EXPENSE' },
    });
    const date = new Date('2026-03-01');
    const split = await prisma.split.create({
      data: {
        ledgerId: otherLedgerId,
        ownerId: uploaderId,
        accountId: account.id,
        categoryId: sourceCategory.id,
        type: 'EXPENSE',
        method: 'AMOUNT',
        date,
        total: 500,
      },
    });
    const share = await prisma.transaction.create({
      data: {
        ledgerId: otherLedgerId,
        splitId: split.id,
        creatorId: uploaderId,
        accountId: account.id,
        categoryId: sourceCategory.id,
        type: 'EXPENSE',
        date,
        amount: 500,
      },
    });
    const approval = await fixture.prepare(1);
    const moving = await holdLock(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Ledger" WHERE id = ${otherLedgerId} FOR UPDATE`;
      await tx.split.update({
        where: { id: split.id },
        data: { ledgerId, categoryId: category.id },
      });
      await tx.transaction.update({
        where: { id: share.id },
        data: { ledgerId, categoryId: category.id },
      });
    });
    const retryWaiting = deferred();
    const allowRetry = deferred();
    let attempts = 0;
    // 讓重試等匯入進入交易，兩個服務仍透過 PostgreSQL 取得各自的鎖。
    const splitClient = {
      async $transaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>) {
        if (++attempts > 1) {
          retryWaiting.resolve();
          await allowRetry.promise;
        }
        return prisma.$transaction(run);
      },
    } as PrismaService;
    const splits = new SplitsService(
      splitClient,
      new IdempotencyService(prisma),
      transactionService(),
    );
    const removal = splits.remove(uploaderId, split.id);
    void removal.catch(() => undefined);
    let confirmation: ReturnType<ImportPostingFixture['confirm']> | undefined;
    let checkedInsideCommit = false;
    fixture.at('beforeCommit', async () => {
      await Promise.race([
        retryWaiting.promise,
        removal.then(() => {
          throw new Error('撤銷在取得新帳本鎖前完成');
        }),
      ]);
      allowRetry.resolve();
      await waitForBlockedQueries(prisma, 1);
      expect(
        (await prisma.split.findUniqueOrThrow({ where: { id: split.id } })).deletedAt,
      ).toBeNull();
      checkedInsideCommit = true;
    });
    try {
      try {
        await waitForBlockedQueries(prisma, 1);
        confirmation = fixture.confirm(approval);
        void confirmation.catch(() => undefined);
        await waitForBlockedQueries(prisma, 2);
      } finally {
        await moving.release();
      }
      await confirmation;
    } finally {
      allowRetry.resolve();
      await removal;
    }
    expect(attempts).toBe(2);
    expect(checkedInsideCommit).toBe(true);
    expect((await confirmation)?.groups).toMatchObject([{ status: 'POSTED' }]);
    const removedSplit = await prisma.split.findUniqueOrThrow({ where: { id: split.id } });
    expect(removedSplit.ledgerId).toBe(ledgerId);
    expect(removedSplit.deletedAt).toBeInstanceOf(Date);
    const removedShare = await prisma.transaction.findUniqueOrThrow({ where: { id: share.id } });
    expect(removedShare.ledgerId).toBe(ledgerId);
    expect(removedShare.deletedAt).toBeInstanceOf(Date);
  }, 15_000);

  it('IMP-26：他人、跨帳本與臨時帳戶的轉帳無法讀取或連結，唯讀成員亦拒絕', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const other = await fixture.prisma.account.create({
      data: { userId: fixture.strangerId, type: 'CASH', name: '他人帳戶' },
    });
    const temporary = await fixture.createTemporaryAccount();
    const hidden = await fixture.prisma.transaction.createManyAndReturn({
      data: [
        { accountId: other.id, ledgerId: fixture.ledgerId },
        { accountId: from.id, ledgerId: fixture.otherLedgerId },
        { accountId: temporary.id, ledgerId: fixture.ledgerId },
      ].map((item) => ({
        ...item,
        creatorId: fixture.uploaderId,
        type: 'TRANSFER',
        toAccountId: to.id,
        amount: 100,
        date: new Date('2026-02-04'),
      })),
    });
    const api = await formalApi();
    try {
      const credit = await api.leg({ accountId: to.id, amount: 100 });
      const view = await api.read();
      expect(view.rows[0]?.transferCandidates ?? []).toEqual([]);
      for (const { id } of hidden) {
        await api.apply(
          view,
          { kind: 'linkTransfer', id: pointerId(credit), existingId: id },
          'decisions',
          400,
        );
        const path = `${api.ledgerPath}/transactions/${id}/import-sources`;
        if (id === hidden[1]!.id) await api.client.get(path).expect(404);
        else await api.client.get(path).expect(200, []);
      }
      for (const transferAccountId of [other.id, temporary.id])
        await api.apply(
          view,
          {
            kind: 'setType',
            id: pointerId(credit),
            type: 'TRANSFER',
            flow: 'IN',
            transferAccountId,
          },
          'decisions',
          400,
        );
      await fixture.prisma.ledgerMember.update({
        where: { ledgerId_userId: { ledgerId: fixture.ledgerId, userId: fixture.uploaderId } },
        data: { role: 'VIEWER' },
      });
      await api.client.get(`${api.batchPath()}/reviews`).expect(403);
      for (const action of [
        { kind: 'linkTransfer', id: pointerId(credit), existingId: hidden[0]!.id },
        { kind: 'pairTransfer', id: pointerId(credit), otherDraftId: credit.draftId },
      ])
        await api.apply(view, action, 'decisions', 403);
    } finally {
      await api.app.close();
    }
  });

  it.each([
    ['TOTAL', 1],
    ['ITEMS', 4],
    ['CATEGORY', 2],
  ] as const)(
    'IMP-25：正式 API 收據記法 %s 合計 500 元，拒絕非法補填',
    async (mode, count) => {
      const { documentId, food, supplies } = await fixture.seedReceipt();
      const api = await formalApi();
      try {
        let view = await api.read(documentId);
        const row = view.rows.find(({ receipt }) => !!receipt)!;
        const { paid, items, adjustments } = row.receipt!;
        expect(items.map(({ id }) => id)).toEqual(
          [2, 3, 4, 5].map((ordinal) => `${documentId}:${ordinal}`),
        );
        expect(adjustments).toMatchObject([
          {
            id: `${documentId}:6`,
            kind: 'DISCOUNT',
            itemId: `${documentId}:5`,
            money: { currency: 'TWD', minor: '-1000' },
          },
        ]);
        const decision = {
          kind: 'receipt',
          id: row.draftId,
          paid: paid!.id,
          mode,
          items: items.map(({ id }, index) => ({
            id,
            categoryId: index < 2 ? food.id : supplies.id,
          })),
          adjustments: adjustments.map(({ id, kind, itemId }) => ({
            id,
            kind,
            itemId,
          })),
        };
        await api.apply(view, { ...decision, items: [] }, 'decisions', 400);
        await api.apply(view, { ...decision, amount: '499' }, 'decisions', 400);
        expect(await fixture.transactions()).toHaveLength(0);
        expect(await fixture.balances()).toEqual([0]);
        view = await api.apply(view, decision);
        view = await api.apply(view, { kind: 'selectScope' }, 'selections');
        const { approval, summary } = await api.preview(view);
        expect(summary.entries).toHaveLength(count);
        expect(summary.totals).toMatchObject([{ incomeMinor: '0', expenseMinor: '50000' }]);
        const expectedEntries = {
          TOTAL: [{ categoryId: food.id, amount: 50000 }],
          ITEMS: [
            { categoryId: food.id, amount: 8000 },
            { categoryId: food.id, amount: 10000 },
            { categoryId: supplies.id, amount: 12000 },
            { categoryId: supplies.id, amount: 20000 },
          ],
          CATEGORY: [
            { categoryId: food.id, amount: 18000 },
            { categoryId: supplies.id, amount: 32000 },
          ],
        }[mode];
        expect(
          summary.entries
            .map(({ categoryId, amountMinor }) => ({
              categoryId,
              amount: Number(amountMinor),
            }))
            .sort((a, b) => a.amount - b.amount),
        ).toEqual(expectedEntries);
        const result = await api.confirm(approval);
        const edit = { kind: 'receiptDetails', id: row.draftId, merchant: '不可變更' };
        const posted = await fixture.transactions();
        expect(
          posted
            .map(({ categoryId, amount }) => ({ categoryId, amount }))
            .sort((a, b) => a.amount - b.amount),
        ).toEqual(expectedEntries);
        await api.apply(await api.read(documentId), edit, 'decisions', 409);
        expect(await fixture.transactions()).toEqual(posted);
        expect(await fixture.balances()).toEqual([-50000]);
        const undo = await api.client
          .post(`${api.batchPath()}/undo-previews`)
          .send({ confirmationId: result.confirmationId })
          .expect(200);
        await api.client
          .post(`${api.batchPath()}/undos`)
          .set('Idempotency-Key', randomUUID())
          .send({ ...(undo.body as { approval: object }).approval, confirmed: true })
          .expect(201);
        const undone = await fixture.transactions();
        await api.apply(await api.read(documentId), edit, 'decisions', 409);
        expect(await fixture.transactions()).toEqual(undone);
        expect(await fixture.balances()).toEqual([0]);
      } finally {
        await api.app.close();
      }
    },
    20_000,
  );

  it('同額一般收支的帳戶、方向或日差不符時可確認單列轉帳', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('信用卡', true);
    const other = await fixture.createAccount('另一帳戶');
    await fixture.prisma.transaction.createMany({
      data: [
        { accountId: other.id, date: new Date('2026-02-01'), type: 'EXPENSE' },
        { accountId: from.id, date: new Date('2026-02-01'), type: 'INCOME' },
        { accountId: from.id, date: new Date('2026-02-07'), type: 'EXPENSE' },
      ].map((item) => ({
        ...item,
        type: item.type === 'INCOME' ? ('INCOME' as const) : ('EXPENSE' as const),
        ledgerId: fixture.ledgerId,
        creatorId: fixture.uploaderId,
        amount: 100,
      })),
    });
    const credit = await transferLeg({ accountId: to.id, amount: 100, otherAccountId: from.id });
    expect((await savedLeg(credit)).row.duplicates).toEqual([]);
    expect((await fixture.confirm(await fixture.pick([credit]))).groups[0]?.status).toBe('POSTED');
  });

  it('IMP-24、25、27：正式 API 補填無品項收據，重開後依支出分類記 500 元', async () => {
    const account = await fixture.createAccount('現金');
    const category = await fixture.createCategory('其他');
    const income = await fixture.prisma.category.create({
      data: { name: '其他', type: 'INCOME', ledgerId: fixture.ledgerId },
    });
    const documentId = await fixture.publish({
      page: 1,
      rows: [{ ...postingSource(1, 50000, 'receipt-paid'), reference: '實付' }],
      drafts: [
        {
          currency: 'TWD',
          amountMinor: '-50000',
          rowOrdinals: [1],
          issueCodes: [],
        },
      ],
    });
    const api = await formalApi();
    type ReceiptView = Awaited<ReturnType<ImportIntakeService['review']>>;
    let view: ReceiptView;
    const act = (endpoint: string, action: object, status = 200) =>
      api.apply(view, action, endpoint, status);
    const save = async (endpoint: string, action: object) => {
      view = await act(endpoint, action);
    };
    try {
      view = await api.read(documentId);
      const row = view.rows[0]!;
      const id = row.draftId!;
      const receipt = {
        kind: 'receipt',
        id,
        paid: row.receipt!.paid!.id,
        items: [],
        adjustments: [],
      };
      for (const mode of ['ITEMS', 'CATEGORY']) await act('decisions', { ...receipt, mode }, 400);
      await save('decisions', { ...receipt, mode: 'TOTAL' });
      const { revision, suggestedIds } = (
        await api.client
          .get(`${api.batchPath()}/matching`)
          .query({ ...view.scope, version: view.version })
          .expect(200)
      ).body as Awaited<ReturnType<ImportIntakeService['matching']>>;
      const match = { kind: 'match', revision, ids: suggestedIds, account: account.name };
      await act('matching', { ...match, categoryId: income.id }, 400);
      await save('matching', { ...match, categoryId: category.id });
      await save('selections', { kind: 'selectScope' });
      expect(view.selection.expected).toBe(0);
      expect(await fixture.transactions()).toHaveLength(0);
      const balances = await fixture.balances();
      const details = { kind: 'receiptDetails', id };
      for (const extra of [
        {},
        { date: '2026-02-30' },
        { merchant: '虛構商店', amount: '499' },
        { date: '2026-12-18', accountId: account.id },
        { merchant: '虛構商店', categoryId: category.id },
        { merchant: '虛構商店', direction: '收入' },
      ])
        await act('decisions', { ...details, ...extra }, 400);
      expect(await fixture.transactions()).toHaveLength(0);
      expect(await fixture.balances()).toEqual(balances);
      await save('decisions', { ...details, date: '2026-12-18' });
      expect(view.rows[0]).toMatchObject({ title: '', receipt: { merchant: '' } });
      await save('decisions', { ...details, merchant: ' 虛構商店 ' });
    } finally {
      await api.app.close();
    }
    await fixture.restart();
    const restarted = await formalApi();
    try {
      const resumed = await restarted.read(documentId);
      expect(resumed.rows[0]).toMatchObject({
        title: '虛構商店',
        type: 'EXPENSE',
        date: '2026-12-18',
        category: '其他',
        receipt: { date: '2026-12-18', merchant: '虛構商店', mode: 'TOTAL', plannedEntries: 1 },
      });
      const picked = await restarted.apply(resumed, { kind: 'selectScope' }, 'selections');
      const { approval, summary } = await restarted.preview(picked);
      expect(summary.counts.plannedEntries).toBe(1);
      await restarted.confirm(approval);
    } finally {
      await restarted.app.close();
    }
    const transactions = await fixture.transactions();
    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      type: 'EXPENSE',
      amount: 50000,
      title: '虛構商店',
      categoryId: category.id,
    });
    expect(await fixture.balances()).toEqual([-50000]);
  });

  // 在第一個操作持鎖時送第二個操作，確認兩種順序都重查狀態。
  it.each(['入帳', '補填'] as const)('收據%s先持鎖，另一個操作使用最新版本', async (first) => {
    const { preview, receipt } = await fixture.prepareReceipt('TOTAL');
    const stage = fixture.stage();
    const views = new ImportReviewViewService(stage, fixture.posting.reviewSession(), () => false);
    const view = await views.view(fixture.scope, receiptPage);
    const held = deferred();
    const queued = deferred();
    const release = deferred();
    const serialize = stage.serializeWithPosting.bind(stage);
    let calls = 0;
    const spy = jest.spyOn(stage, 'serializeWithPosting').mockImplementation((scope, run) => {
      const call = ++calls;
      const result = serialize(scope, async () => {
        if (call === 1) {
          held.resolve();
          await release.promise;
        }
        return run();
      });
      if (call === 2) queued.resolve();
      return result;
    });
    const edit = () =>
      views.apply(fixture.scope, receiptPage, view.version, {
        kind: 'receiptDetails',
        id: receipt.draftId,
        merchant: '虛構新店名',
      });
    const post = () => fixture.confirm(preview);
    try {
      const firstOperation = first === '入帳' ? post() : edit();
      await held.promise;
      const secondOperation = first === '入帳' ? edit() : post();
      const rejected = expect(secondOperation).rejects.toMatchObject({ status: 409 });
      await queued.promise;
      release.resolve();
      await firstOperation;
      await rejected;
      expect(await fixture.transactions()).toHaveLength(first === '入帳' ? 1 : 0);
      expect(await fixture.balances()).toEqual([first === '入帳' ? -50000 : 0]);
      const latest = await views.view(fixture.scope, receiptPage);
      expect(latest.rows.find(({ receipt }) => receipt)?.receipt).toMatchObject(
        first === '入帳' ? { canEdit: false, merchant: '' } : { merchant: '虛構新店名' },
      );
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  });

  it('分次入帳刷新同頁、各篩選及版本，重送與並行都不重記', async () => {
    const first = await fixture.prepare(2, { selected: 1 });
    const { scope, uploaderId } = fixture;
    const session = fixture.posting.reviewSession();
    const views = new ImportReviewViewService(fixture.stage(), session, () => false);
    const page = { filter: 'all', page: 1, documentId: '' } as const;
    const before = await views.view(scope, page);
    const key = randomUUID();
    const concurrent = await Promise.all([
      fixture.confirm(first, key),
      fixture.confirm(first, randomUUID()),
    ]);
    expect(concurrent.map(({ groups }) => groups[0]?.status)).toEqual(['POSTED', 'POSTED']);
    expect(await fixture.counts()).toMatchObject({ transactions: 1, claims: 1 });
    const partial = await views.view(scope, page);
    expect(partial.batchTotals).toMatchObject({ sourceRows: 3, drafts: 2, booked: 1 });
    expect(partial.batch.pending).toBe(1);
    expect(partial.version).not.toBe(before.version);
    await expect(session.summary(scope, first.review)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    const booked = await session.preview(scope, { filter: 'POSTED' });
    expect(booked.rows).toEqual([
      expect.objectContaining({
        ordinal: 1,
        statuses: ['POSTED'],
        drafts: [expect.objectContaining({ status: 'POSTED' })],
        selectable: { explicit: false, allFiltered: false },
        selected: false,
      }),
    ]);
    await expect(
      session.select(scope, {
        filter: 'POSTED',
        version: booked.version,
        mode: 'EXPLICIT',
        rows: fixture.selectedRows.slice(0, 1),
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_SELECTION_INVALID' });
    const second = await fixture.selectRemaining();
    expect(second.summary.counts).toMatchObject({
      drafts: 1,
      plannedEntries: 1,
      remainingDrafts: 0,
    });
    await fixture.confirm(second);
    await expect(fixture.confirm(second, randomUUID())).resolves.toMatchObject({
      groups: [{ status: 'POSTED' }],
    });
    await expect(fixture.confirm(first, key)).resolves.toMatchObject({
      groups: [{ status: 'POSTED' }],
    });
    expect(await fixture.counts()).toMatchObject({ transactions: 2, claims: 2 });
    const complete = await views.view(scope, page);
    const counts = {
      ready: 0,
      missing: 0,
      duplicate: 0,
      match: 0,
      issue: 0,
      skipped: 1,
      booked: 2,
    };
    expect(complete.counts).toMatchObject(counts);
    expect(complete.batchTotals.booked).toBe(2);
    expect(complete.batch.pending).toBe(0);
    expect(complete.version).not.toBe(partial.version);
    for (const filter of Object.keys(counts) as (keyof typeof counts)[]) {
      const filtered = await views.view(scope, { ...page, filter });
      expect(filtered.rows).toHaveLength(counts[filter]);
      expect(filtered.counts).toEqual(complete.counts);
      expect(filtered.batchTotals).toEqual(complete.batchTotals);
    }
    await fixture.prisma.ledgerMember.create({
      data: { ledgerId: fixture.otherLedgerId, userId: uploaderId, role: 'EDITOR' },
    });
    await expect(
      views.view({ ...scope, ledgerId: fixture.otherLedgerId }, page),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await expect(
      views.view({ ...scope, uploaderId: fixture.strangerId }, page),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await fixture.newBatch();
    await fixture.prepare(1, { proposals: true });
    expect((await views.view(fixture.scope, page)).batchTotals.booked).toBe(0);
  }, 30_000);

  it('暫存同步失敗後仍依正式結果顯示已入帳', async () => {
    const preview = await fixture.prepare(1);
    const sync = jest
      .spyOn(fixture.stage(), 'syncPostingProgress')
      .mockRejectedValueOnce(
        new AppException(503, 'IMPORT_STORAGE_UNAVAILABLE', '虛構暫存同步失敗'),
      );
    expect((await fixture.confirm(preview)).progressSynced).toBe(false);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(await fixture.progress()).toEqual([]);
    const session = fixture.posting.reviewSession();
    expect((await session.preview(fixture.scope, { filter: 'POSTED' })).statusCounts.POSTED).toBe(
      1,
    );
  });

  it.each([false, true])('轉帳兩端都已入帳，連結既有交易為 %s', async (existing) => {
    const { preview } = await fixture.prepareTransfer(existing);
    expect(preview.summary.counts.linkOnly).toBe(existing ? 1 : 0);
    await fixture.confirm(preview);
    const session = fixture.posting.reviewSession();
    const booked = await session.preview(fixture.scope, { filter: 'POSTED' });
    expect(booked.rows.map(({ ordinal }) => ordinal)).toEqual([1, 2]);
    expect(booked.rows.flatMap(({ drafts }) => drafts.map(({ status }) => status))).toEqual([
      'POSTED',
      'POSTED',
    ]);
    expect(await fixture.counts()).toMatchObject({ transactions: 1, claims: 2 });
  });

  it('重新讀取部分及整批撤銷會更新版本與收據來源列，正式防重仍保留', async () => {
    const { preview } = await fixture.prepareReceipt('ITEMS');
    const first = await fixture.confirm(preview);
    const account = await fixture.createAccount('另一個虛構帳戶');
    const category = await fixture.createCategory('另一個虛構分類');
    const transactions = [postingSource(1, -123), postingSource(2, -456)];
    const otherDocument = await fixture.publish({
      page: 1,
      rows: [...transactions, postingSource(3, -579, 'subtotal')],
      drafts: transactions.map(({ ordinal, amountMinor }) => ({
        date: '2026-01-02',
        currency: 'TWD',
        amountMinor,
        rowOrdinals: [ordinal],
        issueCodes: [],
        candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
      })),
    });
    await fixture.control(otherDocument, 3);
    const second = await fixture.confirm(
      await fixture.pick([{ documentId: otherDocument, ordinal: 1 }]),
    );
    const pending = await fixture.pick([{ documentId: otherDocument, ordinal: 2 }]);
    const { scope, uploaderId } = fixture;
    const undo = new ImportUndoService(fixture.prisma);
    const session = fixture.posting.reviewSession();
    const filter = { filter: 'POSTED' } as const;
    const before = await session.preview(scope, filter);
    async function undoConfirmation(confirmationId: string) {
      const { approval } = await undo.preview(uploaderId, scope, confirmationId);
      await undo.execute(uploaderId, scope, { ...approval, key: randomUUID(), confirmed: true });
    }
    await undoConfirmation(first.confirmationId!);
    const partial = await session.preview(scope, filter);
    expect(partial.version).not.toBe(before.version);
    expect(before.total).toBe(7);
    const receiptRows = before.rows.filter(({ documentId }) => documentId !== otherDocument);
    expect(receiptRows).toHaveLength(6);
    for (const row of receiptRows) {
      expect(row).toMatchObject({
        status: 'POSTED',
        selectable: { explicit: false, allFiltered: false },
        drafts: [{ status: 'POSTED' }],
      });
      expect(row.issues).not.toContain('RECEIPT_GROUP_REVIEW_REQUIRED');
    }
    expect(partial.rows.map(({ documentId }) => documentId)).toEqual([otherDocument]);
    await expect(fixture.confirm(pending)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    await undoConfirmation(second.confirmationId!);
    const after = await session.preview(scope, filter);
    expect(after.version).not.toBe(partial.version);
    expect(after.total).toBe(0);
    expect(await fixture.progress()).toHaveLength(2);
    await expect(fixture.confirm(preview)).resolves.toMatchObject({
      groups: [{ status: 'POSTED', transactionIds: [] }],
    });
    expect(await fixture.counts()).toMatchObject({ transactions: 5, claims: 7 });
  }, 30_000);

  describe('撤銷後的來源列只列為已撤銷', () => {
    async function undoConfirmation(confirmationId: string) {
      const undo = new ImportUndoService(fixture.prisma);
      const { uploaderId, scope } = fixture;
      const { approval } = await undo.preview(uploaderId, scope, confirmationId);
      await undo.execute(uploaderId, scope, { ...approval, key: randomUUID(), confirmed: true });
    }

    function desktop() {
      const session = fixture.posting.reviewSession();
      return {
        session,
        views: new ImportReviewViewService(fixture.stage(), session, () => false),
      };
    }

    const liveTransactions = () =>
      fixture.prisma.transaction.count({
        where: { ledgerId: fixture.ledgerId, deletedAt: null },
      });
    const page = { filter: 'all', page: 1, documentId: '' } as const;

    it('整批撤銷後不可選取或修改，舊版本確認不產生交易', async () => {
      const preview = await fixture.prepare(2);
      const posted = await fixture.confirm(preview);
      const { scope, uploaderId } = fixture;
      const { session, views } = desktop();
      const booked = await session.preview(scope, { filter: 'ALL' });
      await undoConfirmation(posted.confirmationId!);

      const after = await session.preview(scope, { filter: 'ALL' });
      const undoneRows = after.rows.filter(({ ordinal }) => ordinal <= 2);
      expect(undoneRows).toHaveLength(2);
      for (const row of undoneRows)
        expect(row).toMatchObject({
          status: 'UNDONE',
          statuses: ['UNDONE'],
          drafts: [{ status: 'UNDONE' }],
          selectable: { explicit: false, allFiltered: false },
          selected: false,
        });
      expect(after.statusCounts).toMatchObject({ UNDONE: 2, POSTED: 0 });
      expect(after.filterCounts).toMatchObject({ UNDONE: 2, POSTED: 0 });
      expect(after.bulkCount).toBe(0);
      expect(after.selection.counts).toMatchObject({ drafts: 0, remainingDrafts: 0 });
      expect((await session.preview(scope, { filter: 'UNDONE' })).total).toBe(2);

      const view = await views.view(scope, page);
      expect(view.batch.pending).toBe(0);
      expect(view.batchTotals).toMatchObject({ booked: 0, undone: 2 });
      expect(view.counts).toMatchObject({ undone: 2, booked: 0 });
      const [first] = view.rows;
      expect(first).toMatchObject({
        status: 'undone',
        selection: 'none',
        canEdit: false,
        canSkip: false,
      });
      expect((await views.view(scope, { ...page, filter: 'undone' })).rows).toHaveLength(2);

      for (const action of [
        { kind: 'skip', id: first!.id, skipped: true },
        { kind: 'reviewIndividually', id: first!.id },
      ] as const)
        await expect(views.apply(scope, page, view.version, action)).rejects.toMatchObject({
          errorCode: 'VALIDATION_FAILED',
        });
      await expect(
        session.select(scope, {
          filter: 'ALL',
          version: after.version,
          mode: 'EXPLICIT',
          rows: fixture.selectedRows,
        }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_REVIEW_SELECTION_INVALID' });
      await expect(
        fixture.posting.preview(uploaderId, scope, { filter: 'ALL', version: booked.version }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
      await expect(fixture.confirm(preview, randomUUID())).resolves.toMatchObject({
        groups: [
          { status: 'POSTED', transactionIds: [] },
          { status: 'POSTED', transactionIds: [] },
        ],
      });
      expect(await liveTransactions()).toBe(0);
    });

    it('部分撤銷分別計數，舊確認被拒，其他帳本與使用者的批次不變', async () => {
      const first = await fixture.confirm(await fixture.prepare(3, { selected: 1 }));
      await fixture.confirm(await fixture.pick([fixture.selectedRows[1]!]));
      const pending = await fixture.pick([fixture.selectedRows[2]!]);
      const own = fixture.scope;
      const foreign: (typeof own)[] = [];
      for (const ledgerId of [fixture.otherLedgerId, fixture.ledgerId]) {
        const owner = { ledgerId, uploaderId: fixture.strangerId };
        const { id } = (await fixture
          .stage()
          .mutate({ action: 'create', scope: owner }, randomUUID())) as { id: string };
        fixture.scope = { ...owner, batchId: id };
        await fixture.publish({
          page: 1,
          rows: [postingSource(1, -7), postingSource(2, -7, 'subtotal')],
          drafts: [
            {
              date: '2026-02-01',
              currency: 'TWD',
              amountMinor: '-7',
              rowOrdinals: [1],
              issueCodes: [],
            },
          ],
        });
        foreign.push(fixture.scope);
      }
      fixture.scope = own;
      const { session, views } = desktop();
      const readForeign = () =>
        Promise.all(foreign.map((scope) => session.preview(scope, { filter: 'ALL' })));
      const foreignBefore = await readForeign();

      await undoConfirmation(first.confirmationId!);

      await expect(fixture.confirm(pending)).rejects.toMatchObject({
        errorCode: 'IMPORT_SNAPSHOT_CHANGED',
      });
      const after = await session.preview(own, { filter: 'ALL' });
      expect(after.rows.slice(0, 3).map(({ status }) => status)).toEqual([
        'UNDONE',
        'POSTED',
        'READY',
      ]);
      expect(after.statusCounts).toMatchObject({ UNDONE: 1, POSTED: 1 });
      const view = await views.view(own, page);
      expect(view.batch.pending).toBe(1);
      expect(view.batchTotals).toMatchObject({ booked: 1, undone: 1 });
      const foreignAfter = await readForeign();
      expect(foreignAfter.map(({ version }) => version)).toEqual(
        foreignBefore.map(({ version }) => version),
      );
      for (const { statusCounts } of foreignAfter) expect(statusCounts.UNDONE).toBe(0);
      await fixture.confirm(await fixture.pick([fixture.selectedRows[2]!]));
      expect(await liveTransactions()).toBe(2);
    });

    it('重新上傳同一份檔案可再入帳已撤銷列，仍有效的交易標為疑似重複', async () => {
      const first = await fixture.confirm(await fixture.prepare(3, { selected: 1 }));
      await fixture.confirm(await fixture.pick([fixture.selectedRows[1]!]));
      await undoConfirmation(first.confirmationId!);
      const prior = await fixture.prisma.transaction.findFirstOrThrow({
        where: { ledgerId: fixture.ledgerId, deletedAt: null },
      });
      const old = fixture.scope;

      await fixture.newBatch();
      const amounts = [-100, -101, -102];
      const documentId = await fixture.publish({
        page: 1,
        rows: [
          ...amounts.map((amount, index) => postingSource(index + 1, amount)),
          postingSource(4, -303, 'subtotal'),
        ],
        drafts: amounts.map((amount, index) => ({
          date: `2026-01-0${index + 1}`,
          currency: 'TWD',
          amountMinor: String(amount),
          rowOrdinals: [index + 1],
          issueCodes: [],
          candidateGroups: [
            fixture.match(prior.accountId!),
            fixture.categoryMatch(prior.categoryId!),
          ],
        })),
      });
      await fixture.control(documentId, 4);
      const { session } = desktop();
      const current = await session.preview(fixture.scope, { filter: 'ALL' });
      expect(current.rows.slice(0, 3).map(({ status }) => status)).toEqual([
        'READY',
        'DUPLICATE',
        'READY',
      ]);
      expect(current.rows[0]!.duplicates).toEqual([]);
      expect(current.rows[1]!.duplicates).toEqual([
        expect.objectContaining({ id: prior.id, origin: 'EXISTING' }),
      ]);
      expect(current.rows[1]!.selectable).toEqual({ explicit: false, allFiltered: false });
      expect(current.selectedRows).toEqual([]);

      const ready = { filter: 'READY' } as const;
      const { version } = await session.preview(fixture.scope, ready);
      await session.select(fixture.scope, { ...ready, version, mode: 'ALL_FILTERED' });
      const selected = await session.preview(fixture.scope, ready);
      expect(selected.selection.counts).toMatchObject({
        drafts: 2,
        plannedEntries: 2,
        remainingDrafts: 1,
      });
      const approval = await fixture.posting.preview(fixture.uploaderId, fixture.scope, {
        ...ready,
        version: selected.version,
      });
      const reposted = await fixture.confirm(approval);
      expect(
        reposted.groups.flatMap((group) => (group.status === 'POSTED' ? group.transactionIds : [])),
      ).toHaveLength(2);
      expect(await liveTransactions()).toBe(3);
      const before = await session.preview(old, { filter: 'UNDONE' });
      expect(before.rows.map(({ ordinal }) => ordinal)).toEqual([1]);
    });

    it('撤銷的列不讓同批其他列提示重複，既有保留兩筆決定仍有效', async () => {
      const first = await fixture.confirm(await fixture.prepare(2, { selected: 1, equal: true }));
      await undoConfirmation(first.confirmationId!);
      const { session } = desktop();
      const after = await session.preview(fixture.scope, { filter: 'ALL' });
      expect(after.rows.slice(0, 2).map(({ status }) => status)).toEqual(['UNDONE', 'READY']);
      expect(after.rows[1]!.duplicates).toEqual([]);
      expect(after.decisionConflicts).toEqual([]);
      await fixture.confirm(await fixture.pick([fixture.selectedRows[1]!]));
      expect(await liveTransactions()).toBe(1);
    });

    it('收據拆帳撤銷後整張列為已撤銷且不可修改', async () => {
      const { preview, documentId, receipt } = await fixture.prepareReceipt('ITEMS');
      const { session, views } = desktop();
      const totals = () => views.view(fixture.scope, page);
      const change = async () =>
        views.apply(fixture.scope, page, (await totals()).version, {
          kind: 'receiptDetails',
          id: receipt.draftId,
          merchant: '不可保存',
        });
      const before = await totals();
      await expect(
        views.apply(fixture.scope, page, before.version, {
          kind: 'receipt',
          id: receipt.draftId,
          paid: `${documentId}:1`,
          mode: 'TOTAL',
          items: [],
          adjustments: [],
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(await fixture.transactions()).toHaveLength(0);
      expect(await fixture.balances()).toEqual([0]);
      const posted = await fixture.confirm(preview);
      const postedTransactions = await fixture.transactions();
      await expect(change()).rejects.toMatchObject({ status: 409 });
      expect(await fixture.transactions()).toEqual(postedTransactions);
      expect(await fixture.balances()).toEqual([-50000]);
      await undoConfirmation(posted.confirmationId!);
      const undoneTransactions = await fixture.transactions();
      await expect(change()).rejects.toMatchObject({ status: 409 });
      expect(await fixture.transactions()).toEqual(undoneTransactions);
      expect(await fixture.balances()).toEqual([0]);
      const after = await session.preview(fixture.scope, { filter: 'ALL' });
      expect(after.rows.map(({ status }) => status)).toEqual(Array(6).fill('UNDONE'));
      expect(after.receipts.get(documentId)).toMatchObject({ canEdit: false, plannedEntries: 0 });
      expect(after.receipts.get(documentId)!.issues).toContain('收據已撤銷');
      expect(after.receipts.get(documentId)!.issues).not.toContain('收據已入帳');
      expect((await views.view(fixture.scope, page)).batch.pending).toBe(0);
      await expect(
        session.setDecision(fixture.scope, {
          filter: 'ALL',
          version: after.version,
          decision: { documentId, kind: 'RECEIPT', receipt },
        }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_SOURCE_ALREADY_POSTED' });
    });

    it('轉帳撤銷後兩側列都是已撤銷', async () => {
      const { preview } = await fixture.prepareTransfer(false);
      const posted = await fixture.confirm(preview);
      await undoConfirmation(posted.confirmationId!);
      const { session, views } = desktop();
      const after = await session.preview(fixture.scope, { filter: 'ALL' });
      expect(after.rows.slice(0, 2).map(({ status }) => status)).toEqual(['UNDONE', 'UNDONE']);
      for (const row of after.rows.slice(0, 2))
        expect(row.selectable).toEqual({ explicit: false, allFiltered: false });
      expect(after.statusCounts.UNDONE).toBe(2);
      expect((await views.view(fixture.scope, page)).batch.pending).toBe(0);
      expect(await liveTransactions()).toBe(0);
    });
  });

  // 先用真實讀表及暫存準備 3 種來源，再一起核對及入帳。
  describe('來源摘要', () => {
    let documents: { documentId: string; expected: string; date: string }[];

    beforeEach(async () => {
      const bank = await readLocalImportTable(
        Buffer.from('Ref,Date,Details,CCY,Debit,Credit\nE01,2026-01-01,  虛構書店  ,TWD,10,\n'),
        'CSV',
      );
      const manual = await readLocalImportTable(
        Buffer.from('Recorded,Amount,Memo\n2026-01-02,-20,自選摘要\n'),
        'CSV',
      );
      const app = await readLocalImportTable(
        Buffer.from(
          JSON.stringify([
            {
              id: 'A01',
              date: '2026-01-03',
              category: '虛構分類',
              currency: 'TWD',
              signedAmount: '-30',
              account: '虛構帳戶',
              toAccount: '',
            },
          ]),
        ),
        'JSON',
      );
      const bankConversion = convertImportTable(bank.table);
      const appConversion = convertImportTable(app.table);
      if (bankConversion.status !== 'MAPPED' || appConversion.status !== 'MAPPED')
        throw new Error('虛構樣本應可自動轉換');
      const { page: manualPage } = applyImportTableAssistMapping(manual.table, [], {
        dates: { column: 1, format: 'ISO' },
        currency: { fixed: 'TWD' },
        amount: { signed: 2, positive: 'CREDIT' },
        description: 3,
        numberFormat: { decimal: 'DOT', grouping: false },
      });
      const account = await fixture.createAccount('虛構帳戶');
      const category = await fixture.createCategory('虛構分類');
      const matches = [fixture.match(account.id), fixture.categoryMatch(category.id)];
      const session = fixture.posting.reviewSession();
      documents = [];
      for (const { page, expected } of [
        { page: bankConversion.page, expected: '虛構書店' },
        { page: manualPage, expected: '自選摘要' },
        { page: appConversion.page, expected: '' },
      ]) {
        const documentId = await fixture.publish({
          ...page,
          proposals: [],
          rows: [...page.rows, postingSource(2, Number(page.rows[0]!.amountMinor), 'subtotal')],
          drafts: page.drafts!.map((draft) => ({
            ...draft,
            candidateGroups: matches,
            issueCodes: [],
          })),
        });
        documents.push({ documentId, expected, date: page.drafts![0]!.date! });
      }
      const query = { filter: 'ALL' } as const;
      const { version } = await session.preview(fixture.scope, query);
      await session.setDecisions(
        fixture.scope,
        { ...query, version },
        documents.map(({ documentId }) => ({
          decision: {
            documentId,
            kind: 'CONTROL',
            origin: 'SOURCE',
            control: { currency: 'TWD', kind: 'NET', subtotalOrdinals: [2] },
          },
        })),
      );
    }, preparationTimeout);

    it('銀行說明、手選摘要及 app JSON 的核對名稱與實際入帳一致', async () => {
      const view = new ImportReviewViewService(
        fixture.stage(),
        fixture.posting.reviewSession(),
        () => false,
      );
      for (const { documentId, expected } of documents) {
        const review = await view.view(fixture.scope, { filter: 'all', documentId, page: 1 });
        expect(review.rows[0]?.title).toBe(expected);
      }
      const preview = await fixture.pick(
        documents.map(({ documentId }) => ({ documentId, ordinal: 1 })),
      );
      expect(preview.summary.entries).toHaveLength(documents.length);
      for (const entry of preview.summary.entries) expect(entry).not.toHaveProperty('title');
      await fixture.confirm(preview);
      const transactions = await fixture.transactions();
      for (const { date, expected } of documents) {
        expect(transactions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              date: new Date(date),
              title: expected || null,
            }),
          ]),
        );
      }
    });
  });

  // 先準備已設定核對金額的外幣帳單，再驗證人工編輯。
  describe('人工編輯摘要', () => {
    let documentId: string;
    const rows = [
      { ...postingSource(1, -500), reference: 'E01', currency: 'USD' },
      { ...postingSource(2, -600), description: '原始店名', currency: 'USD' },
      { ...postingSource(3, -700), description: '要清空的店名', currency: 'USD' },
    ];

    beforeEach(async () => {
      const account = await fixture.createAccount('虛構外幣帳戶');
      const category = await fixture.createCategory('虛構分類');
      documentId = await fixture.publish({
        page: 1,
        rows,
        drafts: rows.map(({ ordinal, amountMinor }) => ({
          date: `2026-01-0${ordinal}`,
          currency: 'USD',
          amountMinor,
          rowOrdinals: [ordinal],
          issueCodes: [],
          candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
        })),
      });
      await fixture.decide({
        kind: 'CONTROL',
        documentId,
        origin: 'MANUAL',
        reason: '虛構帳單核對',
        control: { kind: 'NET', currency: 'USD', expectedMinor: '-1800' },
      });
    }, preparationTimeout);

    it('只補結算額不存商家，手改後用修改值，清空或舊來源留白', async () => {
      const session = fixture.posting.reviewSession();
      const view = new ImportReviewViewService(fixture.stage(), session, () => false);
      const query = { filter: 'all', documentId, page: 1 } as const;
      let current = await view.view(fixture.scope, query);
      for (const [index, title, expected] of [
        [0, '', ''],
        [1, '  人工店名  ', '人工店名'],
        [2, '', ''],
      ] as const) {
        const { id, amount, date, account, category } = current.rows[index]!;
        current = await view.apply(fixture.scope, query, current.version, {
          kind: 'edit',
          id,
          fields: {
            title,
            amount,
            date,
            account,
            category,
            direction: '支出',
            keepDuplicate: false,
            settlement: String(150 + index),
          },
        });
        expect(current.rows[index]?.title).toBe(expected);
      }
      const checked = await session.preview(fixture.scope, { filter: 'ALL' });
      expect(checked.rows.map(({ drafts }) => drafts[0]?.merchant)).toEqual([
        undefined,
        '人工店名',
        '',
      ]);
      await fixture.confirm(
        await fixture.pick(rows.map(({ ordinal }) => ({ documentId, ordinal }))),
      );
      const transactions = await fixture.transactions();
      expect(transactions.sort((a, b) => a.amount - b.amount).map(({ title }) => title)).toEqual([
        null,
        '人工店名',
        null,
      ]);
    });
  });

  it.each([
    ['兩端都有來源文字', { debit: '虛構轉出', credit: '虛構轉入' }, '虛構轉出'],
    ['僅轉入有來源文字', { credit: '虛構轉入' }, '虛構轉入'],
    ['已清空轉出', { debit: '虛構轉出', credit: '虛構轉入', editedDebit: '' }, null],
    ['已修改轉入', { debit: '虛構轉出', credit: '虛構轉入', editedCredit: '人工轉入' }, '人工轉入'],
    ['已清空轉入', { debit: '虛構轉出', credit: '虛構轉入', editedCredit: '' }, null],
    ['兩端都已修改', { editedDebit: '人工轉出', editedCredit: '人工轉入' }, '人工轉出'],
    ['皆空白', {}, null],
    ['超過 100 字', { debit: '字'.repeat(101) }, '字'.repeat(100)],
    ['截斷處是表情符號', { debit: `${'字'.repeat(99)}😀尾` }, '字'.repeat(99)],
  ] as const)('配對轉帳名稱採用對應文字（%s）', async (_name, titles, title) => {
    const { preview, documentId } = await fixture.prepareTransfer(false, titles);
    const review = await fixture.posting
      .reviewSession()
      .preview(fixture.scope, { filter: 'ALL', documentId });
    expect(review.rows.slice(0, 2).map((row) => reviewRowView(review, row).title)).toEqual([
      title ?? '',
      title ?? '',
    ]);
    await fixture.confirm(preview);
    expect(await fixture.transactions()).toEqual([
      expect.objectContaining({ type: 'TRANSFER', title }),
    ]);
  });

  it.each(['虛構匯款', null])('單列轉帳入帳保留來源說明 %s', async (title) => {
    const from = await fixture.createAccount('虛構轉出帳戶');
    const to = await fixture.createAccount('虛構轉入帳戶');
    const documentId = await fixture.publish({
      page: 1,
      rows: [
        { ...postingSource(1, -500), description: title ?? undefined },
        postingSource(2, -500, 'subtotal'),
      ],
      drafts: [
        {
          rowOrdinals: [1],
          amountMinor: '-500',
          currency: 'TWD',
          date: '2026-01-01',
          issueCodes: [],
          candidateGroups: [fixture.match(from.id), fixture.match(to.id, 'TRANSFER_ACCOUNT')],
        },
      ],
    });
    await fixture.control(documentId, 2);
    const session = fixture.posting.reviewSession();
    const { rows } = await session.preview(fixture.scope, { filter: 'ALL' });
    const subject = { documentId, draftId: rows[0]!.draftIds[0]! };
    await fixture.decide({ ...subject, kind: 'SINGLE_TRANSFER' });
    await fixture.decide({ ...subject, kind: 'REVIEWED' });
    await fixture.confirm(await fixture.pick([{ documentId, ordinal: 1 }]));
    expect(await fixture.transactions()).toEqual([
      expect.objectContaining({ type: 'TRANSFER', title }),
    ]);
  });

  it('IMP-04：36 選 30 留 6，正式帳戶與分類各建立 1 個', async () => {
    const preview = await fixture.prepare(36, { selected: 30, proposals: true });
    expect(preview.summary.counts).toMatchObject({ plannedEntries: 30, remainingDrafts: 6 });
    expect(await fixture.counts()).toEqual(fixture.empty);
    const result = await fixture.confirm(preview);
    expect(result.groups.filter(({ status }) => status === 'POSTED')).toHaveLength(30);
    expect(await fixture.counts()).toMatchObject({
      transactions: 30,
      groups: 30,
      claims: 30,
      keys: 1,
      accounts: 1,
      categories: 1,
      resolutions: 2,
    });
    expect(await fixture.progress()).toHaveLength(30);
    expect(await fixture.remaining()).toHaveLength(6);
    const rest = await fixture.selectRemaining();
    expect((await fixture.confirm(rest)).groups).toHaveLength(6);
    expect(await fixture.counts()).toMatchObject({
      transactions: 36,
      groups: 36,
      claims: 36,
      keys: 2,
      accounts: 1,
      categories: 1,
    });
  }, 60_000);

  it('首組正式提交前失敗，提案、鍵、交易與關聯殘留 0', async () => {
    const preview = await fixture.prepare(1, { proposals: true });
    fixture.interrupt('beforeCommit');
    await expect(fixture.confirm(preview)).rejects.toThrow('中斷驗收');
    expect(await fixture.counts()).toEqual(fixture.empty);
  });

  it.each(['撤銷', '撤銷後立即重新放行'])('R4 入帳提交前%s，正式帳未寫入', async (change) => {
    const root = fixture.root!;
    const disk = { root, generation: fixture.generation };
    const owner = lstatSync(root).uid;
    const mount = () => ({ device: 'test-disk', inode: '1' });
    const permit = {
      directory: join(root, 'test-permit'),
      owner,
      uid: owner,
      mount,
      windowsTestMode: true,
    };
    const release = () => manageImportPermit([IMPORT_RELEASE_CONFIRMATION], disk, permit);
    release();
    await fixture.restart({
      disk,
      enabled: true,
      invalid: false,
      allowedUserIds: [fixture.uploaderId],
      permit,
      mount,
    });
    const staging = fixture.stage();
    let reopening: Promise<boolean> | undefined;
    if (change !== '撤銷') {
      const version = ((await staging.batch(fixture.scope)) as { version: number }).version;
      const file = await staging.receive(fixture.scope, Readable.from(['a,b\n1,2\n']));
      await staging.upload(fixture.scope, version, 'CSV', file, randomUUID());
    }
    const preview = await fixture.prepare(1, { proposals: true });
    fixture.at('beforeCommit', async () => {
      manageImportPermit(['--revoke'], undefined, permit);
      if (change === '撤銷') return;
      release();
      // 啟動清理會等同批入帳解鎖。等到它開始驗權後才讓入帳走到最後核對。
      let reached!: () => void;
      const cleaning = new Promise<void>((resolve) => {
        reached = resolve;
      });
      jest
        .spyOn(staging as unknown as { access: (scope: OwnerScope) => Promise<void> }, 'access')
        .mockImplementationOnce(() => {
          reached();
          return Promise.reject(new AppException(403, 'FORBIDDEN', '測試中拒絕待辦文件'));
        });
      reopening = staging.allows(fixture.uploaderId);
      expect(await Promise.race([cleaning.then(() => true), setTimeout(2_000, false)])).toBe(true);
    });
    try {
      await expect(fixture.confirm(preview)).rejects.toMatchObject({
        errorCode: 'IMPORT_NOT_OPEN',
      });
      expect(await fixture.counts()).toEqual(fixture.empty);
    } finally {
      jest.restoreAllMocks();
    }
    if (change !== '撤銷') await expect(reopening).resolves.toBe(true);
  });

  it('R3修正1 首次讀取入帳結果時換許可，舊請求不得入帳', async () => {
    const root = fixture.root!;
    const disk = { root, generation: fixture.generation };
    const owner = lstatSync(root).uid;
    const mount = () => ({ device: 'test-disk', inode: '1' });
    const permit = {
      directory: join(root, 'test-permit'),
      owner,
      uid: owner,
      mount,
      windowsTestMode: true,
    };
    const release = () => manageImportPermit([IMPORT_RELEASE_CONFIRMATION], disk, permit);
    release();
    await fixture.restart({
      disk,
      enabled: true,
      invalid: false,
      allowedUserIds: [fixture.uploaderId],
      permit,
      mount,
    });
    const preview = await fixture.prepare(1, { proposals: true });
    const posting = fixture.posting as unknown as {
      readOutcome: (...args: unknown[]) => Promise<unknown>;
    };
    const read = posting.readOutcome.bind(posting);
    const firstRead = jest.spyOn(posting, 'readOutcome').mockImplementationOnce(async (...args) => {
      const prior = await read(...args);
      manageImportPermit(['--revoke'], undefined, permit);
      release();
      expect(await fixture.stage().allows(fixture.uploaderId)).toBe(true);
      return prior;
    });
    const result = await fixture.confirm(preview).catch((error: unknown) => error);
    expect(firstRead).toHaveBeenCalled();
    expect(await fixture.counts()).toEqual(fixture.empty);
    expect(result).toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });

    const key = randomUUID();
    const posted = await fixture.confirm(preview, key);
    manageImportPermit(['--revoke'], undefined, permit);
    await expect(fixture.confirm(preview, key)).resolves.toMatchObject({
      confirmationId: posted.confirmationId,
      groups: posted.groups,
      progressSynced: false,
    });
    expect(await fixture.counts()).toMatchObject({ transactions: 1, confirmations: 1 });
  });

  it('IMP-05：同名分類已被建立，整組退回重核，正式鍵與匯入交易為 0', async () => {
    const preview = await fixture.prepare(1, { proposals: true });
    await fixture.createCategory('匯入旅費');
    const current = await fixture.posting.reviewSession().preview(fixture.scope, { filter: 'ALL' });
    expect(current.matching.groups.find(({ role }) => role === 'CATEGORY')?.drafts[0]?.issue).toBe(
      'CONFLICT',
    );
    const outcome = fixture.confirm(preview);
    await expect(outcome).rejects.toMatchObject({ errorCode: 'IMPORT_MATCH_CONFLICT' });
    expect(await fixture.counts()).toMatchObject({
      transactions: 0,
      groups: 0,
      keys: 0,
      accounts: 0,
      categories: 1,
      resolutions: 0,
    });
  });

  it('IMP-06：保留同日兩筆等額消費；同鍵及異鍵同時送出只寫 2 筆', async () => {
    const preview = await fixture.prepare(2, { equal: true });
    const shared = randomUUID();
    const keys = [shared, shared, randomUUID(), randomUUID()];
    const responses = await Promise.all(keys.map((key) => fixture.confirm(preview, key)));
    expect(responses.every(({ groups }) => groups.length === 2)).toBe(true);
    const transactions = await fixture.transactions();
    expect(transactions.map(({ amount, date }) => [amount, date.toISOString()])).toEqual([
      [500, '2026-01-31T00:00:00.000Z'],
      [500, '2026-01-31T00:00:00.000Z'],
    ]);
    expect(await fixture.counts()).toMatchObject({
      transactions: 2,
      groups: 2,
      claims: 2,
      keys: 1,
    });
    // 哪個請求先取得鎖並不固定。只有實際寫入的鍵會留下紀錄，回應也才有確認編號。
    const winner = responses.findIndex(({ confirmationId }) => confirmationId !== undefined);
    expect(winner).toBeGreaterThanOrEqual(0);
    await expect(
      fixture.confirm({ ...preview, previewId: 'a'.repeat(64) }, keys[winner]),
    ).rejects.toMatchObject({ errorCode: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it.each([false, true])('IMP-07：15,000 元繳款只保留 1 筆轉帳，既有配對 %s', async (existing) => {
    const { preview, prior } = await fixture.prepareTransfer(existing);
    expect(
      preview.summary.totals.every(
        ({ incomeMinor, expenseMinor }) => incomeMinor === '0' && expenseMinor === '0',
      ),
    ).toBe(true);
    const result = await fixture.confirm(preview);
    expect(result.groups).toHaveLength(1);
    expect(await fixture.counts()).toMatchObject({
      transactions: 1,
      groups: 1,
      claims: 2,
      sourceLinks: 2,
      keys: 1,
    });
    const [transaction] = await fixture.transactions();
    expect(transaction).toMatchObject({ type: 'TRANSFER', amount: 1_500_000 });
    expect(await fixture.balances()).toEqual([-1_500_000, 1_500_000]);
    if (prior) expect(transaction).toEqual(prior);
    expect(await fixture.dispositions()).toEqual([existing ? 'MATCHED' : 'CREATED']);
  });

  it.each([
    ['TOTAL', 1, [50_000]],
    ['ITEMS', 4, [8_000, 10_000, 12_000, 20_000]],
    ['CATEGORY', 2, [18_000, 32_000]],
  ] as const)(
    'IMP-08：收據 %s 記 %i 筆，合計 500 元並占用同樣 6 列',
    async (mode, count, amounts) => {
      const title = mode === 'ITEMS' ? '虛構收據店名' : null;
      const { documentId, receipt, sources, beforeReceipt, preview } = await fixture.prepareReceipt(
        mode,
        title ?? undefined,
      );
      const [paid] = beforeReceipt.rows;
      expect(paid?.source.description).toBe('實付');
      expect(reviewRowView(beforeReceipt, paid!).title).toBe('');
      const review = await fixture.posting
        .reviewSession()
        .preview(fixture.scope, { filter: 'ALL', documentId });
      expect(review.rows.map((row) => reviewRowView(review, row).title)).toEqual(
        Array(sources.length).fill(title ?? ''),
      );
      expect(preview.summary.counts.plannedEntries).toBe(count);
      const key = randomUUID();
      const posted = await fixture.confirm(preview, key);
      expect(posted.groups).toHaveLength(1);
      expect(posted.groups[0]).toMatchObject({ status: 'POSTED' });
      const transactions = await fixture.transactions();
      expect(transactions.map((transaction) => transaction.title)).toEqual(
        Array(count).fill(title),
      );
      expect(transactions.map(({ amount }) => amount).sort((a, b) => a - b)).toEqual(amounts);
      const payer = await fixture.prisma.ledgerPerson.findFirstOrThrow({
        where: { ledgerId: fixture.ledgerId, userId: fixture.uploaderId },
      });
      expect(transactions.reduce((sum, { amount }) => sum + amount, 0)).toBe(50_000);
      expect(
        transactions.every(
          ({ date, type, payerPersonId }) =>
            date.toISOString() === '2026-01-01T00:00:00.000Z' &&
            type === 'EXPENSE' &&
            payerPersonId === payer.id,
        ),
      ).toBe(true);
      expect(
        await fixture.prisma.ledgerSplit.count({
          where: { transactionId: { in: transactions.map(({ id }) => id) } },
        }),
      ).toBe(0);
      const rows = await fixture.prisma.importSourceRow.findMany({
        where: { ledgerId: fixture.ledgerId },
        orderBy: { ordinal: 'asc' },
      });
      expect(rows.map(({ documentId, ordinal }) => ({ documentId, ordinal }))).toEqual(sources);
      expect(rows[0]).toMatchObject({
        dateBasis: 'POSTING',
        purchaseDate: new Date('2025-12-31'),
        postingDate: new Date('2026-01-01'),
        acceptedDate: new Date('2026-01-01'),
      });
      const session = fixture.posting.reviewSession();
      const { version } = await session.preview(fixture.scope, { filter: 'ALL' });
      await expect(
        fixture.decide({
          documentId,
          kind: 'RECEIPT',
          receipt: { ...receipt, mode: mode === 'TOTAL' ? 'ITEMS' : 'TOTAL' },
        }),
      ).rejects.toMatchObject({
        status: 409,
        errorCode: 'IMPORT_SOURCE_ALREADY_POSTED',
      });
      expect((await session.preview(fixture.scope, { filter: 'ALL' })).version).toBe(version);
      await expect(fixture.pick(sources)).rejects.toMatchObject({
        errorCode: 'IMPORT_REVIEW_SELECTION_INVALID',
      });
      await expect(
        fixture.posting.preview(fixture.uploaderId, fixture.scope, preview.review),
      ).rejects.toMatchObject({
        errorCode: 'IMPORT_SNAPSHOT_CHANGED',
      });
      await expect(fixture.confirm(preview, key)).resolves.toEqual(posted);
      expect(await fixture.transactions()).toEqual(transactions);
      expect(await fixture.counts()).toMatchObject({
        transactions: count,
        groups: 1,
        claims: 6,
        keys: 1,
      });
    },
  );

  it('IMP-08、09：帳單差 1 元、缺結算額、負數退款及金額超限皆暫留待核對', async () => {
    const account = await fixture.createAccount('虛構帳戶');
    const category = await fixture.createCategory('虛構分類');
    const matches = [fixture.match(account.id), fixture.categoryMatch(category.id)];
    const makeDraft = (ordinal: number, amountMinor: string, currency = 'TWD') => ({
      date: '2026-01-31',
      currency,
      amountMinor,
      rowOrdinals: [ordinal],
      issueCodes: [],
      candidateGroups: matches,
    });
    const statement = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -500), postingSource(2, -400, 'subtotal')],
      drafts: [makeDraft(1, '-500')],
    });
    await fixture.control(statement, 2);
    const exceptions = await fixture.publish({
      page: 1,
      rows: [
        { ...postingSource(1, -500), currency: 'USD' },
        postingSource(2, -700),
        postingSource(3, -2_000_000_001),
      ],
      drafts: [makeDraft(1, '-500', 'USD'), makeDraft(2, '-700'), makeDraft(3, '-2000000001')],
    });
    const session = fixture.posting.reviewSession();
    const before = await session.preview(fixture.scope, { filter: 'ALL' });
    const refund = before.rows.find(
      ({ documentId, ordinal }) => documentId === exceptions && ordinal === 2,
    )!;
    await fixture.decide({
      documentId: exceptions,
      draftId: refund.draftIds[0]!,
      kind: 'DETAIL',
      detail: { kind: 'REFUND' },
    });
    const blocked = await session.preview(fixture.scope, { filter: 'ALL' });
    expect(
      blocked.rows.find(({ documentId, ordinal }) => documentId === exceptions && ordinal === 2)
        ?.issues,
    ).toContain('REFUND_AMOUNT_NEGATIVE');
    expect(
      blocked.documents.find(({ documentId }) => documentId === statement)?.checks[0],
    ).toMatchObject({
      status: 'DIFFERENCE',
      differenceMinor: '-100',
    });
    expect(blocked.rows.every(({ selectable }) => !selectable.explicit)).toBe(true);
    expect(await fixture.counts()).toMatchObject({ transactions: 0, keys: 0 });
    await fixture.decide({
      documentId: statement,
      kind: 'CONTROL',
      origin: 'MANUAL',
      reason: '虛構差額已核對',
      control: { currency: 'TWD', kind: 'NET', expectedMinor: '-500' },
    });
    const preview = await fixture.pick([{ documentId: statement, ordinal: 1 }]);
    await fixture.confirm(preview);
    expect(await fixture.counts()).toMatchObject({ transactions: 1, keys: 1, claims: 1 });
  });

  it('正式來源保存原 Excel 工作表序號和實體列號', async () => {
    const stage = fixture.stage();
    const account = await fixture.createAccount('虛構工作表帳戶');
    const category = await fixture.createCategory('虛構工作表分類');
    const book = zipFixture(
      xlsxFixtureParts([
        { name: '封面', rows: xlsxAppRows(1) },
        { name: '第二張表', rows: xlsxAppRows(1) },
      ]),
    );
    const { table } = await readImportXlsx(book, { sheet: '第二張表' });
    const source = convertImportTable(table);
    if (source.status !== 'MAPPED') throw new Error('測試工作表缺少對應');
    const row = source.page.rows[0]!;
    const { version } = (await stage.batch(fixture.scope)) as { version: number };
    const file = await stage.receive(fixture.scope, Readable.from([book]));
    const { documentId } = (await stage.upload(
      fixture.scope,
      version,
      'XLSX',
      file,
      randomUUID(),
    )) as { documentId: string };
    await stage.publishPage(await stage.claim({ ...fixture.scope, documentId }), {
      page: 1,
      rows: [row],
      drafts: [
        {
          date: '2026-01-31',
          currency: 'TWD',
          amountMinor: row.amountMinor,
          issueCodes: [],
          rowOrdinals: [row.ordinal],
          candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
        },
      ],
    });
    await fixture.decide({
      documentId,
      kind: 'CONTROL',
      origin: 'MANUAL',
      reason: '虛構工作表總額',
      control: { currency: 'TWD', kind: 'NET', expectedMinor: row.amountMinor! },
    });
    await fixture.confirm(await fixture.pick([{ documentId, ordinal: row.ordinal }]));
    const position = await fixture.prisma.importSourcePosition.findFirst({
      where: { ledgerId: fixture.ledgerId },
      include: { sourceRow: { select: { sourceType: true } } },
    });
    expect(position).toMatchObject({ sheetOrdinal: 2, row: 4, sourceRow: { sourceType: 'XLSX' } });
  });

  it('IMP-09、10：缺末頁與無總額仍可續辦，其他核對完成組可入帳', async () => {
    const stage = fixture.stage();
    const initial = await fixture.prepare(1);
    const readyRow = fixture.selectedRows[0]!;
    const account = await fixture.prisma.account.findFirstOrThrow({
      where: { userId: fixture.uploaderId },
    });
    const category = await fixture.prisma.category.findFirstOrThrow({
      where: { ledgerId: fixture.ledgerId },
    });
    const draft = {
      date: '2026-01-31',
      currency: 'TWD',
      amountMinor: '-250',
      issueCodes: [],
      rowOrdinals: [1],
      candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
    };
    const { version } = (await stage.batch(fixture.scope)) as { version: number };
    const paper = await stage.receive(fixture.scope, Readable.from([makePdf([{}, {}])]));
    const missing = (await stage.upload(fixture.scope, version, 'PDF', paper, randomUUID())) as {
      documentId: string;
    };
    const job = await stage.claim({ ...fixture.scope, ...missing });
    await stage.publishPage(job, {
      page: 1,
      rows: [{ ...postingSource(1, -250), positions: [{ page: 1, row: 1 }] }],
      drafts: [draft],
    });
    await stage.pause(job);
    const withoutTotal = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -250)],
      drafts: [draft],
    });
    const stale = fixture.confirm(initial);
    await expect(stale).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    await fixture.restart();
    const dashboard = await fixture.posting
      .reviewSession()
      .preview(fixture.scope, { filter: 'ALL' });
    expect(
      dashboard.documents.find(({ documentId }) => documentId === missing.documentId)?.checks[0]
        ?.status,
    ).toBe('MISSING_PAGES');
    expect(
      dashboard.documents.find(({ documentId }) => documentId === withoutTotal)?.checks[0]?.status,
    ).toBe('TOTAL_UNAVAILABLE');
    expect(
      dashboard.rows
        .filter(({ documentId }) => documentId !== readyRow.documentId)
        .every(({ selectable }) => !selectable.allFiltered),
    ).toBe(true);
    await fixture.confirm(await fixture.pick([readyRow]));
    expect(await fixture.counts()).toMatchObject({ transactions: 1, claims: 1 });
  });

  it('IMP-05：同機構 2 張卡待人工配對，選卡後才入帳', async () => {
    const first = await fixture.createAccount('虛構甲卡', true);
    const other = await fixture.createAccount('虛構乙卡', true);
    const category = await fixture.createCategory('匯入旅費');
    const documentId = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -500), postingSource(2, -500, 'subtotal')],
      drafts: [
        {
          date: '2026-01-31',
          currency: 'TWD',
          amountMinor: '-500',
          rowOrdinals: [1],
          issueCodes: [],
          candidateGroups: [fixture.categoryMatch(category.id)],
        },
      ],
    });
    fixture.proposalDocument = documentId;
    await fixture.control(documentId, 2);
    const session = fixture.posting.reviewSession();
    const { version, matching } = await session.preview(fixture.scope, { filter: 'ALL' });
    const group = matching.groups.find(({ role }) => role === 'ACCOUNT')!;
    expect(group.issue).toBe('AMBIGUOUS');
    expect(group.candidates.map(({ id }) => id).sort()).toEqual([first.id, other.id].sort());
    expect(await fixture.counts()).toMatchObject({ transactions: 0, accounts: 2, keys: 0 });
    await session.applyMatching(fixture.scope, {
      filter: 'ALL',
      version,
      selections: [
        {
          groupId: group.id,
          draftIds: group.drafts.map(({ draftId }) => draftId),
          choice: { kind: 'EXISTING', id: other.id },
        },
      ],
    });
    await fixture.confirm(await fixture.pick([{ documentId, ordinal: 1 }]));
    expect((await fixture.transactions())[0]?.accountId).toBe(other.id);
  });

  it('IMP-06：重新上傳為新批次，既有等日等額只列候選', async () => {
    const preview = await fixture.prepare(1);
    const { groups } = await fixture.confirm(preview);
    const [prior] = await fixture.transactions();
    expect(groups).toHaveLength(1);
    await fixture.newBatch();
    const documentId = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -100), postingSource(2, -100, 'subtotal')],
      drafts: [
        {
          date: '2026-01-01',
          currency: 'TWD',
          amountMinor: '-100',
          rowOrdinals: [1],
          issueCodes: [],
          candidateGroups: [
            fixture.match(prior!.accountId!),
            fixture.categoryMatch(prior!.categoryId!),
          ],
        },
      ],
    });
    await fixture.control(documentId, 2);
    const session = fixture.posting.reviewSession();
    const current = await session.preview(fixture.scope, { filter: 'ALL' });
    expect(current.rows[0]).toMatchObject({
      status: 'DUPLICATE',
      duplicates: [{ id: prior!.id, origin: 'EXISTING', reasons: ['SAME_TRANSACTION'] }],
    });
    expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 1, keys: 1 });
  });

  it('IMP-06：成員代記的支出移到本人正式帳戶後，符合規則一與規則三', async () => {
    const { prisma, uploaderId, strangerId, ledgerId } = fixture;
    const payer = await prisma.ledgerPerson.findUniqueOrThrow({
      where: { ledgerId_userId: { ledgerId, userId: uploaderId } },
    });
    await prisma.ledgerPerson.create({ data: { ledgerId, userId: strangerId } });
    const temporary = await prisma.account.create({
      data: { userId: uploaderId, name: '虛構臨時帳戶', isTemporary: true },
    });
    await prisma.account.create({
      data: { userId: strangerId, name: '虛構代記者臨時帳戶', isTemporary: true },
    });
    const account = await fixture.createAccount('虛構付款帳戶');
    const category = await fixture.createCategory('虛構餐飲');
    const transactions = new TransactionsService(
      prisma,
      new IdempotencyService(prisma),
      new LedgerPeopleService(prisma),
      new CategoriesService(prisma),
    );
    const date = '2026-01-31';
    const title = '虛構餐館';
    const prior = await transactions.create(
      ledgerId,
      strangerId,
      {
        type: 'EXPENSE',
        payerPersonId: payer.id,
        categoryId: category.id,
        date,
        amount: 600,
        title,
      },
      randomUUID(),
    );
    expect((await fixture.transactions())[0]).toMatchObject({
      id: prior.id,
      creatorId: strangerId,
      payerPersonId: payer.id,
      accountId: temporary.id,
    });

    const rows = [postingSource(1, -600), postingSource(2, -800)];
    const documentId = await fixture.publish({
      page: 1,
      rows: [...rows, postingSource(3, -1400, 'subtotal')],
      drafts: rows.map(({ ordinal, amountMinor }) => ({
        date,
        currency: 'TWD',
        amountMinor,
        rowOrdinals: [ordinal],
        issueCodes: [],
        candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
      })),
    });
    await fixture.control(documentId, 3);
    const session = fixture.posting.reviewSession();
    const all = { filter: 'ALL' } as const;
    const pending = await session.preview(fixture.scope, all);
    await fixture.decide({
      documentId,
      draftId: pending.rows[1]!.draftIds[0]!,
      kind: 'DETAIL',
      detail: { merchant: title },
    });
    const before = await session.preview(fixture.scope, all);
    expect(before.rows.slice(0, 2).map(({ status }) => status)).toEqual(['READY', 'READY']);

    await transactions.setAccount(ledgerId, prior.id, uploaderId, account.id);
    const saved = await fixture.transactions();
    expect(saved[0]).toMatchObject({
      id: prior.id,
      creatorId: strangerId,
      payerPersonId: payer.id,
      accountId: account.id,
    });
    const after = await session.preview(fixture.scope, all);
    expect(after.rows.slice(0, 2)).toMatchObject([
      { status: 'DUPLICATE', duplicates: [{ id: prior.id, reasons: ['SAME_TRANSACTION'] }] },
      { status: 'DUPLICATE', duplicates: [{ id: prior.id, reasons: ['DIFFERENT_AMOUNT'] }] },
    ]);
    expect(await fixture.transactions()).toEqual(saved);

    // 模擬原匯入帳本保留來源關聯。改付款帳戶後，過往匯入仍不能觸發規則三。
    await prisma.importBatch.create({
      data: {
        id: randomUUID(),
        ledgerId: fixture.otherLedgerId,
        uploaderId: strangerId,
        confirmations: {
          create: {
            acceptedVersion: 1,
            groups: {
              create: {
                groupId: 'fictional-import-group',
                expectedTransactionCount: 1,
                transactions: {
                  create: {
                    disposition: 'CREATED',
                    transaction: { connect: { id: prior.id } },
                    confirmedUpdatedAt: saved[0]!.updatedAt,
                  },
                },
              },
            },
          },
        },
      },
    });
    const imported = await session.preview(fixture.scope, all);
    expect(imported.rows.slice(0, 2)).toMatchObject([
      { status: 'DUPLICATE', duplicates: [{ id: prior.id, reasons: ['SAME_TRANSACTION'] }] },
      { status: 'READY', duplicates: [] },
    ]);
  });

  it('IMP-06：個人分帳只提示實付總額，手動同店支出另標金額不同', async () => {
    const account = await fixture.createAccount('虛構付款帳戶');
    const category = await fixture.createCategory('餐飲');
    const common = {
      ledgerId: fixture.ledgerId,
      creatorId: fixture.uploaderId,
      accountId: account.id,
      date: new Date('2026-01-31'),
    };
    const split = await fixture.prisma.split.create({
      data: {
        ledgerId: common.ledgerId,
        ownerId: common.creatorId,
        accountId: common.accountId,
        categoryId: category.id,
        date: common.date,
        method: 'AMOUNT',
        type: 'EXPENSE',
        total: 120000,
        title: '虛構聚餐',
      },
    });
    await fixture.prisma.transaction.createMany({
      data: [
        { ...common, splitId: split.id, type: 'EXPENSE', amount: 40000, categoryId: category.id },
        { ...common, splitId: split.id, type: 'LEND', amount: 80000 },
        { ...common, type: 'EXPENSE', amount: 35000, categoryId: category.id, title: '虛構聚餐' },
        {
          ...common,
          creatorId: fixture.strangerId,
          type: 'LEND',
          amount: 120000,
          title: '他人交易',
        },
        {
          ...common,
          ledgerId: fixture.otherLedgerId,
          type: 'LEND',
          amount: 120000,
          title: '另一本帳',
        },
      ],
    });
    const before = await fixture.transactions();
    const documentId = await fixture.publish({
      page: 1,
      rows: [
        postingSource(1, -120000),
        postingSource(2, -40000),
        postingSource(3, -160000, 'subtotal'),
      ],
      drafts: [-120000, -40000].map((amount, index) => ({
        date: '2026-01-31',
        currency: 'TWD',
        amountMinor: String(amount),
        rowOrdinals: [index + 1],
        issueCodes: [],
        candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
      })),
    });
    await fixture.control(documentId, 3);
    const session = fixture.posting.reviewSession();
    let current = await session.preview(fixture.scope, { filter: 'ALL' });
    expect(current.rows[0]).toMatchObject({ status: 'DUPLICATE' });
    expect(current.rows[0]?.duplicates).toHaveLength(1);
    expect(current.rows[0]?.selectable.allFiltered).toBe(false);
    expect(current.rows[1]).toMatchObject({ status: 'READY', duplicates: [] });
    await fixture.decide({
      documentId,
      draftId: current.rows[0]!.draftIds[0]!,
      kind: 'DETAIL',
      detail: { merchant: '虛構聚餐' },
    });
    current = await session.preview(fixture.scope, { filter: 'ALL' });
    const first = current.rows[0]!;
    expect(first.duplicates).toHaveLength(2);
    const description = reviewRowView(current, first).duplicateReference;
    expect(description).toContain('2026-01-31 · 虛構聚餐 · 支出 TWD 1200.00');
    expect(description).toContain('2026-01-31 · 虛構聚餐 · 支出 TWD 350.00');
    expect(description).toContain('金額不同，可能漏記代付');
    for (const { id } of before) expect(description).not.toContain(id);
    expect(await fixture.transactions()).toEqual(before);
    const decision = { documentId, draftId: first.draftIds[0]!, kind: 'DUPLICATE' } as const;
    await fixture.decide({ ...decision, keep: true });
    current = await session.preview(fixture.scope, { filter: 'ALL' });
    expect(current.rows[0]?.status).toBe('READY');
    const keep = await fixture.pick([{ documentId, ordinal: 1 }]);
    const late = await fixture.prisma.transaction.create({
      data: { ...common, type: 'LEND', amount: 120000, title: '虛構借出' },
    });
    const beforeSkip = await fixture.transactions();
    await expect(fixture.confirm(keep)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    current = await session.preview(fixture.scope, { filter: 'ALL' });
    expect(current.rows[0]?.issues).toEqual(
      expect.arrayContaining(['POSSIBLE_DUPLICATE', 'IMPORT_DECISION_REVIEW_REQUIRED']),
    );
    expect(current.rows[0]?.duplicates.map(({ id }) => id)).toContain(late.id);
    await fixture.decide({ ...decision, keep: false });
    current = await session.preview(fixture.scope, { filter: 'ALL' });
    expect(current.rows[0]?.status).toBe('SKIPPED');
    expect(await fixture.transactions()).toEqual(beforeSkip);
  });

  it('IMP-06：分帳的代付列已刪除或使用臨時帳戶，只比對原份額', async () => {
    const account = await fixture.createAccount('虛構付款帳戶');
    const temporary = await fixture.prisma.account.create({
      data: { userId: fixture.uploaderId, name: '虛構臨時帳戶', isTemporary: true },
    });
    const category = await fixture.createCategory('餐飲');
    const shares: string[] = [];
    for (const deleted of [true, false]) {
      const split = await fixture.prisma.split.create({
        data: {
          ledgerId: fixture.ledgerId,
          ownerId: fixture.uploaderId,
          accountId: account.id,
          categoryId: category.id,
          date: new Date('2026-01-31'),
          method: 'AMOUNT',
          type: 'EXPENSE',
          total: 120000,
        },
      });
      const common = {
        ledgerId: split.ledgerId,
        creatorId: split.ownerId,
        splitId: split.id,
        date: split.date,
      };
      const share = await fixture.prisma.transaction.create({
        data: {
          ...common,
          accountId: account.id,
          type: 'EXPENSE',
          categoryId: category.id,
          amount: 40000,
        },
      });
      shares.push(share.id);
      await fixture.prisma.transaction.create({
        data: {
          ...common,
          accountId: deleted ? account.id : temporary.id,
          type: 'LEND',
          amount: 80000,
          deletedAt: deleted ? new Date() : null,
        },
      });
    }
    const { references } = await postingReferences(fixture.prisma, fixture.scope, 'TWD', [
      { date: '2026-01-31' },
    ]);
    expect(references.map(({ id }) => id).sort()).toEqual(shares.sort());
    expect(references.map(({ amountMinor }) => amountMinor)).toEqual(['-40000', '-40000']);
  });

  it('縮小交易讀取範圍後，核對結果與整本歷史相同', async () => {
    const { prior: transfer } = await fixture.prepareTransfer(true);
    const { prisma, scope } = fixture;
    const account = await fixture.createAccount('虛構付款帳戶');
    const otherAccount = await fixture.createAccount('虛構另一帳戶');
    const foreignAccount = await prisma.account.create({
      data: { userId: fixture.strangerId, name: '虛構他人帳戶', type: 'CASH' },
    });
    const category = await fixture.createCategory('虛構支出');
    const day = '2026-01-31';
    const correctedDay = '2024-03-22';
    const priorDay = new Date('2015-05-06');
    const common = {
      ledgerId: scope.ledgerId,
      creatorId: scope.uploaderId,
      accountId: account.id,
      date: new Date(day + 'T18:00:00Z'),
    };
    const split = await prisma.split.create({
      data: {
        ledgerId: scope.ledgerId,
        ownerId: scope.uploaderId,
        accountId: account.id,
        categoryId: category.id,
        date: common.date,
        type: 'EXPENSE',
        total: 1200,
        method: 'AMOUNT',
        title: '虛構分帳',
      },
    });
    const merge = await prisma.ledgerMerge.create({
      data: {
        userId: scope.uploaderId,
        sourceLedgerId: fixture.otherLedgerId,
        sourceLedgerName: '虛構舊帳本',
        targetLedgerId: scope.ledgerId,
      },
    });
    const mergeGroup = { mergeId: merge.id, mergedFromId: randomUUID() };
    const shareId = randomUUID();
    const ordinaryId = randomUUID();
    const olderId = randomUUID();
    const originalId = randomUUID();
    const repaymentId = randomUUID();
    await prisma.transaction.createMany({
      data: [
        { ...common, id: shareId, type: 'EXPENSE', amount: 400, splitId: split.id },
        {
          ...common,
          id: ordinaryId,
          type: 'EXPENSE',
          amount: 730,
          title: '虛構分帳',
          categoryId: category.id,
        },
        { ...common, id: olderId, type: 'EXPENSE', amount: 650, date: new Date(correctedDay) },
        {
          ...common,
          id: originalId,
          type: 'EXPENSE',
          amount: 100,
          date: priorDay,
          title: '  虛構 Ａ 商店 ',
        },
        { ...common, id: repaymentId, type: 'REPAY', amount: 2200 },
        { ...common, type: 'LEND', amount: 800, splitId: split.id },
        { ...common, type: 'COLLECT', amount: 900, ...mergeGroup },
        {
          ...common,
          type: 'BORROW',
          amount: 200,
          ...mergeGroup,
          date: priorDay,
          accountId: otherAccount.id,
        },
        { ...common, type: 'INCOME', amount: 200, differenceOfId: repaymentId },
        { ...common, type: 'INCOME', amount: 900, date: priorDay },
        { ...common, type: 'EXPENSE', amount: 1200, accountId: foreignAccount.id },
        { ...common, type: 'EXPENSE', amount: 1200, ledgerId: fixture.otherLedgerId },
      ],
    });
    const amounts = [-1200, -2000, 900, -650, 100];
    const rows = amounts.map((amount, index) => postingSource(index + 1, amount));
    const documentId = await fixture.publish({
      page: 1,
      rows,
      drafts: rows.map(({ ordinal, amountMinor }) => ({
        date: day,
        currency: 'TWD',
        amountMinor,
        rowOrdinals: [ordinal],
        issueCodes: [],
        candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
      })),
    });
    // 保留舊查詢的可見範圍與排序，作為同一份資料的對照。
    const history = await prisma.transaction.findMany({
      where: {
        ledgerId: scope.ledgerId,
        deletedAt: null,
        account: { userId: scope.uploaderId, isTemporary: false },
        OR: [
          { toAccountId: null },
          { toAccount: { userId: scope.uploaderId, isTemporary: false } },
        ],
        importGroupLinks: {
          none: { ledgerId: scope.ledgerId, batchId: scope.batchId, disposition: 'CREATED' },
        },
      },
      select: postingCandidateFields(scope),
      orderBy: { id: 'asc' },
    });
    // 對照組讀整本帳本內可見的正式轉帳，自行從交易列取得比對資料。
    const transfers = await prisma.transaction.findMany({
      where: {
        ledgerId: scope.ledgerId,
        deletedAt: null,
        type: 'TRANSFER',
        account: { userId: scope.uploaderId, isTemporary: false },
        toAccount: { userId: scope.uploaderId, isTemporary: false },
      },
      include: {
        importGroupLinks: {
          where: { batchId: scope.batchId, ledgerId: scope.ledgerId },
          select: { disposition: true },
        },
      },
    });
    const transferHistory: ReconciliationReference[] = transfers.map((row) => ({
      id: row.id,
      origin: 'EXISTING',
      ledgerId: row.ledgerId,
      visibleTo: scope.uploaderId,
      accountId: row.accountId!,
      transferAccountId: row.toAccountId!,
      currency: 'TWD',
      transactionType: 'TRANSFER',
      date: row.date.toISOString(),
      amountMinor: String(-row.amount),
      merchant: row.title ?? undefined,
      transferEvidence: {
        at: row.date,
        cents: row.amount,
        batchDisposition: row.importGroupLinks.some(({ disposition }) => disposition === 'CREATED')
          ? 'CREATED'
          : row.importGroupLinks[0]?.disposition,
      },
    }));
    const full = createStagedReviewSession(fixture.stage(), {
      canEdit: () => true,
      clock: () => fixture.now,
      readCatalog: () => postingCatalog(prisma, scope),
      readLedgerCurrency: () => 'TWD',
      references: () => [
        ...postingDuplicateReferences(
          history.filter(({ toAccountId }) => !toAccountId),
          scope,
          'TWD',
        ),
        ...transferHistory,
      ],
    });
    const session = fixture.posting.reviewSession();
    const query = { filter: 'ALL' } as const;
    const first = await session.preview(scope, query);
    expect(first).toEqual(await full.preview(scope, query));
    expect(
      first.rows.some(({ existingTransferCandidates }) =>
        existingTransferCandidates.includes(transfer!.id),
      ),
    ).toBe(true);
    const before = first.rows.filter((row) => row.documentId === documentId);
    expect(before.map(({ duplicates }) => duplicates.map(({ id }) => id))).toEqual([
      [shareId],
      [repaymentId],
      [],
      [],
      [],
    ]);
    const { rows: narrow } = await postingReferences(prisma, scope, 'TWD', [{ date: day }]);
    expect(narrow.map(({ id }) => id)).not.toContain(olderId);
    expect(narrow.map(({ id }) => id)).not.toContain(originalId);

    await fixture.decide({
      documentId,
      draftId: before[0]!.draftIds[0]!,
      kind: 'DETAIL',
      detail: { merchant: '虛構分帳' },
    });
    await fixture.decide({
      documentId,
      draftId: before[3]!.draftIds[0]!,
      kind: 'CORRECTION',
      values: { date: correctedDay },
    });
    await fixture.decide({
      documentId,
      draftId: before[4]!.draftIds[0]!,
      kind: 'DETAIL',
      detail: { kind: 'REFUND', merchant: '虛構 A 商店' },
    });
    const after = await session.preview(scope, query);
    expect(after).toEqual(await full.preview(scope, query));
    const result = after.rows.filter((row) => row.documentId === documentId);
    expect(result[0]!.duplicates.map(({ id, reasons }) => [id, reasons])).toEqual([
      [shareId, ['SAME_TRANSACTION']],
      [ordinaryId, ['DIFFERENT_AMOUNT']],
    ]);
    expect(reviewRowView(after, result[0]!).duplicateReference).toContain('金額不同，可能漏記代付');
    expect(result[3]!.duplicates.map(({ id }) => id)).toEqual([olderId]);
    expect(result[4]?.refundCandidates).toEqual([{ id: originalId, extent: 'FULL' }]);
    expect(result[4]?.drafts[0]?.kind).toBe('REFUND');
    expect(result[4]?.issues).not.toContain('REFUND_RULE_REQUIRED');
  });

  it('西元 0000 年的草稿可預覽，且同批有效日期仍提示重複', async () => {
    const account = await fixture.createAccount('虛構付款帳戶');
    const category = await fixture.createCategory('虛構支出');
    const day = '2026-05-01';
    const existing = await fixture.prisma.transaction.create({
      data: {
        ledgerId: fixture.ledgerId,
        creatorId: fixture.uploaderId,
        accountId: account.id,
        categoryId: category.id,
        type: 'EXPENSE',
        amount: 100,
        date: new Date(day),
      },
    });
    const publish = (date: string, amount: number) =>
      fixture.publish({
        page: 1,
        rows: [postingSource(1, amount)],
        drafts: [
          {
            date,
            currency: 'TWD',
            amountMinor: String(amount),
            rowOrdinals: [1],
            issueCodes: [],
            candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
          },
        ],
      });
    const validDocument = await publish(day, -100);
    const session = fixture.posting.reviewSession();
    const query = { filter: 'ALL' } as const;
    const before = await session.preview(fixture.scope, query);
    const valid = before.rows.find(({ documentId }) => documentId === validDocument);
    expect(valid?.duplicates.map(({ id }) => id)).toEqual([existing.id]);

    const invalidDate = '0000-05-01';
    const invalidDocument = await publish(invalidDate, -200);
    const after = await session.preview(fixture.scope, query);
    expect(after.rows.find(({ documentId }) => documentId === validDocument)).toMatchObject({
      statuses: valid!.statuses,
      issues: valid!.issues,
      duplicates: valid!.duplicates,
      selectable: valid!.selectable,
    });
    const invalid = after.rows.find(({ documentId }) => documentId === invalidDocument);
    expect(invalid?.drafts[0]?.date).toBe(invalidDate);
    expect(invalid?.issues).not.toContain('DATE_REQUIRED');
  });

  it('B8：資料庫可在西元 0001 年初及 9999 年底查到轉帳', async () => {
    const from = await fixture.createAccount('付款');
    const to = await fixture.createAccount('收款');
    const dates = ['0001-01-01', '9999-12-31'];
    for (const [index, date] of dates.entries()) {
      const amount = 100 + index;
      const prior = await formalTransfer(
        from.id,
        to.id,
        amount,
        date + (index === 0 ? 'T00:00:00.000Z' : 'T23:59:59.999Z'),
      );
      const target = await transferLeg({ accountId: from.id, amount: -amount, date });
      expect((await savedLeg(target)).row.existingTransferCandidates).toEqual([prior.id]);
    }
  });

  it('一般收入和支出沿用原預覽編號與入帳結果', async () => {
    const { prisma, scope } = fixture;
    const account = await fixture.createAccount('虛構收支帳戶');
    const expense = await fixture.createCategory('虛構支出');
    const income = await prisma.category.create({
      data: { ledgerId: scope.ledgerId, name: '虛構收入', type: 'INCOME' },
    });
    const spent = '2026-01-01';
    const earned = '2026-01-02';
    const historical = await prisma.transaction.create({
      data: {
        ledgerId: scope.ledgerId,
        creatorId: scope.uploaderId,
        accountId: account.id,
        type: 'EXPENSE',
        date: new Date(spent),
        amount: 50,
      },
    });
    const documentId = await fixture.publish({
      page: 1,
      rows: [postingSource(1, -100), postingSource(2, 200), postingSource(3, 100, 'subtotal')],
      drafts: [
        [spent, '-100', expense.id],
        [earned, '200', income.id],
      ].map(([date, amountMinor, categoryId], index) => ({
        date: date!,
        currency: 'TWD',
        amountMinor: amountMinor!,
        rowOrdinals: [index + 1],
        issueCodes: [],
        candidateGroups: [fixture.match(account.id), fixture.categoryMatch(categoryId!)],
      })),
    });
    await fixture.control(documentId, 3);
    const preview = await fixture.pick([1, 2].map((ordinal) => ({ documentId, ordinal })));
    const selection = await fixture.posting.reviewSession().postingSelection(scope, preview.review);
    const catalog = await postingCatalog(prisma, scope);
    const rows = await prisma.transaction.findMany({
      where: { id: historical.id },
      select: postingCandidateFields(scope),
    });
    // 基準版只把同帳戶同日的歷史放進該組摘要。收入組沒有歷史。
    const legacyGroups = postingGroups(selection).map((group) => {
      const { id, entries, links, sources, proposals, draftDates } = group;
      return [
        { id, entries, links, sources, proposals, draftDates },
        reviewDigest([catalogTargets(group, catalog), draftDates.includes(spent) ? rows : []]),
      ];
    });
    expect(preview.previewId).toBe(reviewDigest([preview.review, legacyGroups]));
    expect((await fixture.confirm(preview)).groups).toMatchObject([
      { status: 'POSTED' },
      { status: 'POSTED' },
    ]);
    expect((await fixture.transactions()).filter(({ id }) => id !== historical.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'EXPENSE',
          date: new Date(spent),
          amount: 100,
          categoryId: expense.id,
        }),
        expect.objectContaining({
          type: 'INCOME',
          date: new Date(earned),
          amount: 200,
          categoryId: income.id,
        }),
      ]),
    );
    expect(await fixture.counts()).toMatchObject({ transactions: 3, groups: 2, claims: 2 });
  });

  it.each([false, true])(
    '每組重查使用同一次確認編號，含第 2 組與續辦（續辦 %s）',
    async (resume) => {
      const preview = await fixture.prepare(2, { equal: true });
      const key = randomUUID();
      const recheck = jest.spyOn(postingData, 'recheckCandidates');
      try {
        if (resume) {
          fixture.interrupt('afterCommit');
          await expect(fixture.confirm(preview, key)).rejects.toThrow('中斷驗收');
          await fixture.restart();
        }
        const result = await fixture.confirm(preview, key, resume);
        expect(result.groups).toMatchObject([{ status: 'POSTED' }, { status: 'POSTED' }]);
        expect(result.confirmationId).toBeDefined();
        expect(recheck.mock.calls.map(([, { confirmationId }]) => confirmationId)).toEqual([
          result.confirmationId,
          result.confirmationId,
        ]);
      } finally {
        recheck.mockRestore();
      }
    },
  );

  it('鎖內實際查詢沿用預覽的同日邊界與純連結條件', async () => {
    const { prisma, scope } = fixture;
    const account = await fixture.createAccount('虛構付款帳戶');
    const destination = await fixture.createAccount('虛構收款帳戶');
    const common = {
      ledgerId: scope.ledgerId,
      creatorId: scope.uploaderId,
      accountId: account.id,
      amount: 100,
    };
    const transactions = await prisma.transaction.createManyAndReturn({
      data: [
        { ...common, type: 'EXPENSE', date: new Date('2026-01-31T00:00:00.000Z') },
        { ...common, type: 'EXPENSE', date: new Date('2026-01-31T23:59:59.999Z') },
        {
          ...common,
          type: 'TRANSFER',
          toAccountId: destination.id,
          date: new Date('2026-02-01T00:00:00.000Z'),
        },
      ],
      select: { id: true, type: true },
    });
    const linked = transactions.find(({ type }) => type === 'TRANSFER')!;
    const history = await prisma.transaction.findMany({
      where: { ledgerId: scope.ledgerId },
      orderBy: { id: 'asc' },
      select: postingCandidateFields(scope),
    });
    const day = '2026-01-31';
    const expense: PostingGroup = {
      id: 'expense',
      entries: [
        {
          type: 'EXPENSE',
          date: day,
          amount: 100,
          account: { id: account.id, proposal: false },
          sources: [],
        },
      ],
      links: [],
      sources: [],
      proposals: [],
      draftDates: [day],
    };
    const linkOnly: PostingGroup = {
      ...expense,
      id: 'link-only',
      entries: [],
      links: [{ id: linked.id, sources: [] }],
      transferProbes: [
        transferProbe(
          {
            accountId: account.id,
            transferAccountId: destination.id,
            amountMinor: '-100',
            currency: 'TWD',
            date: day,
          },
          'TWD',
        )!,
      ],
    };
    const catalog = await postingCatalog(prisma, scope);
    const expenseEvidence = postingData.groupEvidence(expense, catalog, history);
    const formal = await postingReferences(prisma, scope, 'TWD', [
      {
        accountId: account.id,
        transferAccountId: destination.id,
        amountMinor: '-100',
        currency: 'TWD',
        date: day,
      },
    ]);
    const linkEvidence = postingData.groupEvidence(
      linkOnly,
      catalog,
      formal.rows,
      formal.transferRows,
    );
    expect(expenseEvidence.related.map(({ id }) => id)).toEqual(
      history.filter(({ id }) => id !== linked.id).map(({ id }) => id),
    );
    expect(linkEvidence.transfers.map(({ id }) => id)).toEqual([linked.id]);
    await prisma.$transaction(async (tx) => {
      const recheckScope = { ...scope, confirmationId: randomUUID() };
      await postingData.recheckCandidates(tx, recheckScope, expense, expenseEvidence);
      await postingData.recheckCandidates(tx, recheckScope, linkOnly, linkEvidence);
    });
  });

  it('鎖定前查無候選，鎖定後出現同日支出時新增 0 筆', async () => {
    const preview = await fixture.prepare(1);
    const key = randomUUID();
    const { prisma, ledgerId, uploaderId } = fixture;
    const account = await prisma.account.findFirstOrThrow({ where: { userId: uploaderId } });
    const existing = await prisma.transaction.create({
      data: {
        ledgerId,
        creatorId: uploaderId,
        accountId: account.id,
        type: 'EXPENSE',
        date: new Date('2025-12-31'),
        amount: 100,
      },
    });
    const recheckCandidates = postingData.recheckCandidates;
    const recheck = jest
      .spyOn(postingData, 'recheckCandidates')
      .mockImplementationOnce(async (tx, ...args) => {
        const delegate = tx.transaction;
        const findMany = delegate.findMany.bind(delegate);
        const before = jest.spyOn(delegate, 'findMany').mockImplementationOnce(
          (query) =>
            findMany(query).then(async (rows) => {
              expect(rows).toHaveLength(0);
              // 只改日期，不必等入帳交易持有的帳戶鎖。
              await prisma.transaction.update({
                where: { id: existing.id },
                data: { date: new Date('2026-01-01') },
              });
              return rows;
            }) as ReturnType<typeof findMany>,
        );
        try {
          await recheckCandidates(tx, ...args);
        } finally {
          const called = before.mock.calls.length > 0;
          before.mockRestore();
          expect(called).toBe(true);
        }
      });
    try {
      const result = await fixture.confirm(preview, key);
      expect(result.groups).toMatchObject([{ status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' }]);
      expect(result.confirmationId).toBeUndefined();
      expect(await fixture.counts()).toMatchObject({
        transactions: 1,
        groups: 0,
        claims: 0,
        keys: 0,
        batches: 0,
        confirmations: 0,
      });
      expect(await fixture.transactions()).toMatchObject([
        { id: existing.id, date: new Date('2026-01-01') },
      ]);
    } finally {
      recheck.mockRestore();
    }
    // 把外部交易移回原日期，讓同一個預覽與防重鍵可以再送。
    await prisma.transaction.update({ where: { id: existing.id }, data: { date: existing.date } });
    const retried = await fixture.confirm(preview, key);
    expect(retried.groups).toMatchObject([{ status: 'POSTED' }]);
    expect(retried.confirmationId).toBeDefined();
    expect(await fixture.counts()).toMatchObject({
      transactions: 2,
      groups: 1,
      claims: 1,
      keys: 1,
      batches: 1,
      confirmations: 1,
    });
  });

  it('IMP-06：鎖內重查抓到只符合入帳日的新借出，第二組寫入 0 筆', async () => {
    const account = await fixture.createAccount('虛構付款帳戶');
    const category = await fixture.createCategory('虛構支出');
    const rows = [postingSource(1, -100), postingSource(2, -200)];
    const documentId = await fixture.publish({
      page: 1,
      rows: [...rows, postingSource(3, -300, 'subtotal')],
      drafts: rows.map(({ ordinal, amountMinor }) => ({
        purchaseDate: `2026-01-0${ordinal}`,
        postingDate: `2026-02-0${ordinal}`,
        currency: 'TWD',
        amountMinor,
        rowOrdinals: [ordinal],
        issueCodes: [],
        candidateGroups: [fixture.match(account.id), fixture.categoryMatch(category.id)],
      })),
    });
    await fixture.control(documentId, 3);
    const preview = await fixture.pick(rows.map(({ ordinal }) => ({ ordinal, documentId })));
    const lateIds: string[] = [];
    fixture.at('afterCommit', async () => {
      // 不依賴組別提交順序。兩筆都加在入帳日，讓尚未提交的組必須重核。
      for (const { ordinal } of rows) {
        const late = await fixture.prisma.transaction.create({
          data: {
            ledgerId: fixture.ledgerId,
            creatorId: fixture.uploaderId,
            accountId: account.id,
            date: new Date(`2026-02-0${ordinal}`),
            type: 'LEND',
            amount: ordinal * 100,
          },
        });
        lateIds.push(late.id);
      }
    });
    const result = await fixture.confirm(preview);
    expect(result.groups.map(({ status }) => status)).toEqual(['POSTED', 'FAILED']);
    expect(result.groups[1]).toMatchObject({ code: 'IMPORT_MATCH_CONFLICT' });
    expect(await fixture.counts()).toMatchObject({ transactions: 3, sourceLinks: 1, claims: 1 });
    const session = fixture.posting.reviewSession();
    const review = await session.preview(fixture.scope, { filter: 'ALL' });
    const blocked = review.rows.find(({ status }) => status === 'DUPLICATE')!;
    expect(blocked.duplicates.map(({ id }) => id)).toEqual([lateIds[blocked.ordinal - 1]]);
    expect(reviewRowView(review, blocked).duplicateReference).toContain('借出 · 支出');
  });

  it.each(['afterLock', 'beforeCommit', 'afterCommit', 'afterProgress'] as const)(
    'IMP-10：%s 中斷，重啟後仍只入帳 1 次',
    async (point) => {
      const preview = await fixture.prepare(1);
      const key = randomUUID();
      fixture.interrupt(point);
      await expect(fixture.confirm(preview, key)).rejects.toThrow('中斷驗收');
      await fixture.restart();
      const saved = await fixture.progress();
      expect(saved).toHaveLength(point === 'afterProgress' ? 1 : 0);
      const replay = await fixture.confirm(preview, key);
      expect(replay.groups[0]?.status).toBe('POSTED');
      expect(await fixture.progress()).toHaveLength(1);
      expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 1, keys: 1 });
    },
  );

  it('部分完成後普通重送只回既有結果；明確續辦補齊其餘組', async () => {
    const preview = await fixture.prepare(3, { proposals: true });
    const key = randomUUID();
    fixture.interrupt('afterCommit');
    await expect(fixture.confirm(preview, key)).rejects.toThrow('中斷驗收');
    await fixture.restart();
    expect((await fixture.confirm(preview, key)).groups.map(({ status }) => status)).toEqual([
      'POSTED',
      'PENDING',
      'PENDING',
    ]);
    expect(await fixture.counts()).toMatchObject({ transactions: 1, keys: 1 });
    expect(
      (await fixture.confirm(preview, key, true)).groups.every(({ status }) => status === 'POSTED'),
    ).toBe(true);
    expect(await fixture.counts()).toMatchObject({
      transactions: 3,
      keys: 1,
      accounts: 1,
      categories: 1,
      resolutions: 2,
    });
  });

  it('來源與選取鎖住後拒絕編輯。草稿到期後仍回正式結果', async () => {
    const preview = await fixture.prepare(1);
    const key = randomUUID();
    const before = await fixture.stage().readReviewState(fixture.scope);
    fixture.at('afterLock', async () => {
      await expect(
        fixture.stage().saveReviewState(fixture.scope, {
          expected: before.version,
          selections: [],
        }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_POSTING_LOCKED' });
    });
    const original = await fixture.confirm(preview, key);
    fixture.now += 31 * DAY;
    await fixture.restart();
    const replay = await fixture.confirm(preview, key);
    expect(replay.groups).toEqual(original.groups);
    expect(await fixture.counts()).toMatchObject({ transactions: 1, keys: 1 });
  });

  it('配對改動後保留第一組，重啟可讀第二組的失敗原因', async () => {
    const preview = await fixture.prepare(2);
    const key = randomUUID();
    fixture.at('afterCommit', async () => {
      await fixture.prisma.category.updateMany({
        where: { ledgerId: fixture.ledgerId },
        data: { name: '已變更的虛構分類' },
      });
    });
    const recorded = await fixture.confirm(preview, key);
    expect(recorded.groups.map(({ status }) => status)).toEqual(['POSTED', 'FAILED']);
    expect(recorded.groups[1]).toMatchObject({ code: 'IMPORT_MATCH_CONFLICT' });
    await fixture.restart();
    expect((await fixture.confirm(preview, key)).groups).toEqual(recorded.groups);
    await expect(fixture.confirm(preview, key, true)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    const refreshed = await fixture.selectRemaining();
    await fixture.confirm(refreshed);
    expect(await fixture.counts()).toMatchObject({ transactions: 2, groups: 2, keys: 2 });
  });

  it('IMP-11：正式提交先持有成員鎖，撤權等待提交且後續讀取拒絕', async () => {
    const preview = await fixture.prepare(1);
    const key = randomUUID();
    const pending: Promise<void>[] = [];
    fixture.at('beforeCommit', async () => {
      pending.push(fixture.revoke());
      void pending[0]!.catch(() => undefined);
      let blocking = 0;
      for (let attempt = 0; attempt < 30 && blocking === 0; attempt++) {
        const [activity] = await fixture.prisma.$queryRaw<{ blocked: number }[]>`
          SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND cardinality(pg_blocking_pids(pid)) > 0`;
        blocking = activity?.blocked ?? 0;
        if (!blocking) await setTimeout(10);
      }
      expect(blocking).toBe(1);
    });
    try {
      await fixture.confirm(preview, key);
    } catch (error) {
      expect(error).toMatchObject({ errorCode: 'NOT_FOUND' });
    } finally {
      await Promise.all(pending);
    }
    await expect(fixture.confirm(preview, key)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(await fixture.counts()).toMatchObject({ transactions: 1, groups: 1, keys: 1 });
  });

  it('共享帳本缺本人付款人時整組回滾', async () => {
    const preview = await fixture.prepare(1, { proposals: true });
    await fixture.prisma.ledgerPerson.deleteMany({
      where: { ledgerId: fixture.ledgerId, userId: fixture.uploaderId },
    });
    const result = await fixture.confirm(preview);
    expect(result.groups[0]).toMatchObject({ status: 'FAILED', code: 'IMPORT_MATCH_CONFLICT' });
    expect(await fixture.counts()).toEqual(fixture.empty);
  });

  it('IMP-11：跨人、跨帳、唯讀與撤權後的正式結果讀寫皆拒絕', async () => {
    const preview = await fixture.prepare(2);
    const key = randomUUID();
    await fixture.assertUnauthorized(preview, key);
    fixture.interrupt('afterCommit');
    await expect(fixture.confirm(preview, key)).rejects.toThrow('中斷驗收');
    await fixture.revoke();
    await expect(fixture.confirm(preview, key, true)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    expect(await fixture.counts()).toMatchObject({ transactions: 1, keys: 1 });
  });

  it.each(['revoke', 'archive'] as const)(
    'IMP-11：%s 在鎖帳本前提交，這一組寫入 0',
    async (change) => {
      const preview = await fixture.prepare(1);
      fixture.at('afterLock', () => fixture.changeAccess(change));
      await expect(fixture.confirm(preview)).rejects.toMatchObject({
        errorCode: change === 'revoke' ? 'NOT_FOUND' : 'LEDGER_ARCHIVED',
      });
      expect(await fixture.counts()).toMatchObject({ transactions: 0, keys: 0 });
    },
  );
});

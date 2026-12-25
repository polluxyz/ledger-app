import type { INestApplication } from '@nestjs/common';
import type {
  ApiErrorResponse,
  LedgerStatistics,
  StatisticsEntries as EntriesPage,
  StatisticsPerspective,
  StatisticsTotals,
} from '@ledger/shared';
import request from 'supertest';
import type { PrismaService } from '../src/prisma/prisma.service';
import { createE2EApp, createSharedLedger, httpServer, resetDb } from './e2e-utils';
import { auth, person } from './linking-utils';
import {
  createStatisticsAttributionShapes,
  createStatisticsExamples,
  createStatisticsTransaction,
  readStatisticsReference,
  type StatisticsExamples,
} from './statistics-fixtures';

const PERIOD = { from: '2026-10-01', to: '2026-10-31' };
const PERSPECTIVES = ['LEDGER', 'MINE'] as const;

/** 從 HTTP 驗證與現有統計的金額一致、分頁版本和帳本隔離。 */
describe('Statistics entries (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let examples: StatisticsExamples;

  beforeAll(async () => ({ app, prisma } = await createE2EApp()));
  beforeEach(async () => {
    await resetDb(prisma);
    examples = await createStatisticsExamples(app, prisma);
  });
  afterAll(() => app?.close());

  function entries(
    query: Record<string, unknown> = {},
    ledgerId = examples.homeLedgerId,
    token = examples.me.token,
  ) {
    return request(httpServer(app))
      .get(`/api/ledgers/${ledgerId}/statistics/entries`)
      .set(auth(token))
      .query({ ...PERIOD, perspective: 'LEDGER', limit: 5, ...query });
  }

  async function readPage(
    query: Record<string, unknown> = {},
    ledgerId?: string,
    token?: string,
  ): Promise<EntriesPage> {
    return (await entries(query, ledgerId, token).expect(200)).body as EntriesPage;
  }

  function sum(entries: EntriesPage['entries']): StatisticsTotals {
    const income = entries
      .filter((entry) => entry.direction === 'INCOME')
      .reduce((total, entry) => total + entry.amount, 0);
    const expense = entries
      .filter((entry) => entry.direction === 'EXPENSE')
      .reduce((total, entry) => total + entry.amount, 0);
    return { income, expense, net: income - expense };
  }

  it('SC-P66: 對照兩個口徑的總額，包含分類、未分類和方向條件', async () => {
    const { homeLedgerId, dailyLedgerId, categories, me } = examples;
    await createStatisticsAttributionShapes(app, prisma, examples);
    for (const [ledgerId, categoryId] of [
      [homeLedgerId, categories.dinner],
      [dailyLedgerId, categories.lunch],
    ] as const) {
      for (const filters of [
        {},
        { categoryIds: [categoryId] },
        { categoryIds: [categoryId], includeUncategorized: true },
        { includeUncategorized: true },
      ]) {
        for (const perspective of PERSPECTIVES) {
          const legacyTotals = async (perspective: StatisticsPerspective) => {
            const response = await request(httpServer(app))
              .get(`/api/ledgers/${ledgerId}/statistics`)
              .set(auth(me.token))
              .query({ ...PERIOD, ...filters, perspective })
              .expect(200);
            return (response.body as LedgerStatistics).totals;
          };
          const ledger = await legacyTotals('LEDGER');
          const mine = await legacyTotals('MINE');
          const page = await readPage({ ...filters, perspective, limit: 50 }, ledgerId);
          expect(page.totals).toEqual({ ledger, mine });
          expect(page.nextOffset).toBeNull();
          expect(page.entries).toHaveLength(page.count);
          expect(page.entries.every((entry) => entry.amount > 0)).toBe(true);
          expect(sum(page.entries)).toEqual(perspective === 'LEDGER' ? ledger : mine);
          const expensePage = await readPage(
            { ...filters, perspective, direction: 'EXPENSE', limit: 50 },
            ledgerId,
          );
          expect(expensePage.totals).toEqual({
            ledger: { income: 0, expense: ledger.expense, net: 0 - ledger.expense },
            mine: { income: 0, expense: mine.expense, net: 0 - mine.expense },
          });
          expect(expensePage.entries).toEqual(
            page.entries.filter((entry) => entry.direction === 'EXPENSE'),
          );
        }
      }
    }
  });

  it('SC-P66: 台灣曾實施夏令時間的日期仍按固定 UTC+08:00 顯示', async () => {
    const { dailyLedgerId, me, categories } = examples;
    await createStatisticsTransaction(prisma, {
      ledgerId: dailyLedgerId,
      creatorId: me.userId,
      accountId: me.cashId,
      categoryId: categories.breakfast,
      type: 'EXPENSE',
      amount: 100,
      date: new Date('1979-07-01T15:30:00Z'),
    });
    const day = '1979-07-01';
    const page = await readPage({ from: day, to: day }, dailyLedgerId);
    expect(page.totals.ledger.expense).toBe(100);
    expect(page.count).toBe(1);
    expect(page.entries.map((entry) => entry.date)).toEqual([day]);
  });

  it('SC-P66: 只查收入時，兩種口徑的支出為零且筆數只算收入', async () => {
    const all = await readPage();
    expect(all.totals.ledger.expense).toBeGreaterThan(0);
    expect(all.totals.mine.expense).toBeGreaterThan(0);
    const income = await readPage({ direction: 'INCOME' });
    expect(income.totals).toEqual({
      ledger: { income: 20000, expense: 0, net: 20000 },
      mine: { income: 20000, expense: 0, net: 20000 },
    });
    expect(income.count).toBe(1);
    expect(income.entries.map((entry) => entry.direction)).toEqual(['INCOME']);
  });

  it('SC-P67: 分類條件只換順序時，版本與分頁結果相同', async () => {
    const { dinner, daily } = examples.categories;
    const first = await readPage({ categoryIds: [dinner, daily] });
    expect(first.count).toBe(2);
    const reordered = await readPage({ categoryIds: [daily, dinner] });
    expect(reordered.version).toBe(first.version);
    expect(reordered).toEqual(first);
  });

  it.each([0, 5, 6])('SC-P67: %d 筆且同一天時依編號跨頁，以分帳份額加總', async (count) => {
    const { homeLedgerId, me, mePersonId, meiPersonId } = examples;
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const transaction = await createStatisticsTransaction(prisma, {
        id: `00000000-0000-4000-8000-00000000000${index}`,
        ledgerId: homeLedgerId,
        creatorId: me.userId,
        accountId: me.cashId,
        type: 'EXPENSE',
        amount: 30,
        date: new Date(Date.UTC(2026, 10, 5, 8 + index)),
      });
      ids.push(transaction.id);
      await prisma.ledgerSplit.create({
        data: {
          transactionId: transaction.id,
          method: 'AMOUNT',
          shares: {
            create: [
              { personId: mePersonId, share: 10, sortOrder: 0 },
              { personId: meiPersonId, share: 20, sortOrder: 1 },
            ],
          },
        },
      });
    }
    const query = { from: '2026-11-01', to: '2026-11-30' };
    for (const perspective of PERSPECTIVES) {
      const first = await readPage({ ...query, perspective });
      expect(first.count).toBe(count);
      expect(first.nextOffset).toBe(count > 5 ? 5 : null);
      const combined = [...first.entries];
      if (first.nextOffset !== null) {
        const second = await readPage({
          ...query,
          perspective,
          offset: first.nextOffset,
          version: first.version,
          limit: 20,
        });
        expect(second.count).toBe(count);
        expect(second.totals).toEqual(first.totals);
        expect(second.version).toBe(first.version);
        expect(second.nextOffset).toBeNull();
        combined.push(...second.entries);
      }
      expect(combined.map((entry) => entry.transactionId)).toEqual(ids.sort());
      expect(combined.every((entry) => entry.date === '2026-11-05')).toBe(true);
      expect(sum(combined)).toEqual(
        perspective === 'LEDGER' ? first.totals.ledger : first.totals.mine,
      );
      expect(sum(combined).expense).toBe(count * (perspective === 'LEDGER' ? 30 : 10));
    }
  });

  it('SC-P67: 先按台灣曆日再按編號分頁，改日期後拒絕舊版本', async () => {
    const { homeLedgerId, me, categories } = examples;
    const olderId = '00000000-0000-4000-8000-000000000001';
    const firstId = '00000000-0000-4000-8000-000000000002';
    const secondId = '00000000-0000-4000-8000-000000000003';
    for (const [id, date] of [
      [secondId, '2026-11-06T15:00:00Z'],
      [olderId, '2026-11-05T15:59:00Z'],
      [firstId, '2026-11-05T17:00:00Z'],
    ] as const) {
      await createStatisticsTransaction(prisma, {
        id,
        ledgerId: homeLedgerId,
        creatorId: me.userId,
        accountId: me.cashId,
        categoryId: categories.dinner,
        type: 'EXPENSE',
        amount: 100,
        date: new Date(date),
      });
    }
    const query = { from: '2026-11-01', to: '2026-11-30', limit: 2 };
    const first = await readPage(query);
    expect(first.entries.map((entry) => [entry.date, entry.transactionId])).toEqual([
      ['2026-11-06', firstId],
      ['2026-11-06', secondId],
    ]);
    expect(first.nextOffset).toBe(2);
    const continuation = { ...query, offset: first.nextOffset, version: first.version };
    const second = await readPage(continuation);
    expect(second.entries.map((entry) => [entry.date, entry.transactionId])).toEqual([
      ['2026-11-05', olderId],
    ]);
    expect(second.nextOffset).toBeNull();

    await prisma.transaction.update({
      where: { id: olderId },
      data: { date: new Date('2026-11-06T16:00:00Z') },
    });
    const stale = await entries(continuation).expect(409);
    expect(stale.body).toMatchObject({ errorCode: 'STATISTICS_ENTRIES_CHANGED' });
    const refreshed = await readPage(query);
    expect(refreshed.entries[0]?.transactionId).toBe(olderId);
    expect(refreshed.entries[0]?.date).toBe('2026-11-07');
  });

  it.each(['add', 'delete', 'amount', 'title', 'category name', 'shares'] as const)(
    'SC-P67: 修改後續頁的資料（%s）後回 409',
    async (change) => {
      const { homeLedgerId, me, categories } = examples;
      const split = await prisma.ledgerSplit.findFirstOrThrow({
        where: { transaction: { ledgerId: homeLedgerId } },
        include: { shares: { orderBy: { sortOrder: 'asc' } } },
      });
      const target = await prisma.transaction.findFirstOrThrow({
        where: { categoryId: categories.daily },
      });
      // 第一頁只有較新的一筆，所有變更都在分頁之外。
      await createStatisticsTransaction(prisma, {
        ledgerId: homeLedgerId,
        creatorId: me.userId,
        type: 'EXPENSE',
        amount: 42,
        date: new Date('2026-10-31T00:00:00Z'),
      });
      const first = await readPage({ limit: 1 });
      const where = { id: target.id };
      switch (change) {
        case 'add':
          await createStatisticsTransaction(prisma, {
            ledgerId: homeLedgerId,
            creatorId: me.userId,
            type: 'EXPENSE',
            amount: 25,
          });
          break;
        case 'delete':
          await prisma.transaction.update({ where, data: { deletedAt: new Date() } });
          break;
        case 'amount':
          await prisma.transaction.update({ where, data: { amount: { increment: 10 } } });
          break;
        case 'title':
          await prisma.transaction.update({ where, data: { title: '名稱，有逗號及「引號」' } });
          break;
        case 'category name':
          await prisma.category.update({
            where: { id: categories.daily },
            data: { name: '新的分類名稱' },
          });
          break;
        case 'shares':
          await prisma.$transaction([
            prisma.ledgerShare.update({
              where: { id: split.shares[0]!.id },
              data: { share: { increment: 1 } },
            }),
            prisma.ledgerShare.update({
              where: { id: split.shares[1]!.id },
              data: { share: { decrement: 1 } },
            }),
          ]);
      }
      const response = await entries({
        offset: first.nextOffset,
        version: first.version,
      }).expect(409);
      expect(response.body).toMatchObject({ errorCode: 'STATISTICS_ENTRIES_CHANGED' });
    },
  );

  it('SC-P68: 其他成員回應只含公開欄位，差額對任何人都無交易編號', async () => {
    const { homeLedgerId, me, mei } = examples;
    await createStatisticsAttributionShapes(app, prisma, examples);
    const { transactions } = await readStatisticsReference(prisma, homeLedgerId);
    const ownFixed = transactions.filter(
      (row) =>
        row.creatorId === me.userId &&
        (row.differenceOfId !== null ||
          ['FORGIVE', 'FORGIVEN'].includes(row.debtEntry?.kind ?? '')),
    );
    expect(ownFixed).toHaveLength(4);
    // 不同人的差額金額相同，使用曆日區分回應中沒有編號的差額。
    const ownDifferenceDay = '2026-10-16';
    await prisma.transaction.updateMany({
      where: {
        id: { in: ownFixed.filter((row) => row.differenceOfId !== null).map((row) => row.id) },
      },
      data: { date: new Date(`${ownDifferenceDay}T00:00:00Z`) },
    });
    const note = '只給本人看的備註';
    await prisma.debtEntry.updateMany({
      where: { counterparty: { ownerId: me.userId } },
      data: { note },
    });
    const owner = await readPage({ limit: 50 });
    const other = await readPage({ limit: 50 }, homeLedgerId, mei.token);
    expect(Object.keys(other).sort()).toEqual([
      'count',
      'entries',
      'nextOffset',
      'totals',
      'version',
    ]);
    for (const entry of other.entries) {
      const keys = ['amount', 'category', 'date', 'direction', 'groupKind', 'title'];
      if (entry.transactionId !== undefined) keys.push('transactionId');
      expect(Object.keys(entry).sort()).toEqual(keys.sort());
      if (entry.category) expect(Object.keys(entry.category).sort()).toEqual(['id', 'name']);
    }
    const json = JSON.stringify(other);
    for (const forbidden of [
      note,
      '固定分組私密對象',
      'differenceOfId',
      'shares',
      'accountId',
      me.cashId,
      examples.mePersonId,
    ]) {
      expect(json).not.toContain(forbidden);
    }
    for (const row of ownFixed) {
      if (row.differenceOfId !== null) {
        for (const [page, groupKind] of [
          [owner, 'DIFFERENCE'],
          [other, 'UNCATEGORIZED'],
        ] as const) {
          const difference = page.entries.filter(
            (entry) =>
              entry.date === ownDifferenceDay &&
              entry.amount === row.amount &&
              entry.direction === row.type,
          );
          expect(difference).toHaveLength(1);
          expect(difference[0]?.groupKind).toBe(groupKind);
          expect(difference[0]).not.toHaveProperty('transactionId');
          expect(JSON.stringify(page)).not.toContain(row.id);
        }
      } else {
        expect(other.entries.find((entry) => entry.transactionId === row.id)?.groupKind).toBe(
          'UNCATEGORIZED',
        );
        expect(owner.entries).toContainEqual(
          expect.objectContaining({
            transactionId: row.id,
            groupKind: row.debtEntry?.kind === 'FORGIVE' ? 'BAD_DEBT' : 'DEBT_FORGIVEN',
          }),
        );
      }
    }
  });

  it('SC-P69: 檢視者與封存帳本可讀，退出及非成員被拒絕', async () => {
    const { homeLedgerId, dailyLedgerId, me } = examples;
    const outsider = await person(app, 'entries-outsider@example.com', '非成員');
    const viewer = await person(app, 'entries-viewer@example.com', '檢視者');
    await request(httpServer(app))
      .post(`/api/ledgers/${homeLedgerId}/members`)
      .set(auth(me.token))
      .send({ email: viewer.email, role: 'VIEWER' })
      .expect(201);
    const first = await readPage({ limit: 1 }, homeLedgerId, viewer.token);
    const continuation = { offset: first.nextOffset, version: first.version };
    await entries(continuation, homeLedgerId, outsider.token).expect(404);
    await entries(continuation, dailyLedgerId, viewer.token).expect(404);
    await entries(continuation, homeLedgerId, me.token).expect(409);
    await request(httpServer(app))
      .post(`/api/ledgers/${homeLedgerId}/leave`)
      .set(auth(viewer.token))
      .send({ targetLedgerId: null, excludedItemIds: [] })
      .expect(204);
    await entries(continuation, homeLedgerId, viewer.token).expect(404);
    await request(httpServer(app))
      .post(`/api/ledgers/${homeLedgerId}/archive`)
      .set(auth(me.token))
      .expect(201);
    expect((await readPage({}, homeLedgerId, me.token)).count).toBeGreaterThan(0);
  });

  it('SC-P69: 即使同為空結果，版本也只適用相同帳本、口徑及條件', async () => {
    const otherLedger = await createSharedLedger(app, examples.me.token, '另一個帳本');
    const period = { from: '2026-09-01', to: '2026-09-30' };
    const first = await readPage(period);
    expect(first.count).toBe(0);
    const continuation = { ...period, offset: 0, version: first.version };
    for (const [change, ledgerId] of [
      [{}, otherLedger],
      [{ perspective: 'MINE' }, examples.homeLedgerId],
      [{ direction: 'EXPENSE' }, examples.homeLedgerId],
      [{ categoryIds: [examples.categories.dinner] }, examples.homeLedgerId],
      [{ includeUncategorized: true }, examples.homeLedgerId],
      [{ from: '2026-09-02' }, examples.homeLedgerId],
    ] as const) {
      const response = await entries({ ...continuation, ...change }, ledgerId).expect(409);
      expect(response.body).toMatchObject({ errorCode: 'STATISTICS_ENTRIES_CHANGED' });
      expect(Object.keys(response.body as object).sort()).toEqual([
        'errorCode',
        'message',
        'statusCode',
      ]);
    }
  });

  it('拒絕不成對、格式錯誤與不支援的篩選', async () => {
    const version = 'a'.repeat(64);
    for (const query of [
      { offset: 1 },
      { version },
      { offset: -1, version },
      { offset: '1e1', version },
      { offset: 1, version: 'bad' },
      { offset: [1, 2], version },
      { offset: '9007199254740992', version },
      { offset: 1, version: [version, version] },
      { limit: 0 },
      { limit: 51 },
      { direction: 'TRANSFER' },
      { categoryIds: [examples.categories.breakfast] },
    ]) {
      const response = await entries(query).expect(400);
      expect((response.body as ApiErrorResponse).details).toContain('Invalid statistics filters.');
    }
    for (const query of [
      { personIds: examples.mePersonId },
      { accountIds: examples.me.cashId },
      { includeOtherAccounts: false },
    ]) {
      await entries(query).expect(400);
    }
  });
});

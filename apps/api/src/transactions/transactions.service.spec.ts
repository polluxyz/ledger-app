import { MAX_AMOUNT_CENTS } from '@ledger/shared';
import { createIdempotencyStub } from '../idempotency/idempotency.testing';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { Prisma } from '../generated/prisma/client';
import { AppException } from '../common/exceptions/app.exception';
import { PrismaService } from '../prisma/prisma.service';
import { TransactionsService } from './transactions.service';
import { LedgerPeopleService } from '../ledger-people/ledger-people.service';
import { CategoriesService } from '../categories/categories.service';
import { AccountsService } from '../accounts/accounts.service';

/**
 * TransactionsService 的單元測試（Prisma 全程 mock）：分類一致性、列表的預設值／
 * 上限／篩選／分頁信封、更新時重驗、軟刪除，以及 2c 新增的兩大塊——
 * **帳戶的條件必填規則**與**帳戶的隱私遮蔽**。
 */
describe('TransactionsService', () => {
  let service: TransactionsService;
  let categories: { findOrCreateByName: jest.Mock };
  let prisma: {
    ledger: { findUnique: jest.Mock };
    category: { findUnique: jest.Mock };
    account: { findUnique: jest.Mock; findFirst: jest.Mock };
    debtEntry: { findUnique: jest.Mock };
    ledgerSettlement: { findUnique: jest.Mock };
    ledgerSplit: { deleteMany: jest.Mock };
    ledgerPerson: { findUnique: jest.Mock };
    ledgerMerge: { findUnique: jest.Mock };
    ledgerMember: { findUnique: jest.Mock };
    transactionMark: { upsert: jest.Mock; deleteMany: jest.Mock };
    $transaction: jest.Mock;
    $queryRaw: jest.Mock;
    transaction: {
      create: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
  };

  const ledgerId = 'ledger-1';
  const creatorId = 'user-1';
  const otherUserId = 'user-2';
  const accountId = 'acc-1';
  const toAccountId = 'acc-2';

  const input = {
    type: 'EXPENSE' as const,
    amount: 120,
    date: '2026-08-08T12:00:00.000Z',
    categoryId: 'cat-1',
    accountId,
    note: 'Lunch',
  };

  const joined = {
    id: 'txn-1',
    type: 'EXPENSE' as const,
    amount: 120,
    date: new Date(input.date),
    note: 'Lunch',
    title: null,
    splitId: null,
    createdAt: new Date('2026-08-08T12:00:00.000Z'),
    category: { id: 'cat-1', name: '餐飲', icon: null },
    account: { id: accountId, name: '現金', userId: creatorId },
    toAccount: null,
    creator: { id: creatorId, name: 'Alice' },
  };

  /** 預設：分類與帳戶都合法且屬於 creatorId。 */
  function allowEverything(): void {
    prisma.ledger.findUnique.mockResolvedValue({ kind: 'PERSONAL' });
    prisma.category.findUnique.mockResolvedValue({ id: 'cat-1', ledgerId, type: 'EXPENSE' });
    prisma.account.findUnique.mockResolvedValue({ userId: creatorId, isTemporary: false });
    prisma.transaction.create.mockResolvedValue(joined);
  }

  beforeEach(() => {
    categories = { findOrCreateByName: jest.fn().mockResolvedValue('new-category') };
    prisma = {
      ledger: {
        findUnique: jest.fn().mockResolvedValue({ kind: 'PERSONAL' }),
      },
      category: { findUnique: jest.fn() },
      account: { findUnique: jest.fn(), findFirst: jest.fn() },
      debtEntry: { findUnique: jest.fn().mockResolvedValue(null) },
      ledgerSettlement: { findUnique: jest.fn().mockResolvedValue(null) },
      ledgerSplit: { deleteMany: jest.fn() },
      ledgerPerson: { findUnique: jest.fn().mockResolvedValue({ id: 'person-1' }) },
      ledgerMerge: { findUnique: jest.fn().mockResolvedValue({ userId: creatorId }) },
      ledgerMember: { findUnique: jest.fn().mockResolvedValue({ role: 'VIEWER' }) },
      transactionMark: { upsert: jest.fn(), deleteMany: jest.fn() },
      $transaction: jest.fn((callback: (client: unknown) => unknown) => callback(prisma)),
      $queryRaw: jest.fn().mockResolvedValue([]),
      transaction: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue(joined),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    prisma.$queryRaw.mockImplementation(async () => {
      const row = (await prisma.transaction.findFirst()) as { id: string } | null;
      return row ? [{ id: row.id }] : [];
    });
    prisma.transaction.findUnique.mockImplementation(
      () => prisma.transaction.findFirst() as Promise<unknown>,
    );
    service = new TransactionsService(
      prisma as unknown as PrismaService,
      createIdempotencyStub(prisma as unknown as PrismaService),
      {} as LedgerPeopleService,
      categories as unknown as CategoriesService,
    );
  });

  it.each(['PERSONAL', 'SHARED'] as const)(
    'validates transfer accounts on the same transaction client in %s',
    async (kind) => {
      allowEverything();
      prisma.ledger.findUnique.mockResolvedValue({ kind });
      prisma.$queryRaw.mockResolvedValue([{ id: 'txn-1' }]);
      prisma.transaction.findUnique.mockResolvedValue({
        ...joined,
        ...input,
        toAccountId,
        type: 'TRANSFER',
      });
      prisma.transaction.findFirst.mockResolvedValue(null);
      const account = {
        findUnique: jest.fn().mockResolvedValue({ userId: creatorId, isTemporary: false }),
      };
      prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
        cb({ ...prisma, account }),
      );
      prisma.account.findUnique.mockResolvedValue(null);
      jest.spyOn(service, 'getById').mockResolvedValue({} as never);

      await service.update(ledgerId, 'txn-1', creatorId, { accountId, toAccountId });
      expect(account.findUnique).toHaveBeenCalledTimes(2);
      expect(prisma.account.findUnique).not.toHaveBeenCalled();
    },
  );

  it('validates split share accounts on the caller transaction client', async () => {
    allowEverything();
    const account = {
      findUnique: jest.fn().mockResolvedValue({ userId: creatorId, isTemporary: false }),
    };
    prisma.account.findUnique.mockResolvedValue(null);
    await expect(
      service.createSplitShareTransaction({ ...prisma, account } as never, {
        ...input,
        ledgerId,
        creatorId,
        splitId: 'split-1',
        date: new Date(input.date),
      }),
    ).resolves.toBe('txn-1');
    expect(account.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.account.findUnique).not.toHaveBeenCalled();
  });

  it('creates a transaction with its category, account and creator', async () => {
    allowEverything();

    await expect(
      service.create(ledgerId, creatorId, input, '00000000-0000-0000-0000-000000000001'),
    ).resolves.toEqual({
      id: 'txn-1',
      type: 'EXPENSE',
      amount: 120,
      date: joined.date.toISOString(),
      note: 'Lunch',
      title: null,
      category: { id: 'cat-1', name: '餐飲', icon: null },
      account: { id: accountId, name: '現金' },
      toAccount: null,
      creator: { id: creatorId, name: 'Alice' },
      debt: null,
      split: null,
      payer: null,
      ledgerSplit: null,
      settlement: null,
      accountPending: false,
      differenceOfId: null,
      difference: null,
      merge: null,
      marked: false,
      createdAt: joined.createdAt.toISOString(),
    });
  });

  it('writes the transfer date and amount once when the same key is replayed', async () => {
    allowEverything();
    const key = '00000000-0000-0000-0000-000000000001';
    const date = '2026-12-31T00:00:00.000Z';
    const transfer = {
      type: 'TRANSFER' as const,
      date,
      amount: MAX_AMOUNT_CENTS,
      accountId,
      toAccountId,
    };
    const storedKey = jest.fn<Promise<{ id: string }>, [{ data: object }]>().mockResolvedValue({
      id: 'key-row',
    });
    const finishKey = jest.fn().mockResolvedValue({ id: 'key-row' });
    const findKey = jest.fn().mockImplementation(() => ({
      ...storedKey.mock.calls[0]![0].data,
      resultId: joined.id,
    }));
    const root = {
      ...prisma,
      idempotencyKey: { findUnique: findKey },
    } as unknown as PrismaService;
    const tx = { ...prisma, idempotencyKey: { create: storedKey, update: finishKey } };
    prisma.$transaction.mockImplementation((write: (client: typeof tx) => Promise<unknown>) =>
      write(tx),
    );
    prisma.transaction.create.mockResolvedValue({
      ...joined,
      ...transfer,
      date: new Date(date),
      category: null,
      toAccount: { id: toAccountId, name: '轉入帳戶', userId: creatorId },
    });
    prisma.transaction.findUnique.mockResolvedValue({ ledgerId, deletedAt: null });
    prisma.ledgerMember.findUnique.mockResolvedValue({
      role: 'EDITOR',
      ledger: { archivedAt: null },
    });
    service = new TransactionsService(
      root,
      new IdempotencyService(root),
      {} as LedgerPeopleService,
      categories as unknown as CategoriesService,
    );

    const result = await service.create(ledgerId, creatorId, transfer, key);
    const readBack = jest.spyOn(service, 'getById').mockResolvedValue(result);
    storedKey.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: {
          modelName: 'IdempotencyKey',
          driverAdapterError: {
            cause: {
              originalCode: '23505',
              kind: 'UniqueConstraintViolation',
              constraint: { fields: ['"userId"', 'key'] },
            },
          },
        },
      }),
    );
    await expect(service.create(ledgerId, creatorId, transfer, key)).resolves.toEqual(result);
    expect(readBack).toHaveBeenCalledWith(ledgerId, joined.id, creatorId);
    expect(prisma.transaction.create).toHaveBeenCalledTimes(1);
    expect(prisma.transaction.create).toHaveBeenCalledWith({
      data: {
        ...transfer,
        ledgerId,
        creatorId,
        categoryId: null,
        date: new Date(date),
        title: null,
        note: null,
      },
      include: expect.any(Object) as object,
    });
    expect(finishKey).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ id: joined.id, date, amount: MAX_AMOUNT_CENTS });
  });

  /** 以獨立交易替身比對共用步驟、寫入範圍與失敗邊界。 */
  describe('caller-supplied transaction', () => {
    function makeClient() {
      return {
        ledger: { findUnique: jest.fn().mockResolvedValue({ kind: 'PERSONAL' }) },
        ledgerMember: {
          findUnique: jest.fn().mockResolvedValue({ role: 'EDITOR', ledger: { archivedAt: null } }),
        },
        category: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ ...joined.category, ledgerId, type: input.type }),
        },
        account: {
          findUnique: jest.fn().mockResolvedValue({ userId: creatorId, isTemporary: false }),
        },
        ledgerSettlement: { findUnique: jest.fn().mockResolvedValue(null) },
        debtEntry: { findUnique: jest.fn().mockResolvedValue(null) },
        ledgerSplit: { create: jest.fn() },
        transaction: {
          create: jest.fn().mockResolvedValue(joined),
          findUnique: jest.fn().mockResolvedValue(joined),
          update: jest.fn(),
          updateMany: jest.fn(),
        },
        $queryRaw: jest.fn().mockResolvedValue([{ id: joined.id }]),
      };
    }

    let tx: ReturnType<typeof makeClient>;
    let client: Prisma.TransactionClient;

    beforeEach(() => {
      tx = makeClient();
      client = tx as unknown as Prisma.TransactionClient;
    });

    it('writes the same integer amount, date and transfer accounts as public create', async () => {
      allowEverything();
      const transfer = {
        type: 'TRANSFER' as const,
        amount: MAX_AMOUNT_CENTS,
        date: '2027-01-01T00:00:00.000Z',
        accountId,
        toAccountId,
      };
      await service.create(ledgerId, creatorId, transfer, 'key');
      prisma.$transaction.mockClear();

      await expect(
        service.createInTransaction(client, ledgerId, creatorId, transfer),
      ).resolves.toBe(joined.id);
      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      expect(tx.transaction.create.mock.calls).toEqual(prisma.transaction.create.mock.calls);
      expect(tx.account.findUnique).toHaveBeenCalledTimes(2);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
      const locks = tx.$queryRaw.mock.calls as [[TemplateStringsArray], [TemplateStringsArray]];
      expect(locks[0][0].join('')).toContain('FROM "Ledger"');
      expect(locks[1][0].join('')).toContain('FROM "Account"');
      expect(prisma.transaction.create).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      [null, 'NOT_FOUND'],
      [{ role: 'VIEWER', ledger: { archivedAt: null } }, 'FORBIDDEN'],
      [{ role: 'EDITOR', ledger: { archivedAt: new Date() } }, 'LEDGER_ARCHIVED'],
    ])('blocks creation and deletion without write access (%j)', async (membership, errorCode) => {
      tx.ledgerMember.findUnique.mockResolvedValue(membership);

      await expect(
        service.createInTransaction(client, ledgerId, otherUserId, input),
      ).rejects.toMatchObject({ errorCode });
      await expect(
        service.removeInTransaction(client, ledgerId, otherUserId, joined.id),
      ).rejects.toMatchObject({ errorCode });
      expect(tx.ledgerMember.findUnique).toHaveBeenCalledWith({
        where: { ledgerId_userId: { ledgerId, userId: otherUserId } },
        select: { role: true, ledger: { select: { archivedAt: true } } },
      });
      expect(tx.transaction.create).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects a category from another ledger and an account from another user', async () => {
      tx.category.findUnique.mockResolvedValueOnce({ ledgerId: 'other-ledger', type: input.type });
      await expect(
        service.createInTransaction(client, ledgerId, creatorId, input),
      ).rejects.toMatchObject({ status: 404 });
      tx.account.findUnique.mockResolvedValueOnce({ userId: otherUserId, isTemporary: false });
      await expect(
        service.createInTransaction(client, ledgerId, creatorId, input),
      ).rejects.toMatchObject({ status: 404 });
      expect(tx.transaction.create).not.toHaveBeenCalled();
      expect(prisma.transaction.create).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects an unreviewed category name even if it survives narrowing the input type', async () => {
      const formInput = { ...input, categoryId: undefined, newCategoryName: '待配對分類' };
      const draft: Omit<typeof formInput, 'newCategoryName'> = formInput;

      await expect(
        service.createInTransaction(client, ledgerId, creatorId, draft),
      ).rejects.toMatchObject({ status: 400, errorCode: 'VALIDATION_FAILED' });
      expect(categories.findOrCreateByName).not.toHaveBeenCalled();
      expect(tx.transaction.create).not.toHaveBeenCalled();
    });

    it('propagates a split write error after the group has written an account and a category', async () => {
      tx.ledger.findUnique.mockResolvedValue({ kind: 'SHARED' });
      const groupAccount = {
        id: accountId,
        userId: creatorId,
        name: '虛構帳戶',
        initialBalance: 0,
        type: 'CASH' as const,
        isTemporary: false,
        createdAt: joined.createdAt,
      };
      const groupCategory = {
        ...joined.category,
        ledgerId,
        type: input.type,
        sortOrder: 0,
        createdAt: joined.createdAt,
      };
      const groupClient = {
        ...tx,
        account: { ...tx.account, create: jest.fn().mockResolvedValue(groupAccount) },
        category: {
          ...tx.category,
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue(groupCategory),
        },
      };
      const root = prisma as unknown as PrismaService;
      const accountsService = new AccountsService(root);
      const categoriesService = new CategoriesService(root);
      const payerId = 'payer';
      const participantId = 'participant';
      const people = {
        findCallerPerson: jest.fn().mockResolvedValue({ id: payerId }),
        lockPeople: jest.fn().mockResolvedValue(
          new Map([
            [payerId, { userId: creatorId, status: 'MEMBER' }],
            [participantId, { userId: otherUserId, status: 'MEMBER' }],
          ]),
        ),
      };
      service = new TransactionsService(
        root,
        createIdempotencyStub(root),
        people as unknown as LedgerPeopleService,
        categoriesService,
      );
      const error = new Error('split write failed');
      tx.ledgerSplit.create.mockRejectedValue(error);
      const commit = jest.fn();
      prisma.$transaction.mockImplementation(
        async (write: (tx: Prisma.TransactionClient) => Promise<void>) => {
          await write(groupClient as unknown as Prisma.TransactionClient);
          commit();
        },
      );

      const group = prisma.$transaction(async (groupTx: Prisma.TransactionClient) => {
        const account = await accountsService.createInTransaction(groupTx, creatorId, {
          name: groupAccount.name,
          type: groupAccount.type,
        });
        const category = await categoriesService.createInTransaction(
          groupTx,
          ledgerId,
          creatorId,
          groupCategory.name,
          groupCategory.type,
        );
        await service.createInTransaction(groupTx, ledgerId, creatorId, {
          ...input,
          accountId: account.id,
          categoryId: category.id,
          ledgerSplit: {
            method: 'EQUAL',
            shares: [{ personId: payerId }, { personId: participantId }],
          },
        });
      }) as Promise<void>;
      await expect(group).rejects.toBe(error);
      expect(people.lockPeople).toHaveBeenCalledWith(
        groupClient,
        ledgerId,
        [payerId, payerId, participantId],
        { allowLeft: true },
      );
      expect(tx.transaction.create).toHaveBeenCalledWith({
        data: {
          ...input,
          ledgerId,
          creatorId,
          payerPersonId: payerId,
          toAccountId: null,
          title: null,
          date: new Date(input.date),
        },
        select: { id: true },
      });
      expect(tx.ledgerSplit.create).toHaveBeenCalledWith({
        data: {
          transactionId: joined.id,
          method: 'EQUAL',
          precision: 'CENT',
          shares: {
            create: [
              { personId: payerId, share: 60, ratio: null, sortOrder: 0 },
              { personId: participantId, share: 60, ratio: null, sortOrder: 1 },
            ],
          },
        },
      });
      expect(commit).not.toHaveBeenCalled();
      expect(groupClient.account.create).toHaveBeenCalledTimes(1);
      expect(groupClient.category.create).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.transaction.create).not.toHaveBeenCalled();
    });

    it('uses the provided client to lock and soft-delete only the active transaction in scope', async () => {
      await service.removeInTransaction(client, ledgerId, creatorId, joined.id);
      expect(tx.$queryRaw).toHaveBeenCalledWith(
        expect.any(Array),
        ledgerId,
        joined.id,
        joined.id,
        ledgerId,
      );
      expect(tx.transaction.update).toHaveBeenCalledWith({
        where: { id: joined.id },
        data: { deletedAt: expect.any(Date) as Date },
      });

      tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      await expect(
        service.removeInTransaction(client, 'other-ledger', creatorId, joined.id),
      ).rejects.toMatchObject({ status: 404 });
      expect(tx.transaction.update).toHaveBeenCalledTimes(1);
      expect(prisma.transaction.update).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('soft-deletes both rows of an existing merge on the provided client', async () => {
      tx.transaction.findUnique.mockResolvedValue({
        ...joined,
        mergeId: 'merge-1',
        mergedFromId: 'original',
      });

      await service.removeInTransaction(client, ledgerId, creatorId, joined.id);
      expect(tx.transaction.updateMany).toHaveBeenCalledWith({
        where: { ledgerId, mergeId: 'merge-1', mergedFromId: 'original', deletedAt: null },
        data: { deletedAt: expect.any(Date) as Date },
      });
      expect(tx.transaction.update).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      ['settlement', 'SETTLEMENT_TRANSACTION_READ_ONLY'],
      ['split', 'SPLIT_TRANSACTION_READ_ONLY'],
      ['debt difference', 'DEBT_TRANSACTION_READ_ONLY'],
    ])('preserves the %s deletion guard on the supplied client', async (source, errorCode) => {
      if (source === 'settlement')
        tx.ledgerSettlement.findUnique.mockResolvedValue({ id: 'settlement' });
      if (source === 'split')
        tx.transaction.findUnique.mockResolvedValue({ ...joined, splitId: 'split' });
      if (source === 'debt difference')
        tx.transaction.findUnique.mockResolvedValue({ ...joined, differenceOfId: 'original' });
      await expect(
        service.removeInTransaction(client, ledgerId, creatorId, joined.id),
      ).rejects.toMatchObject({ errorCode });
      expect(tx.transaction.update).not.toHaveBeenCalled();
      expect(tx.transaction.updateMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  /** 從公開 create 入口驗證分類二擇一、轉帳限制，以及名稱去空白後的邊界。 */
  describe('new category rules', () => {
    it.each(['EXPENSE', 'INCOME'] as const)(
      'resolves a trimmed new category for %s on the write client',
      async (type) => {
        allowEverything();
        await service.create(
          ledgerId,
          creatorId,
          {
            ...input,
            type,
            categoryId: undefined,
            newCategoryName: '  日用品  ',
          },
          '00000000-0000-0000-0000-000000000001',
        );
        expect(categories.findOrCreateByName).toHaveBeenCalledWith(
          prisma,
          ledgerId,
          type,
          '日用品',
        );
        expect(prisma.transaction.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ categoryId: 'new-category' }) as unknown,
          }),
        );
      },
    );

    it.each([
      { categoryId: 'cat-1', newCategoryName: '日用品' },
      { categoryId: undefined },
      { categoryId: undefined, newCategoryName: '   ' },
      { categoryId: undefined, newCategoryName: 'a'.repeat(51) },
      { type: 'TRANSFER' as const, categoryId: undefined, newCategoryName: '日用品', toAccountId },
    ])('rejects invalid category selection %j', async (change) => {
      allowEverything();
      await expect(
        service.create(
          ledgerId,
          creatorId,
          { ...input, ...change },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({
        status: 400,
        errorCode: 'VALIDATION_FAILED',
      });
      expect(categories.findOrCreateByName).not.toHaveBeenCalled();
      expect(prisma.transaction.create).not.toHaveBeenCalled();
    });
  });

  /** 本人標註由批次 include 帶入，跨帳本列表的排序與分頁必須在 SQL 完成。 */
  describe('transaction marks', () => {
    it.each([
      { transactionMarks: [] },
      { transactionMarks: [{ userId: otherUserId }] },
      { transactionMarks: [{ userId: creatorId }] },
    ])('only counts the current viewer mark: %j', async ({ transactionMarks }) => {
      prisma.transaction.findFirst.mockResolvedValue({ ...joined, transactionMarks });
      const result = await service.getById(ledgerId, joined.id, creatorId);
      expect(result.marked).toBe(transactionMarks.some((mark) => mark.userId === creatorId));
      const calls = prisma.transaction.findFirst.mock.calls as Array<
        [{ include: { transactionMarks: unknown } }]
      >;
      expect(calls[0]![0].include.transactionMarks).toEqual({
        where: { userId: creatorId },
        select: { userId: true },
      });
    });

    it.each([
      { query: {}, page: 1, limit: 10, offset: 0 },
      { query: { page: 3, limit: 2 }, page: 3, limit: 2, offset: 4 },
    ])(
      'applies marked-list defaults and pagination: %j',
      async ({ query, page, limit, offset }) => {
        prisma.$queryRaw.mockResolvedValue([{ id: joined.id, total: 7n }]);
        prisma.transaction.findMany.mockResolvedValue([
          {
            ...joined,
            ledgerId,
            ledger: { id: ledgerId, name: '私人' },
            transactionMarks: [{ userId: creatorId }],
          },
        ]);
        expect(await service.listMarked(creatorId, query)).toMatchObject({
          page,
          limit,
          total: 7,
          items: [{ id: joined.id, marked: true, ledger: { id: ledgerId, name: '私人' } }],
        });
        const calls = prisma.$queryRaw.mock.calls as Array<[{ sql: string; values: unknown[] }]>;
        const sql = calls[0]![0];
        expect(sql.sql).toContain('ORDER BY "sortDate" DESC, "createdAt" DESC, "id" DESC');
        expect(sql.sql).toContain('"TransactionMark"');
        expect(sql.sql).toContain('"LedgerMember"');
        expect(sql.values.slice(-2)).toEqual([offset, limit]);
      },
    );

    it('does not recount an empty first page of marks', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      expect(await service.listMarked(creatorId, {})).toEqual({
        items: [],
        page: 1,
        limit: 10,
        total: 0,
      });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('preserves total for a page beyond the last mark', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 7n }]);
      expect(await service.listMarked(creatorId, { page: 99, limit: 10 })).toEqual({
        items: [],
        page: 99,
        limit: 10,
        total: 7,
      });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('normalizes a settlement branch to its repayment for PUT, DELETE and marked responses', async () => {
      const parent = {
        ...joined,
        id: 'repayment',
        type: 'COLLECT' as const,
        transactionMarks: [{ userId: creatorId }],
      };
      const branch = { ...joined, differenceOfId: parent.id, transactionMarks: [] };
      prisma.transaction.findFirst.mockResolvedValue(branch);
      prisma.transaction.findMany.mockResolvedValue([parent]);
      expect(await service.getById(ledgerId, branch.id, creatorId)).toMatchObject({
        id: branch.id,
        marked: true,
      });
      await service.setMarked(ledgerId, branch.id, creatorId, true);
      expect(prisma.transactionMark.upsert).toHaveBeenCalledWith({
        where: { userId_transactionId: { userId: creatorId, transactionId: parent.id } },
        create: { userId: creatorId, transactionId: parent.id },
        update: { userId: creatorId },
      });
      await service.setMarked(ledgerId, branch.id, creatorId, false);
      expect(prisma.transactionMark.deleteMany).toHaveBeenCalledWith({
        where: { userId: creatorId, transactionId: parent.id },
      });
    });

    it.each([creatorId, otherUserId])(
      'normalizes a personal split only for its owner: %s',
      async (viewer) => {
        const split = {
          id: 'split',
          ownerId: creatorId,
          type: 'EXPENSE' as const,
          total: 1000,
          payerCounterpartyId: null,
          payer: null,
          participants: [{ counterpartyId: null, share: 120 }],
          entries: [],
        };
        const share = {
          ...joined,
          splitId: split.id,
          split,
          transactionMarks: [{ userId: viewer }],
        };
        const advance = { ...share, id: 'advance', type: 'LEND' as const, transactionMarks: [] };
        prisma.transaction.findFirst.mockResolvedValue(advance);
        prisma.transaction.findMany.mockResolvedValue([share, advance]);
        expect(await service.getById(ledgerId, advance.id, viewer)).toMatchObject({
          id: advance.id,
          marked: viewer === creatorId,
        });
        await service.setMarked(ledgerId, advance.id, viewer, true);
        expect(prisma.transactionMark.upsert).toHaveBeenCalledWith({
          where: {
            userId_transactionId: {
              userId: viewer,
              transactionId: viewer === creatorId ? share.id : advance.id,
            },
          },
          create: { userId: viewer, transactionId: viewer === creatorId ? share.id : advance.id },
          update: { userId: viewer },
        });
      },
    );
  });

  it('404s when the category belongs to another ledger', async () => {
    allowEverything();
    prisma.category.findUnique.mockResolvedValue({
      id: 'cat-1',
      ledgerId: 'other-ledger',
      type: 'EXPENSE',
    });

    await expect(
      service.create(ledgerId, creatorId, input, '00000000-0000-0000-0000-000000000001'),
    ).rejects.toMatchObject({
      constructor: AppException,
      errorCode: 'NOT_FOUND',
    });
    expect(prisma.transaction.create).not.toHaveBeenCalled();
  });

  it('400s when the category type does not match', async () => {
    allowEverything();
    prisma.category.findUnique.mockResolvedValue({ id: 'cat-1', ledgerId, type: 'INCOME' });

    await expect(
      service.create(ledgerId, creatorId, input, '00000000-0000-0000-0000-000000000001'),
    ).rejects.toMatchObject({
      errorCode: 'CATEGORY_TYPE_MISMATCH',
    });
    expect(prisma.transaction.create).not.toHaveBeenCalled();
  });

  // ── 帳戶的條件必填規則 ───────────────────────────────────────────────────

  describe('account rules', () => {
    it('400s ACCOUNT_REQUIRED when a transaction has no account', async () => {
      allowEverything();

      await expect(
        service.create(
          ledgerId,
          creatorId,
          { ...input, accountId: undefined },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({ status: 400, errorCode: 'ACCOUNT_REQUIRED' });
      expect(prisma.transaction.create).not.toHaveBeenCalled();
    });

    it('rejects a manually selected temporary account', async () => {
      allowEverything();
      prisma.account.findUnique.mockResolvedValue({ userId: creatorId, isTemporary: true });
      await expect(
        service.create(ledgerId, creatorId, input, '00000000-0000-0000-0000-000000000001'),
      ).rejects.toMatchObject({
        status: 400,
        errorCode: 'TEMPORARY_ACCOUNT_NOT_SELECTABLE',
      });
    });

    it("404s for someone else's account rather than 403", async () => {
      allowEverything();
      prisma.account.findUnique.mockResolvedValue({ userId: otherUserId });

      await expect(
        service.create(ledgerId, creatorId, input, '00000000-0000-0000-0000-000000000001'),
      ).rejects.toMatchObject({
        status: 404,
        errorCode: 'NOT_FOUND',
      });
      expect(prisma.transaction.create).not.toHaveBeenCalled();
    });

    it('400s TRANSFER_SAME_ACCOUNT when both sides are the same account', async () => {
      allowEverything();

      await expect(
        service.create(
          ledgerId,
          creatorId,
          {
            ...input,
            type: 'TRANSFER',
            categoryId: undefined,
            toAccountId: accountId,
          },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({ status: 400, errorCode: 'TRANSFER_SAME_ACCOUNT' });
    });

    it('400s when a transfer has no toAccountId', async () => {
      allowEverything();

      await expect(
        service.create(
          ledgerId,
          creatorId,
          { ...input, type: 'TRANSFER', categoryId: undefined },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({ status: 400, errorCode: 'ACCOUNT_REQUIRED' });
    });

    it('400s when a transfer carries a category', async () => {
      allowEverything();

      await expect(
        service.create(
          ledgerId,
          creatorId,
          { ...input, type: 'TRANSFER', toAccountId },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({ status: 400, errorCode: 'VALIDATION_FAILED' });
    });

    it('400s when an expense has no category', async () => {
      allowEverything();

      await expect(
        service.create(
          ledgerId,
          creatorId,
          { ...input, categoryId: undefined },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({ status: 400, errorCode: 'VALIDATION_FAILED' });
    });

    it('400s when a non-transfer carries a toAccountId', async () => {
      allowEverything();

      await expect(
        service.create(
          ledgerId,
          creatorId,
          { ...input, toAccountId },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).rejects.toMatchObject({ status: 400, errorCode: 'VALIDATION_FAILED' });
    });

    it('creates a transfer between two of the caller’s own accounts', async () => {
      allowEverything();
      prisma.transaction.create.mockResolvedValue({
        ...joined,
        type: 'TRANSFER',
        category: null,
        toAccount: { id: toAccountId, name: '國泰世華', userId: creatorId },
      });

      const result = await service.create(
        ledgerId,
        creatorId,
        {
          ...input,
          type: 'TRANSFER',
          categoryId: undefined,
          toAccountId,
        },
        '00000000-0000-0000-0000-000000000001',
      );

      expect(result.category).toBeNull();
      expect(result.toAccount).toEqual({ id: toAccountId, name: '國泰世華' });
    });
  });

  // ── 帳戶的隱私遮蔽 ───────────────────────────────────────────────────────

  describe('account privacy', () => {
    it("hides another member's account but keeps amount, category and creator", async () => {
      prisma.transaction.findFirst.mockResolvedValue({
        ...joined,
        account: { id: 'acc-9', name: '祕密帳戶', userId: otherUserId },
        creator: { id: otherUserId, name: 'Bob' },
      });

      const result = await service.getById(ledgerId, 'txn-1', creatorId);

      expect(result.account).toBeNull();
      expect(result.amount).toBe(120);
      expect(result.category).toEqual({ id: 'cat-1', name: '餐飲', icon: null });
      expect(result.creator).toEqual({ id: otherUserId, name: 'Bob' });
    });

    it('hides the incoming side of a transfer that is not the viewer’s', async () => {
      prisma.transaction.findFirst.mockResolvedValue({
        ...joined,
        toAccount: { id: 'acc-9', name: '祕密帳戶', userId: otherUserId },
      });

      const result = await service.getById(ledgerId, 'txn-1', creatorId);

      expect(result.toAccount).toBeNull();
      expect(result.account).toEqual({ id: accountId, name: '現金' });
    });
  });

  describe('list', () => {
    it.each([
      { change: 'soft-deleted', deletedAt: new Date(input.date), moved: false },
      { change: 'moved to another ledger', deletedAt: null, moved: true },
    ])(
      'omits a transaction $change between selection and hydration',
      async ({ deletedAt, moved }) => {
        const first = { ...joined, id: 'first', ledgerId, deletedAt: null };
        const last = { ...joined, id: 'last', ledgerId, deletedAt: null };
        const changed = {
          ...joined,
          id: 'changed',
          ledgerId: moved ? 'different-ledger' : ledgerId,
          deletedAt,
        };
        prisma.$queryRaw.mockResolvedValueOnce(
          [first, changed, last].map(({ id }) => ({ id, total: 3n })),
        );
        prisma.transaction.findMany.mockImplementation(
          ({
            where,
          }: {
            where: { ledgerId: string; deletedAt: Date | null; id: { in: string[] } };
          }) =>
            Promise.resolve(
              [last, changed, first].filter(
                (row) =>
                  row.ledgerId === where.ledgerId &&
                  row.deletedAt === where.deletedAt &&
                  where.id.in.includes(row.id),
              ),
            ),
        );

        const result = await service.list(ledgerId, creatorId, {});

        expect(result.items.map(({ id }) => id)).toEqual(['first', 'last']);
        expect(result).toMatchObject({ page: 1, limit: 20, total: 3 });
      },
    );

    it('does not recount an empty first page of transactions', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      expect(await service.list(ledgerId, creatorId, {})).toEqual({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
      });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('preserves total for a page beyond the last transaction', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 7n }]);
      expect(await service.list(ledgerId, creatorId, { page: 99 })).toEqual({
        items: [],
        page: 99,
        limit: 20,
        total: 7,
      });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('runs grouping and pagination in SQL', async () => {
      const result = await service.list(ledgerId, creatorId, { page: 3, limit: 500 });
      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(result).toMatchObject({ page: 3, limit: 100, total: 0 });
    });

    it('passes filters into the SQL query before pagination', async () => {
      await service.list(ledgerId, creatorId, {
        type: 'EXPENSE',
        categoryId: 'cat-1',
        from: '2026-08-01T00:00:00.000Z',
        to: '2026-08-31T23:59:59.999Z',
      });
      const calls = prisma.$queryRaw.mock.calls as Array<[{ values: unknown[] }]>;
      const sql = calls[0]![0];
      expect(sql.values).toEqual(
        expect.arrayContaining([
          'EXPENSE',
          'cat-1',
          new Date('2026-08-01T00:00:00.000Z'),
          new Date('2026-08-31T23:59:59.999Z'),
        ]),
      );
    });

    it('returns items with the pagination envelope', async () => {
      prisma.transaction.findMany.mockResolvedValue([joined]);
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'txn-1', total: 1n }]);

      const result = await service.list(ledgerId, creatorId, { page: 1, limit: 20 });

      expect(result).toEqual({
        items: [expect.objectContaining({ id: 'txn-1' })],
        page: 1,
        limit: 20,
        total: 1,
      });
    });

    describe('settlementsOnly (internal option for the settlements list)', () => {
      /** 取第 n 次交給 $queryRaw 的 SQL 物件（Prisma.Sql，`.sql` 是含 ? 占位的字串）。 */
      function rawSql(call = 0): string {
        const calls = prisma.$queryRaw.mock.calls as Array<[{ sql: string }]>;
        return calls[call]![0].sql;
      }

      it('restricts the query to transactions with a LedgerSettlement row', async () => {
        await service.list(
          ledgerId,
          creatorId,
          { page: 1 },
          {
            settlementsOnly: true,
          },
        );

        expect(rawSql()).toContain('FROM "LedgerSettlement" st');
        // 沒帶內部選項時，同一條 SQL 不應出現結清過濾——證明它是內部選項而非預設行為。
        prisma.$queryRaw.mockClear();
        await service.list(ledgerId, creatorId, { page: 1 });
        expect(rawSql()).not.toContain('FROM "LedgerSettlement" st');
      });
    });
  });

  describe('update', () => {
    const existing = {
      id: 'txn-1',
      ledgerId,
      type: 'EXPENSE' as const,
      categoryId: 'cat-1',
      accountId,
      toAccountId: null,
    };

    it('404s when the transaction is missing or soft-deleted', async () => {
      prisma.transaction.findFirst.mockResolvedValue(null);

      await expect(
        service.update(ledgerId, 'txn-1', creatorId, { amount: 999 }),
      ).rejects.toMatchObject({ constructor: AppException, errorCode: 'NOT_FOUND' });
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });

    it('re-validates consistency against the final type when only type changes', async () => {
      allowEverything();
      prisma.transaction.findFirst.mockResolvedValue(existing);

      await expect(
        service.update(ledgerId, 'txn-1', creatorId, { type: 'INCOME' }),
      ).rejects.toMatchObject({ errorCode: 'CATEGORY_TYPE_MISMATCH' });
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });

    it('clears the category automatically when the type becomes TRANSFER', async () => {
      allowEverything();
      prisma.transaction.findFirst.mockResolvedValue(existing);

      // PATCH 表達不出「清空」，所以改成轉帳時由 service 自行把分類設為 null；
      // 否則這筆轉帳會殘留分類，落入我們明文禁止的狀態。
      await service.update(ledgerId, 'txn-1', creatorId, { type: 'TRANSFER', toAccountId });

      expect(prisma.transaction.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ categoryId: null, toAccountId }) as unknown,
        }),
      );
    });

    it("lets an editor change someone else's transaction without owning its account", async () => {
      // 共享帳本中任何 editor 都能編輯任何一筆（決策 8）。沿用不動的既有帳戶
      // 屬於原記帳者，若對它也要求所有權，就沒有人能改別人記的帳了。
      allowEverything();
      prisma.transaction.findFirst.mockResolvedValue(existing);

      await service.update(ledgerId, 'txn-1', otherUserId, { amount: 500 });

      expect(prisma.account.findUnique).not.toHaveBeenCalled();
      expect(prisma.transaction.update).toHaveBeenCalled();
    });

    it('validates ownership of an account the request actually assigns', async () => {
      allowEverything();
      prisma.transaction.findFirst.mockResolvedValue(existing);
      prisma.account.findUnique.mockResolvedValue({ userId: creatorId });

      await expect(
        service.update(ledgerId, 'txn-1', otherUserId, { accountId: 'acc-3' }),
      ).rejects.toMatchObject({ status: 404, errorCode: 'NOT_FOUND' });
    });
  });

  /** 用獨立交易替身驗證鎖、讀取與保護規則。 */
  describe('remove (soft delete)', () => {
    it('sets deletedAt for an active transaction', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: 'txn-1' }]);
      prisma.transaction.findUnique = jest
        .fn()
        .mockResolvedValue({ id: 'txn-1', ledgerId, type: 'EXPENSE', splitId: null });

      await service.remove(ledgerId, 'txn-1');

      expect(prisma.transaction.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'txn-1' },
          data: { deletedAt: expect.any(Date) as Date },
        }),
      );
    });

    it('404s when the transaction is already deleted/missing', async () => {
      prisma.transaction.findFirst.mockResolvedValue(null);

      await expect(service.remove(ledgerId, 'txn-1')).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });

    it('checks debt references on the client holding the lock', async () => {
      const tx = {
        ...prisma,
        $queryRaw: jest.fn().mockResolvedValue([{ id: joined.id }]),
        debtEntry: { findUnique: jest.fn().mockResolvedValue({ id: 'debt-1' }) },
        transaction: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({ ...joined, ledgerId })
            .mockResolvedValueOnce({ differenceOfId: null }),
          update: jest.fn(),
        },
      };
      prisma.$transaction.mockImplementation((write: (client: typeof tx) => Promise<unknown>) =>
        write(tx),
      );

      await expect(service.remove(ledgerId, joined.id)).rejects.toMatchObject({
        errorCode: 'DEBT_TRANSACTION_READ_ONLY',
      });
      expect(tx.debtEntry.findUnique).toHaveBeenCalledWith({
        where: { transactionId: joined.id },
        select: { id: true },
      });
      expect(prisma.debtEntry.findUnique).not.toHaveBeenCalled();
      expect(tx.transaction.update).not.toHaveBeenCalled();
    });
  });

  it('404s for a missing or soft-deleted transaction on detail', async () => {
    prisma.transaction.findFirst.mockResolvedValue(null);

    await expect(service.getById(ledgerId, 'txn-x', creatorId)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    // 查詢以 deletedAt: null 過濾，因此軟刪除的資料列不可見。
    expect(prisma.transaction.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'txn-x', ledgerId, deletedAt: null },
      }),
    );
  });

  // ── 借還帳（3b） ──────────────────────────────────────────────────────────

  // SC-D8：借還交易在一般交易端點唯讀。4 種型別 × 修改與刪除，一律 409 且不寫入。
  describe('debt transactions are read-only here (SC-D8)', () => {
    const debtTypes = ['LEND', 'BORROW', 'COLLECT', 'REPAY'] as const;

    it.each(debtTypes)('refuses to update a %s transaction', async (type) => {
      prisma.transaction.findFirst.mockResolvedValue({ id: 'txn-1', ledgerId, type });

      await expect(
        service.update(ledgerId, 'txn-1', creatorId, { amount: 1 }),
      ).rejects.toMatchObject({ errorCode: 'DEBT_TRANSACTION_READ_ONLY' });
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });

    it.each(debtTypes)('refuses to delete a %s transaction', async (type) => {
      prisma.$queryRaw.mockResolvedValue([{ id: 'txn-1' }]);
      prisma.transaction.findUnique = jest
        .fn()
        .mockResolvedValue({ id: 'txn-1', ledgerId, type, splitId: null });

      await expect(service.remove(ledgerId, 'txn-1')).rejects.toMatchObject({
        errorCode: 'DEBT_TRANSACTION_READ_ONLY',
      });
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });

    // 往來帳版 SC-L9：「對方幫我付」產生的是一般 EXPENSE，只看型別擋不到，要看有沒有往來紀錄指向它。
    it('refuses to touch an EXPENSE that a debt entry points at (paid for me)', async () => {
      prisma.transaction.findFirst.mockResolvedValue({ id: 'txn-1', ledgerId, type: 'EXPENSE' });
      prisma.debtEntry.findUnique.mockResolvedValue({ id: 'entry-1' });
      prisma.$queryRaw.mockResolvedValue([{ id: 'txn-1' }]);
      prisma.transaction.findUnique = jest
        .fn()
        .mockResolvedValue({ id: 'txn-1', ledgerId, type: 'EXPENSE', splitId: null });

      await expect(
        service.update(ledgerId, 'txn-1', creatorId, { amount: 1 }),
      ).rejects.toMatchObject({ errorCode: 'DEBT_TRANSACTION_READ_ONLY' });
      await expect(service.remove(ledgerId, 'txn-1')).rejects.toMatchObject({
        errorCode: 'DEBT_TRANSACTION_READ_ONLY',
      });
      expect(prisma.debtEntry.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { transactionId: 'txn-1' } }),
      );
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });
  });

  // SC-L12、SC-L15 的單元層：debt 只給往來紀錄的擁有者；帳本其他成員看到的是 null。
  describe('debt visibility', () => {
    const lendRow = {
      ...joined,
      type: 'LEND' as const,
      category: null,
      debtEntry: {
        id: 'entry-1',
        pairedEntryId: null,
        note: '晚餐',
        counterparty: { id: 'cp-1', name: '小明', ownerId: creatorId },
      },
    };
    const paidForMeRow = {
      ...joined,
      account: null,
      debtEntry: {
        id: 'entry-2',
        pairedEntryId: null,
        note: '晚餐',
        counterparty: { id: 'cp-1', name: '小明', ownerId: creatorId },
      },
    };

    it.each([
      ['LEND', lendRow, 'entry-1'],
      ['paid-for-me expense', paidForMeRow, 'entry-2'],
    ])('shows the counterparty of a %s transaction to its owner', async (_label, row, entryId) => {
      prisma.transaction.findFirst.mockResolvedValue(row);
      const result = await service.getById(ledgerId, 'txn-1', creatorId);
      expect(result.debt).toEqual({
        entryId,
        counterpartyId: 'cp-1',
        counterpartyName: '小明',
        paired: false,
        note: '晚餐',
      });
    });

    it('marks the debt as paired when the entry is synced with the other side', async () => {
      prisma.transaction.findFirst.mockResolvedValue({
        ...lendRow,
        debtEntry: { ...lendRow.debtEntry, pairedEntryId: 'their-entry' },
      });
      const result = await service.getById(ledgerId, 'txn-1', creatorId);
      expect(result.debt?.paired).toBe(true);
    });

    it.each([
      ['LEND', lendRow],
      ['paid-for-me expense', paidForMeRow],
    ])('hides the counterparty of a %s transaction from other members', async (_label, row) => {
      prisma.transaction.findFirst.mockResolvedValue(row);
      const result = await service.getById(ledgerId, 'txn-1', otherUserId);
      expect(result.debt).toBeNull();
    });
  });

  // 往來帳版決策 36：唯一允許連動帳本的支出不填帳戶的入口；分類照一般規則檢查。
  describe('createPaidForMeExpense', () => {
    it('writes an EXPENSE with the category and no account', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1', ledgerId, type: 'EXPENSE' });
      const client = {
        ledger: prisma.ledger,
        category: prisma.category,
        transaction: { create: jest.fn().mockResolvedValue({ id: 'txn-7' }) },
      };

      const id = await service.createPaidForMeExpense(client as never, {
        ledgerId,
        creatorId,
        amount: 400,
        date: new Date('2026-09-24T00:00:00.000Z'),
        categoryId: 'cat-1',
      });

      expect(id).toBe('txn-7');
      expect(client.transaction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'EXPENSE',
            amount: 400,
            accountId: null,
            categoryId: 'cat-1',
            note: null,
          }) as unknown,
        }),
      );
    });

    it('rejects an income category', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-2', ledgerId, type: 'INCOME' });
      const client = {
        ledger: prisma.ledger,
        category: prisma.category,
        transaction: { create: jest.fn() },
      };

      await expect(
        service.createPaidForMeExpense(client as never, {
          ledgerId,
          creatorId,
          amount: 400,
          date: new Date(),
          categoryId: 'cat-2',
        }),
      ).rejects.toMatchObject({ errorCode: 'CATEGORY_TYPE_MISMATCH' });
      expect(client.transaction.create).not.toHaveBeenCalled();
    });
  });

  describe('createDebtTransaction', () => {
    it.each([
      ['LEND', 'EXPENSE'],
      ['REPAY', 'EXPENSE'],
      ['BORROW', 'INCOME'],
      ['COLLECT', 'INCOME'],
    ] as const)('accepts %s with a %s category and keeps its type', async (type, categoryType) => {
      allowEverything();
      const client = {
        ledger: prisma.ledger,
        account: prisma.account,
        category: { findFirst: jest.fn().mockResolvedValue({ type: categoryType }) },
        $queryRaw: jest.fn().mockResolvedValue([]),
        transaction: { create: jest.fn().mockResolvedValue({ id: 'debt' }) },
      };
      await service.createDebtTransaction(client as never, {
        ledgerId,
        creatorId,
        type,
        amount: 500,
        date: new Date(),
        accountId,
        categoryId: 'category',
        title: '押金',
      });
      expect(client.category.findFirst).toHaveBeenCalledWith({
        where: { id: 'category', ledgerId },
      });
      expect(client.transaction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type,
            categoryId: 'category',
            title: '押金',
            amount: 500,
          }) as unknown,
        }),
      );
      client.category.findFirst.mockResolvedValue({
        type: categoryType === 'EXPENSE' ? 'INCOME' : 'EXPENSE',
      });
      await expect(
        service.assertDebtCategory(client as never, ledgerId, type, 'category'),
      ).rejects.toMatchObject({ status: 400, errorCode: 'CATEGORY_TYPE_MISMATCH' });
    });

    it('returns 404 for inaccessible or deleted categories before checking kind', async () => {
      const client = { category: { findFirst: jest.fn().mockResolvedValue(null) } };
      await expect(
        service.assertDebtCategory(client as never, ledgerId, 'LEND', 'missing'),
      ).rejects.toMatchObject({ status: 404, errorCode: 'NOT_FOUND' });
      await expect(
        service.assertDebtCategory(client as never, ledgerId, 'EXPENSE', 'missing'),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('returns 400 for a kind that cannot select a debt category', async () => {
      const client = { category: { findFirst: jest.fn().mockResolvedValue({ type: 'EXPENSE' }) } };
      await expect(
        service.assertDebtCategory(client as never, ledgerId, 'EXPENSE', 'category'),
      ).rejects.toMatchObject({ status: 400, errorCode: 'VALIDATION_FAILED' });
    });

    it('writes a debt transaction with no category, using the account rules', async () => {
      prisma.ledger.findUnique.mockResolvedValue({ kind: 'PERSONAL' });
      prisma.account.findUnique.mockResolvedValue({ userId: creatorId, isTemporary: false });
      const client = {
        ledger: prisma.ledger,
        account: prisma.account,
        transaction: { create: jest.fn().mockResolvedValue({ id: 'txn-9' }) },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };

      const id = await service.createDebtTransaction(client as never, {
        ledgerId,
        creatorId,
        type: 'LEND',
        amount: 500,
        date: new Date('2026-09-24T00:00:00.000Z'),
        accountId,
      });

      expect(id).toBe('txn-9');
      expect(client.transaction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'LEND',
            amount: 500,
            accountId,
            categoryId: null,
            toAccountId: null,
          }) as unknown,
        }),
      );
    });

    it('requires an account for a debt transaction', async () => {
      prisma.ledger.findUnique.mockResolvedValue({ kind: 'PERSONAL' });
      const client = {
        ledger: prisma.ledger,
        category: prisma.category,
        transaction: { create: jest.fn() },
      };

      await expect(
        service.createDebtTransaction(client as never, {
          ledgerId,
          creatorId,
          type: 'BORROW',
          amount: 500,
          date: new Date(),
        }),
      ).rejects.toMatchObject({ errorCode: 'ACCOUNT_REQUIRED' });
      expect(client.transaction.create).not.toHaveBeenCalled();
    });

    it("refuses someone else's account with 404", async () => {
      prisma.ledger.findUnique.mockResolvedValue({ kind: 'PERSONAL' });
      prisma.account.findUnique.mockResolvedValue({ userId: otherUserId });
      const client = {
        ledger: prisma.ledger,
        account: prisma.account,
        transaction: { create: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };

      await expect(
        service.createDebtTransaction(client as never, {
          ledgerId,
          creatorId,
          type: 'LEND',
          amount: 500,
          date: new Date(),
          accountId,
        }),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      expect(client.transaction.create).not.toHaveBeenCalled();
    });
  });

  /** 以 Prisma 替身驗證 3k 合併交易的顯示、有限編輯與來源防重複補帳戶。 */
  describe('merged transactions (decisions 199 and 202)', () => {
    const share = {
      ...joined,
      ledgerId,
      mergeId: 'merge-1',
      mergedFromId: 'original',
      merge: { userId: creatorId, sourceLedgerName: '花蓮三日' },
      categoryId: 'cat-1',
      accountId,
      toAccountId: null,
      payerPersonId: null,
      deletedAt: null,
    };
    const advance = {
      ...share,
      id: 'advance',
      type: 'LEND' as const,
      amount: 880,
      categoryId: null,
      category: null,
    };

    beforeEach(() => {
      allowEverything();
      prisma.$queryRaw.mockResolvedValue([{ id: share.id }]);
      prisma.transaction.findUnique.mockResolvedValue(share);
      prisma.transaction.findFirst.mockResolvedValue(share);
      prisma.transaction.findMany.mockResolvedValue([share, advance]);
      prisma.transaction.update.mockResolvedValue(share);
    });

    it.each([creatorId, otherUserId])(
      'combines the list for %s and only exposes own merge',
      async (viewer) => {
        prisma.$queryRaw.mockResolvedValue([{ id: share.id, total: 1n }]);
        prisma.transaction.findMany.mockResolvedValueOnce([share]);
        const result = await service.list(ledgerId, viewer, {});
        expect(result.total).toBe(1);
        expect(result.items).toHaveLength(1);
        expect(result.items[0]).toMatchObject({
          id: share.id,
          amount: 1000,
          accountPending: false,
          merge: viewer === creatorId ? { sourceLedgerName: '花蓮三日', share: 120 } : null,
        });
        const calls = prisma.$queryRaw.mock.calls as Array<[{ sql: string }]>;
        expect(calls[0]![0].sql).toContain('share."mergeId" = t."mergeId"');
        expect(calls[0]![0].sql).toContain('share."ledgerId" = t."ledgerId"');
      },
    );

    it('resolves an advance id to the share representative', async () => {
      prisma.transaction.findFirst.mockResolvedValue(advance);
      expect(await service.getById(ledgerId, advance.id, creatorId)).toMatchObject({
        id: share.id,
        amount: 1000,
        merge: { share: 120 },
      });
    });

    it.each([true, false])('uses only the share mark for a merged row: %s', async (marked) => {
      prisma.transaction.findFirst.mockResolvedValue(advance);
      prisma.transaction.findMany.mockResolvedValue([
        { ...share, transactionMarks: marked ? [{ userId: creatorId }] : [] },
        { ...advance, transactionMarks: marked ? [] : [{ userId: creatorId }] },
      ]);
      expect(await service.getById(ledgerId, advance.id, creatorId)).toMatchObject({
        id: share.id,
        marked,
      });
    });

    it.each([{ title: '住宿' }, { categoryId: 'cat-1' }, { accountId: 'bank' }])(
      'allows %j and synchronizes title/accounts without categorizing the advance',
      async (input) => {
        await service.update(ledgerId, share.id, creatorId, input);
        expect(prisma.transaction.updateMany).toHaveBeenCalledWith({
          where: { ledgerId, id: { in: [share.id, advance.id] }, deletedAt: null },
          data: 'categoryId' in input ? {} : input,
        });
        expect(prisma.transaction.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { ledgerId, id: share.id },
            data: 'categoryId' in input ? input : {},
          }),
        );
      },
    );

    it.each([
      { amount: 2000 },
      { date: '2026-10-01T00:00:00Z' },
      { type: 'INCOME' as const },
      { note: '不能改' },
      { payerPersonId: 'other' },
      { ledgerSplit: { method: 'EQUAL' as const, shares: [{ personId: 'other' }] } },
    ])('rejects changes to immutable fields: %j', async (input) => {
      await expect(service.update(ledgerId, share.id, creatorId, input)).rejects.toMatchObject({
        status: 400,
        errorCode: 'VALIDATION_FAILED',
      });
      expect(prisma.transaction.updateMany).not.toHaveBeenCalled();
    });

    it('allows unchanged immutable values using the displayed total', async () => {
      await service.update(ledgerId, share.id, creatorId, {
        amount: 1000,
        date: input.date,
        type: 'EXPENSE',
        note: 'Lunch',
        ledgerSplit: null,
      });
      expect(prisma.transaction.updateMany).toHaveBeenCalled();
    });

    it('deletes both rows even when called with the advance id', async () => {
      prisma.transaction.findUnique.mockResolvedValue(advance);
      await service.remove(ledgerId, advance.id);
      expect(prisma.transaction.updateMany).toHaveBeenCalledWith({
        where: { ledgerId, mergeId: 'merge-1', mergedFromId: 'original', deletedAt: null },
        data: { deletedAt: expect.any(Date) as unknown },
      });
      expect(prisma.debtEntry.findUnique).not.toHaveBeenCalled();
    });

    it('rejects an account change by anyone other than the merger', async () => {
      await expect(
        service.update(ledgerId, share.id, otherUserId, { accountId }),
      ).rejects.toMatchObject({ status: 400, errorCode: 'ACCOUNT_NOT_PAYERS' });
      expect(prisma.transaction.updateMany).not.toHaveBeenCalled();
    });

    it('rejects an account the merger does not own', async () => {
      prisma.account.findUnique.mockResolvedValue({ userId: otherUserId, isTemporary: false });
      await expect(
        service.update(ledgerId, share.id, creatorId, { accountId }),
      ).rejects.toMatchObject({ status: 404, errorCode: 'NOT_FOUND' });
      expect(prisma.transaction.updateMany).not.toHaveBeenCalled();
    });

    it('returns 409 before setting an original transaction already merged by the caller', async () => {
      await expect(
        service.setAccount(ledgerId, 'original', creatorId, accountId),
      ).rejects.toMatchObject({
        status: 409,
        errorCode: 'TRANSACTION_ALREADY_MERGED',
      });
      expect(prisma.transaction.findFirst).toHaveBeenCalledWith({
        where: { mergedFromId: 'original', merge: { sourceLedgerId: ledgerId, userId: creatorId } },
        select: { id: true },
      });
      expect(prisma.transaction.update).not.toHaveBeenCalled();
    });

    it.each([null, 'temporary'])(
      'sets an unmerged original account from %s',
      async (oldAccount) => {
        prisma.ledger.findUnique.mockResolvedValue({ kind: 'SHARED' });
        prisma.transaction.findUnique.mockResolvedValue({
          ...share,
          mergeId: null,
          accountId: oldAccount,
          creatorId,
        });
        prisma.transaction.findFirst.mockResolvedValue(null);
        prisma.account.findFirst.mockResolvedValue({ id: 'temporary' });
        service = new TransactionsService(
          prisma as unknown as PrismaService,
          createIdempotencyStub(prisma as unknown as PrismaService),
          {
            findCallerPerson: jest.fn().mockResolvedValue({ id: 'payer', userId: creatorId }),
            lockPeople: jest.fn().mockResolvedValue(new Map([['payer', { userId: creatorId }]])),
          } as unknown as LedgerPeopleService,
          categories as unknown as CategoriesService,
        );
        jest.spyOn(service, 'getById').mockResolvedValue({ id: 'original' } as never);
        await service.setAccount(ledgerId, 'original', creatorId, accountId);
        expect(prisma.transaction.update).toHaveBeenCalledWith({
          where: { id: 'original' },
          data: { accountId },
        });
      },
    );
  });

  /** 以共享帳本資料替身檢查原交易的待補提示只受本人的合併影響。 */
  describe('merged original accountPending', () => {
    it.each([true, false])(
      'suppresses pending only when merged by this viewer (%s)',
      async (merged) => {
        const payer = { id: 'payer', userId: creatorId };
        prisma.ledger.findUnique.mockResolvedValue({ kind: 'SHARED' });
        prisma.account.findFirst.mockResolvedValue({ id: 'temporary' });
        prisma.transaction.findFirst.mockResolvedValue({
          ...joined,
          payerPersonId: payer.id,
          account: null,
        });
        prisma.transaction.findMany.mockResolvedValue(merged ? [{ mergedFromId: joined.id }] : []);
        service = new TransactionsService(
          prisma as unknown as PrismaService,
          createIdempotencyStub(prisma as unknown as PrismaService),
          {
            listPeople: jest.fn().mockResolvedValue([payer]),
            toView: jest.fn().mockReturnValue(payer),
          } as unknown as LedgerPeopleService,
          categories as unknown as CategoriesService,
        );
        expect(await service.getById(ledgerId, joined.id, creatorId)).toMatchObject({
          accountPending: !merged,
          merge: null,
        });
      },
    );
  });

  describe('updateDebtTransaction', () => {
    function client() {
      return {
        account: {
          findUnique: jest.fn().mockResolvedValue({ userId: creatorId, isTemporary: false }),
        },
        category: { findFirst: jest.fn().mockResolvedValue({ type: 'INCOME' }) },
        transaction: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({ ledgerId, creatorId, type: 'COLLECT' }),
          update: jest.fn(),
          updateMany: jest.fn(),
        },
      };
    }

    it('updates the repayment and all active difference branches on the same client', async () => {
      const tx = client();
      await service.updateDebtTransaction(
        tx as never,
        'repayment',
        { accountId: 'bank', categoryId: 'income', title: '房租' },
        creatorId,
      );
      expect(tx.transaction.update).toHaveBeenCalledWith({
        where: { id: 'repayment' },
        data: { accountId: 'bank', categoryId: 'income', title: '房租' },
      });
      expect(tx.transaction.updateMany).toHaveBeenCalledWith({
        where: { differenceOfId: 'repayment', deletedAt: null },
        data: { accountId: 'bank' },
      });
    });

    it.each([
      [{ userId: otherUserId, isTemporary: false }, 404, 'NOT_FOUND'],
      [{ userId: creatorId, isTemporary: true }, 400, 'TEMPORARY_ACCOUNT_NOT_SELECTABLE'],
    ] as const)(
      'does not update repayment or branch for an invalid account %j',
      async (account, status, errorCode) => {
        const tx = client();
        tx.account.findUnique.mockResolvedValue(account);
        await expect(
          service.updateDebtTransaction(tx as never, 'repayment', { accountId: 'bad' }, creatorId),
        ).rejects.toMatchObject({ status, errorCode });
        expect(tx.transaction.update).not.toHaveBeenCalled();
        expect(tx.transaction.updateMany).not.toHaveBeenCalled();
      },
    );

    it('clears title and category without assigning a type or changing branches', async () => {
      const tx = client();
      await service.updateDebtTransaction(tx as never, 'repayment', {
        title: null,
        categoryId: null,
      });
      expect(tx.transaction.update).toHaveBeenCalledWith({
        where: { id: 'repayment' },
        data: { title: null, categoryId: null },
      });
      expect(tx.category.findFirst).not.toHaveBeenCalled();
      expect(tx.transaction.updateMany).not.toHaveBeenCalled();
    });
  });
});

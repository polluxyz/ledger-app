/**
 * 套用遷移並產生新版 Prisma Client 後，再執行驗收。
 * 依測試環境手冊核對目標。空庫走 empty，已建立舊樣本的升級庫改用 upgrade。
 * pnpm --filter @ledger/api exec node -e "require('ts-node').register({experimentalResolver:true}); require('./test/import-migration-acceptance.ts').verifyMigration('empty')"
 * 新樣本在資料庫交易結束時一律回滾。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../src/generated/prisma/client';
import {
  assertLegacyFixture,
  databaseNames,
  migrationClient,
  reportMigrationFailure,
  type MigrationPath,
} from './import-migration-legacy';

const rollback = new Error('回滾匯入遷移驗收樣本。');

async function createFixture(tx: Prisma.TransactionClient) {
  const uploader = await tx.user.create({
    data: {
      email: `${randomUUID()}@example.invalid`,
      name: '匯入遷移驗收使用者',
      passwordHash: 't10b-fixture-cannot-sign-in',
    },
  });
  const origin = await tx.ledger.create({ data: { name: '原帳本' } });
  const destination = await tx.ledger.create({ data: { name: '移轉目標帳本' } });
  const batch = await tx.importBatch.create({
    data: { id: randomUUID(), ledgerId: origin.id, uploaderId: uploader.id },
  });
  const scope = { ledgerId: batch.ledgerId, batchId: batch.id };
  const confirmation = await tx.importConfirmation.create({
    data: { ...scope, acceptedVersion: 1 },
  });
  const groupData = { ...scope, confirmationId: confirmation.id, groupId: randomUUID() };
  const group = await tx.importConfirmationGroup.create({
    data: { ...groupData, expectedTransactionCount: 2 },
  });
  const groupScope = { ...scope, groupId: group.groupId };

  const date = new Date('2026-11-30T00:00:00.000Z');
  const rowData = {
    ...scope,
    documentId: randomUUID(),
    sourceType: 'PDF' as const,
    ordinal: 1,
    purchaseDate: date,
    postingDate: new Date('2026-12-01T00:00:00.000Z'),
    dateBasis: 'PURCHASE' as const,
    acceptedDate: date,
    acceptedAmount: 500,
  };
  const row = await tx.importSourceRow.create({ data: rowData });
  const continuation = await tx.importSourceRow.create({ data: { ...rowData, ordinal: 2 } });
  await tx.importSourcePosition.createMany({
    data: [
      { ...scope, rowId: row.id, ordinal: 1, page: 1, row: 9 },
      { ...scope, rowId: row.id, ordinal: 2, page: 2, row: 1 },
      { ...scope, rowId: continuation.id, ordinal: 1, page: 2, row: 2 },
    ],
  });

  const claimData = { ...groupScope, sourceUnitId: randomUUID() };
  await tx.importSourceClaim.create({ data: claimData });
  const account = await tx.account.create({
    data: { userId: uploader.id, name: '匯入驗收現金', type: 'CASH' },
  });
  const proposalData = {
    ...scope,
    proposalId: randomUUID(),
    targetType: 'ACCOUNT' as const,
    targetId: account.id,
  };
  await tx.importProposalResolution.create({ data: proposalData });
  const category = await tx.category.create({
    data: { ledgerId: origin.id, name: '匯入驗收分類', type: 'EXPENSE' },
  });
  const transactionData = {
    ledgerId: origin.id,
    categoryId: category.id,
    accountId: account.id,
    creatorId: uploader.id,
    type: 'EXPENSE' as const,
    date,
  };
  const [first, second] = await tx.transaction.createManyAndReturn({
    data: [
      { ...transactionData, amount: 300 },
      { ...transactionData, amount: 200 },
    ],
  });
  assert(first && second, '缺少匯入樣本交易。');
  const sourceLink = { ...scope, rowId: row.id, transactionId: first.id };
  const groupLink = {
    ...groupScope,
    transactionId: first.id,
    disposition: 'CREATED' as const,
    confirmedUpdatedAt: first.updatedAt,
  };
  await tx.importSourceTransaction.createMany({
    data: [
      sourceLink,
      { ...sourceLink, rowId: continuation.id },
      { ...sourceLink, transactionId: second.id },
    ],
  });
  await tx.importGroupTransaction.createMany({
    data: [
      groupLink,
      {
        ...groupLink,
        transactionId: second.id,
        disposition: 'MATCHED',
        confirmedUpdatedAt: second.updatedAt,
      },
    ],
  });

  const undoGroup = await tx.importConfirmationGroup.create({
    data: { ...groupData, groupId: randomUUID(), expectedTransactionCount: 1 },
  });
  const undone = await tx.transaction.create({ data: { ...transactionData, amount: 99 } });
  await tx.importGroupTransaction.create({
    data: {
      ...groupLink,
      groupId: undoGroup.groupId,
      transactionId: undone.id,
      confirmedUpdatedAt: undone.updatedAt,
    },
  });
  await tx.transaction.update({ where: { id: undone.id }, data: { deletedAt: date } });
  const undoData = {
    ...scope,
    groupId: undoGroup.groupId,
    requestId: randomUUID(),
    actorId: uploader.id,
    transactionIds: [undone.id],
  };
  const undo = await tx.importUndo.create({ data: undoData });
  await tx.idempotencyKey.createMany({
    data: [
      {
        userId: uploader.id,
        key: randomUUID(),
        scopeId: batch.id,
        requestHash: 'v1:' + '1'.repeat(64),
        operation: 'IMPORT_CONFIRM',
        resultType: 'IMPORT_CONFIRMATION',
        resultId: confirmation.id,
      },
      {
        userId: uploader.id,
        key: randomUUID(),
        scopeId: batch.id,
        requestHash: 'v1:' + '2'.repeat(64),
        operation: 'IMPORT_UNDO',
        resultType: 'IMPORT_UNDO',
        resultId: undo.id,
      },
    ],
  });

  return {
    scope,
    groupScope,
    groupData,
    group,
    claimData,
    rowData,
    sourceLink,
    groupLink,
    proposalData,
    undoData,
    destination,
    first,
    second,
    uploader,
  };
}

/** 原帳本刪除連帶清除匯入紀錄。交易移轉與實體刪除不抹除原組保護資料。 */
async function assertRelations(tx: Prisma.TransactionClient): Promise<void> {
  const fixture = await createFixture(tx);
  const { scope, groupScope, group, groupData, claimData, destination, first, second, uploader } =
    fixture;
  assert.equal(await tx.importSourcePosition.count({ where: scope }), 3, '來源位置應保留 3 筆。');
  const sourceLinkCounts = await Promise.all([
    tx.importSourceTransaction.count({ where: { ...scope, rowId: fixture.sourceLink.rowId } }),
    tx.importSourceTransaction.count({ where: { ...scope, transactionId: first.id } }),
  ]);
  assert.deepEqual(sourceLinkCounts, [2, 2], '來源與交易應可以從兩側查到多筆。');
  assert.equal(
    await tx.importGroupTransaction.count({ where: groupScope }),
    2,
    '組內應有 2 筆交易。',
  );
  const undoResults = await tx.importUndo.findMany({
    where: { ...scope, requestId: fixture.undoData.requestId, actorId: uploader.id },
    select: { groupId: true, transactionIds: true },
  });
  assert.deepEqual(
    undoResults,
    [{ groupId: fixture.undoData.groupId, transactionIds: fixture.undoData.transactionIds }],
    '應有 1 筆成功撤銷紀錄。',
  );

  const anotherBatch = await tx.importBatch.create({
    data: { id: randomUUID(), ledgerId: scope.ledgerId, uploaderId: uploader.id },
  });
  const anotherScope = { ledgerId: scope.ledgerId, batchId: anotherBatch.id };
  const anotherConfirmation = await tx.importConfirmation.create({
    data: { ...anotherScope, acceptedVersion: 1 },
  });
  await tx.importConfirmationGroup.create({
    data: {
      ...groupData,
      ...anotherScope,
      confirmationId: anotherConfirmation.id,
      expectedTransactionCount: 1,
    },
  });
  await tx.importSourceClaim.create({ data: { ...claimData, ...anotherScope } });

  const category = await tx.category.create({
    data: { ledgerId: destination.id, name: '目標帳本驗收分類', type: 'EXPENSE' },
  });
  const protectedAt = new Date('2026-12-18T00:00:00.000Z');
  // 模擬未來的移轉寫入。這裡只驗證遷移的關聯及資料能否支援該作法。
  await tx.importConfirmationGroup.update({ where: { id: group.id }, data: { protectedAt } });
  await tx.transaction.updateMany({
    where: { id: { in: [first.id, second.id] } },
    data: { ledgerId: destination.id, categoryId: category.id },
  });
  assert.equal(
    await tx.importGroupTransaction.count({ where: groupScope }),
    2,
    '移轉應保留原組連結。',
  );
  assert.equal(
    await tx.importGroupTransaction.count({
      where: { ...groupScope, transaction: { ledgerId: scope.ledgerId } },
    }),
    0,
    '以原帳本重查時應排除已移轉交易。',
  );

  await tx.transaction.delete({ where: { id: first.id } });
  const afterDelete = await tx.importConfirmationGroup.findUniqueOrThrow({
    where: { id: group.id },
    select: {
      protectedAt: true,
      expectedTransactionCount: true,
      _count: { select: { transactions: true } },
    },
  });
  assert.deepEqual(
    afterDelete,
    { protectedAt, expectedTransactionCount: 2, _count: { transactions: 1 } },
    '實體刪除交易後應保留保護資料與預期成員數。',
  );
  assert.equal(
    await tx.importSourceTransaction.count({ where: { transactionId: first.id } }),
    0,
    '實體刪除交易後應清除其來源連結。',
  );

  await tx.ledger.delete({ where: { id: scope.ledgerId } });
  await assertNoImportRows(tx, { ledgerId: scope.ledgerId });
  assert.equal(
    (await tx.transaction.findUniqueOrThrow({ where: { id: second.id } })).ledgerId,
    destination.id,
    '刪原帳本不得刪掉已移轉交易。',
  );
}

async function assertNoImportRows(
  tx: Prisma.TransactionClient,
  where?: { ledgerId: string },
): Promise<void> {
  const counts = await Promise.all([
    tx.importBatch.count({ where }),
    tx.importConfirmation.count({ where }),
    tx.importConfirmationGroup.count({ where }),
    tx.importSourceRow.count({ where }),
    tx.importSourcePosition.count({ where }),
    tx.importSourceClaim.count({ where }),
    tx.importSourceTransaction.count({ where }),
    tx.importGroupTransaction.count({ where }),
    tx.importProposalResolution.count({ where }),
    tx.importUndo.count({ where }),
  ]);
  assert(
    counts.every((count) => count === 0),
    '應清空 10 張匯入表在驗收範圍內的資料。',
  );
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Rejection = {
  label: string;
  code: 'P2002' | 'P2003';
  write: (tx: Prisma.TransactionClient, fixture: Fixture) => Promise<unknown>;
};

const rejections: Rejection[] = [
  {
    label: '同批同組',
    code: 'P2002',
    write: (tx, f) =>
      tx.importConfirmationGroup.create({ data: { ...f.groupData, expectedTransactionCount: 1 } }),
  },
  {
    label: '同批來源單位重複占用',
    code: 'P2002',
    write: (tx, f) =>
      tx.importSourceClaim.create({ data: { ...f.claimData, groupId: f.undoData.groupId } }),
  },
  {
    label: '同批同文件來源序號',
    code: 'P2002',
    write: (tx, f) => tx.importSourceRow.create({ data: f.rowData }),
  },
  {
    label: '同一來源與交易配對',
    code: 'P2002',
    write: (tx, f) => tx.importSourceTransaction.create({ data: f.sourceLink }),
  },
  {
    label: '同一組與交易配對',
    code: 'P2002',
    write: (tx, f) => tx.importGroupTransaction.create({ data: f.groupLink }),
  },
  {
    label: '同批同提案',
    code: 'P2002',
    write: (tx, f) => tx.importProposalResolution.create({ data: f.proposalData }),
  },
  {
    label: '同組重複成功撤銷',
    code: 'P2002',
    write: (tx, f) => tx.importUndo.create({ data: { ...f.undoData, requestId: randomUUID() } }),
  },
  {
    label: '確認請求跨帳本掛入批次',
    code: 'P2003',
    write: (tx, f) =>
      tx.importConfirmation.create({
        data: { ...f.scope, ledgerId: f.destination.id, acceptedVersion: 1 },
      }),
  },
  {
    label: '來源交易連結跨批次掛入來源列',
    code: 'P2003',
    write: (tx, f) =>
      tx.importSourceTransaction.create({ data: { ...f.sourceLink, batchId: randomUUID() } }),
  },
  {
    label: '組交易連結跨帳本掛入組',
    code: 'P2003',
    write: (tx, f) =>
      tx.importGroupTransaction.create({ data: { ...f.groupLink, ledgerId: f.destination.id } }),
  },
];

export async function verifyMigration(path: MigrationPath): Promise<void> {
  let prisma: ReturnType<typeof migrationClient> | undefined;
  try {
    prisma = migrationClient(path);
    if (path === 'upgrade') await assertLegacyFixture(prisma);
    await assertNoImportRows(prisma);
    await assert.rejects(
      prisma.$transaction(async (tx) => {
        await assertRelations(tx);
        throw rollback;
      }),
      (error: unknown) => error === rollback,
    );

    for (const { label, code, write } of rejections) {
      await assert.rejects(
        prisma.$transaction(async (tx) => {
          const fixture = await createFixture(tx);
          try {
            await write(tx, fixture);
          } catch (error: unknown) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === code) {
              throw rollback;
            }
            throw error;
          }
        }),
        (error: unknown) => error === rollback,
        `預期資料庫拒絕「${label}」。`,
      );
    }
    await assertNoImportRows(prisma);
    if (path === 'upgrade') await assertLegacyFixture(prisma);
    console.log(`${databaseNames[path]} 通過關聯驗收及 ${rejections.length} 項拒絕測試。`);
  } catch (error: unknown) {
    reportMigrationFailure(error);
  } finally {
    await prisma?.$disconnect();
  }
}

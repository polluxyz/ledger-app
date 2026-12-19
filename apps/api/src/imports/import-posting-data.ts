/** 正式匯入資料的驗權、配對查詢和同組交易連結。 */
import { INSTITUTION_IDS } from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { assertLedgerWritable } from '../debts/debt-ledger-access';
import { Prisma } from '../generated/prisma/client';
import { currencyDigits } from './import-reconciliation-amounts';
import { reviewSnapshotConflict } from './import-reconciliation.service';
import type { ReconciliationReference } from './import-reconciliation.types';
import {
  catalogTargets,
  matchConflict,
  postingDate,
  type PostingGroup,
} from './import-posting-plan';
import { reviewRowKey } from './import-review-session-decisions';
import { reviewDigest } from './import-review-session-digest';
import type { BatchScope } from './import-staging.types';

export const missingBatch = () => new AppException(404, 'NOT_FOUND', '找不到匯入批次');
type Client = Prisma.TransactionClient;
export function batchWhere({ ledgerId, batchId }: BatchScope) {
  return { ledgerId, batchId };
}

export function indexImportGroups<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

export async function lockPostingAccess(tx: Client, scope: BatchScope) {
  // 帳本先於成員。封存、移除與共用寫入都會等對應列的寫入鎖。
  const ledgers = await tx.$queryRaw<{ currency: string; kind: 'SHARED' | 'PERSONAL' }[]>`
    SELECT currency, kind FROM "Ledger" WHERE id = ${scope.ledgerId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "userId" FROM "LedgerMember"
    WHERE "ledgerId" = ${scope.ledgerId} AND "userId" = ${scope.uploaderId} FOR UPDATE`;
  await assertLedgerWritable(tx, scope.uploaderId, scope.ledgerId);
  if (!ledgers[0]) throw missingBatch();
  return ledgers[0];
}

export async function ownerOfFormalBatch(tx: Client, scope: BatchScope): Promise<boolean> {
  const batch = await tx.importBatch.findUnique({
    where: {
      ledgerId_uploaderId_id: {
        ledgerId: scope.ledgerId,
        uploaderId: scope.uploaderId,
        id: scope.batchId,
      },
    },
    select: { id: true },
  });
  return batch !== null;
}

/** 正式來源列與入帳同次建立。撤銷和暫存清除都保留來源列。 */
export async function hasPostedReceiptSource(
  tx: Client,
  scope: BatchScope,
  documentId: string,
): Promise<boolean> {
  const source = await tx.importSourceRow.findFirst({
    where: { ...batchWhere(scope), documentId, batch: { uploaderId: scope.uploaderId } },
    select: { id: true },
  });
  return source !== null;
}

/** 正式歷史及撤銷只接受持有批次且仍能編輯的人。 */
export async function assertFormalImportAccess(
  tx: Client,
  actorId: string,
  scope: BatchScope,
  lock = false,
): Promise<void> {
  if (actorId !== scope.uploaderId) throw missingBatch();
  if (lock) await lockPostingAccess(tx, scope);
  else await assertLedgerWritable(tx, actorId, scope.ledgerId);
  if (!(await ownerOfFormalBatch(tx, scope))) throw missingBatch();
}

export async function postingCatalog(tx: Client, scope: BatchScope) {
  // 這個方法也會在單條連線的交易內執行。
  const accounts = await tx.account.findMany({
    where: { userId: scope.uploaderId, isTemporary: false },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      name: true,
      userId: true,
      isTemporary: true,
      type: true,
      institutionId: true,
    },
  });
  const categories = await tx.category.findMany({
    where: { ledgerId: scope.ledgerId, type: { in: ['INCOME', 'EXPENSE'] } },
    orderBy: { id: 'asc' },
    select: { id: true, name: true, type: true, ledgerId: true },
  });
  const resolved = await tx.importProposalResolution.findMany({ where: batchWhere(scope) });
  // 自己已確認的提案維持原配對。逐組寫入時仍核對目前正式目標。
  const accountIds = new Set(
    resolved.filter(({ targetType }) => targetType === 'ACCOUNT').map(({ targetId }) => targetId),
  );
  const categoryIds = new Set(
    resolved.filter(({ targetType }) => targetType === 'CATEGORY').map(({ targetId }) => targetId),
  );
  return {
    accounts: accounts.flatMap(({ userId, type, institutionId, ...account }) =>
      type && !accountIds.has(account.id)
        ? [
            {
              ...account,
              type,
              institutionId: INSTITUTION_IDS.find((id) => id === institutionId) ?? null,
              ownerId: userId,
            },
          ]
        : [],
    ),
    categories: categories.flatMap(({ type, ...category }) =>
      (type === 'INCOME' || type === 'EXPENSE') && !categoryIds.has(category.id)
        ? [{ ...category, type }]
        : [],
    ),
  };
}

async function candidates(tx: Client, scope: BatchScope, relevant?: Prisma.TransactionWhereInput) {
  return tx.transaction.findMany({
    where: {
      ...relevant,
      ledgerId: scope.ledgerId,
      deletedAt: null,
      type: { in: ['INCOME', 'EXPENSE', 'TRANSFER'] },
      account: { userId: scope.uploaderId, isTemporary: false },
      OR: [{ toAccountId: null }, { toAccount: { userId: scope.uploaderId, isTemporary: false } }],
      importGroupLinks: { none: { ...batchWhere(scope), disposition: 'CREATED' } },
    },
    select: {
      id: true,
      accountId: true,
      toAccountId: true,
      amount: true,
      date: true,
      type: true,
      title: true,
      updatedAt: true,
      importGroupLinks: {
        where: { ledgerId: scope.ledgerId, disposition: 'CREATED' },
        select: { groupId: true },
        take: 1,
      },
    },
    orderBy: { id: 'asc' },
  });
}

export type PostingCandidates = Awaited<ReturnType<typeof candidates>>;
export type PostingCatalog = Awaited<ReturnType<typeof postingCatalog>>;

export async function postingReferences(tx: Client, scope: BatchScope, currency: string) {
  const rows = await candidates(tx, scope);
  const digits = currencyDigits(currency);
  const references: ReconciliationReference[] = rows.flatMap((row) => {
    if (!row.accountId || digits === undefined) return [];
    const amount = BigInt(row.amount) * 10n ** BigInt(digits);
    if (amount % 100n !== 0n) return [];
    return [
      {
        id: row.id,
        origin: 'EXISTING',
        ledgerId: scope.ledgerId,
        visibleTo: scope.uploaderId,
        accountId: row.accountId,
        transferAccountId: row.toAccountId ?? undefined,
        date: row.date.toISOString().slice(0, 10),
        currency,
        merchant: row.title ?? undefined,
        amountMinor: ((row.type === 'INCOME' ? amount : -amount) / 100n).toString(),
        matchAmountDate: row.importGroupLinks.length ? true : undefined,
      },
    ];
  });
  return { rows, references };
}

export function groupEvidence(
  group: PostingGroup,
  catalog: PostingCatalog,
  rows: PostingCandidates,
) {
  const targets = catalogTargets(group, catalog);
  const dates = new Set(group.draftDates);
  const accountIds = new Set(targets.accounts.map(({ id }) => id));
  const links = new Set(group.links.map(({ id }) => id));
  const related = rows.filter(
    ({ id, accountId, date }) =>
      links.has(id) ||
      (accountId && accountIds.has(accountId) && dates.has(date.toISOString().slice(0, 10))),
  );
  return { targets, related, digest: reviewDigest([targets, related]) };
}

export async function recheckCandidates(
  tx: Client,
  scope: BatchScope,
  group: PostingGroup,
  expected: ReturnType<typeof groupEvidence>,
): Promise<void> {
  const linkIds = new Set(group.links.map(({ id }) => id));
  const linkAccounts = expected.related.flatMap(({ id, accountId, toAccountId }) =>
    linkIds.has(id) ? [accountId, toAccountId].filter((accountId) => accountId !== null) : [],
  );
  const accountIds = [
    ...new Set([...expected.targets.accounts.map(({ id }) => id), ...linkAccounts]),
  ];
  const categoryIds = expected.targets.categories.map(({ id }) => id);
  if (accountIds.length)
    await tx.$queryRaw`SELECT id FROM "Account" WHERE "userId" = ${scope.uploaderId}
      AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR UPDATE`;
  if (categoryIds.length)
    await tx.$queryRaw`SELECT id FROM "Category" WHERE "ledgerId" = ${scope.ledgerId}
      AND id IN (${Prisma.join(categoryIds)}) ORDER BY id FOR UPDATE`;
  const catalog = await postingCatalog(tx, scope);
  const ranges = group.draftDates.map((value) => {
    const day = postingDate(value);
    return { date: { gte: day, lt: new Date(day.getTime() + 86_400_000) } };
  });
  const relevant = {
    AND: [{ OR: [{ id: { in: [...linkIds] } }, { accountId: { in: accountIds }, OR: ranges }] }],
  };
  const before = await candidates(tx, scope, relevant);
  const ids = groupEvidence(group, catalog, before).related.map(({ id }) => id);
  if (ids.length)
    await tx.$queryRaw`SELECT id FROM "Transaction" WHERE "ledgerId" = ${scope.ledgerId}
      AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  if (
    groupEvidence(group, catalog, ids.length ? await candidates(tx, scope, relevant) : before)
      .digest !== expected.digest
  )
    throw matchConflict();
}

export async function formalGroups(tx: Client, scope: BatchScope, ids: string[]) {
  const groups = await tx.importConfirmationGroup.findMany({
    where: {
      ...batchWhere(scope),
      groupId: { in: ids },
      confirmation: { batch: { uploaderId: scope.uploaderId } },
    },
    select: {
      groupId: true,
      confirmationId: true,
    },
  });
  if (!groups.length) return [];
  const where = { ...batchWhere(scope), groupId: { in: groups.map(({ groupId }) => groupId) } };
  const transactions = await tx.importGroupTransaction.findMany({
    where: { ...where, transaction: { ledgerId: scope.ledgerId, deletedAt: null } },
    select: { groupId: true, transactionId: true },
    orderBy: { transactionId: 'asc' },
  });
  const byGroup = indexImportGroups(transactions, ({ groupId }) => groupId);
  const undo = new Set(
    (await tx.importUndo.findMany({ where, select: { groupId: true } })).map(
      ({ groupId }) => groupId,
    ),
  );
  return groups.map((group) => ({
    ...group,
    undo: undo.has(group.groupId),
    transactions: byGroup.get(group.groupId) ?? [],
  }));
}

/** 所有來源及組關聯與正式交易共用同一筆 PostgreSQL 交易。 */
export async function connectGroup(
  tx: Client,
  scope: BatchScope,
  group: PostingGroup,
  confirmationId: string,
  transactions: readonly { id: string; sources: string[]; created: boolean }[],
): Promise<void> {
  const base = batchWhere(scope);
  const groupKey = { ...base, groupId: group.id };
  await tx.importConfirmationGroup.create({
    data: { ...groupKey, confirmationId, expectedTransactionCount: transactions.length },
  });
  await tx.importSourceClaim.createMany({
    data: group.sources.map(({ unitId }) => ({ ...groupKey, sourceUnitId: unitId })),
  });
  const linked = new Set(transactions.flatMap(({ sources }) => sources));
  const rowIds = new Map<string, string>();
  for (const source of group.sources) {
    const { purchaseDate, postingDate: booked, acceptedDate, ...values } = source.values;
    const row = await tx.importSourceRow.create({
      data: {
        ...base,
        ...values,
        documentId: source.documentId,
        ordinal: source.ordinal,
        purchaseDate: purchaseDate && postingDate(purchaseDate),
        postingDate: booked && postingDate(booked),
        acceptedDate: acceptedDate && postingDate(acceptedDate),
      },
    });
    rowIds.set(reviewRowKey(source), row.id);
    await tx.importSourcePosition.createMany({
      data: source.positions.map((position) => ({ ...base, rowId: row.id, ...position })),
    });
  }
  const sharedRows = [...rowIds.keys()].filter((key) => !linked.has(key));
  for (const entry of transactions) {
    const transaction = await tx.transaction.findFirst({
      where: { id: entry.id, ledgerId: scope.ledgerId, deletedAt: null },
      select: { updatedAt: true },
    });
    if (!transaction) throw reviewSnapshotConflict();
    await tx.importGroupTransaction.create({
      data: {
        ...groupKey,
        transactionId: entry.id,
        disposition: entry.created ? 'CREATED' : 'MATCHED',
        confirmedUpdatedAt: transaction.updatedAt,
      },
    });
    await tx.importSourceTransaction.createMany({
      data: [...entry.sources, ...sharedRows].map((key) => ({
        ...base,
        transactionId: entry.id,
        rowId: rowIds.get(key)!,
      })),
    });
  }
}

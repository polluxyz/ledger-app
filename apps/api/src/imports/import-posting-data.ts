/** 正式匯入資料的驗權、配對查詢和同組交易連結。 */
import { INSTITUTION_IDS } from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { assertLedgerWritable } from '../debts/debt-ledger-access';
import { Prisma } from '../generated/prisma/client';
import { money } from './import-reconciliation-amounts';
import { reconciliationDates } from './import-reconciliation-candidates';
import { reviewSnapshotConflict } from './import-reconciliation.service';
import type { ReviewedDraft } from './import-reconciliation.types';
import { postingCandidateFields, postingDuplicateReferences } from './import-posting-duplicates';
import {
  catalogTargets,
  matchConflict,
  parsePostingDay,
  postingDate,
  type PostingGroup,
} from './import-posting-plan';
import { reviewRowKey } from './import-review-session-decisions';
import { reviewDigest } from './import-review-session-digest';
import type { BatchScope } from './import-staging.types';

export const missingBatch = () => new AppException(404, 'NOT_FOUND', '找不到匯入批次');
type Client = Prisma.TransactionClient;
type CandidateScope = BatchScope & { confirmationId?: string };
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

function candidateWhere(
  scope: CandidateScope,
  relevant: Prisma.TransactionWhereInput,
  after?: string,
): Prisma.TransactionWhereInput {
  return {
    AND: [relevant, ...(after === undefined ? [] : [{ id: { gt: after } }])],
    ledgerId: scope.ledgerId,
    deletedAt: null,
    account: { userId: scope.uploaderId, isTemporary: false },
    OR: [{ toAccountId: null }, { toAccount: { userId: scope.uploaderId, isTemporary: false } }],
    // 鎖內有本次確認編號。此階段仍排除整批建立的交易。
    importGroupLinks: { none: { ...batchWhere(scope), disposition: 'CREATED' } },
  };
}

function candidatePage(
  tx: Client,
  scope: CandidateScope,
  relevant: Prisma.TransactionWhereInput,
  after?: string,
) {
  return tx.transaction.findMany({
    where: candidateWhere(scope, relevant, after),
    select: postingCandidateFields(scope),
    orderBy: { id: 'asc' },
    take: candidatePageSize,
  });
}

const candidatePageSize = 2_000;
const filterBatchSize = 256;

function* filterBatches<T>(items: readonly T[]): Generator<T[]> {
  for (let offset = 0; offset < items.length; offset += filterBatchSize)
    yield items.slice(offset, offset + filterBatchSize);
}

export type PostingCandidates = Awaited<ReturnType<typeof candidatePage>>;
export type PostingCatalog = Awaited<ReturnType<typeof postingCatalog>>;

async function candidates(
  tx: Client,
  scope: CandidateScope,
  relevant: Prisma.TransactionWhereInput,
): Promise<PostingCandidates> {
  const rows: PostingCandidates = [];
  let after: string | undefined;
  // Prisma 載入關聯時用交易識別碼當參數。限制每頁交易數，避免參數超限。
  for (;;) {
    const page = await candidatePage(tx, scope, relevant, after);
    rows.push(...page);
    if (page.length < candidatePageSize) return rows;
    after = page.at(-1)!.id;
  }
}

function endOfDay(day: Date): Date {
  return new Date(day.getTime() + 86_400_000);
}

function dayRange(day: Date): Prisma.TransactionWhereInput {
  return { date: { gte: day, lt: endOfDay(day) } };
}

export async function postingReferences(
  tx: Client,
  scope: BatchScope,
  currency: string,
  drafts: readonly Pick<
    ReviewedDraft,
    | 'date'
    | 'purchaseDate'
    | 'postingDate'
    | 'kind'
    | 'accountId'
    | 'currency'
    | 'amountMinor'
    | 'minorUnitDigits'
  >[],
) {
  const dates = new Set(drafts.flatMap(reconciliationDates));
  const ranges = [...dates].flatMap((value) => {
    const day = parsePostingDay(value);
    return day ? [dayRange(day)] : [];
  });
  const byId = new Map<string, PostingCandidates[number]>();
  const mergeGroups = new Map<string, Prisma.TransactionWhereInput>();
  for (const batch of filterBatches(ranges)) {
    for (const row of await candidates(tx, scope, { OR: batch })) {
      byId.set(row.id, row);
      if (!row.splitId && row.mergeId && row.mergedFromId)
        mergeGroups.set(JSON.stringify([row.mergeId, row.mergedFromId]), {
          mergeId: row.mergeId,
          mergedFromId: row.mergedFromId,
        });
    }
  }
  // 同組有跨日或跨帳戶的列時，也要用整組判斷能否還原付款。
  for (const batch of filterBatches([...mergeGroups.values()])) {
    for (const row of await candidates(tx, scope, { splitId: null, OR: batch }))
      byId.set(row.id, row);
  }
  const refundDates = new Map<string, string>();
  for (const draft of drafts) {
    const { accountId, date, kind } = draft;
    if (
      kind !== 'REFUND' ||
      draft.currency !== currency ||
      !accountId ||
      !date ||
      (money(draft) ?? 0n) <= 0n
    )
      continue;
    const latest = refundDates.get(accountId);
    if (latest === undefined || date > latest) refundDates.set(accountId, date);
  }
  // 商家比對沿用核對的正規化規則。退款可往前找到該帳戶的任何原消費。
  const refundRanges = [...refundDates].map(([accountId, value]) => {
    const day = parsePostingDay(value);
    return { accountId, ...(day && { date: { lt: endOfDay(day) } }) };
  });
  for (const batch of filterBatches(refundRanges)) {
    for (const row of await candidates(tx, scope, {
      type: { in: ['EXPENSE', 'TRANSFER'] },
      toAccountId: null,
      amount: { gt: 0 },
      title: { not: null },
      OR: batch,
    }))
      byId.set(row.id, row);
  }
  // 各批合併後維持既有查詢順序，避免提示次序與版本摘要改變。
  const rows = [...byId.values()].sort((left, right) =>
    left.id === right.id ? 0 : left.id < right.id ? -1 : 1,
  );
  return { rows, references: postingDuplicateReferences(rows, scope, currency) };
}

function groupCandidateCondition(group: PostingGroup, targets: ReturnType<typeof catalogTargets>) {
  const accountIds = new Set(targets.accounts.map(({ id }) => id));
  const linkIds = new Set(group.links.map(({ id }) => id));
  const days = new Set(group.draftDates);
  const where: Prisma.TransactionWhereInput = {
    OR: [
      { id: { in: [...linkIds] } },
      {
        accountId: { in: [...accountIds] },
        OR: [...days].map((day) => dayRange(postingDate(day))),
      },
    ],
  };
  // 預覽已讀取整批歷史。從同一組條件篩出各組證據，鎖內才向資料庫重讀。
  const matches = ({ id, accountId, date }: PostingCandidates[number]) =>
    linkIds.has(id) ||
    (accountId !== null && accountIds.has(accountId) && days.has(date.toISOString().slice(0, 10)));
  return { where, matches, linkIds };
}

export function groupEvidence(
  group: PostingGroup,
  catalog: PostingCatalog,
  rows: PostingCandidates,
) {
  const targets = catalogTargets(group, catalog);
  const condition = groupCandidateCondition(group, targets);
  const related = rows.filter(condition.matches);
  return { targets, related, condition, digest: reviewDigest([targets, related]) };
}

export async function recheckCandidates(
  tx: Client,
  scope: CandidateScope & { confirmationId: string },
  group: PostingGroup,
  expected: ReturnType<typeof groupEvidence>,
): Promise<void> {
  const { linkIds, where } = expected.condition;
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
  // 鎖定前只找出要鎖的交易。關聯資料在鎖定後讀一次，供版本摘要比對。
  const before = await tx.transaction.findMany({
    where: candidateWhere(scope, where),
    select: { id: true },
  });
  const ids = before.map(({ id }) => id);
  if (ids.length)
    await tx.$queryRaw`SELECT id FROM "Transaction" WHERE "ledgerId" = ${scope.ledgerId}
      AND id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  // 即使鎖定前沒有候選，查詢期間也可能出現符合條件的交易。
  const related = await candidates(tx, scope, where);
  const targets = catalogTargets(group, catalog);
  if (reviewDigest([targets, related]) !== expected.digest) throw matchConflict();
}

/** 同一句查詢讀取占用及撤銷，並限制帳本、批次與上傳者。 */
export async function formalSourceClaims(tx: Client, scope: BatchScope) {
  return tx.$queryRaw<
    {
      sourceUnitId: string;
      confirmationId: string;
      undone: boolean;
    }[]
  >`
    SELECT c."sourceUnitId", g."confirmationId", u.id IS NOT NULL AS undone
    FROM "ImportSourceClaim" c
    JOIN "ImportConfirmationGroup" g
      USING ("ledgerId", "batchId", "groupId")
    LEFT JOIN "ImportUndo" u
      USING ("ledgerId", "batchId", "groupId")
    JOIN "ImportBatch" b ON (b."ledgerId", b.id) = (c."ledgerId", c."batchId")
    WHERE c."ledgerId" = ${scope.ledgerId} AND c."batchId" = ${scope.batchId}
      AND b."uploaderId" = ${scope.uploaderId}
    ORDER BY c."sourceUnitId"`;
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

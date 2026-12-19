/** 鎖定並重查撤銷整組所需的交易、保護關聯和版本。 */
import { isDebtTransactionType, type TransactionType } from '@ledger/shared';
import { Prisma } from '../generated/prisma/client';
import { batchWhere, indexImportGroups, missingBatch } from './import-posting-data';
import { sourceUnit } from './import-posting-plan';
import { reviewDigest } from './import-review-session-digest';
import type { BatchScope } from './import-staging.types';

type Client = Prisma.TransactionClient;

type TransactionEvidence = {
  id: string;
  version: string;
  updatedAt: Date;
  deletedAt: Date | null;
  type: TransactionType;
  marked: string[];
  debt: string | null;
  split: string | null;
  settlement: string | null;
  merged: boolean;
  mergeCopies: string[];
  difference: string | null;
  otherSources: string[];
  groupLinks: string[];
  sourceRows: string[];
};

type Reason =
  | 'ELIGIBLE'
  | 'ALREADY_UNDONE'
  | 'UNAVAILABLE'
  | 'MOVED'
  | 'DELETED'
  | 'MATCHED'
  | 'EDITED'
  | 'MARKED'
  | 'DEBT'
  | 'SPLIT'
  | 'SETTLEMENT'
  | 'MERGED'
  | 'DIFFERENCE'
  | 'OTHER_IMPORT'
  | 'GROUP_PROTECTED';

async function transactionEvidence(tx: Client, scope: BatchScope, ids: string[], lock: boolean) {
  if (ids.length === 0) return new Map<string, TransactionEvidence>();
  const where = Prisma.sql`t."ledgerId" = ${scope.ledgerId} AND t.id IN (${Prisma.join(ids)})`;
  // FK 新增引用會拿 KEY SHARE（保護被引用列）。先鎖交易，再用新查詢看等鎖期間已提交的引用。
  if (lock)
    await tx.$queryRaw`
    SELECT t.id FROM "Transaction" t WHERE ${where} ORDER BY t.id FOR UPDATE`;
  const rows = await tx.$queryRaw<TransactionEvidence[]>`
    SELECT t.id, t.xmin::text AS version, t."updatedAt", t."deletedAt", t.type::text,
      ARRAY(SELECT m.xmin::text FROM "TransactionMark" m WHERE m."transactionId" = t.id
        ORDER BY m.xmin::text) AS marked,
      (SELECT d.xmin::text FROM "DebtEntry" d WHERE d."transactionId" = t.id) AS debt,
      COALESCE(t."splitId", (
        SELECT s.xmin::text FROM "LedgerSplit" s WHERE s."transactionId" = t.id)) AS split,
      (SELECT s.xmin::text FROM "LedgerSettlement" s WHERE s."transactionId" = t.id) AS settlement,
      (t."mergeId" IS NOT NULL OR t."mergedFromId" IS NOT NULL) AS merged,
      ARRAY(SELECT c.xmin::text FROM "Transaction" c WHERE c."mergedFromId" = t.id
        ORDER BY c.xmin::text) AS "mergeCopies",
      COALESCE(t."differenceOfId", (
        SELECT d.xmin::text FROM "Transaction" d WHERE d."differenceOfId" = t.id)) AS difference,
      ARRAY(SELECT s.xmin::text FROM "ImportSourceTransaction" s WHERE s."transactionId" = t.id
        AND (s."ledgerId" <> ${scope.ledgerId} OR s."batchId" <> ${scope.batchId})
        ORDER BY s.xmin::text) AS "otherSources",
      ARRAY(SELECT g.xmin::text FROM "ImportGroupTransaction" g WHERE g."transactionId" = t.id
        ORDER BY g.xmin::text) AS "groupLinks",
      ARRAY(SELECT s."rowId" FROM "ImportSourceTransaction" s WHERE s."transactionId" = t.id
        AND s."ledgerId" = ${scope.ledgerId} AND s."batchId" = ${scope.batchId}
        ORDER BY s."rowId") AS "sourceRows"
    FROM "Transaction" t WHERE ${where}`;
  return new Map(rows.map((row) => [row.id, row]));
}

function memberReason(
  current: TransactionEvidence,
  linked: { disposition: 'CREATED' | 'MATCHED'; confirmedUpdatedAt: Date },
  claimed: ReadonlySet<string>,
): Reason {
  if (current.deletedAt) return 'DELETED';
  if (linked.disposition === 'MATCHED') return 'MATCHED';
  if (current.updatedAt.getTime() !== linked.confirmedUpdatedAt.getTime()) return 'EDITED';
  if (current.marked.length) return 'MARKED';
  if (current.debt || isDebtTransactionType(current.type)) return 'DEBT';
  if (current.merged || current.mergeCopies.length) return 'MERGED';
  if (current.split) return 'SPLIT';
  if (current.settlement) return 'SETTLEMENT';
  if (current.difference) return 'DIFFERENCE';
  if (
    current.groupLinks.length !== 1 ||
    current.otherSources.length ||
    current.sourceRows.length === 0 ||
    current.sourceRows.some((id) => !claimed.has(id))
  )
    return 'OTHER_IMPORT';
  return 'ELIGIBLE';
}

export async function scanUndo(
  tx: Client,
  scope: BatchScope,
  confirmationId: string,
  groupIds?: readonly string[],
  lock = false,
) {
  const record = await tx.importConfirmation.findUnique({
    where: { ledgerId_batchId_id: { ...batchWhere(scope), id: confirmationId } },
    select: { id: true },
  });
  if (!record) throw missingBatch();
  const groups = await tx.importConfirmationGroup.findMany({
    where: { ...batchWhere(scope), confirmationId, groupId: groupIds && { in: [...groupIds] } },
    orderBy: { groupId: 'asc' },
    select: { groupId: true, expectedTransactionCount: true, protectedAt: true },
  });
  if (groupIds && groups.length !== groupIds.length) throw missingBatch();
  const where = { ...batchWhere(scope), groupId: { in: groups.map(({ groupId }) => groupId) } };
  const links = await tx.importGroupTransaction.findMany({
    where,
    select: { groupId: true, transactionId: true, disposition: true, confirmedUpdatedAt: true },
    orderBy: { transactionId: 'asc' },
  });
  const ids = [...new Set(links.map(({ transactionId }) => transactionId))];
  const evidence = await transactionEvidence(tx, scope, ids, lock);
  const claimsByGroup = indexImportGroups(
    await tx.importSourceClaim.findMany({
      where,
      select: { groupId: true, sourceUnitId: true },
      orderBy: { sourceUnitId: 'asc' },
    }),
    ({ groupId }) => groupId,
  );
  const undone = new Map(
    (
      await tx.importUndo.findMany({
        where,
        select: { groupId: true, id: true },
      })
    ).map(({ groupId, id }) => [groupId, id]),
  );
  const linksByGroup = indexImportGroups(links, ({ groupId }) => groupId);
  const sources = await tx.importSourceRow.findMany({
    where: batchWhere(scope),
    select: { id: true, documentId: true, ordinal: true },
  });
  const sourceIds = new Map(sources.map((row) => [sourceUnit(row), row.id]));
  return groups.map((group) => {
    const { groupId, expectedTransactionCount, protectedAt } = group;
    const transactions = linksByGroup.get(groupId) ?? [];
    const claims = claimsByGroup.get(groupId) ?? [];
    const undo = undone.get(groupId);
    const claimed = new Set(
      claims.flatMap(({ sourceUnitId }) => {
        const id = sourceIds.get(sourceUnitId);
        return id ? [id] : [];
      }),
    );
    const current = transactions.map(({ transactionId }) => evidence.get(transactionId));
    const linkedRows = new Set(current.flatMap((row) => row?.sourceRows ?? []));
    const available =
      !protectedAt &&
      expectedTransactionCount > 0 &&
      transactions.length === expectedTransactionCount &&
      current.every(Boolean) &&
      claims.length > 0 &&
      claimed.size === claims.length &&
      [...claimed].every((id) => linkedRows.has(id));
    const checks = transactions.flatMap((link, index) => {
      const row = current[index];
      if (!row) return [];
      const reason = undo ? 'ALREADY_UNDONE' : memberReason(row, link, claimed);
      return [
        { transactionId: row.id, reason } satisfies { transactionId: string; reason: Reason },
      ];
    });
    const eligible = available && !undo && checks.every(({ reason }) => reason === 'ELIGIBLE');
    const reason: Reason = undo
      ? 'ALREADY_UNDONE'
      : protectedAt
        ? 'MOVED'
        : !available
          ? 'UNAVAILABLE'
          : eligible
            ? 'ELIGIBLE'
            : checks.every(({ reason }) => reason === 'DELETED')
              ? 'DELETED'
              : 'GROUP_PROTECTED';
    return {
      groupId,
      expectedTransactionCount,
      reason,
      eligible,
      version: reviewDigest([
        scope,
        confirmationId,
        group,
        transactions,
        undo,
        current,
        [...claimed],
      ]),
      members: checks.map((member) => ({
        ...member,
        reason: member.reason === 'ELIGIBLE' && !eligible ? reason : member.reason,
      })),
    };
  });
}

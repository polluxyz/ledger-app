/** 從正式匯入紀錄查歷史及來源，所有關聯都留在原帳本的範圍內。 */
import { assertLedgerWritable } from '../debts/debt-ledger-access';
import { Prisma } from '../generated/prisma/client';
import type { ImportSourceType } from '../generated/prisma/enums';
import type { PrismaService } from '../prisma/prisma.service';
import {
  assertFormalImportAccess,
  batchWhere,
  indexImportGroups,
  missingBatch,
} from './import-posting-data';
import { sourceUnit } from './import-posting-plan';
import type { BatchScope } from './import-staging.types';

const sourceColumns = {
  documentId: true,
  sourceType: true,
  ordinal: true,
  purchaseDate: true,
  postingDate: true,
  dateBasis: true,
  acceptedDate: true,
  acceptedAmount: true,
} satisfies Prisma.ImportSourceRowSelect;

const sourceSelect = {
  ...sourceColumns,
  positions: {
    orderBy: { ordinal: 'asc' },
    select: {
      page: true,
      row: true,
      sheetOrdinal: true,
      regionX: true,
      regionY: true,
      regionWidth: true,
      regionHeight: true,
    },
  },
} satisfies Prisma.ImportSourceRowSelect;

type HistorySummary = {
  confirmationId: string;
  groupCount: number;
  undoneGroupCount: number;
  transactionCount: bigint;
  sourceTypes: ImportSourceType[];
};

function sourceView({
  positions,
  ...source
}: Prisma.ImportSourceRowGetPayload<{
  select: typeof sourceSelect;
}>) {
  return {
    ...source,
    positions: positions.map((position) => {
      const { page, row, sheetOrdinal, regionX, regionY, regionWidth, regionHeight } = position;
      const region =
        regionX !== null && regionY !== null && regionWidth !== null && regionHeight !== null
          ? { x: regionX, y: regionY, width: regionWidth, height: regionHeight }
          : undefined;
      // 舊 Excel 位置只有列號，無法還原工作表序號。
      return {
        ...(page === null ? {} : { page }),
        ...(row === null ? {} : { row }),
        ...(sheetOrdinal === null ? {} : { sheetOrdinal }),
        ...(region === undefined ? {} : { region }),
      };
    }),
  };
}

export class ImportHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(actorId: string, ledgerId: string, page: number, limit: number) {
    return this.prisma.$transaction(
      async (tx) => {
        await assertLedgerWritable(tx, actorId, ledgerId);
        const where = { ledgerId, batch: { uploaderId: actorId } };
        const total = await tx.importConfirmation.count({ where });
        const skip = (page - 1) * limit;
        if (skip >= total) return { page, limit, total, items: [] };
        const confirmations = await tx.importConfirmation.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take: limit,
          select: { id: true, batchId: true, createdAt: true },
        });
        const pageKeys = confirmations.map(({ batchId, id }) => Prisma.sql`(${batchId}, ${id})`);
        // 占用紀錄只存摘要。依 sourceUnit 的 JSON 格式重建摘要，交易刪除後仍可查到來源。
        const summaries = await tx.$queryRaw<HistorySummary[]>`
          WITH page_groups AS (
            SELECT "ledgerId", "batchId", "confirmationId", "groupId", "expectedTransactionCount"
            FROM "ImportConfirmationGroup"
            WHERE "ledgerId" = ${ledgerId}
              AND ("batchId", "confirmationId") IN (${Prisma.join(pageKeys)})
          ), totals AS (
            SELECT g."confirmationId", count(*)::int AS "groupCount",
              count(u.id)::int AS "undoneGroupCount",
              sum(g."expectedTransactionCount") AS "transactionCount"
            FROM page_groups g
            LEFT JOIN "ImportUndo" u USING ("ledgerId", "batchId", "groupId")
            GROUP BY g."confirmationId"
          ), types AS (
            SELECT g."confirmationId", array_agg(DISTINCT s."sourceType"::text) AS "sourceTypes"
            FROM page_groups g
            JOIN "ImportSourceClaim" c USING ("ledgerId", "batchId", "groupId")
            JOIN "ImportSourceRow" s ON s."ledgerId" = c."ledgerId" AND s."batchId" = c."batchId"
              AND c."sourceUnitId" = encode(sha256(convert_to(
                '[' || to_json(s."documentId")::text || ',' || s."ordinal"::text || ']', 'UTF8'
              )), 'hex')
            GROUP BY g."confirmationId"
          )
          SELECT totals.*, coalesce(types."sourceTypes", ARRAY[]::text[]) AS "sourceTypes"
          FROM totals LEFT JOIN types USING ("confirmationId")`;
        const byConfirmation = new Map(
          summaries.map((summary) => [summary.confirmationId, summary]),
        );
        const items = confirmations.map(({ id: confirmationId, batchId, createdAt }) => {
          const summary = byConfirmation.get(confirmationId);
          return {
            batchId,
            confirmationId,
            createdAt,
            groupCount: summary?.groupCount ?? 0,
            undoneGroupCount: summary?.undoneGroupCount ?? 0,
            transactionCount: Number(summary?.transactionCount ?? 0),
            sourceTypes: summary?.sourceTypes.sort() ?? [],
          };
        });
        return { page, limit, total, items };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async confirmation(actorId: string, scope: BatchScope, confirmationId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        await assertFormalImportAccess(tx, actorId, scope);
        const record = await tx.importConfirmation.findUnique({
          where: { ledgerId_batchId_id: { ...batchWhere(scope), id: confirmationId } },
          select: { id: true, acceptedVersion: true, createdAt: true },
        });
        if (!record) throw missingBatch();
        const groups = await tx.importConfirmationGroup.findMany({
          where: { ...batchWhere(scope), confirmationId },
          orderBy: { groupId: 'asc' },
          select: { groupId: true, expectedTransactionCount: true, protectedAt: true },
        });
        const where = {
          ...batchWhere(scope),
          groupId: { in: groups.map(({ groupId }) => groupId) },
        };
        const claims = indexImportGroups(
          await tx.importSourceClaim.findMany({ where }),
          ({ groupId }) => groupId,
        );
        const undone = new Map(
          (
            await tx.importUndo.findMany({
              where,
              select: { groupId: true, id: true, createdAt: true },
            })
          ).map(({ groupId, ...undo }) => [groupId, undo]),
        );
        const links = indexImportGroups(
          await tx.importGroupTransaction.findMany({
            where: { ...where, transaction: { ledgerId: scope.ledgerId } },
            orderBy: { transactionId: 'asc' },
            select: {
              groupId: true,
              transactionId: true,
              disposition: true,
              transaction: { select: { deletedAt: true } },
            },
          }),
          ({ groupId }) => groupId,
        );
        const rows = await tx.importSourceRow.findMany({
          where: batchWhere(scope),
          select: { id: true, ...sourceSelect },
          orderBy: [{ documentId: 'asc' }, { ordinal: 'asc' }],
        });
        const sourceLinks = indexImportGroups(
          await tx.importSourceTransaction.findMany({
            where: { ...batchWhere(scope), transaction: { ledgerId: scope.ledgerId } },
            select: { rowId: true, transactionId: true },
            orderBy: { transactionId: 'asc' },
          }),
          ({ rowId }) => rowId,
        );
        const units = new Map(
          rows.map(({ id, ...row }) => [sourceUnit(row), { id, source: sourceView(row) }]),
        );
        return {
          ...record,
          groups: groups.map((group) => {
            const transactions = links.get(group.groupId) ?? [];
            const memberIds = new Set(transactions.map(({ transactionId }) => transactionId));
            return {
              ...group,
              undo: undone.get(group.groupId) ?? null,
              sources: (claims.get(group.groupId) ?? [])
                .flatMap(({ sourceUnitId }) => {
                  const row = units.get(sourceUnitId);
                  if (!row) return [];
                  const transactionIds = (sourceLinks.get(row.id) ?? [])
                    .map(({ transactionId }) => transactionId)
                    .filter((id) => memberIds.has(id));
                  return [{ ...row.source, transactionIds }];
                })
                .sort((a, b) => a.documentId.localeCompare(b.documentId) || a.ordinal - b.ordinal),
              transactions: transactions.map(({ transaction, transactionId, disposition }) => ({
                transactionId,
                disposition,
                deleted: transaction.deletedAt !== null,
              })),
            };
          }),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async sources(actorId: string, ledgerId: string, transactionId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        await assertLedgerWritable(tx, actorId, ledgerId);
        const transaction = await tx.transaction.findFirst({
          where: { id: transactionId, ledgerId },
          select: { id: true },
        });
        if (!transaction) throw missingBatch();
        const links = await tx.importSourceTransaction.findMany({
          where: { ledgerId, transactionId, sourceRow: { batch: { uploaderId: actorId } } },
          select: { batchId: true, sourceRow: { select: sourceSelect } },
          orderBy: [
            { batchId: 'asc' },
            { sourceRow: { documentId: 'asc' } },
            { sourceRow: { ordinal: 'asc' } },
          ],
        });
        if (!links.length) return [];
        const groups = await tx.importGroupTransaction.findMany({
          where: {
            ledgerId,
            transactionId,
            group: { confirmation: { batch: { uploaderId: actorId } } },
          },
          select: {
            batchId: true,
            group: { select: { confirmationId: true, claims: { select: { sourceUnitId: true } } } },
          },
        });
        // 同一批可分次入帳。由來源占用紀錄定位確切的確認，避免回查時開錯次。
        const byUnit = new Map(
          groups.flatMap(({ batchId, group }) =>
            group.claims.map(
              ({ sourceUnitId }) => [`${batchId}:${sourceUnitId}`, group.confirmationId] as const,
            ),
          ),
        );
        return links.flatMap(({ batchId, sourceRow }) => {
          const confirmationId = byUnit.get(`${batchId}:${sourceUnit(sourceRow)}`);
          return confirmationId ? [{ batchId, confirmationId, source: sourceView(sourceRow) }] : [];
        });
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}

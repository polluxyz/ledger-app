/** 依正式入帳結果預覽、執行及重查安全撤銷。 */
import { randomUUID } from 'node:crypto';
import { AppException } from '../common/exceptions/app.exception';
import type { Prisma } from '../generated/prisma/client';
import {
  IdempotencyService,
  isKeyConflict,
  parseIdempotencyKey,
  requestHash,
  type RunParams,
} from '../idempotency/idempotency.service';
import { CategoriesService } from '../categories/categories.service';
import { LedgerPeopleService } from '../ledger-people/ledger-people.service';
import type { PrismaService } from '../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import { assertFormalImportAccess, batchWhere, missingBatch } from './import-posting-data';
import { reviewSnapshotConflict } from './import-reconciliation.service';
import { reviewDigest } from './import-review-session-digest';
import type { BatchScope } from './import-staging.types';
import { scanUndo } from './import-undo-evidence';

type Client = Prisma.TransactionClient;
type UndoGroup = Awaited<ReturnType<typeof scanUndo>>[number];
type ApprovedGroup = Pick<UndoGroup, 'groupId' | 'version' | 'eligible'>;

interface UndoApproval {
  confirmationId: string;
  groups: ApprovedGroup[];
  previewId: string;
}

type UndoCommand = UndoApproval & { key: string; confirmed: boolean };
type UndoProgress = Awaited<ReturnType<typeof readProgress>>;

// 每次提交一段。下一段重查所有剩餘組，過期即停止且保留已提交紀錄。
const groupsPerCommit = 50;

function approvedGroups(groups: readonly UndoGroup[]): ApprovedGroup[] {
  return groups.map(({ groupId, eligible, version }) => ({ groupId, eligible, version }));
}

function previewId(scope: BatchScope, confirmationId: string, groups: readonly ApprovedGroup[]) {
  return reviewDigest([scope, confirmationId, groups]);
}

export class ImportUndoService {
  private readonly idempotency: IdempotencyService;
  private readonly transactions: TransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly afterCommit?: () => void | Promise<void>,
  ) {
    this.idempotency = new IdempotencyService(prisma);
    this.transactions = new TransactionsService(
      prisma,
      this.idempotency,
      new LedgerPeopleService(prisma),
      new CategoriesService(prisma),
    );
  }

  async preview(
    actorId: string,
    rawScope: BatchScope,
    confirmationId: string,
    groupIds?: string[],
  ) {
    const scope = { ...rawScope };
    const selection = groupIds && [...groupIds];
    return this.prisma.$transaction(
      async (tx) => {
        await assertFormalImportAccess(tx, actorId, scope);
        const groups = await scanUndo(tx, scope, confirmationId, selection);
        const approved = approvedGroups(groups);
        return {
          groups,
          approval: {
            confirmationId,
            groups: approved,
            previewId: previewId(scope, confirmationId, approved),
          },
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async execute(actorId: string, rawScope: BatchScope, rawCommand: UndoCommand) {
    const scope = { ...rawScope };
    const command = structuredClone(rawCommand);
    for (let attempt = 0; ; attempt++) {
      try {
        const step = await this.prisma.$transaction(
          async (tx) => {
            await assertFormalImportAccess(tx, actorId, scope, true);
            const params = commandParams(actorId, scope, command);
            const previous = await this.idempotency.readResult(tx, params);
            const progress = previous ? await readProgress(tx, scope, previous) : [];
            const committed = new Set(progress.map(({ groupId }) => groupId));
            const pending = command.groups.filter(({ groupId }) => !committed.has(groupId));
            const eligibleCount = pending.filter(({ eligible }) => eligible).length;

            // 已完成的重送只讀正式結果。部分完成仍要重驗所有剩餘範圍。
            if (previous && eligibleCount === 0)
              return { done: true as const, outcome: await outcome(tx, scope, progress) };
            const latest = await scanUndo(
              tx,
              scope,
              command.confirmationId,
              pending.map(({ groupId }) => groupId),
              true,
            );
            if (
              previewId(scope, command.confirmationId, approvedGroups(latest)) !==
              previewId(scope, command.confirmationId, pending)
            )
              throw reviewSnapshotConflict();
            const next = latest.filter(({ eligible }) => eligible).slice(0, groupsPerCommit);
            if (!next.length)
              return { done: true as const, outcome: await outcome(tx, scope, progress) };
            const requestId = progress[0]?.requestId ?? randomUUID();
            const commit = () => this.undoGroup(tx, scope, next[0]!, requestId);
            const first = previous
              ? await commit()
              : await this.idempotency.writeInTransaction(tx, params, commit);
            for (const group of next.slice(1)) await this.undoGroup(tx, scope, group, requestId);
            if (next.length < eligibleCount) return { done: false as const, wrote: true };
            return {
              done: true as const,
              wrote: true,
              outcome: await outcome(tx, scope, await readProgress(tx, scope, previous ?? first)),
            };
          },
          { timeout: 30_000 },
        );
        if (step.wrote) await this.afterCommit?.();
        if (step.done) return step.outcome;
      } catch (error) {
        // 防重鍵跨帳本唯一。不同帳本同時搶鍵時，先回滾，再讀正式結果。
        if (attempt !== 0 || !isKeyConflict(error)) throw error;
      }
    }
  }

  async result(actorId: string, scope: BatchScope, undoId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        await assertFormalImportAccess(tx, actorId, scope);
        return outcome(tx, scope, await readProgress(tx, scope, undoId));
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  /** 進度中斷且呼叫者只持有原鍵時，可讀回已提交的組。 */
  async replay(actorId: string, scope: BatchScope, command: UndoCommand) {
    return this.prisma.$transaction(
      async (tx) => {
        await assertFormalImportAccess(tx, actorId, scope);
        const id = await this.idempotency.readResult(tx, commandParams(actorId, scope, command));
        if (!id) throw missingBatch();
        return outcome(tx, scope, await readProgress(tx, scope, id));
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private async undoGroup(tx: Client, scope: BatchScope, group: UndoGroup, requestId: string) {
    const transactionIds = group.members.map(({ transactionId }) => transactionId);
    for (const id of transactionIds)
      await this.transactions.removeInTransaction(tx, scope.ledgerId, scope.uploaderId, id);
    const { id } = await tx.importUndo.create({
      data: {
        ...batchWhere(scope),
        groupId: group.groupId,
        actorId: scope.uploaderId,
        requestId,
        transactionIds,
      },
      select: { id: true },
    });
    return id;
  }
}

function commandParams(actorId: string, scope: BatchScope, command: UndoCommand): RunParams {
  const { confirmationId, groups } = command;
  if (
    command.confirmed !== true ||
    !groups.length ||
    new Set(groups.map(({ groupId }) => groupId)).size !== groups.length
  )
    throw new AppException(400, 'VALIDATION_FAILED', '請先確認撤銷組別');
  if (previewId(scope, confirmationId, groups) !== command.previewId)
    throw reviewSnapshotConflict();
  return {
    userId: actorId,
    operation: 'IMPORT_UNDO',
    key: parseIdempotencyKey(command.key),
    scopeId: scope.ledgerId,
    requestHash: requestHash({
      batchId: scope.batchId,
      confirmationId,
      previewId: command.previewId,
    }),
  };
}

async function readProgress(tx: Client, scope: BatchScope, undoId: string) {
  const where = { ...batchWhere(scope), actorId: scope.uploaderId };
  const first = await tx.importUndo.findFirst({
    where: { ...where, id: undoId },
    select: { requestId: true },
  });
  if (!first) throw missingBatch();
  return tx.importUndo.findMany({
    where: { ...where, requestId: first.requestId },
    select: { id: true, groupId: true, requestId: true, transactionIds: true, createdAt: true },
    orderBy: { groupId: 'asc' },
  });
}

async function outcome(tx: Client, scope: BatchScope, progress: UndoProgress) {
  const ids = progress.flatMap(({ transactionIds }) => transactionIds);
  const current = ids.length
    ? await tx.transaction.findMany({
        where: { ledgerId: scope.ledgerId, id: { in: ids } },
        select: { id: true },
      })
    : [];
  const visible = new Set(current.map(({ id }) => id));
  return {
    groups: progress.map(({ id, groupId, transactionIds, createdAt }) => ({
      id,
      groupId,
      createdAt,
      transactionIds: transactionIds.filter((id) => visible.has(id)),
    })),
  };
}

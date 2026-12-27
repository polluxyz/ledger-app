/** T10c 後端內部入口。從已保存選取預覽，經明確確認後逐組入帳。 */
import { ErrorCode } from '@ledger/shared';
import { AccountsService } from '../accounts/accounts.service';
import { CategoriesService } from '../categories/categories.service';
import { AppException } from '../common/exceptions/app.exception';
import { assertLedgerWritable } from '../debts/debt-ledger-access';
import type { Prisma } from '../generated/prisma/client';
import {
  idempotencyResourceDeleted,
  IdempotencyService,
  isKeyConflict,
  parseIdempotencyKey,
  requestHash,
  type RunParams,
} from '../idempotency/idempotency.service';
import { LedgerPeopleService } from '../ledger-people/ledger-people.service';
import { PrismaService } from '../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import {
  batchWhere,
  connectGroup,
  formalGroups,
  formalSourceClaims,
  groupEvidence,
  hasPostedReceiptSource,
  lockPostingAccess,
  missingBatch,
  ownerOfFormalBatch,
  postingCatalog,
  postingReferences,
  recheckCandidates,
  TransferCandidateConflict,
} from './import-posting-data';
import {
  matchConflict,
  postingDate,
  postingGroups,
  sourceUnit,
  type PostingGroup,
} from './import-posting-plan';
import {
  postedSourceConflict,
  reconciliationTotals,
  reviewSnapshotConflict,
} from './import-reconciliation.service';
import { reviewDigest } from './import-review-session-digest';
import type { ReviewVersion } from './import-review-session.types';
import { createStagedReviewSession, type StagedReviewSessionInputs } from './import-review-staging';
import { ImportStagingService } from './import-staging.service';
import type { BatchScope } from './import-staging.types';

export interface PostingApproval {
  review: ReviewVersion;
  previewId: string;
  groupIds: string[];
}

export interface PostingCommand extends PostingApproval {
  key: string;
  confirmed: true;
  resume?: boolean;
}

export type PostingPoint =
  'afterLock' | 'beforeGroupLock' | 'beforeCommit' | 'afterCommit' | 'afterProgress';
export interface ImportPostingOptions extends Pick<StagedReviewSessionInputs, 'hints' | 'clock'> {
  interrupt?: (point: PostingPoint) => void | Promise<void>;
}

type GroupResult =
  | { groupId: string; status: 'POSTED'; transactionIds: string[] }
  | { groupId: string; status: 'PENDING' }
  | { groupId: string; status: 'FAILED'; code: string };

type Outcome = { confirmationId?: string; groups: GroupResult[]; progressSynced?: boolean };
type Evidence = ReturnType<typeof groupEvidence>;
type Tx = Prisma.TransactionClient;
const digestPattern = /^[a-f0-9]{64}$/;
const changedTransferCandidates = 'IMPORT_TRANSFER_CANDIDATES_CHANGED';

function approvalId(
  review: ReviewVersion,
  groups: readonly { group: PostingGroup; evidence: Evidence }[],
) {
  return reviewDigest([
    review,
    groups.map(({ group, evidence }) => {
      const basis = {
        id: group.id,
        entries: group.entries,
        links: group.links,
        sources: group.sources,
        proposals: group.proposals,
        draftDates: group.draftDates,
      };
      return [
        basis,
        evidence.digest,
        ...(evidence.transfers.length ? [evidence.transferDigest] : []),
      ];
    }),
  ]);
}

function validateCommand(command: PostingCommand): void {
  if (
    command.confirmed !== true ||
    !digestPattern.test(command.previewId) ||
    !Array.isArray(command.groupIds) ||
    command.groupIds.length === 0 ||
    command.groupIds.length > 2000 ||
    new Set(command.groupIds).size !== command.groupIds.length ||
    command.groupIds.some((id) => typeof id !== 'string' || !digestPattern.test(id))
  )
    throw new AppException(400, 'IMPORT_CONFIRMATION_REQUIRED', '請確認本次入帳預覽');
}

/** 未接公開路由。服務呼叫端提供經認證的 actorId。 */
export class ImportPostingService {
  private readonly idempotency: IdempotencyService;
  private readonly accounts: AccountsService;
  private readonly categories: CategoriesService;
  private readonly transactions: TransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly staging: ImportStagingService,
    private readonly options: ImportPostingOptions = {},
  ) {
    this.idempotency = new IdempotencyService(prisma);
    this.accounts = new AccountsService(prisma);
    this.categories = new CategoriesService(prisma);
    this.transactions = new TransactionsService(
      prisma,
      this.idempotency,
      new LedgerPeopleService(prisma),
      this.categories,
    );
  }

  private async ledgerCurrency(scope: BatchScope): Promise<string> {
    const ledger = await this.prisma.ledger.findUnique({
      where: { id: scope.ledgerId },
      select: { currency: true },
    });
    if (!ledger) throw missingBatch();
    return ledger.currency;
  }

  reviewSession() {
    return this.createReview({
      readCatalog: (scope) => postingCatalog(this.prisma, scope),
      readLedgerCurrency: (scope) => this.ledgerCurrency(scope),
      references: async (scope, drafts, currency) =>
        (await postingReferences(this.prisma, scope, currency, drafts)).references,
      hasPostedReceiptSource: (scope, documentId) =>
        hasPostedReceiptSource(this.prisma, scope, documentId),
    });
  }

  private createReview(
    data: Pick<
      StagedReviewSessionInputs,
      'readCatalog' | 'readLedgerCurrency' | 'references' | 'hasPostedReceiptSource'
    >,
    resumingConfirmationId?: string,
  ) {
    return createStagedReviewSession(this.staging, {
      clock: this.options.clock,
      hints: this.options.hints,
      formalTransferCandidates: true,
      readSourceClaims: async (scope) => {
        const claims = await formalSourceClaims(this.prisma, scope);
        // 同鍵續辦重驗原核可範圍，可略過這次請求已完成的組。撤銷及其他請求仍會使版本失效。
        return resumingConfirmationId
          ? claims.filter(
              ({ confirmationId, undone }) => undone || confirmationId !== resumingConfirmationId,
            )
          : claims;
      },
      canEdit: async (scope) => {
        await assertLedgerWritable(this.prisma, scope.uploaderId, scope.ledgerId);
        return true;
      },
      ...data,
    });
  }

  async remaining(
    actorId: string,
    scope: BatchScope,
    rows: readonly import('./import-reconciliation.types').RowPointer[],
  ) {
    await this.assertOwner(actorId, scope);
    const claims = await formalSourceClaims(this.prisma, scope);
    const posted = new Set(claims.map(({ sourceUnitId }) => sourceUnitId));
    return rows.filter((row) => !posted.has(sourceUnit(row)));
  }

  async preview(actorId: string, rawScope: BatchScope, review: ReviewVersion) {
    const scope = { ...rawScope };
    await this.assertOwner(actorId, scope);
    const { selection, groups } = await this.prepare(scope, { ...review });
    const claimed = new Set(
      (
        await this.prisma.importSourceClaim.findMany({
          where: batchWhere(scope),
          select: { sourceUnitId: true },
        })
      ).map(({ sourceUnitId }) => sourceUnitId),
    );
    const pending = groups.filter(
      ({ group }) => !group.sources.some(({ unitId }) => claimed.has(unitId)),
    );
    if (!pending.length) throw reviewSnapshotConflict();
    const pendingIds = new Set(pending.map(({ group }) => group.id));
    const selected = selection.groups.filter(({ id }) => pendingIds.has(id));
    const summaries = selected.map(({ summary }) => summary);
    const entries = summaries.flatMap((summary) => summary.entries);
    const links = summaries.flatMap((summary) => summary.links);
    const drafts = selected.reduce((sum, group) => sum + group.draftIds.length, 0);
    const committedDrafts = selection.groups.reduce(
      (sum, group) => sum + (pendingIds.has(group.id) ? 0 : group.draftIds.length),
      0,
    );
    const { next } = await this.postingApprovalIds(scope);
    await this.assertOwner(actorId, scope);
    return {
      review: { ...review },
      previewId: next(approvalId(review, pending)),
      groupIds: [...pendingIds],
      summary: {
        counts: {
          sourceRows: pending.reduce((sum, { group }) => sum + group.sources.length, 0),
          plannedEntries: entries.length,
          linkOnly: links.length,
          drafts,
          remainingDrafts: selection.summary.counts.remainingDrafts,
          alreadyPostedDrafts: committedDrafts,
        },
        totals: reconciliationTotals(entries),
        settlementTotals: reconciliationTotals(
          entries.map((entry) => ({ ...entry, ...entry.settlement })),
        ),
        entries: entries.map((entry): Omit<typeof entry, 'title'> => {
          const item = { ...entry };
          delete item.title;
          return item;
        }),
        links,
        proposals: [
          ...new Map(
            summaries.flatMap((summary) =>
              summary.proposals.map((proposal) => [proposal.id, proposal] as const),
            ),
          ).values(),
        ],
      },
    };
  }

  async confirm(actorId: string, rawScope: BatchScope, raw: PostingCommand): Promise<Outcome> {
    const opening = this.staging.capturePostingOpening();
    const scope = { ...rawScope };
    const command = structuredClone(raw);
    await this.assertOwner(actorId, scope);
    validateCommand(command);
    const params: RunParams = {
      key: parseIdempotencyKey(command.key),
      operation: 'IMPORT_CONFIRM',
      userId: actorId,
      scopeId: scope.ledgerId,
      requestHash: requestHash({
        batchId: scope.batchId,
        review: command.review,
        previewId: command.previewId,
        groupIds: command.groupIds,
      }),
    };
    const prior = await this.readOutcome(scope, command, params);
    if (this.replayOnly(prior, command)) return this.syncOutcome(scope, command, prior);
    return this.staging.withPostingLock(
      scope,
      async (token) => {
        const current = await this.readOutcome(scope, command, params);
        if (this.replayOnly(current, command)) return this.syncOutcome(scope, command, current);
        const { failed, next } = await this.postingApprovalIds(scope);
        if (failed.has(command.previewId)) throw reviewSnapshotConflict();
        await this.options.interrupt?.('afterLock');
        await assertLedgerWritable(this.prisma, scope.uploaderId, scope.ledgerId);
        const { selection, groups } = await this.prepare(
          scope,
          command.review,
          current.confirmationId,
        );
        const requested = new Set(command.groupIds);
        const claimed = new Set(
          (
            await this.prisma.importSourceClaim.findMany({
              where: batchWhere(scope),
              select: { sourceUnitId: true },
            })
          ).map(({ sourceUnitId }) => sourceUnitId),
        );
        const selected = groups.filter(
          ({ group }) =>
            requested.has(group.id) || !group.sources.some(({ unitId }) => claimed.has(unitId)),
        );
        if (
          selected.length !== command.groupIds.length ||
          next(approvalId(command.review, selected)) !== command.previewId
        )
          throw reviewSnapshotConflict();
        for (const { group, evidence } of selected) {
          try {
            await this.options.interrupt?.('beforeGroupLock');
            const created = await this.commitGroup(
              scope,
              params,
              token,
              selection,
              group,
              evidence,
              opening,
            );
            if (created) await this.options.interrupt?.('afterCommit');
          } catch (error) {
            if (isKeyConflict(error)) {
              // 跨帳本的同鍵競爭也走同一套內容檢查。唯一衝突的交易已回滾。
              const replay = await this.readOutcome(scope, command, params);
              if (!this.replayOnly(replay, command)) throw error;
              return this.syncOutcome(scope, command, replay);
            }
            if (
              !(error instanceof AppException) ||
              !['IMPORT_MATCH_CONFLICT', 'IMPORT_SOURCE_ALREADY_POSTED'].includes(error.errorCode)
            )
              throw error;
            await this.staging.recordPostingFailure(
              scope,
              command.previewId,
              group.id,
              error instanceof TransferCandidateConflict
                ? changedTransferCandidates
                : error.errorCode,
              selection.basis.validUntil,
            );
            if (error instanceof TransferCandidateConflict) break;
          }
        }
        const result = await this.syncOutcome(
          scope,
          command,
          await this.readOutcome(scope, command, params),
        );
        await this.options.interrupt?.('afterProgress');
        return result;
      },
      opening,
    );
  }

  private async assertOwner(actorId: string, scope: BatchScope): Promise<void> {
    if (actorId !== scope.uploaderId) throw missingBatch();
    await assertLedgerWritable(this.prisma, actorId, scope.ledgerId);
    if (!(await ownerOfFormalBatch(this.prisma, scope))) await this.staging.batch(scope);
  }

  private async postingApprovalIds(scope: BatchScope) {
    const failed = new Set(
      await this.staging.readFailedPostingPreviewIds(scope, changedTransferCandidates),
    );
    const next = (basis: string): string => {
      let id = basis;
      // 只有逐組入帳途中發生候選衝突才會留下紀錄。這些編號不能在候選回復後復用。
      for (let i = 0; i <= failed.size; i++) {
        if (!failed.has(id)) return id;
        id = reviewDigest([id, changedTransferCandidates]);
      }
      throw reviewSnapshotConflict();
    };
    return { failed, next };
  }

  private async prepare(scope: BatchScope, review: ReviewVersion, resumingConfirmationId?: string) {
    const currency = await this.ledgerCurrency(scope);
    const catalog = await postingCatalog(this.prisma, scope);
    let rows: Awaited<ReturnType<typeof postingReferences>>['rows'] = [];
    let transferRows: Awaited<ReturnType<typeof postingReferences>>['transferRows'] = [];
    const session = this.createReview(
      {
        readCatalog: () => catalog,
        readLedgerCurrency: () => currency,
        references: async (requested, drafts) => {
          const history = await postingReferences(
            this.prisma,
            requested,
            currency,
            drafts,
            resumingConfirmationId,
          );
          rows = history.rows;
          transferRows = history.transferRows;
          return history.references;
        },
      },
      resumingConfirmationId,
    );
    try {
      const selection = await session.postingSelection(scope, review);
      const groups = postingGroups(selection).map((group) => ({
        group,
        evidence: groupEvidence(group, catalog, rows, transferRows),
      }));
      return { selection, groups };
    } catch (error) {
      if (error instanceof AppException && error.errorCode === 'IMPORT_SNAPSHOT_CHANGED') {
        const state = await this.staging.readReviewState(scope);
        const selected = new Set(
          state.selections
            .filter(({ requiresReview }) => !requiresReview)
            .map(({ draftId }) => draftId),
        );
        const latest = await session.preview(scope, review);
        if (
          latest.matchingConflicts.some(({ draftId }) => selected.has(draftId)) ||
          latest.matching.groups.some(({ drafts }) =>
            drafts.some(({ draftId, issue }) => selected.has(draftId) && issue === 'CONFLICT'),
          )
        )
          throw matchConflict();
      }
      throw error;
    }
  }

  private replayOnly(result: Outcome, command: PostingCommand): boolean {
    return (
      result.groups.every(({ status }) => status === 'POSTED') ||
      (result.confirmationId !== undefined && !command.resume)
    );
  }

  private async readOutcome(
    scope: BatchScope,
    command: PostingCommand,
    params: RunParams,
  ): Promise<Outcome> {
    return this.prisma.$transaction(async (tx) => {
      await lockPostingAccess(tx, scope);
      const owned = await ownerOfFormalBatch(tx, scope);
      const confirmationId = await this.idempotency.readResult(tx, params);
      const groups = owned ? await formalGroups(tx, scope, command.groupIds) : [];
      const committed = new Map(groups.map((group) => [group.groupId, group]));
      if (
        confirmationId &&
        ![...committed.values()].some((group) => group.confirmationId === confirmationId)
      )
        throw idempotencyResourceDeleted();
      return {
        confirmationId,
        groups: command.groupIds.map((groupId): GroupResult => {
          const group = committed.get(groupId);
          return group
            ? {
                groupId,
                status: 'POSTED',
                transactionIds: group.undo
                  ? []
                  : group.transactions.map(({ transactionId }) => transactionId),
              }
            : { groupId, status: 'PENDING' };
        }),
      };
    });
  }

  private async syncOutcome(
    scope: BatchScope,
    command: PostingCommand,
    outcome: Outcome,
  ): Promise<Outcome> {
    const groups = outcome.groups
      .filter(({ status }) => status === 'POSTED')
      .map(({ groupId }) => groupId);
    try {
      if (groups.length) await this.staging.syncPostingProgress(scope, groups);
      if (groups.length === outcome.groups.length) return { ...outcome, progressSynced: true };
      const failures = await this.staging.readPostingFailures(scope, command.previewId);
      const codes = new Map(
        failures.map(({ groupId, code }) => [
          groupId,
          code === changedTransferCandidates ? 'IMPORT_MATCH_CONFLICT' : code,
        ]),
      );
      return {
        ...outcome,
        progressSynced: true,
        groups: outcome.groups.map((group) => {
          const code = codes.get(group.groupId);
          return code && group.status === 'PENDING' ? { ...group, status: 'FAILED', code } : group;
        }),
      };
    } catch (error) {
      if (
        !(error instanceof AppException) ||
        !['IMPORT_STORAGE_UNAVAILABLE', 'IMPORT_CAPACITY', 'IMPORT_NOT_OPEN'].includes(
          error.errorCode,
        )
      )
        throw error;
      // 正式提交不依賴暫存可用。下次讀取同一請求時會再次修復。
      return { ...outcome, progressSynced: false };
    }
  }

  private async commitGroup(
    scope: BatchScope,
    params: RunParams,
    token: string,
    { basis, ledgerCurrency }: Awaited<ReturnType<ImportPostingService['prepare']>>['selection'],
    group: PostingGroup,
    evidence: Evidence,
    opening: number,
  ): Promise<boolean> {
    const commit = async (tx: Tx) => {
      const ledger = await lockPostingAccess(tx, scope);
      if (ledger.currency !== ledgerCurrency) throw reviewSnapshotConflict();
      const existingBatch = await ownerOfFormalBatch(tx, scope);
      const base = batchWhere(scope);
      const groupWhere = { ...base, groupId: group.id };
      if (
        await tx.importConfirmationGroup.findUnique({
          where: { ledgerId_batchId_groupId: groupWhere },
          select: { id: true },
        })
      )
        return false;
      if (
        await tx.importSourceClaim.findFirst({
          where: { ...base, sourceUnitId: { in: group.sources.map(({ unitId }) => unitId) } },
          select: { sourceUnitId: true },
        })
      )
        throw postedSourceConflict();
      await this.staging.verifyPosting(scope, token, basis, opening);
      let payerPersonId: string | undefined;
      if (ledger.kind === 'SHARED' && group.entries.some(({ type }) => type !== 'TRANSFER')) {
        // 保持目前成員與本人付款人關聯，避免同時清理付款人。
        const [payer] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "LedgerPerson"
          WHERE "ledgerId" = ${scope.ledgerId} AND "userId" = ${scope.uploaderId}
            AND "deletedAt" IS NULL FOR NO KEY UPDATE`;
        if (!payer) throw matchConflict();
        payerPersonId = payer.id;
      }
      const confirmationId = await this.idempotency.readResult(tx, params);
      const write = async (id: string) => {
        await recheckCandidates(tx, { ...scope, confirmationId: id }, group, evidence);
        await this.writeGroup(tx, scope, group, id, payerPersonId);
        await this.options.interrupt?.('beforeCommit');
        // 最後一次許可核對與 PostgreSQL 提交之間仍有極短空隙。
        await this.staging.verifyPosting(scope, token, basis, opening);
      };
      if (confirmationId) await write(confirmationId);
      else
        await this.idempotency.writeInTransaction(tx, params, async () => {
          if (!existingBatch)
            await tx.importBatch.create({
              data: {
                id: scope.batchId,
                ledgerId: scope.ledgerId,
                uploaderId: scope.uploaderId,
              },
            });
          const confirmation = await tx.importConfirmation.create({
            data: { ...base, acceptedVersion: basis.decisionVersion },
          });
          await write(confirmation.id);
          return confirmation.id;
        });
      return true;
    };
    // 集中同日的歷史交易需要在同一組鎖內完整重查。
    return this.prisma.$transaction(commit, { timeout: 15_000 });
  }

  private async writeGroup(
    tx: Tx,
    scope: BatchScope,
    group: PostingGroup,
    confirmationId: string,
    payerPersonId?: string,
  ) {
    const resolved = new Map<string, string>();
    for (const proposal of group.proposals) {
      const target = await this.resolveProposal(tx, scope, proposal);
      resolved.set(proposal.id, target);
    }
    const targetId = (target: PostingGroup['entries'][number]['account'] | undefined) => {
      if (!target) return undefined;
      const id = target.proposal ? resolved.get(target.id) : target.id;
      if (!id) throw matchConflict();
      return id;
    };
    const transactions = group.links.map(({ id, sources }) => ({ id, sources, created: false }));
    for (const entry of group.entries) {
      const accountId = targetId(entry.account);
      const toAccountId = targetId(entry.toAccount);
      if (!accountId || accountId === toAccountId) throw matchConflict();
      const id = await this.transactions.createInTransaction(tx, scope.ledgerId, scope.uploaderId, {
        type: entry.type,
        amount: entry.amount,
        date: postingDate(entry.date).toISOString(),
        ...(entry.title ? { title: entry.title } : {}),
        categoryId: targetId(entry.category),
        payerPersonId: entry.type === 'TRANSFER' ? undefined : payerPersonId,
        accountId,
        toAccountId,
      });
      transactions.push({ id, sources: entry.sources, created: true });
    }
    await connectGroup(tx, scope, group, confirmationId, transactions);
  }

  private async resolveProposal(
    tx: Tx,
    scope: BatchScope,
    proposal: PostingGroup['proposals'][number],
  ) {
    const key = { ...batchWhere(scope), proposalId: proposal.id };
    const prior = await tx.importProposalResolution.findUnique({
      where: { ledgerId_batchId_proposalId: key },
    });
    if (prior) {
      if (prior.targetType !== proposal.kind) throw matchConflict();
      if (proposal.kind === 'ACCOUNT') {
        await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${prior.targetId}
          AND "userId" = ${scope.uploaderId} FOR UPDATE`;
        const current = await tx.account.findFirst({
          where: {
            id: prior.targetId,
            userId: scope.uploaderId,
            isTemporary: false,
            type: proposal.type,
            institutionId: proposal.institutionId ?? null,
            name: proposal.name,
          },
          select: { id: true },
        });
        if (!current) throw matchConflict();
      } else {
        await tx.$queryRaw`SELECT id FROM "Category" WHERE id = ${prior.targetId}
          AND "ledgerId" = ${scope.ledgerId} FOR UPDATE`;
        const current = await tx.category.findFirst({
          where: {
            id: prior.targetId,
            ledgerId: scope.ledgerId,
            type: proposal.type,
            name: proposal.name,
          },
          select: { id: true },
        });
        if (!current) throw matchConflict();
      }
      return prior.targetId;
    }
    try {
      const target =
        proposal.kind === 'ACCOUNT'
          ? await this.accounts.createInTransaction(tx, scope.uploaderId, proposal)
          : await this.categories.createInTransaction(
              tx,
              scope.ledgerId,
              scope.uploaderId,
              proposal.name,
              proposal.type,
            );
      await tx.importProposalResolution.create({
        data: { ...key, targetType: proposal.kind, targetId: target.id },
      });
      return target.id;
    } catch (error) {
      if (
        error instanceof AppException &&
        [ErrorCode.ACCOUNT_NAME_TAKEN, ErrorCode.CATEGORY_NAME_TAKEN].some(
          (code) => code === error.errorCode,
        )
      )
        throw matchConflict();
      throw error;
    }
  }
}

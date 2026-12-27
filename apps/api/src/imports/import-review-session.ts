/** T09 審核入口。每次從暫存還原決定，重算核對並核對預覽版本。 */
import type { CategoryType } from '@ledger/shared';
import { trimImportDescription } from './import-description';
import { AppException } from '../common/exceptions/app.exception';
import { scopedCatalog } from './import-matching-candidates';
import { matchingSources } from './import-matching-source';
import {
  restoreMatching,
  type ApplyMatching,
  type MatchingPreview,
  type SavedMatchingDecision,
} from './import-matching.service';
import { currencyDigits, integer } from './import-reconciliation-amounts';
import { duplicateDetails, visibleReferences } from './import-reconciliation-candidates';
import {
  hasNegativeRecognizedRefund,
  independentFeeDraftIds,
  reviewDraftValues,
} from './import-reconciliation-drafts';
import type { formalSourceClaims } from './import-posting-data';
import { postedSourceConflict, reviewSnapshotConflict } from './import-reconciliation.service';
import type {
  ReconciliationReference,
  ReviewedDraft,
  ReviewStatus,
} from './import-reconciliation.types';
import { categoryTypeByKind } from './import-reconciliation.types';
import { reconcileImportReview, type ReviewInputs } from './import-review-integration';
import { hasReceiptComponents, isReceiptSkipped, reviewReceipts } from './import-review-receipt';
import {
  applyReviewDecisions,
  decisionKey,
  duplicateBasis,
  invalidReviewDecision,
  parseReviewDecision,
  ReviewDecisionBasis,
  reviewRowKey,
  transferCandidateDetails,
} from './import-review-session-decisions';
import { reviewDigest } from './import-review-session-digest';
import { prepareSelection } from './import-review-session-selection';
import type {
  ReviewDecision,
  ReviewFilter,
  ReviewPage,
  ReviewSelection,
  ReviewSessionChanges,
  ReviewSessionState,
  ReviewSessionStore,
  ReviewVersion,
  SavedReviewDecision,
} from './import-review-session.types';
import type { BatchScope } from './import-staging.types';
import { canSetReviewRowType, rowId } from './import-review-view';
import { desktopTransfers } from './import-review-view-transfers';
import type { ReceiptDetailsAction, SetTypeAction } from './import-review-view.types';

const filters: readonly ReviewStatus[] = [
  'READY',
  'NEEDS_DATA',
  'DUPLICATE',
  'NEEDS_MATCH',
  'RECONCILIATION_ISSUE',
  'SKIPPED',
  'POSTED',
  'UNDONE',
];

export interface ReviewSessionInputs extends Omit<ReviewInputs, 'references'> {
  store: ReviewSessionStore;
  readSourceClaims?(scope: BatchScope): ReturnType<typeof formalSourceClaims>;
  readLedgerCurrency(scope: BatchScope): string | Promise<string>;
  references?(
    scope: BatchScope,
    drafts: readonly ReviewedDraft[],
    currency: string,
  ): readonly ReconciliationReference[] | Promise<readonly ReconciliationReference[]>;
  hasPostedReceiptSource?(scope: BatchScope, documentId: string): Promise<boolean>;
  serializeWithPosting?(scope: BatchScope, run: () => Promise<void>): Promise<void>;
  formalTransferCandidates?: boolean;
}

type MatchingDecisionKey = Pick<SavedMatchingDecision, 'documentId' | 'draftId' | 'role'>;
type MatchingUpdate = ReviewVersion &
  Pick<ApplyMatching, 'selections'> & { discard?: readonly MatchingDecisionKey[] };
type DecisionUpdate = { decision: ReviewDecision; remove?: boolean; clearTransferAccount?: true };
type TypeChange = Pick<SetTypeAction, 'flow' | 'categoryId'> & {
  type: SetTypeAction['type'] | 'TRANSFER';
  transferAccountId?: string;
  documentId: string;
  draftId: string;
};

type ReceiptDetailsChange = Pick<ReceiptDetailsAction, 'date' | 'merchant'> & {
  documentId: string;
  draftId: string;
};

function flowCorrection(value: string | undefined, flow: TypeChange['flow']): string | undefined {
  const amount = integer(value);
  if (amount && amount < 0n !== (flow === 'OUT')) return String(-amount);
}

function matchingKey({ documentId, draftId, role }: MatchingDecisionKey): string {
  return JSON.stringify([documentId, draftId, role]);
}

function sameScope(scope: BatchScope, actual?: BatchScope): boolean {
  return (
    scope.batchId === actual?.batchId &&
    scope.ledgerId === actual.ledgerId &&
    scope.uploaderId === actual.uploaderId
  );
}

function validPage({ filter, page = 1, limit = 100 }: ReviewPage) {
  const offset = (page - 1) * limit;
  if (
    (filter !== 'ALL' && !filters.includes(filter)) ||
    !Number.isSafeInteger(page) ||
    !Number.isSafeInteger(limit) ||
    page < 1 ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset)
  )
    throw new AppException(400, 'IMPORT_REVIEW_PAGE_INVALID', '請提供有效的審核篩選與頁次');
  return { offset, limit };
}

function versions({ sourceVersion, decisionVersion }: ReviewSessionState) {
  return { sourceVersion, decisionVersion };
}

function relatedDecisions(basis: ReviewDecisionBasis, ordinary: readonly SavedReviewDecision[]) {
  const related = new Map<string, SavedReviewDecision[]>();
  for (const record of ordinary) {
    for (const id of basis.affected(record.decision)) {
      const records = related.get(id) ?? [];
      records.push(record);
      related.set(id, records);
    }
  }
  return related;
}

type ReviewContext = Awaited<ReturnType<ImportReviewSession['read']>>;

function ordinaryDecisions(basis: ReviewDecisionBasis, records: Iterable<SavedReviewDecision>) {
  return [...records]
    .filter(
      ({ decision, requiresReview, basisDigest }) =>
        decision.kind !== 'REVIEWED' &&
        decision.kind !== 'DUPLICATE' &&
        !requiresReview &&
        basis.get(decision)?.digest === basisDigest,
    )
    .sort((a, b) => decisionKey(a.decision).localeCompare(decisionKey(b.decision)));
}

function assertLinkTarget(
  context: ReviewContext,
  documentId: string,
  draftId: string,
  existingId: string,
) {
  const row = context.reconciliation.rows.find(
    (item) => item.documentId === documentId && item.draftIds.includes(draftId),
  );
  if (
    !row ||
    row.exclusion ||
    row.status === 'SKIPPED' ||
    context.selection.postedDraftIds.has(draftId) ||
    reviewFeeDraftIds(context).has(draftId) ||
    !row.existingTransferCandidates.includes(existingId) ||
    !row.duplicates.some(
      ({ id, details }) =>
        id === existingId && details.transferMatch && !details.transferMatch.batchDisposition,
    ) ||
    context.options.singleTransferDraftIds?.includes(draftId) ||
    context.options.details?.[draftId]?.transferAccountId ||
    context.options.transfers?.some(
      ({ fromDraftId, toDraftId }) => fromDraftId === draftId || toDraftId === draftId,
    )
  )
    throw invalidReviewDecision();
}

function reviewFeeDraftIds(context: ReviewContext): Set<string> {
  return independentFeeDraftIds(context.reconciliation.rows.flatMap(({ drafts }) => drafts));
}

/** 只清除這筆單列轉帳的核對決定及其未另有轉帳決定的對端。 */
function singleTransferAttestations(context: ReviewContext, draftId: string): string[] {
  const row = context.reconciliation.rows.find((item) => item.draftIds.includes(draftId));
  const draft = row?.drafts.find(({ id }) => id === draftId);
  const amount = integer(draft?.amountMinor);
  const other = context.options.details?.[draftId]?.transferAccountId;
  if (amount === undefined || !other) return [draftId];
  const counterpart = (row?.duplicates ?? []).flatMap(({ id, details }) =>
    details.transferMatch?.accountId === other &&
    integer(details.amountMinor) === -amount &&
    !context.selection.postedDraftIds.has(id) &&
    !context.options.details?.[id]?.transferAccountId &&
    !context.options.singleTransferDraftIds?.includes(id) &&
    !context.options.transfers?.some(
      ({ fromDraftId, toDraftId }) => id === fromDraftId || id === toDraftId,
    )
      ? [id]
      : [],
  );
  return [draftId, ...counterpart];
}

function clearSingleTransferAttestations(
  context: ReviewContext,
  draftId: string,
  clear: Set<string>,
): void {
  for (const id of singleTransferAttestations(context, draftId)) clear.add(id);
}

function flow(amount?: bigint): 'OUT' | 'IN' | undefined {
  return amount ? (amount < 0n ? 'OUT' : 'IN') : undefined;
}

/** 比對儲存前後的有效值，涵蓋下次讀取時回復的原始金額。 */
function clearChangedSingleTransfers(
  context: ReviewContext,
  records: Map<string, SavedReviewDecision>,
  entries: readonly DecisionUpdate[],
  clear: Set<string>,
): void {
  const corrections = entries.flatMap(({ decision }) =>
    decision.kind === 'CORRECTION' || decision.kind === 'ROW_CORRECTION' ? [decision] : [],
  );
  if (!corrections.length) return;
  const next = applyReviewDecisions(
    ordinaryDecisions(context.basis, records.values()).map(({ decision }) => decision),
  );
  for (const change of corrections) {
    const doc = context.documents.find(({ documentId }) => documentId === change.documentId);
    for (const id of context.basis.affected(change)) {
      const key = decisionKey({
        documentId: change.documentId,
        draftId: id,
        kind: 'DETAIL',
        detail: {},
      });
      const saved = records.get(key);
      const draft = doc?.drafts.find((candidate) => candidate.id === id);
      if (!draft || saved?.decision.kind !== 'DETAIL' || !saved.decision.detail.transferAccountId)
        continue;
      const amount = (options: typeof next) => {
        const correctedRow =
          change.kind === 'ROW_CORRECTION'
            ? options.rowCorrections?.find(
                ({ documentId, ordinal }) =>
                  documentId === change.documentId && ordinal === change.ordinal,
              )
            : undefined;
        return integer(correctedRow?.amountMinor ?? reviewDraftValues(draft, options).amountMinor);
      };
      const previous = amount(context.options);
      const updated = amount(next);
      if (previous === updated) continue;
      if (context.selection.postedDraftIds.has(id)) throw invalidReviewDecision();
      clearSingleTransferAttestations(context, id, clear);
      if (flow(previous) !== flow(updated))
        records.set(key, {
          ...saved,
          decision: {
            ...saved.decision,
            detail: { ...saved.decision.detail, transferAccountId: undefined },
          },
        });
    }
  }
}

function categoryTypesFor(
  records: readonly SavedReviewDecision[],
): Map<string, CategoryType | null> {
  const types = new Map<string, CategoryType | null>();
  for (const { decision } of records) {
    if (decision.kind !== 'DETAIL' || !decision.detail.kind) continue;
    const { kind, transferAccountId } = decision.detail;
    if (kind !== 'TRANSFER') types.set(decision.draftId, categoryTypeByKind[kind]);
    else if (transferAccountId) types.set(decision.draftId, null);
  }
  return types;
}

/** 由呼叫端注入當下驗權、清單、參照及同批暫存讀寫。 */
export class ImportReviewSession {
  constructor(private readonly inputs: ReviewSessionInputs) {}

  /** 續辦時只回到仍能還原選取的範圍。跨文件篩選仍使用整組檢查。 */
  async resumePage(scope: BatchScope): Promise<ReviewPage> {
    await this.assertAccess(scope);
    const stored = await this.inputs.store.read(scope);
    const saved = stored?.selections[0];
    if (!saved) return { filter: 'ALL' };
    const { filter } = saved;
    const batch = await this.read(scope, filter);
    if (batch.restored.length) return { filter };
    const documentId = batch.reconciliation.rows.find(({ draftIds }) =>
      draftIds.includes(saved.draftId),
    )?.documentId;
    if (documentId && (await this.read(scope, filter, documentId)).restored.length)
      return { filter, documentId };
    return { filter: 'ALL' };
  }

  async preview(
    scope: BatchScope,
    query: ReviewPage,
    display?: { editRowId?: string; refunds?: boolean; transfers?: boolean },
  ) {
    const { filter } = query;
    const { offset, limit } = validPage(query);
    const context = await this.read({ ...scope }, filter, query.documentId);
    const { version, matching, reconciliation, selection, restored, state } = context;
    const rows = selection.view(restored);
    const filterCounts = Object.fromEntries(filters.map((filter) => [filter, 0])) as Record<
      ReviewStatus,
      number
    >;
    const documentRows = reconciliation.rows.filter(
      (row) => !query.documentId || query.documentId === row.documentId,
    );
    for (const row of documentRows) for (const status of row.statuses) filterCounts[status]++;
    const page = rows.slice(offset, offset + limit);
    // 桌機的第二段編輯可能已移出篩選。只補同文件範圍內已確認種類的列。
    const candidate = display?.editRowId
      ? documentRows.find((row) => rowId(row) === display.editRowId)
      : undefined;
    const receipts = reviewReceipts(
      context.documents,
      reconciliation,
      context.options,
      candidate ? [...page, candidate] : page,
    );
    const confirmedKind =
      candidate?.drafts[0] && context.options.details?.[candidate.drafts[0].id]?.kind;
    const editRow =
      candidate &&
      confirmedKind &&
      (confirmedKind !== 'TRANSFER' ||
        context.options.details?.[candidate.drafts[0]!.id]?.transferAccountId) &&
      canSetReviewRowType(candidate, receipts.has(candidate.documentId))
        ? candidate
        : undefined;
    const refundDetails = new Map<string, ReturnType<typeof duplicateDetails>>();
    const refundIds = new Set(
      display?.refunds ? page.flatMap((row) => row.refundCandidates.map(({ id }) => id)) : [],
    );
    if (refundIds.size) {
      for (const reference of visibleReferences(scope, (await context.references) ?? [])) {
        if (reference.usage !== 'duplicates' && refundIds.has(reference.id))
          refundDetails.set(reference.id, duplicateDetails(reference));
      }
      for (const row of reconciliation.rows) {
        for (const draft of row.drafts) {
          if (refundIds.has(draft.id) && !refundDetails.has(draft.id))
            refundDetails.set(
              draft.id,
              duplicateDetails({ ...draft, merchant: draft.merchant ?? row.title }),
            );
        }
      }
    }
    await Promise.all(
      [...receipts].map(async ([id, receipt]) => {
        if (
          receipt.claimed ||
          !page.some(
            ({ documentId, ordinal }) => id === documentId && ordinal === receipt.anchor,
          ) ||
          !(await this.inputs.hasPostedReceiptSource?.(scope, id))
        )
          return;
        receipt.claimed = true;
        receipt.canEdit = false;
        receipt.plannedEntries = 0;
        receipt.issues.push('收據來源曾入帳，無法重新入帳');
      }),
    );
    const invalidPairs = new Set(
      reconciliation.invalidTransfers?.map(({ fromDraftId }) => fromDraftId),
    );
    const pairedDrafts = new Set(
      context.options.transfers?.flatMap(({ fromDraftId, toDraftId }) =>
        invalidPairs.has(fromDraftId) ? [] : [fromDraftId, toDraftId],
      ),
    );
    for (const { resolvedCounterpartDraftIds } of reconciliation.rows)
      for (const id of resolvedCounterpartDraftIds ?? []) pairedDrafts.add(id);
    const linkedSources = new Set(
      reconciliation.links.flatMap(({ sources }) => sources.map(reviewRowKey)),
    );
    for (const row of reconciliation.rows)
      if (linkedSources.has(reviewRowKey(row))) for (const id of row.draftIds) pairedDrafts.add(id);
    const visibleGroups = matching.preview.groups.flatMap((group) => {
      const drafts = group.drafts.filter(
        ({ draftId }) =>
          !selection.postedDraftIds.has(draftId) &&
          (group.role === 'ACCOUNT' || !pairedDrafts.has(draftId)),
      );
      return drafts.length ? [{ ...group, drafts }] : [];
    });
    const uniquePending = new Set(
      visibleGroups.flatMap(({ drafts }) =>
        drafts.flatMap(({ draftId, selection }) => (selection ? [] : [draftId])),
      ),
    );
    const visibleMatching: MatchingPreview = {
      ...matching.preview,
      groups: visibleGroups,
      pendingDraftIds: matching.preview.pendingDraftIds.filter((id) => uniquePending.has(id)),
    };
    return {
      version,
      ...versions(state),
      matching: visibleMatching,
      confirmedKinds: new Map(
        Object.entries(context.options.details ?? {}).flatMap(([id, { kind }]) =>
          kind ? [[id, kind] as const] : [],
        ),
      ),
      filter,
      total: rows.length,
      allCount: documentRows.length,
      bulkCount: rows.filter((row) => row.selectable.allFiltered).length,
      selectedRows: rows
        .filter((row) => row.selected)
        .map(({ documentId, ordinal }) => ({ documentId, ordinal })),
      ledgerCurrency: context.ledgerCurrency,
      rows: page,
      groupMembers: new Map(
        page.flatMap((row) =>
          (row.groupSize ?? 0) > 1 ? [[rowId(row), selection.members(row)] as const] : [],
        ),
      ),
      accountChoices: new Map(
        page.flatMap((row) => {
          const draft = row.drafts[0];
          const account = draft && context.options.details?.[draft.id]?.transferAccountId;
          return account ? [[rowId(row), account] as const] : [];
        }),
      ),
      transferRows: display?.transfers
        ? desktopTransfers(page, reconciliation.rows, context.options, context.catalog.accounts)
        : new Map<string, never>(),
      editRow: editRow
        ? { ...editRow, selected: false, selectable: { explicit: false, allFiltered: false } }
        : undefined,
      refundDetails,
      receipts,
      statusCounts: reconciliation.statusCounts,
      filterCounts,
      batch: { sourceRows: reconciliation.counts.sourceRows, drafts: reconciliation.counts.drafts },
      documents: reconciliation.documents.map((doc) => ({
        ...doc,
        controls: context.controls.filter(({ documentId }) => documentId === doc.documentId),
      })),
      decisionConflicts: context.conflicts.map(({ decision }) => decision),
      matchingConflicts: context.matchingConflicts,
      selection: selection.summarize(restored),
    };
  }

  async summary(scope: BatchScope, request: ReviewVersion) {
    const context = await this.fresh(scope, { ...request });
    return context.selection.summarize(context.restored);
  }

  /** 重算明選的完整組，並帶上來源版本供 SQLite 鎖定。 */
  async postingSelection(scope: BatchScope, request: ReviewVersion) {
    const context = await this.fresh(scope, { ...request });
    const { state, validUntil, restored, selection, ledgerCurrency, documents } = context;
    if (
      !restored.length ||
      state.selections.length !== restored.flatMap(({ draftIds }) => draftIds).length
    )
      throw reviewSnapshotConflict();
    return {
      basis: { ...versions(state), generation: state.generation, validUntil },
      ledgerCurrency,
      documents,
      rows: context.reconciliation.rows,
      pairedTransferIds: new Set(
        context.options.transfers?.flatMap(({ fromDraftId, toDraftId }) => [
          fromDraftId,
          toDraftId,
        ]),
      ),
      summary: selection.summarize(restored),
      groups: restored.map((group) => ({ ...group, summary: selection.summarize([group]) })),
    };
  }

  async applyMatching(scope: BatchScope, request: MatchingUpdate): Promise<void> {
    const target = { ...scope };
    const command = structuredClone(request);
    const save = () => this.saveMatching(target, command);
    // 確認入帳完成後才重讀版本，避免讀完草稿後才正式入帳。
    if (this.inputs.serializeWithPosting) await this.inputs.serializeWithPosting(target, save);
    else await save();
  }

  private async saveMatching(scope: BatchScope, command: MatchingUpdate): Promise<void> {
    const context = await this.fresh(scope, command);
    const { postedDraftIds } = context.selection;
    if (
      command.selections.some(({ draftIds }) => draftIds.some((id) => postedDraftIds.has(id))) ||
      command.discard?.some(({ draftId }) => postedDraftIds.has(draftId))
    )
      throw invalidReviewDecision();
    const discard = new Set(command.discard?.map(matchingKey));
    const orphans = new Set(context.matchingConflicts.map(matchingKey));
    if ([...discard].some((key) => !orphans.has(key))) throw invalidReviewDecision();
    if (!command.selections.length && discard.size) {
      await this.save(context, {
        matching: context.matchingRecords.filter((item) => !discard.has(matchingKey(item))),
        selections: [],
      });
      return;
    }
    const { result, matching } = context.matching.apply(command.selections);
    if (result.status !== 'APPLIED' || !matching) {
      if (result.status === 'NEEDS_MATCHING' && result.reason === 'CONFLICT')
        throw new AppException(409, 'IMPORT_MATCH_CONFLICT', '配對衝突，請重新核對');
      throw invalidReviewDecision();
    }
    await this.save(context, {
      matching: matching.filter((item) => !discard.has(matchingKey(item))),
      selections: [],
    });
  }

  async setDecision(
    scope: BatchScope,
    request: ReviewVersion & { decision: ReviewDecision; remove?: boolean },
  ): Promise<void> {
    await this.setDecisions(scope, request, [request]);
  }

  /** 同一次人工修正的結算額及控制值一起保存，避免留下半套決定。 */
  async setDecisions(
    scope: BatchScope,
    command: ReviewVersion,
    updates: readonly DecisionUpdate[],
    selections?: ApplyMatching['selections'],
  ): Promise<void> {
    const request = { ...command };
    const target = { ...scope };
    const entries = structuredClone(updates);
    const matches = structuredClone(selections);
    const changesReceipt = entries.some(
      ({ decision }) => decision?.kind === 'RECEIPT' || decision?.kind === 'ROW_CORRECTION',
    );
    const save = async () =>
      this.saveDecisions(target, await this.fresh(target, request), entries, matches);
    const changesTransfer = entries.some(({ decision }) =>
      ['TRANSFER', 'SINGLE_TRANSFER', 'CORRECTION', 'DETAIL'].includes(decision.kind),
    );
    const changesReview = entries.some(({ decision }) =>
      ['SKIP', 'DUPLICATE', 'REVIEWED'].includes(decision.kind),
    );
    if ((changesReceipt || changesTransfer || changesReview) && this.inputs.serializeWithPosting)
      await this.inputs.serializeWithPosting(target, save);
    else await save();
  }

  /** 種類、明確指定的流向及舊決定的清理由同一次暫存寫入完成。 */
  async setType(scope: BatchScope, request: ReviewVersion, change: TypeChange): Promise<void> {
    const save = async () => {
      const context = await this.fresh(scope, request);
      const { documentId, draftId, type, flow, transferAccountId, categoryId } = change;
      const row = context.reconciliation.rows.find(
        (row) => row.documentId === documentId && row.draftIds.includes(draftId),
      );
      const draft = row?.drafts.find(({ id }) => id === draftId);
      const document = context.documents.find((doc) => doc.documentId === documentId);
      const sourceDraft = document?.drafts.find(({ id }) => id === draftId);
      const base = { documentId, draftId };
      let accountId = draft?.accountId;
      if (draft && type === 'TRANSFER' && transferAccountId !== undefined && !accountId) {
        // 原有的兩端相同時，配對會同時隱藏兩端。以選了另一個帳戶的情境重取本端。
        const categoryTypes = new Map(context.categoryTypes);
        categoryTypes.set(draftId, null);
        const current = restoreMatching(
          context.snapshot,
          context.catalog,
          context.matchingRecords,
          context.now,
          context.sources,
          categoryTypes,
        );
        const main = current.review.drafts
          .find((item) => item.draftId === draftId)
          ?.matches.find(({ role }) => role === 'ACCOUNT')?.selection;
        if (main && 'kind' in main && main.kind === 'ACCOUNT') accountId = main.id;
      }
      if (
        !draft ||
        !document ||
        !sourceDraft ||
        hasReceiptComponents(document) ||
        context.options.receipts?.[documentId] ||
        row?.exclusion ||
        context.selection.postedDraftIds.has(draftId) ||
        row?.status === 'SKIPPED' ||
        (type === 'TRANSFER' && reviewFeeDraftIds(context).has(draftId)) ||
        (flow !== 'IN' && flow !== 'OUT') ||
        (type === 'TRANSFER'
          ? categoryId !== undefined ||
            (transferAccountId !== undefined &&
              (!accountId ||
                accountId === transferAccountId ||
                !context.catalog.accounts.some(({ id }) => id === transferAccountId)))
          : transferAccountId !== undefined ||
            !Object.hasOwn(categoryTypeByKind, type) ||
            (categoryTypeByKind[type] === 'EXPENSE' ? 'OUT' : 'IN') !== flow) ||
        (flow === 'IN' && hasNegativeRecognizedRefund(sourceDraft, document.rows))
      )
        throw invalidReviewDecision();
      const prior = context.options.details?.[draftId];
      const settlement = prior?.settlement;
      const settlementCorrection = flowCorrection(settlement?.amountMinor, flow);
      const updates: DecisionUpdate[] = [
        {
          decision: {
            ...base,
            kind: 'DETAIL',
            detail: {
              ...prior,
              kind: type,
              linkedTransferId: undefined,
              ...(type === 'TRANSFER' && transferAccountId !== undefined
                ? { transferAccountId }
                : { transferAccountId: undefined }),
              ...(settlement &&
                settlementCorrection !== undefined && {
                  settlement: { ...settlement, amountMinor: settlementCorrection },
                }),
            },
          },
        },
      ];
      // 兩個幣別各依指定流向調整，同一次保存。空白金額留待補填。
      const amountCorrection = flowCorrection(draft.amountMinor, flow);
      if (amountCorrection !== undefined)
        updates.push({
          decision: {
            ...base,
            kind: 'CORRECTION',
            values: { ...draft.correction, amountMinor: amountCorrection },
          },
        });
      await this.saveDecisions(scope, context, updates, undefined, change);
    };
    if (this.inputs.serializeWithPosting) await this.inputs.serializeWithPosting(scope, save);
    else await save();
  }

  /** 使用者可從任一端發起，保存時一律以轉出列為主。 */
  async pairTransfer(
    scope: BatchScope,
    request: ReviewVersion,
    target: { documentId: string; draftId: string; otherDraftId: string; existingId?: string },
  ): Promise<void> {
    const save = async () => {
      const context = await this.fresh(scope, request);
      const { documentId, draftId, otherDraftId, existingId } = target;
      const source = context.reconciliation.rows.find(
        (row) => row.documentId === documentId && row.draftIds.includes(draftId),
      );
      const other = context.reconciliation.rows.find((row) => row.draftIds.includes(otherDraftId));
      const amount = integer(source?.drafts.find(({ id }) => id === draftId)?.amountMinor);
      if (!source || !other || !amount) throw invalidReviewDecision();
      const from = amount < 0n ? source : other;
      const [fromId, toId] = amount < 0n ? [draftId, otherDraftId] : [otherDraftId, draftId];
      await this.saveDecisions(scope, context, [
        {
          decision: {
            kind: 'TRANSFER',
            documentId: from.documentId,
            draftId: fromId,
            toDraftId: toId,
            existingId,
          },
        },
      ]);
    };
    if (this.inputs.serializeWithPosting) await this.inputs.serializeWithPosting(scope, save);
    else await save();
  }

  /** 已有轉帳只保存來源關聯。確認入帳時會在正式庫重驗。 */
  async linkTransfer(
    scope: BatchScope,
    request: ReviewVersion,
    target: { documentId: string; draftId: string; existingId: string },
  ): Promise<void> {
    const save = async () => {
      const context = await this.fresh(scope, request);
      const { documentId, draftId, existingId } = target;
      await this.saveDecisions(scope, context, [
        {
          decision: {
            documentId,
            draftId,
            kind: 'DETAIL',
            detail: { ...context.options.details?.[draftId], linkedTransferId: existingId },
          },
        },
      ]);
    };
    if (this.inputs.serializeWithPosting) await this.inputs.serializeWithPosting(scope, save);
    else await save();
  }

  /** 從任一端撤回轉帳決定，連帶撤回整組的核對及選取。 */
  async unlinkTransfer(
    scope: BatchScope,
    request: ReviewVersion,
    target: { documentId: string; draftId: string },
  ): Promise<void> {
    const save = async () => {
      const context = await this.fresh(scope, request);
      const row = context.reconciliation.rows.find(
        ({ documentId, draftIds }) =>
          documentId === target.documentId && draftIds.includes(target.draftId),
      );
      const draft = row?.drafts.find(({ id }) => id === target.draftId);
      if (!row || !draft || context.selection.postedDraftIds.has(target.draftId))
        throw invalidReviewDecision();
      const transfers = context.decisions.filter(({ decision }) =>
        decision.kind === 'TRANSFER'
          ? decision.draftId === target.draftId || decision.toDraftId === target.draftId
          : decision.kind === 'SINGLE_TRANSFER' && decision.draftId === target.draftId,
      );
      const amount = integer(draft.amountMinor);
      const opposite = row.duplicates.filter(
        ({ details }) =>
          amount !== undefined &&
          details.transferMatch?.accountId !== undefined &&
          details.transferMatch.accountId !== draft.accountId &&
          integer(details.amountMinor) === -amount,
      );
      const incoming = opposite.filter(
        ({ id }) =>
          draft.accountId !== undefined &&
          context.options.details?.[id]?.transferAccountId === draft.accountId,
      );
      const linked = context.options.transferLinks?.[target.draftId];
      const direct =
        !!linked || context.options.details?.[target.draftId]?.transferAccountId !== undefined;
      // 已保存的決定優先。只有本列沒有決定時，才從重複提示找對端。
      const reverse =
        !direct && !transfers.length && incoming.length === 1 && incoming[0]?.documentId
          ? { documentId: incoming[0].documentId, draftId: incoming[0].id }
          : undefined;
      const single = direct ? target : reverse;
      const detail = single && context.options.details?.[single.draftId];
      if (
        (!transfers.length && !single) ||
        (single && context.selection.postedDraftIds.has(single.draftId))
      )
        throw invalidReviewDecision();
      await this.saveDecisions(scope, context, [
        ...transfers.map(({ decision }) => ({ decision, remove: true })),
        ...(single && (linked || detail?.transferAccountId)
          ? [
              {
                decision: {
                  kind: 'DETAIL' as const,
                  ...single,
                  detail: { ...detail, transferAccountId: undefined, linkedTransferId: undefined },
                },
                clearTransferAccount: true as const,
              },
            ]
          : []),
      ]);
    };
    if (this.inputs.serializeWithPosting) await this.inputs.serializeWithPosting(scope, save);
    else await save();
  }

  /** 補填與入帳使用同一批鎖。鎖內讀出最新決定，再各自合併日期與店名。 */
  async setReceiptDetails(
    scope: BatchScope,
    request: ReviewVersion,
    change: ReceiptDetailsChange,
  ): Promise<void> {
    const { documentId, draftId, date, merchant } = change;
    if (date === undefined && merchant === undefined) throw invalidReviewDecision();
    const save = async () => {
      const context = await this.fresh(scope, request);
      const document = context.documents.find((doc) => doc.documentId === documentId);
      const draft = document?.drafts.find(({ id }) => id === draftId);
      if (!draft || !document || !hasReceiptComponents(document)) throw invalidReviewDecision();
      await this.assertReceiptMutable(scope, context, [documentId]);

      const base = { documentId, draftId };
      const updates: DecisionUpdate[] = [];
      if (date !== undefined)
        updates.push({
          decision: {
            ...base,
            kind: 'CORRECTION',
            values: { ...context.options.corrections?.[draftId], date, dateBasis: undefined },
          },
        });
      if (merchant !== undefined)
        updates.push({
          decision: {
            ...base,
            kind: 'DETAIL',
            detail: {
              ...context.options.details?.[draftId],
              merchant: trimImportDescription(merchant, 100),
            },
          },
        });
      await this.saveDecisions(scope, context, updates);
    };
    if (this.inputs.serializeWithPosting) await this.inputs.serializeWithPosting(scope, save);
    else await save();
  }

  private async assertReceiptMutable(
    scope: BatchScope,
    context: Awaited<ReturnType<ImportReviewSession['read']>>,
    documentIds: Iterable<string>,
  ): Promise<void> {
    const posted = new Set(
      context.reconciliation.rows.flatMap(({ documentId, status }) =>
        status === 'POSTED' || status === 'UNDONE' ? [documentId] : [],
      ),
    );
    for (const documentId of documentIds) {
      if (posted.has(documentId) || (await this.inputs.hasPostedReceiptSource?.(scope, documentId)))
        throw postedSourceConflict();
      const doc = context.documents.find((document) => document.documentId === documentId);
      if (doc && isReceiptSkipped(doc, context.options)) throw invalidReviewDecision();
    }
  }

  private async saveDecisions(
    scope: BatchScope,
    context: Awaited<ReturnType<ImportReviewSession['read']>>,
    entries: readonly DecisionUpdate[],
    selections?: ApplyMatching['selections'],
    typeChange?: TypeChange,
  ): Promise<void> {
    const receiptDocs = new Set<string>();
    for (const { decision } of entries) {
      if (decision?.kind === 'RECEIPT') receiptDocs.add(decision.documentId);
      if (
        decision?.kind === 'ROW_CORRECTION' &&
        context.documents.some(
          (doc) =>
            doc.documentId === decision.documentId &&
            (hasReceiptComponents(doc) || context.options.receipts?.[doc.documentId]),
        )
      )
        receiptDocs.add(decision.documentId);
    }
    if (receiptDocs.size) await this.assertReceiptMutable(scope, context, receiptDocs);
    const records = new Map(
      context.decisions.map((record) => [decisionKey(record.decision), record]),
    );
    const clearAttestations = new Set<string>();
    const skipped = new Set<string>();
    for (const { decision: input, remove, clearTransferAccount } of entries) {
      const decision = parseReviewDecision(input);
      const key = decisionKey(decision);
      if (
        (decision.kind === 'SKIP' ||
          decision.kind === 'DUPLICATE' ||
          decision.kind === 'REVIEWED') &&
        context.basis.affected(decision).some((id) => context.selection.postedDraftIds.has(id))
      )
        throw postedSourceConflict();
      if (decision.kind === 'DETAIL') {
        const fee = decision.detail.fee;
        if (
          !remove &&
          !fee?.included &&
          fee?.draftId &&
          (context.options.details?.[fee.draftId]?.kind === 'TRANSFER' ||
            context.options.singleTransferDraftIds?.includes(fee.draftId) ||
            context.options.transferLinks?.[fee.draftId] ||
            context.options.transfers?.some(
              ({ fromDraftId, toDraftId }) =>
                fee.draftId === fromDraftId || fee.draftId === toDraftId,
            ))
        )
          throw invalidReviewDecision();
        const previous = records.get(key)?.decision;
        const previousAccount =
          previous?.kind === 'DETAIL' ? previous.detail.transferAccountId : undefined;
        const previousLink =
          previous?.kind === 'DETAIL' ? previous.detail.linkedTransferId : undefined;
        if (
          !remove &&
          decision.detail.linkedTransferId &&
          previousLink !== decision.detail.linkedTransferId
        )
          assertLinkTarget(
            context,
            decision.documentId,
            decision.draftId,
            decision.detail.linkedTransferId,
          );
        if (
          decision.detail.transferAccountId !== undefined &&
          decision.detail.transferAccountId !== previousAccount &&
          !typeChange
        )
          throw invalidReviewDecision();
        if (
          previousAccount &&
          decision.detail.kind === 'TRANSFER' &&
          !typeChange &&
          !clearTransferAccount &&
          !remove
        )
          decision.detail.transferAccountId = previousAccount;
        if (
          previousAccount &&
          (remove || previousAccount !== decision.detail.transferAccountId || typeChange)
        )
          clearSingleTransferAttestations(context, decision.draftId, clearAttestations);
        if (previousLink && !typeChange && !clearTransferAccount && !remove)
          decision.detail.linkedTransferId ??= previousLink;
        if (previousLink !== decision.detail.linkedTransferId || (previousLink && remove))
          clearAttestations.add(decision.draftId);
      }
      if (decision.kind === 'SKIP' && decision.existingId && !remove) {
        const row = context.reconciliation.rows.find(
          (item) =>
            item.documentId === decision.documentId && item.draftIds.includes(decision.draftId),
        );
        if (
          context.selection.postedDraftIds.has(decision.draftId) ||
          !row?.existingTransferCandidates.includes(decision.existingId) ||
          !row.duplicates.some(
            ({ id, details }) =>
              id === decision.existingId && details.transferMatch?.batchDisposition === 'CREATED',
          )
        )
          throw invalidReviewDecision();
        clearAttestations.add(decision.draftId);
      }
      if (
        !remove &&
        (((decision.kind === 'SKIP' || decision.kind === 'ROW_SKIP') && decision.skipped) ||
          (decision.kind === 'DUPLICATE' && !decision.keep))
      )
        for (const id of context.basis.affected(decision)) skipped.add(id);
      if (decision.kind === 'TRANSFER' || decision.kind === 'SINGLE_TRANSFER') {
        for (const id of context.basis.affected(decision)) {
          if (context.selection.postedDraftIds.has(id)) throw invalidReviewDecision();
          clearAttestations.add(id);
        }
        const previous = records.get(key)?.decision;
        if (
          !remove &&
          decision.kind === 'TRANSFER' &&
          previous?.kind === 'TRANSFER' &&
          previous.toDraftId !== decision.toDraftId
        )
          throw invalidReviewDecision();
      }
      if (remove) {
        if (!records.delete(key)) throw invalidReviewDecision();
        continue;
      }
      const basis = context.basis.get(decision);
      if (!basis || !Number.isFinite(basis.expiresAt)) throw invalidReviewDecision();
      let digest = basis.digest;
      if (decision.kind === 'REVIEWED' || decision.kind === 'DUPLICATE') {
        const attestation = context.basis.attestation(
          decision,
          context.related.get(decision.draftId) ?? [],
          context.matchedDrafts.get(decision.draftId),
        );
        if (attestation === undefined) throw invalidReviewDecision();
        digest =
          decision.kind === 'DUPLICATE' && decision.keep
            ? duplicateBasis(attestation, decision.draftId, context.reconciliation)
            : attestation;
      }
      const previous = records.get(key);
      records.set(key, {
        decision,
        basisDigest: digest,
        expiresAt: Math.min(basis.expiresAt, previous?.expiresAt ?? Infinity),
      });
    }
    if (!typeChange) {
      clearChangedSingleTransfers(context, records, entries, clearAttestations);
    }
    if (typeChange) {
      clearAttestations.add(typeChange.draftId);
      skipped.add(typeChange.draftId);
    }
    for (const [key, { decision }] of records) {
      if (
        decision.kind === 'DETAIL' &&
        skipped.has(decision.draftId) &&
        decision.detail.linkedTransferId &&
        decision.draftId !== typeChange?.draftId
      ) {
        clearAttestations.add(decision.draftId);
        const detail = { ...decision.detail, linkedTransferId: undefined };
        if (Object.values(detail).some((value) => value !== undefined))
          records.set(key, { ...records.get(key)!, decision: { ...decision, detail } });
        else records.delete(key);
      }
      if (
        decision.kind === 'TRANSFER' &&
        (skipped.has(decision.draftId) || skipped.has(decision.toDraftId))
      ) {
        for (const id of [decision.draftId, decision.toDraftId]) {
          if (context.selection.postedDraftIds.has(id)) throw invalidReviewDecision();
          clearAttestations.add(id);
        }
        records.delete(key);
      }
      if (decision.kind === 'SINGLE_TRANSFER' && decision.draftId === typeChange?.draftId)
        records.delete(key);
    }
    const matching = selections?.length ? context.matching.apply(selections) : undefined;
    if (matching && (!matching.matching || matching.result.status !== 'APPLIED'))
      throw invalidReviewDecision();
    let nextMatching = typeChange ? this.matchTypeChange(context, typeChange) : matching?.matching;
    await this.validateTransferChanges(
      scope,
      context,
      records,
      entries,
      nextMatching,
      clearAttestations,
    );
    const newPairMembers = new Set(
      entries.flatMap(({ decision, remove }) =>
        decision.kind === 'TRANSFER' && !remove ? [decision.draftId, decision.toDraftId] : [],
      ),
    );
    if (newPairMembers.size) {
      const updated = nextMatching
        ? restoreMatching(
            context.snapshot,
            context.catalog,
            nextMatching,
            context.now,
            context.sources,
            context.categoryTypes,
          )
        : context.matching;
      const discardCategories = updated.preview.groups.flatMap(({ id, role, drafts }) => {
        if (role !== 'CATEGORY') return [];
        const draftIds = drafts
          .filter((draft) => newPairMembers.has(draft.draftId))
          .map(({ draftId }) => draftId);
        return draftIds.length
          ? [{ groupId: id, draftIds, choice: { kind: 'DEFER' as const } }]
          : [];
      });
      if (discardCategories.length) {
        nextMatching = updated.apply(discardCategories).matching;
        if (!nextMatching) throw invalidReviewDecision();
      }
    }
    for (const [key, { decision }] of records)
      if (
        (decision.kind === 'REVIEWED' || (decision.kind === 'DUPLICATE' && decision.keep)) &&
        clearAttestations.has(decision.draftId)
      )
        records.delete(key);
    const newSkips = entries.flatMap(({ decision, remove }) =>
      !remove && decision.kind === 'DUPLICATE' && !decision.keep ? [decision] : [],
    );
    if (newSkips.length) {
      const ordinary = ordinaryDecisions(context.basis, records.values());
      const related = relatedDecisions(context.basis, ordinary);
      const { snapshot, catalog, now, sources, matchingRecords } = context;
      const matching = restoreMatching(
        snapshot,
        catalog,
        nextMatching ?? matchingRecords,
        now,
        sources,
        categoryTypesFor(ordinary),
      );
      const matched = new Map(matching.review.drafts.map((draft) => [draft.draftId, draft]));
      for (const decision of newSkips) {
        const key = decisionKey(decision);
        const record = records.get(key);
        const digest = context.basis.attestation(
          decision,
          related.get(decision.draftId) ?? [],
          matched.get(decision.draftId),
        );
        if (!record || !digest) throw invalidReviewDecision();
        records.set(key, { ...record, basisDigest: digest });
      }
    }
    await this.save(context, {
      decisions: [...records.values()],
      selections: [],
      ...(nextMatching ? { matching: nextMatching } : {}),
    });
  }

  /** 以這次保存後的草稿驗證配對；更正與無效配對的清理同時寫入。 */
  private async validateTransferChanges(
    scope: BatchScope,
    context: Awaited<ReturnType<ImportReviewSession['read']>>,
    records: Map<string, SavedReviewDecision>,
    entries: readonly DecisionUpdate[],
    nextMatching: readonly SavedMatchingDecision[] | undefined,
    clearAttestations: Set<string>,
  ): Promise<void> {
    const submitted = new Set(
      entries.flatMap(({ decision, remove }) =>
        decision.kind === 'TRANSFER' && !remove ? [decisionKey(decision)] : [],
      ),
    );
    const changedDrafts = new Set(
      entries.flatMap(({ decision }) =>
        decision.kind === 'CORRECTION' ||
        decision.kind === 'DETAIL' ||
        decision.kind === 'ROW_CORRECTION'
          ? context.basis.affected(decision)
          : [],
      ),
    );
    if (
      !submitted.size &&
      (!changedDrafts.size ||
        !context.decisions.some(({ decision }) => decision.kind === 'TRANSFER'))
    )
      return;
    const active = ordinaryDecisions(context.basis, records.values());
    const pairs = active.filter(({ decision }) => decision.kind === 'TRANSFER');
    const affected = pairs.filter(
      ({ decision }) =>
        decision.kind === 'TRANSFER' &&
        (submitted.has(decisionKey(decision)) ||
          changedDrafts.has(decision.draftId) ||
          changedDrafts.has(decision.toDraftId)),
    );
    if (!affected.length) return;
    if (
      affected.some(({ decision }) =>
        context.basis.affected(decision).some((id) => context.selection.postedDraftIds.has(id)),
      )
    )
      throw invalidReviewDecision();
    const { snapshot, catalog, now, sources, ledgerCurrency } = context;
    const matching = restoreMatching(
      snapshot,
      catalog,
      nextMatching ?? context.matchingRecords,
      now,
      sources,
      categoryTypesFor(active),
    );
    const next = await reconcileImportReview(
      {
        canEdit: this.inputs.canEdit.bind(this.inputs),
        references: async () => (await context.references) ?? [],
      },
      snapshot,
      matching.review,
      catalog,
      now,
      {
        ...applyReviewDecisions(active.map(({ decision }) => decision)),
        postedSourceUnits: context.options.postedSourceUnits,
        undoneSourceUnits: context.options.undoneSourceUnits,
        formalTransferCandidates: this.inputs.formalTransferCandidates,
      },
      ledgerCurrency,
    );
    const invalid = new Set(next.invalidTransfers?.map(({ fromDraftId }) => fromDraftId));
    const skippedDrafts = new Set(
      context.reconciliation.rows
        .filter(({ status }) => status === 'SKIPPED')
        .flatMap(({ draftIds }) => draftIds),
    );
    for (const { decision } of affected) {
      if (decision.kind !== 'TRANSFER') continue;
      const { draftId, toDraftId } = decision;
      const key = decisionKey(decision);
      if (
        submitted.has(key) &&
        (invalid.has(draftId) ||
          skippedDrafts.has(draftId) ||
          skippedDrafts.has(toDraftId) ||
          context.options.transferLinks?.[draftId] ||
          context.options.transferLinks?.[toDraftId] ||
          (decision.existingId !== undefined &&
            next.rows.some(
              (row) =>
                row.draftIds.some((id) => id === draftId || id === toDraftId) &&
                row.issues.includes('TRANSFER_MATCH_REQUIRED'),
            )))
      )
        throw invalidReviewDecision();
      if (!invalid.has(draftId)) continue;
      records.delete(key);
      clearAttestations.add(draftId);
      clearAttestations.add(toDraftId);
    }
  }

  private matchTypeChange(
    context: Awaited<ReturnType<ImportReviewSession['read']>>,
    change: TypeChange,
  ) {
    const { draftId, type, categoryId } = change;
    const { catalog, snapshot, sources, matchingRecords, now } = context;
    if (type === 'TRANSFER')
      return matchingRecords.filter(
        ({ draftId: id, role }) => id !== draftId || role === 'ACCOUNT',
      );
    const categoryType = categoryTypeByKind[type];
    const previous = context.matching.review.drafts.find((draft) => draft.draftId === draftId);
    const selected = previous?.matches.find(({ role }) => role === 'CATEGORY')?.selection;
    if (
      categoryId !== undefined &&
      !catalog.categories.some(({ id, type }) => id === categoryId && type === categoryType)
    )
      throw invalidReviewDecision();
    const previousGroup = context.matching.preview.groups.find(
      ({ role, drafts }) =>
        role === 'CATEGORY' && drafts.some((draft) => draft.draftId === draftId),
    );
    const retained = matchingRecords.filter(
      (record) => record.draftId !== draftId || record.role !== 'TRANSFER_ACCOUNT',
    );
    if (categoryId === undefined && previousGroup?.evidence.type === categoryType && selected)
      return retained;
    const categoryTypes = new Map(context.categoryTypes);
    categoryTypes.set(draftId, categoryType);
    const updated = restoreMatching(snapshot, catalog, retained, now, sources, categoryTypes);
    const group = updated.preview.groups.find(
      ({ role, drafts }) =>
        role === 'CATEGORY' && drafts.some((draft) => draft.draftId === draftId),
    );
    if (!group) throw invalidReviewDecision();
    const { matching } = updated.apply([
      {
        groupId: group.id,
        draftIds: [draftId],
        // 明確清空舊分類，避免再套用暫存中的來源分類。
        choice: categoryId === undefined ? { kind: 'DEFER' } : { kind: 'EXISTING', id: categoryId },
      },
    ]);
    if (!matching) throw invalidReviewDecision();
    return matching;
  }

  async select(scope: BatchScope, request: ReviewSelection): Promise<void> {
    const command = structuredClone(request);
    const context = await this.fresh(scope, command);
    const selected = context.selection.choose(command);
    const selections = selected.flatMap(({ draftIds, id, expiresAt }) =>
      draftIds.map((draftId) => ({
        draftId,
        groupId: id,
        mode: command.mode,
        filter: command.filter,
        decisionVersion: context.state.decisionVersion + 1,
        basisDigest: context.basisDigest,
        expiresAt,
      })),
    );
    await this.save(context, { selections });
  }

  private async fresh(scope: BatchScope, command: ReviewVersion) {
    validPage(command);
    const context = await this.read({ ...scope }, command.filter, command.documentId);
    if (context.version !== command.version) throw reviewSnapshotConflict();
    return context;
  }

  private now(): number {
    return this.inputs.clock?.() ?? Date.now();
  }

  private async assertAccess(scope: BatchScope): Promise<void> {
    if (!(await this.inputs.canEdit(scope)))
      throw new AppException(403, 'FORBIDDEN', '目前沒有帳本編輯權限');
  }

  private async save(
    context: { state: ReviewSessionState; validUntil: number },
    changes: ReviewSessionChanges,
  ): Promise<void> {
    const { state, validUntil } = context;
    await this.assertAccess(state.scope);
    if (this.now() >= validUntil) throw reviewSnapshotConflict();
    const expected = {
      ...versions(state),
      generation: state.generation,
      validUntil: Number.isFinite(validUntil) ? validUntil : undefined,
    };
    if (!(await this.inputs.store.compareAndSwap(state.scope, expected, changes)))
      throw reviewSnapshotConflict();
  }

  private async read(scope: BatchScope, filter: ReviewFilter, documentId?: string) {
    await this.assertAccess(scope);
    const [stored, source] = await Promise.all([
      this.inputs.store.read(scope),
      this.inputs.readSnapshot(scope),
    ]);
    if (!stored || !source || !sameScope(scope, stored.scope) || !sameScope(scope, source.scope))
      throw new AppException(404, 'NOT_FOUND', '找不到匯入批次');
    if (source.version !== stored.sourceVersion) throw reviewSnapshotConflict();
    const state = structuredClone(stored);
    const snapshot = structuredClone(source);
    if (documentId && !snapshot.documents.some((doc) => doc.documentId === documentId))
      throw new AppException(404, 'NOT_FOUND', '找不到匯入文件');
    const now = this.now();
    const [rawCatalog, ledgerCurrency, sourceClaims] = await Promise.all([
      this.inputs.readCatalog(scope),
      this.inputs.readLedgerCurrency(scope),
      this.inputs.readSourceClaims?.(scope) ?? [],
    ]);
    if (currencyDigits(ledgerCurrency) === undefined) throw reviewSnapshotConflict();
    const catalog = scopedCatalog(scope, rawCatalog);
    const matchingRecords = state.matching.filter(({ expiresAt }) => expiresAt > now);
    const decisions = state.decisions
      .filter(({ expiresAt }) => expiresAt > now)
      .sort((a, b) => decisionKey(a.decision).localeCompare(decisionKey(b.decision)));
    const sources = matchingSources(snapshot, now);
    const expiries = new Map(sources.map(({ draft, expiresAt }) => [draft.id, expiresAt]));
    const basis = new ReviewDecisionBasis(snapshot, expiries, now);
    const conflicts: SavedReviewDecision[] = [];
    const conflictingDraftIds = new Set<string>();
    const activeDocuments = new Map(
      snapshot.documents
        .filter(({ sourceExpiresAt }) => sourceExpiresAt === undefined || sourceExpiresAt > now)
        .map((doc) => [doc.documentId, doc]),
    );
    const ordinary: SavedReviewDecision[] = [];
    const attestations: SavedReviewDecision[] = [];
    function conflict(record: SavedReviewDecision): void {
      conflicts.push(record);
      for (const id of basis.affected(record.decision)) conflictingDraftIds.add(id);
    }
    for (const record of decisions) {
      const { decision, basisDigest } = record;
      if (record.requiresReview) conflict(record);
      else if (decision.kind === 'REVIEWED' || decision.kind === 'DUPLICATE')
        attestations.push(record);
      else if (basis.get(decision)?.digest === basisDigest) ordinary.push(record);
      else conflict(record);
    }

    const categoryTypes = categoryTypesFor(ordinary);
    const matching = restoreMatching(
      snapshot,
      catalog,
      matchingRecords,
      now,
      sources,
      categoryTypes,
    );
    const matchedDrafts = new Map(matching.review.drafts.map((draft) => [draft.draftId, draft]));
    const activeMatches = new Set(
      matching.preview.groups.flatMap(({ role, drafts }) =>
        drafts.map(({ documentId, draftId }) => matchingKey({ documentId, draftId, role })),
      ),
    );
    const matchingConflicts = matchingRecords.filter(
      (record) =>
        activeDocuments.has(record.documentId) &&
        !activeMatches.has(matchingKey(record)) &&
        !(record.role === 'TRANSFER_ACCOUNT' && categoryTypes.has(record.draftId)),
    );
    for (const { documentId } of matchingConflicts) {
      for (const { id } of activeDocuments.get(documentId)!.drafts) conflictingDraftIds.add(id);
    }

    const related = relatedDecisions(basis, ordinary);
    const claimedUnits = (wasUndone: boolean) =>
      new Set(
        sourceClaims
          .filter(({ undone }) => undone === wasUndone)
          .map(({ sourceUnitId }) => sourceUnitId),
      );
    const postedSourceUnits = claimedUnits(false);
    const undoneSourceUnits = claimedUnits(true);
    const optionsFor = (records: readonly SavedReviewDecision[]) => ({
      ...applyReviewDecisions(records.map(({ decision }) => decision)),
      selectedDraftIds: [...expiries.keys()],
      postedSourceUnits,
      undoneSourceUnits,
      formalTransferCandidates: this.inputs.formalTransferCandidates,
    });
    // 待重核的決定只影響保留、略過及複核，兩次核對共用相同的既有交易。
    let references: Promise<readonly ReconciliationReference[]> | undefined;
    const reconcile = (options: ReturnType<typeof optionsFor>) =>
      reconcileImportReview(
        {
          canEdit: this.inputs.canEdit.bind(this.inputs),
          references: (requested, drafts) =>
            (references ??= Promise.resolve(
              this.inputs.references?.(requested, drafts, ledgerCurrency) ?? [],
            ).then((rows) => structuredClone(rows))),
        },
        snapshot,
        matching.review,
        catalog,
        now,
        options,
        ledgerCurrency,
        conflictingDraftIds,
      );

    const accepted = [...ordinary];
    // 略過的摘要不含候選。先套用仍有效的略過，再驗證同樣依據上的「不同筆」。
    for (const record of attestations) {
      const { decision } = record;
      if (decision.kind !== 'DUPLICATE' || decision.keep) continue;
      const attestation = basis.attestation(
        decision,
        related.get(decision.draftId) ?? [],
        matchedDrafts.get(decision.draftId),
      );
      if (attestation === record.basisDigest) accepted.push(record);
      else conflict(record);
    }
    // 保留兩筆的決定須涵蓋目前的候選。先在整批找出重複候選。
    const duplicateCheck = attestations.some(
      ({ decision }) => decision.kind === 'DUPLICATE' && decision.keep,
    )
      ? await reconcile(optionsFor(accepted))
      : undefined;
    // 撤銷前存下的「保留兩筆」仍含已撤銷的對象。對象只因撤銷而減少時，舊決定照樣有效。
    const beforeUndo =
      duplicateCheck && undoneSourceUnits.size
        ? await reconcile({ ...optionsFor(accepted), undoneSourceUnits: new Set<string>() })
        : undefined;
    const duplicateDetailsByReview = new Map(
      [duplicateCheck, beforeUndo].flatMap((review) =>
        review ? [[review, transferCandidateDetails(review)] as const] : [],
      ),
    );
    for (const record of attestations) {
      const { decision } = record;
      if (decision.kind !== 'REVIEWED' && (decision.kind !== 'DUPLICATE' || !decision.keep))
        continue;
      const attestation = basis.attestation(
        decision,
        related.get(decision.draftId) ?? [],
        matchedDrafts.get(decision.draftId),
      );
      const digests =
        attestation && duplicateCheck && decision.kind === 'DUPLICATE' && decision.keep
          ? [duplicateCheck, beforeUndo].flatMap((check) =>
              check
                ? [
                    duplicateBasis(
                      attestation,
                      decision.draftId,
                      check,
                      duplicateDetailsByReview.get(check),
                    ),
                  ]
                : [],
            )
          : [attestation];
      if (digests.includes(record.basisDigest)) accepted.push(record);
      else conflict(record);
    }
    const options = optionsFor(accepted);
    const reconciliation = await reconcile(options);
    // 摘要涵蓋完整批次及當下清單。分頁不改變選取範圍。
    const basisDigest = reviewDigest([
      snapshot,
      catalog,
      ledgerCurrency,
      matching.preview,
      [...matchingConflicts].sort((a, b) => matchingKey(a).localeCompare(matchingKey(b))),
      decisions,
      reconciliation,
      // 撤銷後保留占用歷史，版本不會回到入帳前。
      ...(sourceClaims.length ? [sourceClaims] : []),
      ...(documentId ? [documentId] : []),
    ]);
    const savedSelections = [...state.selections].sort((a, b) =>
      a.draftId.localeCompare(b.draftId),
    );
    const version = reviewDigest([
      basisDigest,
      state.generation,
      versions(state),
      filter,
      savedSelections,
    ]);
    const selection = prepareSelection(
      reconciliation,
      matching.review,
      options,
      expiries,
      filter,
      documentId,
    );
    const restored = selection.restore(state.selections, state.decisionVersion, basisDigest, now);
    const validUntil = Math.min(
      ...expiries.values(),
      ...decisions.map(({ expiresAt }) => expiresAt),
      ...matchingRecords.map(({ expiresAt }) => expiresAt),
      ...(snapshot.sourceExpiries ?? []).filter((expiry) => expiry > now),
      ...state.selections
        .filter(({ expiresAt }) => expiresAt > now)
        .map(({ expiresAt }) => expiresAt),
    );
    const latest = await this.inputs.store.read(scope);
    await this.assertAccess(scope);
    if (
      !latest ||
      !sameScope(scope, latest.scope) ||
      latest.generation !== state.generation ||
      latest.sourceVersion !== state.sourceVersion ||
      latest.decisionVersion !== state.decisionVersion ||
      this.now() >= validUntil
    )
      throw reviewSnapshotConflict();
    return {
      state,
      documents: snapshot.documents,
      ledgerCurrency,
      version,
      basis,
      basisDigest,
      matching,
      matchedDrafts,
      snapshot,
      sources,
      catalog,
      now,
      categoryTypes,
      matchingRecords,
      matchingConflicts,
      decisions,
      conflicts,
      controls: ordinary.flatMap(({ decision }) => (decision.kind === 'CONTROL' ? [decision] : [])),
      related,
      reconciliation,
      references,
      options,
      selection,
      restored,
      validUntil,
    };
  }
}

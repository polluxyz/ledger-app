/** T09 審核入口。每次從暫存還原決定，重算核對並核對預覽版本。 */
import { AppException } from '../common/exceptions/app.exception';
import { scopedCatalog } from './import-matching-candidates';
import {
  restoreMatching,
  type ApplyMatching,
  type MatchingPreview,
  type SavedMatchingDecision,
} from './import-matching.service';
import { currencyDigits } from './import-reconciliation-amounts';
import type { formalSourceClaims } from './import-posting-data';
import { postedSourceConflict, reviewSnapshotConflict } from './import-reconciliation.service';
import type {
  ReconciliationReference,
  ReviewedDraft,
  ReviewStatus,
} from './import-reconciliation.types';
import { reconcileImportReview, type ReviewInputs } from './import-review-integration';
import { hasReceiptComponents, reviewReceipts } from './import-review-receipt';
import {
  applyReviewDecisions,
  decisionKey,
  duplicateBasis,
  invalidReviewDecision,
  parseReviewDecision,
  ReviewDecisionBasis,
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
}

type MatchingDecisionKey = Pick<SavedMatchingDecision, 'documentId' | 'draftId' | 'role'>;
type MatchingUpdate = ReviewVersion &
  Pick<ApplyMatching, 'selections'> & { discard?: readonly MatchingDecisionKey[] };
type DecisionUpdate = { decision: ReviewDecision; remove?: boolean };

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

  async preview(scope: BatchScope, query: ReviewPage) {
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
    const receipts = reviewReceipts(context.documents, reconciliation, context.options, page);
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
    const visibleMatching: MatchingPreview = {
      ...matching.preview,
      groups: matching.preview.groups.flatMap((group) => {
        const drafts = group.drafts.filter(({ draftId }) => !selection.postedDraftIds.has(draftId));
        return drafts.length ? [{ ...group, drafts }] : [];
      }),
      pendingDraftIds: matching.preview.pendingDraftIds.filter(
        (draftId) => !selection.postedDraftIds.has(draftId),
      ),
    };
    return {
      version,
      ...versions(state),
      matching: visibleMatching,
      filter,
      total: rows.length,
      allCount: documentRows.length,
      bulkCount: rows.filter((row) => row.selectable.allFiltered).length,
      selectedRows: rows
        .filter((row) => row.selected)
        .map(({ documentId, ordinal }) => ({ documentId, ordinal })),
      ledgerCurrency: context.ledgerCurrency,
      rows: page,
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
    const save = () => this.saveDecisions(target, request, entries, matches);
    if (changesReceipt && this.inputs.serializeWithPosting)
      await this.inputs.serializeWithPosting(target, save);
    else await save();
  }

  private async saveDecisions(
    scope: BatchScope,
    command: ReviewVersion,
    entries: readonly DecisionUpdate[],
    selections?: ApplyMatching['selections'],
  ): Promise<void> {
    const context = await this.fresh(scope, command);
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
    if (receiptDocs.size) {
      const posted = new Set(
        context.reconciliation.rows.flatMap(({ documentId, status }) =>
          status === 'POSTED' || status === 'UNDONE' ? [documentId] : [],
        ),
      );
      for (const documentId of receiptDocs)
        if (
          posted.has(documentId) ||
          (await this.inputs.hasPostedReceiptSource?.(scope, documentId))
        )
          throw postedSourceConflict();
    }
    const records = new Map(
      context.decisions.map((record) => [decisionKey(record.decision), record]),
    );
    for (const { decision: input, remove } of entries) {
      const decision = parseReviewDecision(input);
      const key = decisionKey(decision);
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
    const matching = selections?.length ? context.matching.apply(selections) : undefined;
    if (matching && (!matching.matching || matching.result.status !== 'APPLIED'))
      throw invalidReviewDecision();
    await this.save(context, {
      decisions: [...records.values()],
      selections: [],
      ...(matching?.matching ? { matching: matching.matching } : {}),
    });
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
    const matching = restoreMatching(snapshot, catalog, matchingRecords, now);
    const decisions = state.decisions
      .filter(({ expiresAt }) => expiresAt > now)
      .sort((a, b) => decisionKey(a.decision).localeCompare(decisionKey(b.decision)));
    const basis = new ReviewDecisionBasis(snapshot, matching.review, matching.expiries, now);
    const conflicts: SavedReviewDecision[] = [];
    const conflictingDraftIds = new Set<string>();
    const activeDocuments = new Map(
      snapshot.documents
        .filter(({ sourceExpiresAt }) => sourceExpiresAt === undefined || sourceExpiresAt > now)
        .map((doc) => [doc.documentId, doc]),
    );
    const activeMatches = new Set(
      matching.preview.groups.flatMap(({ role, drafts }) =>
        drafts.map(({ documentId, draftId }) => matchingKey({ documentId, draftId, role })),
      ),
    );
    const matchingConflicts = matchingRecords.filter(
      (record) => activeDocuments.has(record.documentId) && !activeMatches.has(matchingKey(record)),
    );
    for (const { documentId } of matchingConflicts) {
      for (const { id } of activeDocuments.get(documentId)!.drafts) conflictingDraftIds.add(id);
    }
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
      selectedDraftIds: [...matching.expiries.keys()],
      postedSourceUnits,
      undoneSourceUnits,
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
    // 保留兩筆的決定須涵蓋目前的候選。先在整批找出重複候選。
    const duplicateCheck = attestations.some(
      ({ decision }) => decision.kind === 'DUPLICATE' && decision.keep,
    )
      ? await reconcile(optionsFor(ordinary))
      : undefined;
    // 撤銷前存下的「保留兩筆」仍含已撤銷的對象。對象只因撤銷而減少時，舊決定照樣有效。
    const beforeUndo =
      duplicateCheck && undoneSourceUnits.size
        ? await reconcile({ ...optionsFor(ordinary), undoneSourceUnits: new Set<string>() })
        : undefined;
    for (const record of attestations) {
      const { decision } = record;
      if (decision.kind !== 'REVIEWED' && decision.kind !== 'DUPLICATE') continue;
      const attestation = basis.attestation(decision, related.get(decision.draftId) ?? []);
      const digests =
        attestation && duplicateCheck && decision.kind === 'DUPLICATE' && decision.keep
          ? [duplicateCheck, beforeUndo].flatMap((check) =>
              check ? [duplicateBasis(attestation, decision.draftId, check)] : [],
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
      matching.expiries,
      filter,
      documentId,
    );
    const restored = selection.restore(state.selections, state.decisionVersion, basisDigest, now);
    const validUntil = Math.min(
      ...matching.expiries.values(),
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
      matchingRecords,
      matchingConflicts,
      decisions,
      conflicts,
      controls: ordinary.flatMap(({ decision }) => (decision.kind === 'CONTROL' ? [decision] : [])),
      related,
      reconciliation,
      options,
      selection,
      restored,
      validUntil,
    };
  }
}

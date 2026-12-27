/** 直接核對 S3 草稿或 S2 快照。只回傳預覽與來源關聯。 */
import { HttpStatus } from '@nestjs/common';
import { AppException } from '../common/exceptions/app.exception';
import { trimImportDescription } from './import-description';
import { requiresIndividualReview } from './import-individual-review';
import {
  matchingPage,
  type ImportMatchingSnapshot,
  type StagedDraft,
} from './import-matching-source';
import {
  absolute,
  exactTransactionAmount,
  checkReceipt,
  checkStatement,
  correctedSource,
  money,
  validTransactionAmount,
} from './import-reconciliation-amounts';
import { canPair, findCandidates, visibleReferences } from './import-reconciliation-candidates';
import { checkDraft, checkFeeLink, posted, undone } from './import-reconciliation-drafts';
import {
  checkFormalTransfers,
  checkPairedTransferDuplicates,
  checkSingleTransfers,
  type TransferMovements,
} from './import-reconciliation-transfers';
import type { ReviewReason } from './import-review-reasons';
import { hasReceiptComponents } from './import-review-receipt';
import { sourceUnit } from './import-review-session-digest';
import type { ImportStagingService } from './import-staging.service';
import type { BatchScope, Collection, ImportPage, SourceRow } from './import-staging.types';
import type {
  CheckedDraft,
  CurrencyCheck,
  EntryPreview,
  ReconciliationAccess,
  ReconciliationDocument,
  ReconciliationOptions,
  ReconciliationReference,
  ReconciliationReview,
  ReconciliationSnapshot,
  ReviewRow,
  ReviewStatus,
  RowPointer,
} from './import-reconciliation.types';

const listLimit = 100;
const priority: ReviewStatus[] = [
  'POSTED',
  'UNDONE',
  'SKIPPED',
  'NEEDS_DATA',
  'DUPLICATE',
  'NEEDS_MATCH',
  'RECONCILIATION_ISSUE',
  'READY',
];
const sourceIssues = new Map<string, ReviewReason>([
  ['clipped', 'SOURCE_CLIPPED'],
  ['overlap', 'POSSIBLE_OVERLAP'],
  ['continuation', 'CONTINUATION_REQUIRED'],
]);

/** 離線讀表與文件辨識都產出 ImportPage。頁數須來自原文件。 */
export function documentFromImportPages(
  documentId: string,
  pages: readonly ImportPage[],
  pageCount: number,
  expiresAt = Number.POSITIVE_INFINITY,
) {
  const pageNumbers = new Set(pages.map(({ page }) => page));
  const valid =
    pageNumbers.size === pages.length &&
    [...pageNumbers].every((page) => Number.isSafeInteger(page) && page >= 1 && page <= pageCount);
  const pagesDone = valid ? pageNumbers.size : 0;
  const normalized = pages.map((page) => matchingPage(documentId, page, expiresAt));
  return {
    documentId,
    pageCount,
    pagesDone,
    status: pagesDone === pageCount ? 'REVIEW_READY' : 'PROCESSING',
    rows: normalized.flatMap(({ sourceRows }) => sourceRows),
    drafts: normalized.flatMap(({ drafts }) => drafts),
    proposals: normalized.flatMap(({ proposals }) => proposals),
  } satisfies ReconciliationDocument & { proposals: ImportMatchingSnapshot['proposals'] };
}

type StagingReader = Pick<ImportStagingService, 'collection'>;
type DocumentProgress = Omit<ReconciliationDocument, 'rows' | 'drafts'> & {
  progressVersion: number;
  contentVersion: number;
  sourceType: import('./import-staging.types').SourceType;
};
type StagedSource = SourceRow & Pick<RowPointer, 'documentId'>;

export function reviewSnapshotConflict(): AppException {
  return new AppException(
    HttpStatus.CONFLICT,
    'IMPORT_SNAPSHOT_CHANGED',
    'Import review data changed.',
  );
}

export function postedSourceConflict(): AppException {
  return new AppException(409, 'IMPORT_SOURCE_ALREADY_POSTED', '來源已入帳，請重新預覽');
}

/** 批次版本與文件進度都須一致。變動時請呼叫端重新取快照。 */
export async function readStagedSnapshot(
  staging: StagingReader,
  scope: BatchScope,
  includeProposals = false,
) {
  let version: number | undefined;
  async function list<T>(kind: Collection): Promise<T[]> {
    const records: T[] = [];
    let expected: number | undefined;
    for (let page = 1; ; page += 1) {
      const result = (await staging.collection(scope, kind, { page, limit: listLimit })) as {
        items: T[];
        total: number;
        version: number;
      };
      version ??= result.version;
      expected ??= result.total;
      if (version !== result.version || expected !== result.total) throw reviewSnapshotConflict();
      records.push(...result.items);
      if (records.length === expected) return records;
      if (!result.items.length || records.length > expected) throw reviewSnapshotConflict();
    }
  }
  const head = await list<DocumentProgress>('documents');
  const rows = await list<StagedSource>('source-rows');
  const drafts = await list<StagedDraft>('drafts');
  const proposals = includeProposals
    ? await list<ImportMatchingSnapshot['proposals'][number]>('proposals')
    : [];
  const tail = await list<DocumentProgress>('documents');
  if (
    head.length !== tail.length ||
    head.some((doc, index) => {
      const other = tail[index];
      return (
        doc.documentId !== other?.documentId ||
        doc.progressVersion !== other.progressVersion ||
        doc.contentVersion !== other.contentVersion ||
        doc.status !== other.status ||
        doc.pageCount !== other.pageCount ||
        doc.pagesDone !== other.pagesDone
      );
    })
  )
    throw reviewSnapshotConflict();
  const documents = head.map((doc) => ({
    ...doc,
    rows: rows.filter((row) => row.documentId === doc.documentId),
    drafts: drafts.filter((draft) => draft.documentId === doc.documentId),
  }));
  return { scope, version, documents, proposals };
}

function rowKey({ documentId, ordinal }: RowPointer): string {
  return JSON.stringify([documentId, ordinal]);
}

function draftPointers(draft: CheckedDraft): RowPointer[] {
  return draft.sources.map(({ ordinal }) => ({ documentId: draft.documentId, ordinal }));
}

function plannedTransfers(byId: ReadonlyMap<string, CheckedDraft>, options: ReconciliationOptions) {
  const counts = new Map<string, number>();
  const singles = new Set(options.singleTransferDraftIds);
  const fees = new Set(
    [...byId.values()].flatMap(({ data }) =>
      !data.fee?.included && data.fee?.draftId ? [data.fee.draftId] : [],
    ),
  );
  const existingCounts = new Map<string, number>();
  for (const { fromDraftId, toDraftId, existingId } of options.transfers ?? []) {
    for (const id of [fromDraftId, toDraftId]) counts.set(id, (counts.get(id) ?? 0) + 1);
    if (existingId) existingCounts.set(existingId, (existingCounts.get(existingId) ?? 0) + 1);
  }
  const paired = new Map<string, { from: CheckedDraft; to: CheckedDraft; existingId?: string }>();
  const invalid: NonNullable<ReconciliationReview['invalidTransfers']> = [];
  for (const transfer of options.transfers ?? []) {
    const { fromDraftId, toDraftId, existingId } = transfer;
    const from = byId.get(fromDraftId);
    const to = byId.get(toDraftId);
    if (
      !from ||
      !to ||
      counts.get(fromDraftId) !== 1 ||
      counts.get(toDraftId) !== 1 ||
      (existingId !== undefined && existingCounts.get(existingId) !== 1) ||
      singles.has(fromDraftId) ||
      singles.has(toDraftId) ||
      fees.has(fromDraftId) ||
      fees.has(toDraftId) ||
      (options.details?.[fromDraftId]?.transferAccountId !== undefined &&
        from.data.kind === 'TRANSFER') ||
      (options.details?.[toDraftId]?.transferAccountId !== undefined &&
        to.data.kind === 'TRANSFER') ||
      !canPair(from, to)
    ) {
      invalid.push(transfer);
      continue;
    }
    const pair = { from, to, existingId };
    paired.set(fromDraftId, pair);
    paired.set(toDraftId, pair);
  }
  return { paired, invalid };
}

function checkTransferPairs(
  paired: ReturnType<typeof plannedTransfers>['paired'],
  history: ReconciliationReference[],
): void {
  for (const { from, to, existingId } of new Set(paired.values())) {
    if (from.data.settlement || to.data.settlement) {
      const debit = from.data.settlement && money(from.data.settlement);
      const credit = to.data.settlement && money(to.data.settlement);
      if (debit === undefined || credit === undefined || debit !== -credit) {
        from.issues.set('TRANSFER_SETTLEMENT_MISMATCH', 'NEEDS_DATA');
        to.issues.set('TRANSFER_SETTLEMENT_MISMATCH', 'NEEDS_DATA');
      }
    }
    const legacyExisting = history
      .filter(
        (entry) =>
          !entry.transferEvidence &&
          entry.origin === 'EXISTING' &&
          entry.accountId === from.data.accountId &&
          entry.transferAccountId === to.data.accountId &&
          entry.currency === from.data.currency &&
          money(entry) === from.amount &&
          (entry.date === from.data.date || entry.date === to.data.date),
      )
      .map(({ id }) => id);
    const formal = [...new Set([...from.existingTransfers, ...to.existingTransfers])];
    const linkedFormal = [...from.duplicates, ...to.duplicates].some(
      ({ id, details }) =>
        id === existingId &&
        formal.includes(id) &&
        details.transferMatch &&
        !details.transferMatch.batchDisposition,
    );
    const existing = [...formal, ...legacyExisting];
    from.existingTransfers = [...new Set([...from.existingTransfers, ...existing])];
    to.existingTransfers = [...new Set([...to.existingTransfers, ...existing])];
    if (
      existingId === undefined
        ? legacyExisting.length > 0
        : !linkedFormal && !legacyExisting.includes(existingId)
    ) {
      from.issues.set('TRANSFER_MATCH_REQUIRED', 'NEEDS_MATCH');
      to.issues.set('TRANSFER_MATCH_REQUIRED', 'NEEDS_MATCH');
    }
    if (posted(from) && posted(to)) continue;
    const blocked = (draft: CheckedDraft): boolean =>
      posted(draft) ||
      draft.decision === 'SKIP' ||
      [...draft.issues.keys()].some((issue) => !requiresIndividualReview(issue));
    if (blocked(from) || blocked(to)) {
      from.issues.set('TRANSFER_PARTNER_NEEDS_REVIEW', 'NEEDS_MATCH');
      to.issues.set('TRANSFER_PARTNER_NEEDS_REVIEW', 'NEEDS_MATCH');
    }
  }
}

function applyChecks(draft: CheckedDraft, checks: CurrencyCheck[], status: string): void {
  for (const check of checks) {
    if (
      check.status === 'MATCHED' ||
      (check.currency && draft.data.currency && check.currency !== draft.data.currency)
    )
      continue;
    draft.issues.set(check.status, 'RECONCILIATION_ISSUE');
  }
  if (status !== 'REVIEW_READY') draft.issues.set('DOCUMENT_NOT_READY', 'RECONCILIATION_ISSUE');
}

export function reconciliationTotals(
  entries: readonly EntryPreview[],
): ReconciliationReview['totals'] {
  const sums = new Map<string, { income: bigint; expense: bigint }>();
  for (const entry of entries) {
    const sum = sums.get(entry.currency) ?? { income: 0n, expense: 0n };
    if (entry.kind === 'INCOME') sum.income += BigInt(entry.amountMinor);
    if (entry.kind === 'EXPENSE') sum.expense += BigInt(entry.amountMinor);
    sums.set(entry.currency, sum);
  }
  return [...sums].map(([currency, { income, expense }]) => ({
    currency,
    incomeMinor: income.toString(),
    expenseMinor: expense.toString(),
  }));
}

function entryTitle(draft?: CheckedDraft, fallback?: CheckedDraft): string {
  // 人工值優先，空字串也代表使用者已清空名稱。
  const merchant = draft?.data.merchant ?? fallback?.data.merchant;
  return trimImportDescription(merchant ?? draft?.merchant ?? fallback?.merchant, 100);
}

function normalEntry(
  draft: CheckedDraft,
  sources = draftPointers(draft),
  amount = draft.amount!,
  categoryId = draft.data.categoryId,
): EntryPreview {
  const { id, date, dateBasis, currency, minorUnitDigits, accountId, accountProposalId } =
    draft.data;
  const settlement = draft.data.settlement;
  const settled = settlement && money(settlement);
  return {
    kind: amount < 0n ? 'EXPENSE' : 'INCOME',
    date: date!,
    title: entryTitle(draft) || undefined,
    dateBasis,
    currency: currency!,
    minorUnitDigits,
    amountMinor: absolute(amount).toString(),
    ...(settlement &&
      settlement.currency !== currency &&
      settled !== undefined && {
        settlement: {
          ...settlement,
          amountMinor: absolute(settled).toString(),
        },
      }),
    categoryId,
    ...(categoryId === undefined && draft.data.categoryProposalId
      ? { categoryProposalId: draft.data.categoryProposalId }
      : {}),
    draftIds: [id],
    sources,
    movements: [
      accountProposalId
        ? { accountProposalId, amountMinor: amount.toString() }
        : { accountId: accountId!, amountMinor: amount.toString() },
    ],
  };
}

function transferEntry(
  source: CheckedDraft,
  { from, to, debit }: TransferMovements,
  partner?: CheckedDraft,
): EntryPreview {
  const entry = normalEntry(source);
  return {
    ...entry,
    kind: 'TRANSFER',
    title: entryTitle(source, partner) || undefined,
    categoryId: undefined,
    draftIds: partner ? [...entry.draftIds, partner.data.id] : entry.draftIds,
    sources: partner ? [...entry.sources, ...draftPointers(partner)] : entry.sources,
    movements: [
      { accountId: from, amountMinor: debit.toString() },
      { accountId: to, amountMinor: (-debit).toString() },
    ],
  };
}

/** 權限及既有交易由呼叫端注入。此服務未掛入一般啟動流程。 */
export class ImportReconciliationService {
  constructor(
    private readonly authorize: (
      scope: BatchScope,
    ) => ReconciliationAccess | Promise<ReconciliationAccess>,
    private readonly references: (
      scope: BatchScope,
    ) =>
      readonly ReconciliationReference[] | Promise<readonly ReconciliationReference[]> = () => [],
  ) {}

  async reviewStaged(
    scope: BatchScope,
    staging: StagingReader,
    options: ReconciliationOptions = {},
  ): Promise<ReconciliationReview> {
    await this.authorize(scope);
    const snapshot = await readStagedSnapshot(staging, scope);
    return this.review(scope, snapshot, options);
  }

  async review(
    scope: BatchScope,
    snapshot: ReconciliationSnapshot,
    options: ReconciliationOptions = {},
  ): Promise<ReconciliationReview> {
    if (
      scope.uploaderId !== snapshot.scope.uploaderId ||
      scope.ledgerId !== snapshot.scope.ledgerId ||
      scope.batchId !== snapshot.scope.batchId
    )
      throw new AppException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Import batch not found.');
    await this.authorize(scope);
    const history = visibleReferences(scope, await this.references(scope));
    const access = await this.authorize(scope);
    return reconcile(snapshot, access, history, options);
  }
}

function reconcile(
  snapshot: ReconciliationSnapshot,
  access: ReconciliationAccess,
  history: ReconciliationReference[],
  options: ReconciliationOptions,
): ReconciliationReview {
  const corrections = new Map(options.rowCorrections?.map((row) => [rowKey(row), row]));
  const skippedRows = new Set(options.skippedRows?.map(rowKey));
  const byId = new Map<string, CheckedDraft>();
  const documentIds = new Set<string>();
  const prepared = snapshot.documents.map((doc) => {
    if (documentIds.has(doc.documentId)) throw reviewSnapshotConflict();
    documentIds.add(doc.documentId);
    const isReceipt = Boolean(options.receipts?.[doc.documentId]) || hasReceiptComponents(doc);
    const sourceRows = new Map<number, SourceRow>();
    const byOrdinal = new Map<number, CheckedDraft[]>();
    const postedOrdinals = new Set<number>();
    const undoneOrdinals = new Set<number>();
    for (const row of doc.rows) {
      const correction = corrections.get(
        rowKey({ documentId: doc.documentId, ordinal: row.ordinal }),
      );
      if (sourceRows.has(row.ordinal)) throw reviewSnapshotConflict();
      sourceRows.set(row.ordinal, correctedSource(row, correction));
      if (options.postedSourceUnits?.size || options.undoneSourceUnits?.size) {
        const unit = sourceUnit({ documentId: doc.documentId, ordinal: row.ordinal });
        if (options.postedSourceUnits?.has(unit)) postedOrdinals.add(row.ordinal);
        if (options.undoneSourceUnits?.has(unit)) undoneOrdinals.add(row.ordinal);
      }
    }
    const drafts = doc.drafts.map((draft) => {
      if (byId.has(draft.id)) throw reviewSnapshotConflict();
      const checked = checkDraft(doc, draft, sourceRows, access, options, isReceipt);
      byId.set(draft.id, checked);
      for (const ordinal of draft.sourceOrdinals) {
        const related = byOrdinal.get(ordinal) ?? [];
        related.push(checked);
        byOrdinal.set(ordinal, related);
      }
      return checked;
    });
    return { doc, drafts, byOrdinal, sourceRows, isReceipt, postedOrdinals, undoneOrdinals };
  });
  const allDrafts = [...byId.values()];
  const { paired: pairs, invalid: invalidTransfers } = plannedTransfers(byId, options);
  // 配對成立後以轉帳種類重驗兩端，帳單合計也使用此種類。
  for (const { doc, drafts, sourceRows, isReceipt } of prepared) {
    for (const [index, draft] of drafts.entries()) {
      const pair = pairs.get(draft.data.id);
      if (!pair) continue;
      const partner = pair.from === draft ? pair.to : pair.from;
      const source = doc.drafts[index]!;
      Object.assign(
        draft,
        checkDraft(doc, source, sourceRows, access, options, isReceipt, partner.data.accountId),
      );
    }
  }
  for (const { fromDraftId, toDraftId } of invalidTransfers) {
    for (const id of [fromDraftId, toDraftId])
      byId.get(id)?.issues.set('TRANSFER_MATCH_REQUIRED', 'NEEDS_MATCH');
  }
  // 費用可以跨文件配對。核算各份帳單前要先看到兩端草稿。
  for (const draft of allDrafts) checkFeeLink(draft, byId);

  const documents = prepared.map((document) => {
    const { doc, drafts, byOrdinal, sourceRows, isReceipt, postedOrdinals, undoneOrdinals } =
      document;
    const receiptSpec = options.receipts?.[doc.documentId];
    const receiptDraft = receiptSpec && drafts.find(({ data }) => data.id === receiptSpec.draftId);
    const receipt = receiptSpec && checkReceipt(doc, receiptSpec, sourceRows, receiptDraft);
    const unknownReceipt = !receipt && isReceipt;
    const unrepresented = [...sourceRows.values()].filter(
      (row) =>
        !byOrdinal.has(row.ordinal) &&
        ['keep', 'clipped', 'recognition-only', 'continuation'].includes(row.disposition),
    );
    const checks = receipt
      ? [receipt.check]
      : checkStatement(
          doc,
          drafts,
          unrepresented,
          options.controls?.[doc.documentId] ?? [],
          sourceRows,
        ).filter(({ status }) => !isReceipt || status !== 'TOTAL_UNAVAILABLE');
    if (receipt && receiptDraft) {
      if (drafts.length !== 1 || drafts.some(posted))
        for (const draft of drafts) draft.issues.set('RECEIPT_GROUP_REVIEW_REQUIRED', 'NEEDS_DATA');
      for (const part of receipt.parts) {
        if (
          part.categoryId
            ? !access.categoryIds.includes(part.categoryId) ||
              (access.categoryTypes && access.categoryTypes.get(part.categoryId) !== 'EXPENSE')
            : !receiptDraft.data.categoryProposalId ||
              (receiptSpec.mode !== undefined && receiptSpec.mode !== 'TOTAL')
        )
          receiptDraft.issues.set('CATEGORY_REQUIRED', 'NEEDS_MATCH');
        const currency = receiptDraft.data.currency;
        const validPart =
          access.ledgerCurrency && currency === access.ledgerCurrency
            ? exactTransactionAmount(part.amount, currency)
            : validTransactionAmount(part.amount);
        if (!validPart) receiptDraft.issues.set('RECEIPT_ITEM_AMOUNT_UNRESOLVED', 'NEEDS_DATA');
      }
      for (const ordinal of [
        receiptSpec.paidOrdinal,
        ...receiptSpec.items.map((item) => item.ordinal),
        ...(receiptSpec.adjustments ?? []).map((item) => item.ordinal),
      ]) {
        byOrdinal.set(ordinal, [...new Set([...(byOrdinal.get(ordinal) ?? []), receiptDraft])]);
      }
    }
    for (const draft of drafts) {
      // 收據只有一筆實付金額。即使品項幣別和草稿不符，核對失敗也須擋下整組。
      applyChecks(draft, receipt ? [{ status: receipt.check.status }] : checks, doc.status);
      if (unknownReceipt || (receipt && !receiptDraft))
        draft.issues.set('RECEIPT_MODE_REQUIRED', 'NEEDS_DATA');
      if (
        draft.amount !== undefined &&
        draft.amount > 0n &&
        !draft.data.kind &&
        options.controls?.[doc.documentId]?.some(
          ({ kind, currency }) => kind === 'CARD' && currency === draft.data.currency,
        )
      )
        draft.issues.set('CARD_CREDIT_NEEDS_REVIEW', 'NEEDS_DATA');
    }
    for (const [ordinal, related] of byOrdinal) {
      if (postedOrdinals.has(ordinal)) for (const draft of related) draft.data.status = 'POSTED';
      else if (undoneOrdinals.has(ordinal))
        for (const draft of related) draft.data.status = 'UNDONE';
      else if (skippedRows.has(rowKey({ documentId: doc.documentId, ordinal })))
        for (const draft of related) draft.decision = 'SKIP';
    }
    return { doc, drafts, byOrdinal, checks, receipt, postedOrdinals, undoneOrdinals };
  });

  const formalLinks = checkFormalTransfers(allDrafts, history, options, access.ledgerCurrency);
  const resolvedTransfers = new Set([
    ...pairs.keys(),
    ...formalLinks.keys(),
    ...(options.singleTransferDraftIds ?? []),
  ]);
  for (const draft of allDrafts)
    if (
      options.details?.[draft.data.id]?.kind === 'TRANSFER' &&
      options.details[draft.data.id]?.transferAccountId
    )
      resolvedTransfers.add(draft.data.id);
  const overlapCandidates = findCandidates(allDrafts, history, resolvedTransfers);
  const singles = checkSingleTransfers(byId, history, options);
  checkPairedTransferDuplicates(
    allDrafts,
    new Map(
      [...pairs].map(([id, { from, to }]) => [id, from.data.id === id ? to.data.id : from.data.id]),
    ),
  );
  for (const [id, draft] of byId) {
    if (
      !pairs.has(id) &&
      !singles.has(id) &&
      !formalLinks.has(id) &&
      ((draft.data.kind === 'TRANSFER' &&
        (!draft.transferCounterpartResolved || draft.decision === 'KEEP')) ||
        (draft.transfers.length && draft.decision !== 'KEEP'))
    )
      draft.issues.set('TRANSFER_MATCH_REQUIRED', 'NEEDS_MATCH');
  }
  checkTransferPairs(pairs, history);
  const selected = options.selectedDraftIds && new Set(options.selectedDraftIds);
  const reviewed = new Set(options.reviewedDraftIds);
  const eligible = (draft: CheckedDraft): boolean =>
    !posted(draft) &&
    draft.decision !== 'SKIP' &&
    (!selected || selected.has(draft.data.id)) &&
    [...draft.issues.keys()].every(
      (issue) =>
        requiresIndividualReview(issue) &&
        selected?.has(draft.data.id) &&
        reviewed.has(draft.data.id),
    );
  const entries: EntryPreview[] = [];
  const links: ReconciliationReview['links'] = [];
  for (const { drafts, receipt, doc } of documents) {
    for (const draft of drafts) {
      if (!eligible(draft)) continue;
      const pair = pairs.get(draft.data.id);
      const single = singles.get(draft.data.id);
      if (receipt) {
        for (const part of receipt.parts)
          entries.push(
            normalEntry(
              draft,
              part.ordinals.map((ordinal) => ({ documentId: doc.documentId, ordinal })),
              -part.amount,
              part.categoryId,
            ),
          );
      } else if (pair) {
        const { from, to, existingId } = pair;
        if (from !== draft || !eligible(to)) continue;
        if (existingId)
          links.push({
            transactionId: existingId,
            sources: [...draftPointers(from), ...draftPointers(to)],
          });
        else
          entries.push(
            transferEntry(
              from,
              {
                from: from.data.accountId!,
                to: to.data.accountId!,
                debit: from.amount!,
              },
              to,
            ),
          );
      } else if (formalLinks.has(draft.data.id)) {
        links.push({
          transactionId: formalLinks.get(draft.data.id)!,
          sources: draftPointers(draft),
        });
      } else if (single) {
        entries.push(transferEntry(draft, single));
      } else entries.push(normalEntry(draft));
    }
  }

  const rows = documents.flatMap(({ doc, byOrdinal, checks, postedOrdinals, undoneOrdinals }) =>
    doc.rows.map((source): ReviewRow => {
      const pointer = { documentId: doc.documentId, ordinal: source.ordinal };
      const drafts = byOrdinal.get(source.ordinal) ?? [];
      const draft = drafts[0];
      const resolvedCounterpartDraftIds = drafts.flatMap(({ data, transferCounterpartResolved }) =>
        transferCounterpartResolved ? [data.id] : [],
      );
      const pair = draft && pairs.get(draft.data.id);
      const issues = new Map(drafts.flatMap((draft) => [...draft.issues]));
      const exclusion =
        source.disposition === 'keep' || (source.disposition === 'continuation' && drafts.length)
          ? undefined
          : source.disposition;
      if (
        source.disposition === 'clipped' ||
        (!drafts.length && sourceIssues.has(source.disposition))
      ) {
        issues.set(
          sourceIssues.get(source.disposition)!,
          source.disposition === 'overlap' ? 'DUPLICATE' : 'NEEDS_DATA',
        );
      }
      if (!drafts.length && !exclusion) issues.set('DRAFT_REQUIRED', 'NEEDS_DATA');
      for (const { status, currency } of checks)
        if (status !== 'MATCHED' && (!currency || !source.currency || source.currency === currency))
          issues.set(status, 'RECONCILIATION_ISSUE');
      const statuses = new Set(issues.values());
      if (undoneOrdinals.has(source.ordinal) || drafts.some(undone)) {
        statuses.clear();
        statuses.add('UNDONE');
      } else if (postedOrdinals.has(source.ordinal)) {
        statuses.clear();
        statuses.add('POSTED');
      } else if (source.disposition === 'posted' || drafts.some(posted)) statuses.add('POSTED');
      else if (
        skippedRows.has(rowKey(pointer)) ||
        (drafts.length > 0 && drafts.every(({ decision }) => decision === 'SKIP')) ||
        (exclusion && !drafts.length && !sourceIssues.has(source.disposition))
      )
        statuses.add('SKIPPED');
      else if (!statuses.size) statuses.add('READY');
      const filters = priority.filter((status) => statuses.has(status));
      return {
        ...pointer,
        source,
        title: entryTitle(pair?.from ?? draft, pair?.to),
        draftIds: drafts.map(({ data }) => data.id),
        drafts: drafts.map(({ data }) => data),
        exclusion,
        status: filters[0]!,
        statuses: filters,
        issues: [...issues.keys()],
        duplicates:
          source.disposition === 'overlap' && !drafts.length
            ? overlapCandidates(doc.documentId, source)
            : drafts.flatMap(({ duplicates }) => duplicates),
        transferCandidates: [...new Set(drafts.flatMap(({ transfers }) => transfers))],
        ...(resolvedCounterpartDraftIds.length && { resolvedCounterpartDraftIds }),
        existingTransferCandidates: [
          ...new Set(drafts.flatMap(({ existingTransfers }) => existingTransfers)),
        ],
        refundCandidates: drafts.flatMap(({ refunds }) => refunds),
      };
    }),
  );
  const statusCounts = Object.fromEntries(priority.map((status) => [status, 0])) as Record<
    ReviewStatus,
    number
  >;
  for (const row of rows) statusCounts[row.status] += 1;
  return {
    version: snapshot.version,
    rows,
    documents: documents.map(({ doc, checks }) => ({ documentId: doc.documentId, checks })),
    counts: { sourceRows: rows.length, drafts: allDrafts.length, plannedEntries: entries.length },
    statusCounts,
    entries,
    links,
    ...(invalidTransfers.length && { invalidTransfers }),
    totals: reconciliationTotals(entries),
  };
}

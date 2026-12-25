/** 核對已含轉帳兩端的表格列，並與同批和既有紀錄比對。 */
import type { DraftValues } from './import-staging.types';
import { absolute, money } from './import-reconciliation-amounts';
import { duplicateDetails, reconciliationDates } from './import-reconciliation-candidates';
import { posted, selectedMatchId, undone } from './import-reconciliation-drafts';
import type {
  CheckedDraft,
  DuplicateCandidate,
  ReconciliationOptions,
  ReconciliationReference,
} from './import-reconciliation.types';

interface CompleteTransferRow {
  draft: CheckedDraft;
  from: string;
  to: string;
  currency: string;
  debit: bigint;
  reference: string;
}

function completeTransferRow(draft: CheckedDraft): CompleteTransferRow | undefined {
  const { data, amount, sources } = draft;
  const { accountId: from, transferAccountId: to, currency } = data;
  const [source] = sources;
  if (
    data.kind === 'TRANSFER' &&
    from &&
    to &&
    from !== to &&
    currency &&
    amount !== undefined &&
    amount < 0n &&
    sources.length === 1 &&
    source?.positions.some((position) => 'sheet' in position) &&
    selectedMatchId(data, 'ACCOUNT', 'ACCOUNT') === from &&
    selectedMatchId(data, 'TRANSFER_ACCOUNT', 'ACCOUNT') === to
  )
    return { draft, from, to, currency, debit: amount, reference: source.reference.trim() };
}

function sharesDate(left: DraftValues, right: DraftValues): boolean {
  const dates = reconciliationDates(right);
  return reconciliationDates(left).some((date) => dates.includes(date));
}

function participates(draft: CheckedDraft): boolean {
  return !undone(draft) && (draft.decision !== 'SKIP' || posted(draft));
}

/** 只把對得上的一端當成重複線索。缺少另一端時仍不能配對。 */
function duplicateReasons(
  single: CompleteTransferRow,
  other: CheckedDraft,
): DuplicateCandidate['reasons'] {
  if (other === single.draft || other.data.currency !== single.currency || !participates(other))
    return [];
  const { accountId, transferAccountId, kind } = other.data;
  const debit = other.amount === single.debit && accountId === single.from;
  const credit = other.amount === -single.debit && accountId === single.to;
  const sameReference =
    single.reference !== '' &&
    other.sources.some(({ reference }) => reference.trim() === single.reference) &&
    (debit ||
      (!accountId &&
        other.amount === single.debit &&
        other.sources.some(({ positions }) => positions.some((position) => 'sheet' in position)) &&
        sharesDate(single.draft.data, other.data)));
  const sameLeg =
    kind === 'TRANSFER' &&
    ((debit && (!transferAccountId || transferAccountId === single.to)) ||
      (credit && (!transferAccountId || transferAccountId === single.from))) &&
    sharesDate(single.draft.data, other.data);
  const reasons: DuplicateCandidate['reasons'] = [];
  if (sameReference) reasons.push('SOURCE_REFERENCE');
  if (sameLeg) reasons.push('SAME_TRANSACTION');
  return reasons;
}

function addDuplicate(
  draft: CheckedDraft,
  other: CheckedDraft,
  reasons: DuplicateCandidate['reasons'],
): void {
  if (
    !draft.duplicates.some(
      ({ id, documentId }) => id === other.data.id && documentId === other.documentId,
    )
  ) {
    draft.duplicates.push({
      id: other.data.id,
      documentId: other.documentId,
      origin: draft.documentId === other.documentId ? 'SAME_DOCUMENT' : 'SAME_BATCH',
      reasons,
      details: duplicateDetails({ ...other.data, merchant: other.merchant }),
    });
  }
  draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');
}

function existingMatches(
  single: CompleteTransferRow,
  history: ReconciliationReference[],
): string[] {
  return history
    .filter((entry) => {
      if (
        entry.accountId !== single.from ||
        entry.transferAccountId !== single.to ||
        entry.currency !== single.currency
      )
        return false;
      const amount = money(entry);
      return (
        amount !== undefined &&
        absolute(amount) === -single.debit &&
        (sharesDate(single.draft.data, entry) ||
          (single.reference !== '' && single.reference === entry.reference?.trim()))
      );
    })
    .map(({ id }) => id);
}

/** 每列仍要明確選取與複核。掃描全批來源，避免未選的副本被漏查。 */
export function checkSingleTransfers(
  byId: ReadonlyMap<string, CheckedDraft>,
  history: ReconciliationReference[],
  options: ReconciliationOptions,
): Map<string, string> {
  const marked = new Set(options.singleTransferDraftIds);
  const selected = new Set(options.selectedDraftIds);
  const reviewed = new Set(options.reviewedDraftIds);
  const confirmed = new Map<string, string>();
  for (const draft of byId.values()) {
    const id = draft.data.id;
    const single = completeTransferRow(draft);
    if (marked.has(id)) {
      if (draft.data.accountId && draft.data.accountId === draft.data.transferAccountId)
        draft.issues.set('TRANSFER_SAME_ACCOUNT', 'NEEDS_MATCH');
      else if (!single) draft.issues.set('SINGLE_TRANSFER_SOURCE_REQUIRED', 'NEEDS_MATCH');
      else if (!selected.has(id) || !reviewed.has(id))
        draft.issues.set('SINGLE_TRANSFER_CONFIRMATION_REQUIRED', 'NEEDS_MATCH');
      else confirmed.set(id, single.to);
    }
    if (!single || !participates(draft)) continue;

    const pairs = (options.transfers ?? []).filter(
      ({ fromDraftId, toDraftId }) => fromDraftId === id || toDraftId === id,
    );
    if (marked.has(id) && pairs.length)
      draft.issues.set('SINGLE_TRANSFER_PAIR_CONFLICT', 'NEEDS_MATCH');
    if (marked.has(id)) {
      draft.existingTransfers = existingMatches(single, history);
      if (draft.existingTransfers.length)
        draft.issues.set('SINGLE_TRANSFER_EXISTING_MATCH', 'NEEDS_MATCH');
    }

    // 只允許略過未入帳的副本。保留既有交易及已入帳來源的重複警示。
    draft.duplicates = draft.duplicates.filter((candidate) => {
      const other = candidate.documentId === undefined ? undefined : byId.get(candidate.id);
      return !other || participates(other);
    });
    if (!draft.duplicates.length) draft.issues.delete('POSSIBLE_DUPLICATE');
    else if (marked.has(id)) draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');

    for (const other of byId.values()) {
      if (
        !marked.has(id) &&
        pairs.some(
          ({ fromDraftId, toDraftId }) =>
            fromDraftId === other.data.id || toDraftId === other.data.id,
        )
      )
        continue;
      const reasons = duplicateReasons(single, other);
      if (!reasons.length) continue;
      addDuplicate(draft, other, reasons);
      addDuplicate(other, draft, reasons);
    }
  }
  return confirmed;
}

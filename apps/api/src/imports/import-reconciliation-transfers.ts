/** 核對已含轉帳兩端的表格列，並與同批和既有紀錄比對。 */
import type { DraftValues } from './import-staging.types';
import { absolute, money } from './import-reconciliation-amounts';
import {
  duplicateDetails,
  reconciliationDates,
  sameMerchant,
  transferDayGap,
  transferDays,
  transferWindow,
} from './import-reconciliation-candidates';
import {
  independentFeeDraftIds,
  posted,
  selectedMatchId,
  transferDateValues,
  undone,
} from './import-reconciliation-drafts';
import type {
  CheckedDraft,
  DuplicateCandidate,
  ReconciliationOptions,
  ReconciliationReference,
} from './import-reconciliation.types';
import { taiwanDay } from './import-recognition-day';
import { indexTransferFacts, transferProbe } from './import-transfer-probes';

interface CompleteTransferRow {
  draft: CheckedDraft;
  from: string;
  to: string;
  currency: string;
  debit: bigint;
  reference: string;
}

export type TransferMovements = Pick<CompleteTransferRow, 'from' | 'to' | 'debit'>;

function completeTransferRow(
  draft: CheckedDraft,
  explicit: boolean,
): CompleteTransferRow | undefined {
  const { data, amount, sources } = draft;
  const { accountId, transferAccountId, currency } = data;
  const [source] = sources;
  if (
    data.kind === 'TRANSFER' &&
    accountId &&
    transferAccountId &&
    accountId !== transferAccountId &&
    currency &&
    amount !== undefined &&
    amount !== 0n &&
    (explicit
      ? !draft.isReceipt &&
        sources.length > 0 &&
        !draft.issues.has('ACCOUNT_REQUIRED') &&
        !draft.issues.has('TRANSFER_ACCOUNT_REQUIRED')
      : amount < 0n &&
        sources.length === 1 &&
        source?.positions.some((position) => 'sheet' in position) &&
        selectedMatchId(data, 'ACCOUNT', 'ACCOUNT') === accountId &&
        selectedMatchId(data, 'TRANSFER_ACCOUNT', 'ACCOUNT') === transferAccountId)
  ) {
    const [from, to] =
      amount < 0n ? [accountId, transferAccountId] : [transferAccountId, accountId];
    return {
      draft,
      from,
      to,
      currency,
      debit: -absolute(amount),
      reference: source?.reference.trim() ?? '',
    };
  }
}

function sharesDate(left: DraftValues, right: DraftValues): boolean {
  const dates = reconciliationDates(right);
  return reconciliationDates(left).some((date) => dates.includes(date));
}

function sameSourceLeg(left: CheckedDraft, right: CheckedDraft): boolean {
  return (
    sharesDate(left.data, right.data) &&
    (left.documentId !== right.documentId || sameMerchant(left.merchant, right.merchant))
  );
}

function participates(draft: CheckedDraft): boolean {
  return !undone(draft) && (draft.decision !== 'SKIP' || posted(draft));
}

/** 只把對得上的一端當成重複線索。缺少另一端時仍不能配對。 */
function duplicateReasons(
  single: CompleteTransferRow,
  other: CheckedDraft,
  explicit: boolean,
): DuplicateCandidate['reasons'] {
  if (
    other === single.draft ||
    other.data.currency !== single.currency ||
    !participates(other) ||
    (explicit && other.isReceipt)
  )
    return [];
  const { accountId, transferAccountId, kind } = other.data;
  const debit = other.amount === single.debit && accountId === single.from;
  const credit = other.amount === -single.debit && accountId === single.to;
  const sourceLeg = accountId === single.draft.data.accountId;
  const sameDay = sharesDate(single.draft.data, other.data);
  const sameReference =
    single.reference !== '' &&
    (!explicit || sameDay) &&
    other.sources.some(({ reference }) => reference.trim() === single.reference) &&
    (debit ||
      (!accountId &&
        other.amount === single.debit &&
        other.sources.some(({ positions }) => positions.some((position) => 'sheet' in position)) &&
        sharesDate(single.draft.data, other.data)));
  const sameLeg =
    (kind === 'TRANSFER' || explicit) &&
    ((debit && (!transferAccountId || transferAccountId === single.to)) ||
      (credit && (!transferAccountId || transferAccountId === single.from))) &&
    (explicit && !sourceLeg
      ? transferDayGap(
          transferDays(transferDateValues(single.draft.data)),
          transferDays(transferDateValues(other.data)),
        ) <= transferWindow
      : sameSourceLeg(single.draft, other));
  const reasons: DuplicateCandidate['reasons'] = [];
  if (sameReference) reasons.push('SOURCE_REFERENCE');
  if (sameLeg) reasons.push('SAME_TRANSACTION');
  return reasons;
}

function addDuplicate(
  draft: CheckedDraft,
  other: CheckedDraft,
  reasons: DuplicateCandidate['reasons'],
  explicit: boolean,
): void {
  const existing = draft.duplicates.find(
    ({ id, documentId }) => id === other.data.id && documentId === other.documentId,
  );
  const { accountId, purchaseDate, postingDate } = other.data;
  const transferMatch = explicit ? { transferMatch: { accountId, purchaseDate, postingDate } } : {};
  if (existing) Object.assign(existing.details, transferMatch);
  else {
    draft.duplicates.push({
      id: other.data.id,
      documentId: other.documentId,
      origin: draft.documentId === other.documentId ? 'SAME_DOCUMENT' : 'SAME_BATCH',
      reasons,
      details: {
        ...duplicateDetails({ ...other.data, merchant: other.merchant }),
        ...transferMatch,
      },
    });
  }
  if (!explicit || draft.decision !== 'KEEP') draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');
}

function existingMatches(
  single: CompleteTransferRow,
  history: ReconciliationReference[],
): string[] {
  return history
    .filter((entry) => {
      if (
        entry.transferEvidence ||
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

/** 新決定已確認轉帳。舊決定仍使用原本的明選及複核條件。 */
export function checkSingleTransfers(
  byId: ReadonlyMap<string, CheckedDraft>,
  history: ReconciliationReference[],
  options: ReconciliationOptions,
): Map<string, TransferMovements> {
  const marked = new Set(options.singleTransferDraftIds);
  const selected = new Set(options.selectedDraftIds);
  const reviewed = new Set(options.reviewedDraftIds);
  const confirmed = new Map<string, TransferMovements>();
  if (
    !marked.size &&
    ![...byId.values()].some(
      ({ data }) => data.kind === 'TRANSFER' && data.transferAccountId !== undefined,
    )
  )
    return confirmed;
  const byLeg = new Map<string, CheckedDraft[]>();
  const pairMembers = new Map<string, Set<string>>();
  for (const { fromDraftId, toDraftId } of options.transfers ?? []) {
    for (const [id, other] of [
      [fromDraftId, toDraftId],
      [toDraftId, fromDraftId],
    ] as const) {
      const partners = pairMembers.get(id) ?? new Set();
      partners.add(other);
      pairMembers.set(id, partners);
    }
  }
  function leg(
    currency: string | undefined,
    amount: bigint | undefined,
    account: string | undefined,
  ) {
    return JSON.stringify([currency, amount?.toString(), account]);
  }
  for (const draft of byId.values()) {
    if (!participates(draft) || (options.formalTransferCandidates && posted(draft))) continue;
    const key = leg(draft.data.currency, draft.amount, draft.data.accountId);
    const rows = byLeg.get(key) ?? [];
    rows.push(draft);
    byLeg.set(key, rows);
  }
  for (const draft of byId.values()) {
    const id = draft.data.id;
    const detail = options.details?.[id];
    const explicit = detail?.kind === 'TRANSFER' && detail.transferAccountId !== undefined;
    const chosen = explicit || marked.has(id);
    const single = completeTransferRow(draft, explicit);
    if (chosen) {
      if (draft.data.accountId && draft.data.accountId === draft.data.transferAccountId)
        draft.issues.set('TRANSFER_SAME_ACCOUNT', 'NEEDS_MATCH');
      else if (!single) draft.issues.set('SINGLE_TRANSFER_SOURCE_REQUIRED', 'NEEDS_MATCH');
      else if (!explicit && (!selected.has(id) || !reviewed.has(id)))
        draft.issues.set('SINGLE_TRANSFER_CONFIRMATION_REQUIRED', 'NEEDS_MATCH');
      else confirmed.set(id, single);
    }
    if (!single || !participates(draft) || (options.formalTransferCandidates && posted(draft)))
      continue;

    const partners = pairMembers.get(id);
    if (chosen && partners?.size) draft.issues.set('SINGLE_TRANSFER_PAIR_CONFLICT', 'NEEDS_MATCH');
    if (chosen) {
      const existing = existingMatches(single, history);
      draft.existingTransfers = [...new Set([...draft.existingTransfers, ...existing])];
      if (existing.length) draft.issues.set('SINGLE_TRANSFER_EXISTING_MATCH', 'NEEDS_MATCH');
    }

    // 只允許略過未入帳的副本。保留既有交易及已入帳來源的重複警示。
    draft.duplicates = draft.duplicates.filter((candidate) => {
      const other = candidate.documentId === undefined ? undefined : byId.get(candidate.id);
      return !other || participates(other);
    });
    if (!draft.duplicates.length) draft.issues.delete('POSSIBLE_DUPLICATE');
    else if (chosen && (!explicit || draft.decision !== 'KEEP'))
      draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');

    const candidates = [
      ...(byLeg.get(leg(single.currency, single.debit, single.from)) ?? []),
      ...(byLeg.get(leg(single.currency, -single.debit, single.to)) ?? []),
      ...(single.reference ? (byLeg.get(leg(single.currency, single.debit, undefined)) ?? []) : []),
    ];
    for (const other of candidates) {
      if (!chosen && partners?.has(other.data.id)) continue;
      const reasons = duplicateReasons(single, other, explicit);
      if (!reasons.length) continue;
      addDuplicate(draft, other, reasons, explicit);
      addDuplicate(other, draft, reasons, explicit);
      if (
        explicit &&
        other.data.kind === 'TRANSFER' &&
        reasons.includes('SAME_TRANSACTION') &&
        other.data.accountId !== draft.data.accountId
      ) {
        other.transferCounterpartResolved = true;
        // 對方以疑似重複提示核對，已確認本端帳戶時無須再選轉帳帳戶。
        other.issues.delete('IMPORT_MATCH_REQUIRED');
        other.issues.delete('IMPORT_MATCH_CONFLICT');
        other.issues.delete('TABLE_TRANSFER_REVIEW');
      }
    }
  }
  return confirmed;
}

/** 雙列配對的兩端都保留自己的同日重複檢查。 */
export function checkPairedTransferDuplicates(
  drafts: readonly CheckedDraft[],
  partners: ReadonlyMap<string, string>,
): void {
  if (!partners.size) return;
  const byLeg = new Map<string, CheckedDraft[]>();
  const key = (draft: CheckedDraft) =>
    JSON.stringify([draft.data.currency, draft.data.accountId, draft.amount?.toString()]);
  for (const draft of drafts) {
    if (posted(draft) || draft.decision === 'SKIP' || draft.isReceipt) continue;
    const group = byLeg.get(key(draft)) ?? [];
    group.push(draft);
    byLeg.set(key(draft), group);
  }
  for (const draft of drafts) {
    const partner = partners.get(draft.data.id);
    if (!partner || posted(draft) || draft.decision === 'SKIP') continue;
    for (const other of byLeg.get(key(draft)) ?? []) {
      if (other === draft || other.data.id === partner || !sameSourceLeg(draft, other)) continue;
      addDuplicate(draft, other, ['SAME_TRANSACTION'], true);
      addDuplicate(other, draft, ['SAME_TRANSACTION'], true);
    }
  }
}

export interface CheckedTransferPair {
  from: CheckedDraft;
  to: CheckedDraft;
  existingId?: string;
}

export function legacyPairedLinks(
  pair: CheckedTransferPair,
  history: readonly ReconciliationReference[],
): string[] {
  const { from, to } = pair;
  return history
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
}

/** 正式來源使用有方向的轉帳比對。略過及連結都要重驗原來選的對象。 */
export function checkFormalTransfers(
  drafts: readonly CheckedDraft[],
  history: readonly ReconciliationReference[],
  options: ReconciliationOptions,
  currency: string | undefined,
  pairs: ReadonlyMap<string, CheckedTransferPair>,
) {
  const links = new Map<string, string>();
  const pairLinks = new Set<CheckedTransferPair>();
  if (
    !history.some(({ transferEvidence }) => transferEvidence) &&
    !options.transferLinks &&
    !options.duplicateTransferSkips &&
    ![...pairs.values()].some(({ existingId }) => existingId)
  )
    return { links, pairLinks };
  const lookup = indexTransferFacts(
    history.flatMap((reference) => {
      const { transferEvidence: evidence, transactionType: type } = reference;
      if (!evidence || !type) return [];
      return [
        {
          reference,
          evidence,
          type,
          amount: evidence.cents,
          date: evidence.at,
          accountId: reference.accountId,
          toAccountId: reference.transferAccountId ?? null,
        },
      ];
    }),
  );
  const fees = independentFeeDraftIds(drafts.map(({ data }) => data));
  const pairCandidates = new Map<string, ReconciliationReference>();
  const singleCandidates = new Map<CheckedDraft, string>();
  const possibleDuplicates = new Set<CheckedDraft>();
  for (const draft of drafts) {
    if (posted(draft) || draft.isReceipt || draft.issues.has('ACCOUNT_REQUIRED')) continue;
    const { id } = draft.data;
    const link = options.transferLinks?.[id];
    const skip = options.duplicateTransferSkips?.[id];
    const pair = pairs.get(id);
    const probe = currency && transferProbe(draft.data, currency, pair !== undefined);
    const candidates = probe
      ? lookup(probe).sort(
          (a, b) =>
            transferDayGap(probe.days, [taiwanDay(a.date.getTime())]) -
              transferDayGap(probe.days, [taiwanDay(b.date.getTime())]) ||
            (a.reference.id < b.reference.id ? -1 : 1),
        )
      : [];
    const formalTransfers = candidates.filter(({ type }) => type === 'TRANSFER');
    draft.existingTransfers = [
      ...new Set([
        ...draft.existingTransfers,
        ...formalTransfers.map(({ reference }) => reference.id),
      ]),
    ];
    if (skip) {
      if (
        formalTransfers.some(
          ({ reference, evidence }) =>
            reference.id === skip && evidence.batchDisposition === 'CREATED',
        )
      )
        draft.decision = 'SKIP';
      else {
        draft.issues.set('TRANSFER_DUPLICATE_CHANGED', 'NEEDS_MATCH');
      }
    }
    if (draft.decision !== 'SKIP' && !fees.has(id)) {
      const target = pair?.existingId ?? link;
      const found = formalTransfers.find(
        ({ reference, evidence }) => reference.id === target && !evidence.batchDisposition,
      );
      if (found && pair) pairCandidates.set(id, found.reference);
      else if (found) singleCandidates.set(draft, found.reference.id);
    }
    for (const { reference, evidence, type } of candidates) {
      draft.duplicates.push({
        id: reference.id,
        origin: reference.origin,
        reasons: ['SAME_TRANSACTION'],
        details: {
          ...duplicateDetails(reference),
          ...(type === 'TRANSFER' && {
            amountMinor:
              probe &&
              (probe.flow === 'IN'
                ? absolute(money(reference)!).toString()
                : reference.amountMinor),
          }),
          transferMatch: {
            accountId: reference.accountId,
            transferAccountId: reference.transferAccountId,
            batchDisposition: evidence.batchDisposition,
          },
        },
      });
    }
    if (candidates.length && !pair?.existingId && !draft.decision) possibleDuplicates.add(draft);
  }
  const matchingPairs = new Set<CheckedTransferPair>();
  const linkCounts = new Map<string, number>();
  const count = (id: string) => linkCounts.set(id, (linkCounts.get(id) ?? 0) + 1);
  for (const pair of new Set(pairs.values())) {
    const { from, to, existingId } = pair;
    if (!existingId || from.decision === 'SKIP' || to.decision === 'SKIP') continue;
    const reference = pairCandidates.get(from.data.id);
    if (
      (reference?.accountId === from.data.accountId &&
        reference?.transferAccountId === to.data.accountId &&
        pairCandidates.get(to.data.id)?.id === existingId) ||
      legacyPairedLinks(pair, history).includes(existingId)
    ) {
      matchingPairs.add(pair);
      count(existingId);
    }
  }
  for (const id of singleCandidates.values()) count(id);
  for (const pair of matchingPairs) if (linkCounts.get(pair.existingId!) === 1) pairLinks.add(pair);
  for (const draft of drafts) {
    if (possibleDuplicates.has(draft) && !singleCandidates.has(draft))
      draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');
    if (posted(draft) || draft.decision === 'SKIP' || !options.transferLinks?.[draft.data.id])
      continue;
    const found = singleCandidates.get(draft);
    if (!found || linkCounts.get(found) !== 1) {
      draft.issues.set('TRANSFER_MATCH_REQUIRED', 'NEEDS_MATCH');
      continue;
    }
    links.set(draft.data.id, found);
    // 連結只保存來源。原來的分類和對方待配對不再阻擋這個動作。
    for (const issue of [
      'CATEGORY_REQUIRED',
      'CATEGORY_DIRECTION_MISMATCH',
      'IMPORT_MATCH_REQUIRED',
      'IMPORT_MATCH_CONFLICT',
      'TABLE_TRANSFER_REVIEW',
      'TABLE_MATCH_REQUIRED',
    ] as const)
      draft.issues.delete(issue);
  }
  return { links, pairLinks };
}

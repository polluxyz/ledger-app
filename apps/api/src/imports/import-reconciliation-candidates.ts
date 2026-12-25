/** 比對重複、轉帳及退款。只讀本批與取得權限的既有交易。 */
import type { BatchScope, DraftValues, SourceRow } from './import-staging.types';
import { absolute, money } from './import-reconciliation-amounts';
import { undone } from './import-reconciliation-drafts';
import type {
  CheckedDraft,
  DuplicateCandidate,
  ReconciliationReference,
} from './import-reconciliation.types';

interface Candidate extends DraftValues {
  id: string;
  origin: 'DRAFT' | ReconciliationReference['origin'];
  documentId?: string;
  accountKey?: string;
  merchant?: string;
  categoryId?: string;
  categoryName?: string;
  transactionType?: ReconciliationReference['transactionType'];
  pastImport?: true;
  manualExpense?: true;
  usage?: ReconciliationReference['usage'];
  references: string[];
  amount?: bigint;
}

function accountKey(accountId?: string, proposalId?: string): string | undefined {
  if (accountId) return JSON.stringify(['ACCOUNT', accountId]);
  if (proposalId) return JSON.stringify(['PROPOSAL', proposalId]);
}

function normalize(value?: string): string {
  return value?.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() ?? '';
}

function put<T>(index: Map<string, T[]>, key: string, item: T): void {
  const list = index.get(key);
  if (list) list.push(item);
  else index.set(key, [item]);
}

function referenceKey(
  reference: string,
  currency?: string,
  amount?: bigint,
  account?: string,
): string {
  return JSON.stringify([reference, currency, amount?.toString(), account]);
}

export function reconciliationDates({ date, purchaseDate, postingDate }: DraftValues): string[] {
  return [
    ...new Set([date, purchaseDate, postingDate].filter((value): value is string => !!value)),
  ];
}

function merchantKey({ accountKey, currency, merchant }: Candidate): string {
  return JSON.stringify([accountKey, currency, normalize(merchant)]);
}

export function duplicateDetails(
  values: DuplicateCandidate['details'] & { kind?: string },
  date = reconciliationDates(values)[0],
): DuplicateCandidate['details'] {
  return {
    date,
    currency: values.currency,
    amountMinor: values.amountMinor,
    merchant: values.merchant,
    categoryId: values.categoryId,
    categoryName: values.categoryName,
    transactionType: values.kind === 'TRANSFER' ? 'TRANSFER' : values.transactionType,
  };
}

function origin(candidate: Candidate, doc: string): DuplicateCandidate['origin'] {
  if (candidate.origin !== 'DRAFT') return candidate.origin;
  return candidate.documentId === doc ? 'SAME_DOCUMENT' : 'SAME_BATCH';
}

export function visibleReferences(
  scope: BatchScope,
  references: readonly ReconciliationReference[],
): ReconciliationReference[] {
  return references.filter(
    (entry) =>
      entry.ledgerId === scope.ledgerId &&
      entry.deletedAt == null &&
      (entry.origin === 'PAST_IMPORT'
        ? entry.uploaderId === scope.uploaderId
        : entry.visibleTo === scope.uploaderId),
  );
}

/** 重複提示等人工處理。退款與轉帳沿用各自的配對條件。 */
export function findCandidates(drafts: CheckedDraft[], history: ReconciliationReference[]) {
  const byReference = new Map<string, Candidate[]>();
  const bySource = new Map<string, Candidate[]>();
  const byAmountDate = new Map<string, Candidate[]>();
  const manualByMerchantDate = new Map<string, Candidate[]>();
  const transfers = new Map<string, CheckedDraft[]>();
  const purchases = new Map<string, Candidate[]>();
  const byDraft = new Map<string, Candidate>();
  const amountDateKey = ({ accountKey, currency, amount }: Candidate, date: string): string =>
    JSON.stringify([accountKey, currency, amount?.toString(), date]);
  const merchantDateKey = (candidate: Candidate, date: string): string =>
    JSON.stringify([merchantKey(candidate), date]);

  function add(candidate: Candidate): void {
    for (const ref of candidate.references) {
      if (!ref || candidate.amount === undefined || !candidate.currency) continue;
      if (candidate.accountKey)
        put(
          byReference,
          referenceKey(ref, candidate.currency, candidate.amount, candidate.accountKey),
          candidate,
        );
      if (candidate.origin === 'DRAFT')
        put(bySource, referenceKey(ref, candidate.currency, candidate.amount), candidate);
    }
    if (!candidate.accountKey || !candidate.currency || candidate.amount === undefined) return;
    const hasMerchant = !!normalize(candidate.merchant);
    for (const date of reconciliationDates(candidate)) {
      put(byAmountDate, amountDateKey(candidate, date), candidate);
      if (
        candidate.origin === 'EXISTING' &&
        candidate.manualExpense &&
        hasMerchant &&
        candidate.amount < 0n
      )
        put(manualByMerchantDate, merchantDateKey(candidate, date), candidate);
    }
    if (candidate.usage !== 'duplicates' && candidate.amount < 0n && candidate.date && hasMerchant)
      put(purchases, merchantKey(candidate), candidate);
  }

  for (const draft of drafts) {
    const { data, documentId, amount, sources, merchant } = draft;
    const candidate: Candidate = {
      ...data,
      merchant,
      documentId,
      origin: 'DRAFT',
      amount,
      accountKey: accountKey(data.accountId, data.accountProposalId),
      references: [
        ...new Set(
          sources.flatMap(({ reference, disposition }) =>
            ['keep', 'continuation', 'overlap', 'recognition-only'].includes(disposition)
              ? [normalize(reference)]
              : [],
          ),
        ),
      ],
    };
    byDraft.set(data.id, candidate);
    // 已撤銷的列沒有正式交易，不提供任何比對對象。
    if (undone(draft)) continue;
    if (data.kind !== 'TRANSFER') add(candidate);
    else if (amount !== undefined && amount !== 0n && data.currency && data.date && data.accountId)
      put(transfers, JSON.stringify([data.currency, data.date, amount.toString()]), draft);
  }
  for (const entry of history) {
    if (entry.transferAccountId) continue;
    const candidate = {
      ...entry,
      accountKey: accountKey(entry.accountId),
      amount: money(entry),
      references: [normalize(entry.reference)],
    };
    add(candidate);
  }

  for (const draft of drafts) {
    if (undone(draft)) continue;
    const { data, amount, documentId } = draft;
    const candidate = byDraft.get(data.id)!;
    const matches = new Map<Candidate, Pick<DuplicateCandidate, 'reasons' | 'details'>>();
    for (const ref of candidate.references) {
      if (!ref) continue;
      const sameAccount = candidate.accountKey
        ? (byReference.get(referenceKey(ref, candidate.currency, amount, candidate.accountKey)) ??
          [])
        : [];
      const sameDocument = (
        bySource.get(referenceKey(ref, candidate.currency, amount)) ?? []
      ).filter((other) => other.documentId === documentId);
      for (const other of [...sameAccount, ...sameDocument]) {
        if (other !== candidate)
          matches.set(other, { reasons: ['SOURCE_REFERENCE'], details: duplicateDetails(other) });
      }
    }
    const merchant = normalize(candidate.merchant);
    for (const date of reconciliationDates(candidate)) {
      for (const other of byAmountDate.get(amountDateKey(candidate, date)) ?? []) {
        if (other === candidate) continue;
        const sameMerchant = !!merchant && merchant === normalize(other.merchant);
        if (data.kind === 'TRANSFER') {
          // 保留轉帳原有的收支查重條件，避免改變轉帳審核與連結。
          if (
            other.usage !== undefined ||
            date !== candidate.date ||
            date !== other.date ||
            !(sameMerchant || other.pastImport)
          )
            continue;
        } else if (other.usage === 'refunds' || (other.documentId === documentId && !sameMerchant))
          continue;
        const reasons = matches.get(other)?.reasons ?? [];
        if (!reasons.includes('SAME_TRANSACTION'))
          matches.set(other, {
            reasons: [...reasons, 'SAME_TRANSACTION'],
            details: duplicateDetails(other, date),
          });
      }
      if (data.kind !== 'TRANSFER' && merchant && amount !== undefined && amount < 0n) {
        for (const other of manualByMerchantDate.get(merchantDateKey(candidate, date)) ?? []) {
          if (other.amount !== amount && !matches.has(other))
            matches.set(other, {
              reasons: ['DIFFERENT_AMOUNT'],
              details: duplicateDetails(other, date),
            });
        }
      }
    }
    draft.duplicates = [...matches].map(([other, match]) => ({
      id: other.id,
      documentId: other.documentId,
      origin: origin(other, documentId),
      ...match,
    }));
    if (draft.duplicates.length && !draft.decision)
      draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');

    if (data.kind === 'TRANSFER' && amount !== undefined) {
      draft.transfers = (
        transfers.get(JSON.stringify([data.currency, data.date, (-amount).toString()])) ?? []
      )
        .filter((other) => canPair(amount < 0n ? draft : other, amount < 0n ? other : draft))
        .map(({ data: other }) => other.id);
    }
    if (data.kind === 'REFUND') {
      const candidates = purchases.get(merchantKey(candidate)) ?? [];
      if (amount !== undefined && amount > 0n && data.date) {
        draft.refunds = candidates
          .filter(
            (other) =>
              other.amount !== undefined &&
              absolute(other.amount) >= amount &&
              other.date! <= data.date!,
          )
          .map((other) => ({
            id: other.id,
            extent: absolute(other.amount!) === amount ? 'FULL' : 'PARTIAL',
          }));
      }
      if (draft.refunds.length !== 1 || amount === undefined || amount <= 0n)
        draft.issues.set('REFUND_ORIGINAL_NEEDS_REVIEW', 'NEEDS_DATA');
      else
        // 原消費候選只能證明退款對象。目前沒有明確規則可將它列入入帳預覽。
        draft.issues.set('REFUND_RULE_REQUIRED', 'NEEDS_DATA');
    }
  }

  return function overlapCandidates(documentId: string, row: SourceRow): DuplicateCandidate[] {
    const key = referenceKey(normalize(row.reference), row.currency, money(row));
    return (bySource.get(key) ?? [])
      .filter((other) => other.documentId !== documentId)
      .map((other) => ({
        id: other.id,
        documentId: other.documentId,
        origin: origin(other, documentId),
        reasons: ['SOURCE_REFERENCE'],
        details: duplicateDetails(other),
      }));
  };
}

export function canPair(from: CheckedDraft, to: CheckedDraft): boolean {
  return (
    from.data.kind === 'TRANSFER' &&
    to.data.kind === 'TRANSFER' &&
    from.amount !== undefined &&
    from.amount < 0n &&
    to.amount === -from.amount &&
    !!from.data.currency &&
    from.data.currency === to.data.currency &&
    !!from.data.accountId &&
    !!to.data.accountId &&
    from.data.accountId !== to.data.accountId &&
    (!from.data.transferAccountId || from.data.transferAccountId === to.data.accountId) &&
    (!to.data.transferAccountId || to.data.transferAccountId === from.data.accountId)
  );
}

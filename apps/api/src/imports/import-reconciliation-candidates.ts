/** 比對重複、轉帳及退款。只讀本批與取得權限的既有交易。 */
import type { BatchScope, DraftValues, SourceRow } from './import-staging.types';
import { absolute, money } from './import-reconciliation-amounts';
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

function signature(candidate: Candidate): string {
  return JSON.stringify([
    candidate.accountKey,
    candidate.currency,
    candidate.amount?.toString(),
    candidate.date,
    normalize(candidate.merchant),
  ]);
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

/** 同店同額只產生候選。即使來源編號相同也等人工處理。 */
export function findCandidates(drafts: CheckedDraft[], history: ReconciliationReference[]) {
  const byReference = new Map<string, Candidate[]>();
  const bySource = new Map<string, Candidate[]>();
  const bySignature = new Map<string, Candidate[]>();
  const importedWithoutMerchant = new Map<string, Candidate[]>();
  const amountDateKey = (candidate: Candidate): string =>
    signature({ ...candidate, merchant: undefined });
  const transfers = new Map<string, CheckedDraft[]>();
  const purchases = new Map<string, Candidate[]>();
  const byDraft = new Map<string, Candidate>();
  const merchantKey = ({ accountKey, currency, merchant }: Candidate): string =>
    JSON.stringify([accountKey, currency, normalize(merchant)]);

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
    if (
      candidate.accountKey &&
      candidate.currency &&
      candidate.amount !== undefined &&
      candidate.date &&
      normalize(candidate.merchant)
    ) {
      put(bySignature, signature(candidate), candidate);
      if (candidate.amount < 0n) put(purchases, merchantKey(candidate), candidate);
    }
  }

  for (const draft of drafts) {
    const { data, documentId, amount, sources } = draft;
    const candidate: Candidate = {
      ...data,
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
    if (entry.matchAmountDate && !normalize(entry.merchant))
      put(importedWithoutMerchant, amountDateKey(candidate), candidate);
  }

  for (const draft of drafts) {
    const { data, amount, documentId } = draft;
    const candidate = byDraft.get(data.id)!;
    const matches = new Map<Candidate, DuplicateCandidate['reasons']>();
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
        if (other !== candidate) matches.set(other, ['SOURCE_REFERENCE']);
      }
    }
    const sameTransaction = new Set([
      ...(bySignature.get(signature(candidate)) ?? []),
      ...(importedWithoutMerchant.get(amountDateKey(candidate)) ?? []),
    ]);
    for (const other of sameTransaction) {
      if (other === candidate) continue;
      const reasons = matches.get(other) ?? [];
      matches.set(other, [...reasons, 'SAME_TRANSACTION']);
    }
    draft.duplicates = [...matches].map(([other, reasons]) => ({
      id: other.id,
      documentId: other.documentId,
      origin: origin(other, documentId),
      reasons,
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

/** 比對重複、轉帳及退款。只讀本批與取得權限的既有交易。 */
import type { BatchScope, DraftValues, SourceRow } from './import-staging.types';
import { absolute, money } from './import-reconciliation-amounts';
import { posted, transferDateValues, undone } from './import-reconciliation-drafts';
import { taiwanDay } from './import-recognition-day';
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

export function sameMerchant(left?: string, right?: string): boolean {
  const name = normalize(left);
  return name !== '' && name === normalize(right);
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
export function findCandidates(
  drafts: CheckedDraft[],
  history: ReconciliationReference[],
  resolved: ReadonlySet<string> = new Set(),
) {
  const byReference = new Map<string, Candidate[]>();
  const bySource = new Map<string, Candidate[]>();
  const byAmountDate = new Map<string, Candidate[]>();
  const manualByMerchantDate = new Map<string, Candidate[]>();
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
  }
  for (const entry of history) {
    if (entry.transferAccountId || entry.transferEvidence) continue;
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
        const merchantMatches = sameMerchant(candidate.merchant, other.merchant);
        if (data.kind === 'TRANSFER') {
          // 保留轉帳原有的收支查重條件，避免改變轉帳審核與連結。
          if (
            other.usage !== undefined ||
            date !== candidate.date ||
            date !== other.date ||
            !(merchantMatches || other.pastImport)
          )
            continue;
        } else if (
          other.usage === 'refunds' ||
          (other.documentId === documentId && !merchantMatches)
        )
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
    draft.duplicates = [
      ...draft.duplicates,
      ...[...matches].map(([other, match]) => ({
        id: other.id,
        documentId: other.documentId,
        origin: origin(other, documentId),
        ...match,
      })),
    ];
    if (matches.size && !draft.decision) draft.issues.set('POSSIBLE_DUPLICATE', 'DUPLICATE');

    if (data.kind === 'REFUND' && amount !== undefined && amount > 0n && data.date) {
      const candidates = purchases.get(merchantKey(candidate)) ?? [];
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
  }

  findTransferCandidates(drafts, resolved);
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

export const transferWindow = 5;

export function transferDays(values: DraftValues): number[] {
  return [
    ...new Set(
      reconciliationDates(values).flatMap((date) => {
        const inTaiwan =
          date.includes('T') && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(date) ? date + '+08:00' : date;
        const time = Date.parse(inTaiwan);
        return Number.isFinite(time) && !date.startsWith('0000') ? [taiwanDay(time)] : [];
      }),
    ),
  ];
}

export function transferDayGap(left: readonly number[], right: readonly number[]): number {
  let minimum = Infinity;
  for (const a of left) for (const b of right) minimum = Math.min(minimum, Math.abs(a - b));
  return minimum;
}

export function canPair(from: CheckedDraft, to: CheckedDraft): boolean {
  return (
    (from.data.kind === 'TRANSFER' || to.data.kind === 'TRANSFER') &&
    !from.isReceipt &&
    !to.isReceipt &&
    from.amount !== undefined &&
    from.amount < 0n &&
    to.amount === -from.amount &&
    !!from.data.currency &&
    from.data.currency === to.data.currency &&
    !!from.data.accountId &&
    !!to.data.accountId &&
    !from.issues.has('ACCOUNT_REQUIRED') &&
    !to.issues.has('ACCOUNT_REQUIRED') &&
    from.data.accountId !== to.data.accountId &&
    (!from.data.transferAccountId || from.data.transferAccountId === to.data.accountId) &&
    (!to.data.transferAccountId || to.data.transferAccountId === from.data.accountId) &&
    transferDayGap(
      transferDays(transferDateValues(from.data)),
      transferDays(transferDateValues(to.data)),
    ) <= transferWindow
  );
}

/** 先按幣別、金額及帳戶分組，再建立組內日期查詢。 */
function findTransferCandidates(drafts: CheckedDraft[], resolved: ReadonlySet<string>): void {
  if (!drafts.some(({ data }) => data.kind === 'TRANSFER' && !resolved.has(data.id))) return;
  type DayIndex = Map<number, Map<string, CheckedDraft[]>>;
  const all = new Map<string, DayIndex>();
  const transfers = new Map<string, DayIndex>();
  const dateCache = new Map<string, number[]>();
  const eligible = drafts.flatMap((draft) => {
    const { data, amount } = draft;
    if (
      posted(draft) ||
      draft.decision === 'SKIP' ||
      draft.isReceipt ||
      resolved.has(data.id) ||
      !amount ||
      !data.currency ||
      !data.accountId ||
      draft.issues.has('ACCOUNT_REQUIRED')
    )
      return [];
    const values = transferDateValues(data);
    const dateKey = JSON.stringify([values.date, values.purchaseDate, values.postingDate]);
    let days = dateCache.get(dateKey);
    if (!days) {
      days = transferDays(values);
      dateCache.set(dateKey, days);
    }
    const key = JSON.stringify([data.currency, String(amount)]);
    return [{ draft, days, key, amount, account: data.accountId }];
  });
  const byAmount = new Map<string, Map<string, typeof eligible>>();
  for (const item of eligible) {
    const accounts = byAmount.get(item.key) ?? new Map<string, typeof eligible>();
    byAmount.set(item.key, accounts);
    put(accounts, item.account, item);
  }
  for (const [key, accounts] of byAmount) {
    const allDays: DayIndex = new Map();
    const markedDays: DayIndex = new Map();
    for (const [account, items] of accounts) {
      for (const { draft, days } of items) {
        const indexes = draft.data.kind === 'TRANSFER' ? [allDays, markedDays] : [allDays];
        for (const index of indexes) {
          for (const day of days) {
            const dated = index.get(day) ?? new Map<string, CheckedDraft[]>();
            index.set(day, dated);
            put(dated, account, draft);
          }
        }
      }
    }
    all.set(key, allDays);
    if (markedDays.size) transfers.set(key, markedDays);
  }
  for (const { draft, days, amount, account } of eligible) {
    const { data } = draft;
    const index = data.kind === 'TRANSFER' ? all : transfers;
    const group = index.get(JSON.stringify([data.currency, String(-amount)]));
    if (!group) continue;
    const matches = new Map<string, number>();
    for (const day of days) {
      for (let delta = -transferWindow; delta <= transferWindow; delta++) {
        for (const [otherAccount, rows] of group.get(day + delta) ?? []) {
          if (
            otherAccount === account ||
            (data.transferAccountId && data.transferAccountId !== otherAccount)
          )
            continue;
          for (const other of rows) {
            if (other.data.transferAccountId && other.data.transferAccountId !== account) continue;
            matches.set(
              other.data.id,
              Math.min(Math.abs(delta), matches.get(other.data.id) ?? Infinity),
            );
          }
        }
      }
    }
    draft.transfers = [...matches]
      .sort(([a, gapA], [b, gapB]) => gapA - gapB || (a < b ? -1 : a > b ? 1 : 0))
      .map(([id]) => id);
  }
}

/** 從本人付款的交易列還原查重金額，保留原收支供退款核對。 */
import type { Prisma, TransactionType } from '../generated/prisma/client';
import { currencyDigits } from './import-reconciliation-amounts';
import type { ReconciliationReference } from './import-reconciliation.types';
import type { BatchScope } from './import-staging.types';

export function postingCandidateFields({ ledgerId }: BatchScope) {
  return {
    id: true,
    creatorId: true,
    accountId: true,
    toAccountId: true,
    amount: true,
    date: true,
    type: true,
    title: true,
    updatedAt: true,
    category: { select: { ledgerId: true, name: true } },
    ledgerSplit: { select: { id: true } },
    settlement: { select: { id: true } },
    splitId: true,
    split: {
      select: {
        ownerId: true,
        ledgerId: true,
        accountId: true,
        type: true,
        total: true,
        date: true,
        title: true,
        deletedAt: true,
        payerCounterpartyId: true,
        category: { select: { ledgerId: true, name: true } },
        _count: { select: { transactions: { where: { ledgerId, deletedAt: null } } } },
      },
    },
    mergeId: true,
    mergedFromId: true,
    merge: { select: { userId: true } },
    differenceOfId: true,
    difference: { select: { id: true, deletedAt: true } },
    debtEntry: { select: { deletedAt: true } },
    importGroupLinks: {
      where: { ledgerId, disposition: 'CREATED' },
      select: { groupId: true },
      take: 1,
    },
    _count: {
      select: {
        importGroupLinks: {
          // 改付款人或搬帳本不會把匯入交易變成手動支出。
          where: { disposition: 'CREATED' },
        },
      },
    },
  } satisfies Prisma.TransactionSelect;
}

type CandidateRow = Prisma.TransactionGetPayload<{
  select: ReturnType<typeof postingCandidateFields>;
}>;

interface RestoredPayment {
  anchor: CandidateRow;
  rows: readonly CandidateRow[];
  amount: bigint;
  title?: string | null;
  categoryName?: string;
}

const isIncome = (type: TransactionType): boolean =>
  type === 'INCOME' || type === 'BORROW' || type === 'COLLECT';
const isOrdinary = (type: TransactionType): boolean => type === 'EXPENSE' || type === 'INCOME';
const signed = ({ amount, type }: CandidateRow): bigint =>
  BigInt(amount) * (isIncome(type) ? 1n : -1n);
const dateKey = (date: Date): string => date.toISOString().slice(0, 10);

function samePayment(
  rows: readonly CandidateRow[],
  anchor: CandidateRow,
  uploaderId: string,
): boolean {
  return (
    anchor.accountId !== null &&
    rows.every(
      (row) =>
        row.accountId === anchor.accountId &&
        row.toAccountId === null &&
        dateKey(row.date) === dateKey(anchor.date) &&
        row.creatorId === uploaderId &&
        row.debtEntry?.deletedAt == null &&
        row.amount > 0,
    )
  );
}

function restoredPayments(rows: readonly CandidateRow[], scope: BatchScope): RestoredPayment[] {
  const splits = new Map<string, CandidateRow[]>();
  const merges = new Map<string, CandidateRow[]>();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const payments: RestoredPayment[] = [];
  for (const row of rows) {
    if (row.splitId || (row.mergeId && row.mergedFromId)) {
      const groups = row.splitId ? splits : merges;
      const key = row.splitId ?? JSON.stringify([row.mergeId, row.mergedFromId]);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    } else if (row.differenceOfId) {
      const parent = byId.get(row.differenceOfId);
      if (
        !parent ||
        parent.difference?.id !== row.id ||
        parent.difference.deletedAt ||
        (parent.type !== 'REPAY' && parent.type !== 'COLLECT') ||
        !isOrdinary(row.type) ||
        !samePayment([parent, row], parent, scope.uploaderId)
      )
        continue;
      const amount = signed(parent) + signed(row);
      const directionMatches = isIncome(parent.type) ? amount > 0n : amount < 0n;
      if (directionMatches) payments.push({ anchor: parent, rows: [parent, row], amount });
    }
  }

  for (const group of splits.values()) {
    const anchor = group.find(({ type }) => isOrdinary(type)) ?? group[0]!;
    const { split } = anchor;
    if (
      !split ||
      split.deletedAt ||
      split.ownerId !== scope.uploaderId ||
      split.ledgerId !== scope.ledgerId ||
      split.payerCounterpartyId ||
      split.accountId !== anchor.accountId ||
      dateKey(split.date) !== dateKey(anchor.date) ||
      split._count.transactions !== group.length ||
      !samePayment(group, anchor, scope.uploaderId)
    )
      continue;
    const debtType = split.type === 'EXPENSE' ? 'LEND' : 'BORROW';
    if (group.some(({ type }) => type !== split.type && type !== debtType)) continue;
    const amount = group.reduce((total, row) => total + signed(row), 0n);
    if (amount === BigInt(split.total) * (split.type === 'INCOME' ? 1n : -1n))
      payments.push({
        anchor,
        rows: group,
        amount,
        title: split.title,
        categoryName: split.category.ledgerId === scope.ledgerId ? split.category.name : undefined,
      });
  }

  for (const group of merges.values()) {
    if (group.length === 1) {
      const [only] = group;
      // 合併收款來自結清全額。再次退出共用帳本可能只帶走借出或借入的代墊列。
      if (
        only?.type === 'COLLECT' &&
        only.merge?.userId === scope.uploaderId &&
        samePayment(group, only, scope.uploaderId)
      )
        payments.push({ anchor: only, rows: group, amount: signed(only) });
      continue;
    }
    // 退出共用帳本時，一筆原交易最多產生 1 筆收支與 1 筆代墊。
    if (group.length !== 2) continue;
    const share = group.find(({ type }) => isOrdinary(type));
    if (
      !share ||
      share.merge?.userId !== scope.uploaderId ||
      !samePayment(group, share, scope.uploaderId)
    )
      continue;
    const advance = group.find((row) => row !== share)!;
    if (advance.type === (share.type === 'EXPENSE' ? 'LEND' : 'BORROW'))
      payments.push({ anchor: share, rows: group, amount: signed(share) + signed(advance) });
  }
  return payments;
}

export function postingDuplicateReferences(
  rows: readonly CandidateRow[],
  scope: BatchScope,
  currency: string,
): ReconciliationReference[] {
  const digits = currencyDigits(currency);
  if (digits === undefined) return [];
  const units = 10n ** BigInt(digits);
  function reference(row: CandidateRow, amount: bigint): ReconciliationReference | undefined {
    const minor = amount * units;
    if (!row.accountId || minor % 100n !== 0n) return;
    return {
      id: row.id,
      origin: 'EXISTING',
      ledgerId: scope.ledgerId,
      visibleTo: scope.uploaderId,
      accountId: row.accountId,
      transferAccountId: row.toAccountId ?? undefined,
      date: dateKey(row.date),
      currency,
      merchant: row.title ?? undefined,
      categoryName: row.category?.ledgerId === scope.ledgerId ? row.category.name : undefined,
      transactionType: row.type,
      amountMinor: (minor / 100n).toString(),
      pastImport: row.importGroupLinks.length ? true : undefined,
    };
  }

  const restored = restoredPayments(rows, scope);
  const restoredIds = new Set(restored.flatMap(({ rows }) => rows.map(({ id }) => id)));
  const references: ReconciliationReference[] = [];
  for (const row of rows) {
    const candidate = reference(row, signed(row));
    if (!candidate) continue;
    if (isOrdinary(row.type) || row.type === 'TRANSFER') {
      // 一般收支可由別人代記。查詢已限定付款帳戶屬於本人。
      if (restoredIds.has(row.id)) candidate.usage = 'refunds';
      else if (
        row.type === 'EXPENSE' &&
        row._count.importGroupLinks === 0 &&
        !row.splitId &&
        !row.ledgerSplit &&
        !row.settlement &&
        !row.mergeId &&
        !row.differenceOfId &&
        !row.debtEntry
      )
        candidate.manualExpense = true;
      references.push(candidate);
    } else if (
      row.creatorId === scope.uploaderId &&
      !row.splitId &&
      !row.mergeId &&
      !row.differenceOfId &&
      !restoredIds.has(row.id) &&
      (!row.difference || row.difference.deletedAt) &&
      row.debtEntry?.deletedAt == null
    ) {
      references.push({ ...candidate, usage: 'duplicates' });
    }
  }
  for (const payment of restored) {
    const candidate = reference(payment.anchor, payment.amount);
    if (candidate)
      references.push({
        ...candidate,
        usage: 'duplicates',
        merchant: payment.title?.trim() ? payment.title : candidate.merchant,
        categoryName: payment.categoryName ?? candidate.categoryName,
      });
  }
  return references;
}

/** 將後端核對結果整理成桌機顯示資料。金額與選取以核對結果為準。 */
import { AppException } from '../common/exceptions/app.exception';
import { trimImportDescription } from './import-description';
import { requiresIndividualReview } from './import-individual-review';
import { hasTransferIndicators } from './import-reconciliation-drafts';
import type { ReviewViewScope } from './import-review-view.types';
import { currencyDigits, integer, money as exactMoney } from './import-reconciliation-amounts';
import type {
  DuplicateCandidate,
  MoneyAmount,
  ReviewRow,
  RowPointer,
} from './import-reconciliation.types';
import type { SourceRow } from './import-staging.types';
import type { ImportReviewSession } from './import-review-session';
import type { SessionReviewRow, SessionSelectionSummary } from './import-review-session.types';
import { reviewReasons } from './import-review-reasons';
import type { ReceiptReview } from './import-review-receipt';

export const filters = {
  all: 'ALL',
  ready: 'READY',
  missing: 'NEEDS_DATA',
  duplicate: 'DUPLICATE',
  match: 'NEEDS_MATCH',
  issue: 'RECONCILIATION_ISSUE',
  skipped: 'SKIPPED',
  booked: 'POSTED',
  undone: 'UNDONE',
} as const;

const filterLabels = {
  all: '全部',
  ready: '可確認',
  missing: '待補資料',
  duplicate: '疑似重複',
  match: '待配對',
  issue: '核對異常',
  skipped: '已略過',
  booked: '已入帳',
  undone: '已撤銷',
};

type Scope = ReviewViewScope;
export type DesktopReview = Awaited<ReturnType<ImportReviewSession['preview']>>;
export const PAGE_SIZE = 12;

export function reviewPage(scope: Scope) {
  return {
    filter: filters[scope.filter],
    documentId: scope.documentId || undefined,
    page: scope.page,
    limit: PAGE_SIZE,
  };
}

export const staleDesktop = () =>
  new AppException(409, 'IMPORT_VERSION_CONFLICT', '匯入進度已變更，請重新預覽');
export const invalidDesktop = (message: string) =>
  new AppException(400, 'VALIDATION_FAILED', message);

export function rowId({ documentId, ordinal }: RowPointer): string {
  return `${documentId}:${ordinal}`;
}

export function sourceTitle(source: SourceRow): string {
  return source.reference.trim() || `來源第 ${source.ordinal} 列`;
}

export function reviewRowTitle(row: ReviewRow, paired = false): string {
  const draft = row.drafts[0];
  if (paired && draft?.kind === 'TRANSFER')
    return draft.merchant ?? (row.source.description?.trim() || sourceTitle(row.source));
  return row.title;
}

export function displayMoney(value: Partial<MoneyAmount>) {
  const { currency, amountMinor } = value;
  const minor = integer(amountMinor);
  const decimalPlaces = currencyDigits(currency);
  if (minor === undefined || currency === undefined || decimalPlaces === undefined) return null;
  return { currency, minor: String(minor), decimalPlaces };
}

function totalMoney(currency: string, minor: string) {
  return { currency, minor, decimalPlaces: currencyDigits(currency)! };
}

export function decimalAmount(currency: string, input: string, negative: boolean): string {
  const digits = currencyDigits(currency);
  const value = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(input);
  if (!value || digits === undefined || (value[2]?.length ?? 0) > digits)
    throw invalidDesktop('請輸入符合幣別精度的金額');
  const minor = value[1]! + (value[2] ?? '').padEnd(digits, '0');
  return String(BigInt(minor) * (negative ? -1n : 1n));
}

function decimalText(value: ReturnType<typeof displayMoney>): string {
  if (!value) return '';
  const digits = value.minor.replace(/^-/, '').padStart(value.decimalPlaces + 1, '0');
  if (value.decimalPlaces === 0) return digits;
  return `${digits.slice(0, -value.decimalPlaces)}.${digits.slice(-value.decimalPlaces)}`;
}

const duplicateTypeLabels = {
  EXPENSE: '支出',
  INCOME: '收入',
  TRANSFER: '轉帳',
  LEND: '借出',
  BORROW: '借入',
  COLLECT: '收款',
  REPAY: '還款',
};

function describeTransaction(
  review: DesktopReview,
  details: DuplicateCandidate['details'],
): string {
  const amount = displayMoney(details);
  const direction = amount?.minor.startsWith('-') ? '支出' : '收入';
  const category =
    details.categoryId &&
    review.matching.categoryOptions.find(({ id }) => id === details.categoryId);
  const typeName = details.transactionType && duplicateTypeLabels[details.transactionType];
  const name =
    details.merchant?.trim() ||
    details.categoryName ||
    (category ? category.name : undefined) ||
    typeName ||
    direction;
  return [
    details.date || '日期未明',
    name,
    amount ? `${direction} ${amount.currency} ${decimalText(amount)}` : '金額未明',
  ].join(' · ');
}

function describeDuplicate(
  review: DesktopReview,
  { details, reasons }: DuplicateCandidate,
): string {
  const reference = describeTransaction(review, details);
  return reasons.includes('DIFFERENT_AMOUNT') ? `${reference} · 金額不同，可能漏記代付` : reference;
}

function sourcePositions({ positions }: SourceRow, showRegion = false): string[] {
  return positions.map((position) => {
    if ('sheet' in position) return `${position.sheet}・第 ${position.row} 列`;
    if ('row' in position) return `第 ${position.page} 頁・第 ${position.row} 列`;
    const { x, y, width, height } = position.region;
    return showRegion
      ? `第 ${position.page} 頁・左 ${x}、上 ${y}、寬 ${width}、高 ${height}`
      : `第 ${position.page} 頁・影像標記區`;
  });
}

function receiptView(
  review: DesktopReview,
  documentId: string,
  receipt: ReceiptReview,
  draft: SessionReviewRow['drafts'][number] | undefined,
) {
  const idOf = (ordinal: number) => rowId({ documentId, ordinal });
  const source = (row: SourceRow) => ({
    id: idOf(row.ordinal),
    title: sourceTitle(row),
    positions: sourcePositions(row, true),
    money: exactMoney(row) === undefined ? null : displayMoney(row),
  });
  return {
    mode: receipt.mode ?? null,
    date: draft?.date ?? '',
    merchant: trimImportDescription(draft?.merchant, 100),
    paid: receipt.paid ? source(receipt.paid) : null,
    items: receipt.items.map((row) => ({ ...source(row), categoryId: row.categoryId ?? null })),
    adjustments: receipt.adjustments.map((row) => ({
      ...source(row),
      itemId: row.itemOrdinal === undefined ? null : idOf(row.itemOrdinal),
      kind: row.kind,
    })),
    categories: review.matching.categoryOptions
      .filter(({ type }) => type === 'EXPENSE')
      .map(({ id, name }) => ({ id, name })),
    difference: receipt.difference ? displayMoney(receipt.difference) : null,
    plannedEntries: receipt.plannedEntries,
    canEdit: receipt.canEdit,
    issues: receipt.issues,
  };
}

export function rowType(draft: SessionReviewRow['drafts'][number] | undefined) {
  if (!draft) return null;
  if (draft.kind) return draft.kind;
  if (hasTransferIndicators(draft)) return 'TRANSFER';
  if (draft.issueCodes.includes('RECOGNIZED_FEE_DIRECTION')) return 'FEE';
  if (
    draft.issueCodes.some((code) =>
      ['TABLE_DIRECTION_UNKNOWN', 'TABLE_DIRECTION_CONFLICT'].includes(code),
    )
  )
    return null;
  const amount = integer(draft.amountMinor);
  return !amount ? null : amount < 0n ? 'EXPENSE' : 'INCOME';
}

function canEditReviewRow(row: ReviewRow, receipt: boolean) {
  return (
    !receipt &&
    row.drafts.length === 1 &&
    !row.exclusion &&
    row.status !== 'POSTED' &&
    row.status !== 'UNDONE'
  );
}

export function canSetReviewRowType(row: ReviewRow, receipt: boolean) {
  return canEditReviewRow(row, receipt) && row.status !== 'SKIPPED';
}

export function reviewRowView(review: DesktopReview, row: SessionReviewRow) {
  const draft = row.drafts[0];
  const source = displayMoney(row.source);
  const money = draft ? displayMoney(draft) : source;
  const status = Object.entries(filters).find(([, value]) => value === row.status)?.[0] ?? 'issue';
  const account = review.matching.accountOptions.find(({ id }) => id === draft?.accountId);
  const category = review.matching.categoryOptions.find(({ id }) => id === draft?.categoryId);
  const receipt = review.receipts.get(row.documentId);
  const receiptAnchor = receipt?.anchor === row.ordinal ? receipt : undefined;
  const transfer = review.transferRows.get(rowId(row));
  const paired = !!transfer?.transfer?.otherDraftId;
  const type = receipt ? 'EXPENSE' : rowType(draft);
  const signed = integer(draft ? draft.amountMinor : row.source.amountMinor);
  const flow = receipt
    ? ('OUT' as const)
    : signed
      ? signed < 0n
        ? ('OUT' as const)
        : ('IN' as const)
      : type === 'EXPENSE' || type === 'FEE'
        ? ('OUT' as const)
        : type === 'INCOME' || type === 'REFUND'
          ? ('IN' as const)
          : null;
  const editable = canEditReviewRow(row, !!receipt);
  const canSetType = canSetReviewRowType(row, !!receipt);
  // 失效的複核會擋住入帳，即使總額相符也須能重做。其他決定的衝突不受影響。
  const staleReview = review.decisionConflicts.some(
    (decision) =>
      decision.kind === 'REVIEWED' &&
      decision.documentId === row.documentId &&
      decision.draftId === draft?.id,
  );
  return {
    id: rowId(row),
    documentId: row.documentId,
    title: reviewRowTitle(row, paired),
    status,
    date: draft?.date ?? '',
    amount: decimalText(money),
    money,
    sourceMoney: source,
    direction: draft?.kind === 'TRANSFER' ? '轉帳' : flow === 'OUT' ? '支出' : '收入',
    type,
    flow,
    canSetType,
    typeConfirmationRequired:
      canSetType &&
      row.issues.some((issue) =>
        [
          'RECOGNIZED_REFUND_REVIEW',
          'RECOGNIZED_FEE_DIRECTION',
          'TABLE_DIRECTION_UNKNOWN',
        ].includes(issue),
      ),
    refundReferences: row.refundCandidates.map((candidate) => {
      const details = review.refundDetails.get(candidate.id);
      return details
        ? { ...candidate, reference: describeTransaction(review, details) }
        : candidate;
    }),
    account: account?.name ?? '',
    accountId: account?.id,
    transferAccountId: review.accountChoices.get(rowId(row)),
    ...transfer,
    groupMembers: review.groupMembers.get(rowId(row))?.map((member) => ({
      id: rowId(member),
      documentId: member.documentId,
      title: reviewRowTitle(member, paired) || sourceTitle(member.source),
    })),
    category: category?.name ?? '',
    positions: sourcePositions(row.source),
    reasons: reviewReasons(
      receipt
        ? row.issues.map((issue) =>
            issue === 'TOTAL_UNAVAILABLE' ? 'RECEIPT_PAID_REQUIRED' : issue,
          )
        : row.issues,
      receiptAnchor ? undefined : row.exclusion,
    ),
    selection: row.selectable.allFiltered ? 'bulk' : row.selectable.explicit ? 'explicit' : 'none',
    selected: row.selected,
    canEdit: editable,
    canSkip: editable || !!(receiptAnchor?.draftId && !receiptAnchor.claimed),
    canReviewIndividually: editable && (staleReview || row.issues.some(requiresIndividualReview)),
    duplicateReference:
      row.duplicates.map((duplicate) => describeDuplicate(review, duplicate)).join('、') || null,
    keepDuplicate: false,
    group: (row.groupSize ?? 0) > 1 ? `整組 ${row.groupSize} 列，請一起核對` : null,
    staged: true,
    settlementCurrency:
      money?.currency !== review.ledgerCurrency ? review.ledgerCurrency : undefined,
    settlement: decimalText(draft?.settlement ? displayMoney(draft.settlement) : null),
    statementTotal: '',
    statementReason: '',
    ...(receiptAnchor && {
      receipt: receiptView(review, row.documentId, receiptAnchor, draft),
      ...(receiptAnchor.draftId && { draftId: receiptAnchor.draftId }),
    }),
  };
}

export function summaryView(summary: SessionSelectionSummary, scope: Scope) {
  const { counts, entries, totals } = summary;
  const transfers = new Map<string, bigint>();
  const entryCounts = new Map<string, number>();
  for (const entry of entries) {
    entryCounts.set(entry.currency, (entryCounts.get(entry.currency) ?? 0) + 1);
    if (entry.kind === 'TRANSFER') {
      const amount = BigInt(entry.amountMinor);
      transfers.set(
        entry.currency,
        (transfers.get(entry.currency) ?? 0n) + (amount < 0n ? -amount : amount),
      );
    }
  }
  const byCurrency = new Map(totals.map((total) => [total.currency, total]));
  return {
    scope: filterLabels[scope.filter],
    selected: counts.drafts,
    remaining: counts.remainingDrafts,
    sourceRows: counts.sourceRows,
    drafts: counts.drafts,
    expected: counts.plannedEntries,
    links: counts.linkOnly,
    totals: [...entryCounts]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, count]) => ({
        currency,
        count,
        income: totalMoney(currency, byCurrency.get(currency)?.incomeMinor ?? '0'),
        expense: totalMoney(
          currency,
          byCurrency.get(currency)?.expenseMinor.replace(/^-/, '') ?? '0',
        ),
        transfer: totalMoney(currency, String(transfers.get(currency) ?? 0n)),
      })),
    accounts: summary.proposals.filter(({ kind }) => kind === 'ACCOUNT').map(({ name }) => name),
    categories: summary.proposals.filter(({ kind }) => kind === 'CATEGORY').map(({ name }) => name),
  };
}

export function filterCounts(review: DesktopReview) {
  return Object.fromEntries(
    Object.entries(filters).map(([key, code]) => [
      key,
      code === 'ALL' ? review.allCount : review.filterCounts[code],
    ]),
  );
}

export function batchLabel(id: string): string {
  return `匯入批次 ${id.slice(0, 8)}`;
}

/** 合併使用者修正並檢查草稿是否能產生預覽。 */
import type { DraftValues, MatchRole, SourceRow } from './import-staging.types';
import {
  absolute,
  currencyDigits,
  exactTransactionAmount,
  integer,
  isReceiptPaidSource,
  money,
  validTransactionAmount,
} from './import-reconciliation-amounts';
import type {
  CheckedDraft,
  ReconciliationAccess,
  ReconciliationDocument,
  ReconciliationDraft,
  ReconciliationOptions,
  ReviewedDraft,
  ReviewStatus,
} from './import-reconciliation.types';
import { categoryTypeByKind } from './import-reconciliation.types';
import type { ReviewReason } from './import-review-reasons';

function validDate(date?: string): date is string {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function effectiveValues(
  recognized: DraftValues,
  correction?: DraftValues,
  saved?: DraftValues,
): DraftValues {
  const values = { ...recognized, ...saved, ...correction };
  // 人工更正的日期優先。另填的第三個日期不應標成原消費日或入帳日。
  let dateBasis = values.dateBasis ?? (values.purchaseDate ? 'PURCHASE' : undefined);
  if (correction?.date !== undefined && !correction.dateBasis) {
    const purchase = correction.date === values.purchaseDate;
    const posting = correction.date === values.postingDate;
    if (!purchase) dateBasis = posting ? 'POSTING' : undefined;
    else if (!posting) dateBasis = 'PURCHASE';
  }
  return {
    purchaseDate: values.purchaseDate,
    postingDate: values.postingDate,
    currency: values.currency,
    amountMinor: values.amountMinor,
    dateBasis,
    date:
      dateBasis === 'PURCHASE'
        ? values.purchaseDate
        : dateBasis === 'POSTING'
          ? values.postingDate
          : values.date,
    minorUnitDigits: values.minorUnitDigits ?? currencyDigits(values.currency),
  };
}

export function selectedMatchId(
  draft: ReconciliationDraft,
  role: MatchRole,
  kind: string,
): string | undefined {
  const matches = draft.matches?.filter((entry) => entry.role === role && entry.selected);
  if (matches?.length === 1 && matches[0]?.targetKind === kind) return matches[0].targetId;
}

function correctedDateOrder(
  data: ReviewedDraft,
  recognized: DraftValues,
  corrected: DraftValues,
): boolean {
  const { date, dateBasis } = data;
  const original = effectiveValues(recognized);
  if (!validDate(date) || date === original.date) return false;
  if (!corrected.dateBasis && corrected.date === date) return true;
  const field = dateBasis === 'PURCHASE' ? 'purchaseDate' : 'postingDate';
  return dateBasis !== undefined && corrected[field] === date && original[field] !== date;
}

function reportedIssues(
  draft: CheckedDraft,
  original: DraftValues,
  corrected: DraftValues,
  matched: boolean,
  confirmedKind?: ReviewedDraft['kind'],
): void {
  const { data, amount, issues } = draft;
  for (const code of data.issueCodes) {
    if (
      ((code === 'RECOGNIZED_PAYMENT_MATCH' || code === 'RECOGNIZED_TRANSFER_MATCH') &&
        data.kind === 'TRANSFER') ||
      code === 'RECOGNIZED_FEE' ||
      code === 'RECOGNIZED_CONTINUATION' ||
      (confirmedKind &&
        [
          'RECOGNIZED_PAYMENT_MATCH',
          'RECOGNIZED_TRANSFER_MATCH',
          'TABLE_TRANSFER_REVIEW',
          'TABLE_TRANSFER_ACCOUNT_INVALID',
          'TABLE_DIRECTION_CONFLICT',
          ...(confirmedKind !== 'TRANSFER'
            ? ['RECOGNIZED_REFUND_REVIEW', 'RECOGNIZED_FEE_DIRECTION', 'TABLE_DIRECTION_UNKNOWN']
            : []),
        ].includes(code)) ||
      (code === 'RECOGNIZED_FEE_DIRECTION' &&
        data.kind !== 'TRANSFER' &&
        corrected.amountMinor !== undefined &&
        amount !== undefined &&
        amount < 0n)
    )
      continue;
    if (code === 'MISSING_DRAFT_VALUE') continue; // 依修正後的日期及金額重算。
    if ((code === 'TABLE_MATCH_REQUIRED' || code === 'MATCH_SELECTION_CHANGED') && matched)
      continue;
    if (
      code === 'TABLE_TRANSFER_REVIEW' &&
      matched &&
      data.kind === 'TRANSFER' &&
      data.transferAccountId
    )
      continue; // 轉帳仍須通過兩端與人工複核檢查。
    if (
      code === 'TABLE_DATE_ORDER_REVIEW'
        ? correctedDateOrder(data, original, corrected)
        : code.startsWith('TABLE_DATE_') &&
          validDate(data.date) &&
          (corrected.date || corrected.dateBasis || corrected.purchaseDate || corrected.postingDate)
    )
      continue;
    if (
      code.startsWith('TABLE_AMOUNT_') &&
      amount !== undefined &&
      corrected.amountMinor !== undefined
    )
      continue;
    if (
      [
        'TABLE_CURRENCY_MISSING',
        'UNSUPPORTED_CURRENCY',
        'AMOUNT_PRECISION_MISMATCH',
        'SETTLEMENT_CURRENCY_MISMATCH',
        'AMOUNT_OUT_OF_RANGE',
      ].includes(code)
    )
      continue;
    const status: ReviewStatus =
      code.includes('MATCH') && code !== 'AMOUNT_PRECISION_MISMATCH' ? 'NEEDS_MATCH' : 'NEEDS_DATA';
    // 舊暫存可帶入既有辨識代碼，桌機會為未知值提供通用中文。
    issues.set(code as ReviewReason, status);
  }
}

/** 只有尚未確認種類的草稿採用來源的轉帳線索。 */
export function hasTransferIndicators(draft: ReviewedDraft): boolean {
  if (draft.kind) return draft.kind === 'TRANSFER';
  return (
    !!draft.transferAccountId ||
    draft.issueCodes.some((code) =>
      [
        'RECOGNIZED_PAYMENT_MATCH',
        'RECOGNIZED_TRANSFER_MATCH',
        'TABLE_TRANSFER_REVIEW',
        'TABLE_TRANSFER_ACCOUNT_INVALID',
        'TABLE_DIRECTION_CONFLICT',
      ].includes(code),
    )
  );
}

/** 退款方向以辨識的原值核對，人工更正不能消除原有的負號。 */
export function hasNegativeRecognizedRefund(
  draft: ReconciliationDraft,
  sourceRows: readonly SourceRow[],
): boolean {
  if (!draft.issueCodes.includes('RECOGNIZED_REFUND_REVIEW')) return false;
  const amount = integer((draft.recognized ?? draft).amountMinor);
  return (
    (amount ?? 0n) < 0n ||
    sourceRows.some(
      ({ ordinal, amountMinor }) =>
        draft.sourceOrdinals.includes(ordinal) && (integer(amountMinor) ?? 0n) < 0n,
    )
  );
}

/** 查詢既有交易與逐列核對共用同一份套用修正後的值。 */
export function reviewDraftValues(
  draft: ReconciliationDraft,
  options: ReconciliationOptions,
): ReviewedDraft {
  const correction = options.corrections?.[draft.id];
  const { matchingTransfer, ...sourceDraft } = draft;
  const data: ReviewedDraft = {
    ...sourceDraft,
    ...effectiveValues(draft.recognized ?? draft, correction, draft.correction),
    correction: { ...draft.correction, ...correction },
    accountId: selectedMatchId(draft, 'ACCOUNT', 'ACCOUNT'),
    categoryId: selectedMatchId(draft, 'CATEGORY', 'CATEGORY'),
    transferAccountId: selectedMatchId(draft, 'TRANSFER_ACCOUNT', 'ACCOUNT'),
    ...options.details?.[draft.id],
  };
  if (!data.kind && (matchingTransfer || hasTransferIndicators(data))) data.kind = 'TRANSFER';
  if (options.details?.[draft.id]?.kind && data.kind !== 'TRANSFER') delete data.transferAccountId;
  if (!data.kind && draft.issueCodes.includes('RECOGNIZED_REFUND_REVIEW')) data.kind = 'REFUND';
  if (!data.kind && draft.issueCodes.includes('RECOGNIZED_FEE')) data.kind = 'FEE';
  return data;
}

type DatedDraft = Pick<
  ReviewedDraft,
  'date' | 'purchaseDate' | 'postingDate' | 'dateBasis' | 'correction' | 'recognized'
>;

/** 直接更正日期時，轉帳候選只保留未被取代的另一種日期。 */
export function transferDateValues(data: DatedDraft): DraftValues {
  if (data.correction?.date === undefined || data.dateBasis !== undefined) return data;
  const original = effectiveValues(data.recognized ?? data);
  return {
    date: data.date,
    ...(original.dateBasis !== 'PURCHASE' && { purchaseDate: data.purchaseDate }),
    ...(original.dateBasis !== 'POSTING' && { postingDate: data.postingDate }),
  };
}

export function checkDraft(
  doc: ReconciliationDocument,
  draft: ReconciliationDraft,
  rows: ReadonlyMap<number, SourceRow>,
  access: ReconciliationAccess,
  options: ReconciliationOptions,
  isReceipt: boolean,
  pairedWith?: string,
): CheckedDraft {
  const data = reviewDraftValues(draft, options);
  const explicitTransfer =
    pairedWith !== undefined ||
    (options.details?.[draft.id]?.kind === 'TRANSFER' &&
      options.details[draft.id]?.transferAccountId !== undefined);
  if (explicitTransfer) {
    data.kind = 'TRANSFER';
    data.transferAccountId = pairedWith ?? data.transferAccountId;
    delete data.categoryId;
  }
  const sources = draft.sourceOrdinals.flatMap((ordinal) => rows.get(ordinal) ?? []);
  const receipt = options.receipts?.[doc.documentId];
  // 收據的來源文字是品項或金額標籤。店名只取人工值。
  const description = isReceipt ? undefined : sources[0]?.description;
  const amount = money(data);
  const result: CheckedDraft = {
    documentId: doc.documentId,
    data,
    sources,
    merchant: (data.merchant ?? description)?.trim() || undefined,
    amount,
    isReceipt,
    issues: new Map(),
    duplicates: [],
    transfers: [],
    existingTransfers: [],
    refunds: [],
    decision: options.decisions?.[draft.id],
  };
  const issues = result.issues;
  const needsCategory =
    data.kind !== 'TRANSFER' && (!receipt || !receipt.mode || receipt.mode === 'TOTAL');
  const accountProposalId = selectedMatchId(draft, 'ACCOUNT', 'PROPOSAL');
  if (
    data.kind !== 'TRANSFER' &&
    !data.accountId &&
    accountProposalId &&
    access.accountProposalIds?.includes(accountProposalId)
  )
    data.accountProposalId = accountProposalId;
  if (
    !data.accountProposalId &&
    (!data.accountId || !access.ownedAccountIds.includes(data.accountId))
  )
    issues.set('ACCOUNT_REQUIRED', 'NEEDS_MATCH');
  if (pairedWith && !issues.has('ACCOUNT_REQUIRED'))
    data.issueCodes = data.issueCodes.filter(
      (code) => code !== 'IMPORT_MATCH_REQUIRED' && code !== 'IMPORT_MATCH_CONFLICT',
    );
  if (
    (!explicitTransfer &&
      (!options.details?.[draft.id]?.kind || data.kind === 'TRANSFER') &&
      selectedMatchId(draft, 'TRANSFER_ACCOUNT', 'PROPOSAL')) ||
    (data.transferAccountId && !access.ownedAccountIds.includes(data.transferAccountId))
  )
    issues.set('TRANSFER_ACCOUNT_REQUIRED', 'NEEDS_MATCH');
  if (needsCategory) {
    const categoryType =
      amount === undefined || amount === 0n ? undefined : amount < 0n ? 'EXPENSE' : 'INCOME';
    const categoryProposalId = selectedMatchId(draft, 'CATEGORY', 'PROPOSAL');
    if (
      !data.categoryId &&
      categoryProposalId &&
      categoryType &&
      access.categoryProposalTypes?.get(categoryProposalId) === categoryType
    )
      data.categoryProposalId = categoryProposalId;
    if (
      !data.categoryProposalId &&
      (!data.categoryId || !access.categoryIds.includes(data.categoryId))
    )
      issues.set('CATEGORY_REQUIRED', 'NEEDS_MATCH');
    else if (
      data.categoryId &&
      access.categoryTypes &&
      categoryType &&
      access.categoryTypes.get(data.categoryId) !== categoryType
    )
      issues.set('CATEGORY_DIRECTION_MISMATCH', 'NEEDS_MATCH');
  }
  reportedIssues(
    result,
    draft.recognized ?? draft,
    data.correction ?? {},
    ![...issues.values()].includes('NEEDS_MATCH'),
    explicitTransfer
      ? 'TRANSFER'
      : options.details?.[draft.id]?.kind === 'TRANSFER'
        ? undefined
        : options.details?.[draft.id]?.kind,
  );
  if (!validDate(data.date)) issues.set('DATE_REQUIRED', 'NEEDS_DATA');
  const recognizedSource = sources.filter(({ amountMinor }) => amountMinor !== undefined);
  if (!sources.length || sources.length !== draft.sourceOrdinals.length || !recognizedSource.length)
    issues.set('SOURCE_DATA_REQUIRED', 'NEEDS_DATA');
  if (
    sources.some(({ disposition }) =>
      ['pending', 'cancelled', 'clipped', 'posted'].includes(disposition),
    )
  )
    issues.set('SOURCE_NOT_POSTED', 'NEEDS_DATA');
  if (sources.some(({ disposition }) => disposition === 'overlap') && !result.decision)
    issues.set('POSSIBLE_OVERLAP', 'DUPLICATE');
  const digits = currencyDigits(data.currency);
  if (digits === undefined)
    issues.set(data.currency ? 'UNSUPPORTED_CURRENCY' : 'CURRENCY_REQUIRED', 'NEEDS_DATA');
  if (
    data.currency &&
    recognizedSource.some((source) => source.currency && source.currency !== data.currency)
  )
    issues.set('SETTLEMENT_CURRENCY_MISMATCH', 'NEEDS_DATA');
  if (
    (digits !== undefined && data.minorUnitDigits !== digits) ||
    recognizedSource.some(
      (source) =>
        source.currency === data.currency &&
        source.minorUnitDigits !== undefined &&
        source.minorUnitDigits !== digits,
    )
  )
    issues.set('AMOUNT_PRECISION_MISMATCH', 'NEEDS_DATA');
  if (amount === undefined) issues.set('AMOUNT_REQUIRED', 'NEEDS_DATA');
  else if (amount === 0n || (!access.ledgerCurrency && !validTransactionAmount(amount)))
    issues.set(amount === 0n ? 'ZERO_AMOUNT' : 'AMOUNT_OUT_OF_RANGE', 'NEEDS_DATA');
  const [source] = recognizedSource;
  if (
    !receipt &&
    amount !== undefined &&
    source &&
    !(isReceipt && isReceiptPaidSource(source)) &&
    recognizedSource.length === 1 &&
    integer(source.amountMinor) !== amount
  ) {
    const rowCorrection = options.rowCorrections?.findLast(
      ({ documentId, ordinal }) => documentId === doc.documentId && ordinal === source.ordinal,
    );
    // 草稿可更正辨識值。來源金額也經人工更正時，兩份更正須一致。
    if (data.correction?.amountMinor === undefined || rowCorrection?.amountMinor !== undefined)
      issues.set('SOURCE_AMOUNT_MISMATCH', 'NEEDS_DATA');
  }

  if (data.installment) {
    const { current, total, currentAmountMinor } = data.installment;
    if (
      !Number.isSafeInteger(current) ||
      !Number.isSafeInteger(total) ||
      current < 1 ||
      total < current ||
      amount === undefined ||
      amount >= 0n ||
      integer(currentAmountMinor) !== -amount
    )
      issues.set('INSTALLMENT_AMOUNT_UNRESOLVED', 'NEEDS_DATA');
  }
  if (data.original && (money(data.original) === undefined || amount === undefined))
    issues.set('FOREIGN_SETTLEMENT_REQUIRED', 'NEEDS_DATA');
  if (access.ledgerCurrency && amount !== undefined) {
    const settled = data.settlement
      ? money(data.settlement)
      : data.currency === access.ledgerCurrency
        ? amount
        : undefined;
    if (
      (data.settlement && data.settlement.currency !== access.ledgerCurrency) ||
      settled === undefined ||
      !exactTransactionAmount(settled, access.ledgerCurrency) ||
      amount < 0n !== settled < 0n ||
      (data.currency === access.ledgerCurrency && settled !== amount) ||
      (data.currency !== access.ledgerCurrency && receipt?.mode && receipt.mode !== 'TOTAL')
    )
      issues.set('LEDGER_SETTLEMENT_REQUIRED', 'NEEDS_DATA');
  }
  if (data.fee) {
    const fee = money(data.fee);
    if (
      data.fee.currency !== data.currency ||
      fee === undefined ||
      fee <= 0n ||
      (data.fee.included && (amount === undefined || fee > absolute(amount)))
    )
      issues.set('FEE_AMOUNT_UNRESOLVED', 'NEEDS_DATA');
  }
  if (data.kind === 'FEE' && (amount === undefined || amount >= 0n))
    issues.set('FEE_AMOUNT_UNRESOLVED', 'NEEDS_DATA');
  if (
    (data.kind === 'REFUND' && amount !== undefined && amount < 0n) ||
    ((data.kind === 'REFUND' || data.kind === 'INCOME') &&
      hasNegativeRecognizedRefund(draft, options.rowCorrections?.length ? doc.rows : sources))
  )
    issues.set('REFUND_AMOUNT_NEGATIVE', 'NEEDS_DATA');
  if (
    (data.kind === 'EXPENSE' || data.kind === 'INCOME') &&
    amount !== undefined &&
    amount !== 0n &&
    categoryTypeByKind[data.kind] !== (amount < 0n ? 'EXPENSE' : 'INCOME')
  )
    issues.set('TRANSACTION_DIRECTION_MISMATCH', 'NEEDS_DATA');
  return result;
}

export function checkFeeLink(draft: CheckedDraft, byId: ReadonlyMap<string, CheckedDraft>): void {
  const { data } = draft;
  if (!data.fee) return;
  const fee = data.fee.draftId === undefined ? undefined : byId.get(data.fee.draftId);
  if (data.fee.included) {
    if (data.fee.draftId !== undefined) {
      // 同一筆費用同時標成內含與獨立列。兩筆都保留供人工核對。
      draft.issues.set('INCLUDED_FEE_LINK_CONFLICT', 'NEEDS_DATA');
      fee?.issues.set('INCLUDED_FEE_LINK_CONFLICT', 'NEEDS_DATA');
    }
    return;
  }
  const amount = money(data.fee);
  if (fee?.data.kind === 'TRANSFER') fee.issues.set('SEPARATE_FEE_SOURCE_REQUIRED', 'NEEDS_DATA');
  if (
    !fee ||
    amount === undefined ||
    fee.data.kind !== 'FEE' ||
    fee.data.accountId !== data.accountId ||
    fee.data.currency !== data.currency ||
    fee.amount !== -amount
  )
    draft.issues.set('SEPARATE_FEE_SOURCE_REQUIRED', 'NEEDS_DATA');
}

export function independentFeeDraftIds(drafts: Iterable<Pick<ReviewedDraft, 'fee'>>): Set<string> {
  const ids = new Set<string>();
  for (const { fee } of drafts) if (fee?.draftId && !fee.included) ids.add(fee.draftId);
  return ids;
}

/** 來源曾正式入帳。撤銷後占用仍在，所以一樣不得再選取或配對。 */
export function posted(draft: CheckedDraft): boolean {
  return draft.data.status === 'POSTED' || draft.data.status === 'IMPORTED' || undone(draft);
}

/** 入帳後已撤銷。交易已不存在，不得再當成其他列的重複或轉帳對象。 */
export function undone(draft: CheckedDraft): boolean {
  return draft.data.status === 'UNDONE';
}

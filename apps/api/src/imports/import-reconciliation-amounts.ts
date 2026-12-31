/** 逐幣核對帳單及收據。所有加減均使用整數。 */
import { MAX_AMOUNT_CENTS } from '@ledger/shared';
import { reasonText } from './import-review-reasons';
import type { SourceRow } from './import-staging.types';
import type {
  CheckedDraft,
  CurrencyCheck,
  MoneyAmount,
  ReceiptControl,
  ReconciliationDocument,
  StatementControl,
} from './import-reconciliation.types';

const currencies = new Set(Intl.supportedValuesOf('currency'));
// 建立格式器較慢，核對時每列都會查詢。只保存清單內的幣別，因此筆數有上限。
const currencyDigitsCache = new Map<string, number>();
const paidLabel = /^(?:paid|(?:amount|total) paid|實(?:付|收)(?:金額|總額)?|已付(?:金額|總額)?)$/i;
const subtotalLabel = /^(?:subtotal|小計|未稅小計)$/i;

export const receiptDirectionIssue = 'RECOGNIZED_RECEIPT_DIRECTION';
export const receiptDirectionReason = reasonText[receiptDirectionIssue];

/** 收據來源使用明確的實付標籤。一般總計可能是未稅、應付或跨單合計。 */
export function isReceiptPaidSource(row: SourceRow): boolean {
  return (
    row.disposition === 'receipt-paid' ||
    ((row.disposition === 'subtotal' || row.disposition === 'keep') &&
      paidLabel.test(row.reference.normalize('NFKC').trim().replace(/\s+/g, ' ')))
  );
}

export function isReceiptComponent({ disposition }: SourceRow): boolean {
  return disposition === 'receipt-component' || disposition === 'receipt-item';
}

export function isReceiptContextRow(row: SourceRow): boolean {
  const { disposition, amountMinor, currency } = row;
  return (
    isReceiptComponent(row) ||
    (['header', 'page-footer', 'footer', 'non-transaction'].includes(disposition) &&
      amountMinor === undefined &&
      currency === undefined) ||
    (disposition === 'subtotal' && subtotalLabel.test(row.reference.normalize('NFKC').trim()))
  );
}

export function currencyDigits(currency?: string): number | undefined {
  if (!currency || !currencies.has(currency)) return;
  let digits = currencyDigitsCache.get(currency);
  if (digits === undefined) {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
    if (digits !== undefined) currencyDigitsCache.set(currency, digits);
  }
  return digits;
}

export function integer(value?: string): bigint | undefined {
  if (typeof value === 'string' && /^-?\d{1,64}$/.test(value)) return BigInt(value);
}

export function absolute(amount: bigint): bigint {
  return amount < 0n ? -amount : amount;
}

export function validTransactionAmount(amount: bigint): boolean {
  const magnitude = absolute(amount);
  return magnitude > 0n && magnitude <= BigInt(MAX_AMOUNT_CENTS);
}

/** 現有交易欄位以百分之一為單位。換算時須能整除且落在支援範圍。 */
export function exactTransactionAmount(amount: bigint, currency: string): boolean {
  const digits = currencyDigits(currency);
  if (digits === undefined) return false;
  const scale = 10n ** BigInt(digits);
  const cents = amount * 100n;
  return cents % scale === 0n && validTransactionAmount(cents / scale);
}

export function ledgerAmountCents(
  value: Partial<MoneyAmount>,
  currency: string,
): number | undefined {
  const digits = currencyDigits(currency);
  const minor = money(value);
  if (
    value.currency === currency &&
    digits !== undefined &&
    minor !== undefined &&
    exactTransactionAmount(minor, currency)
  )
    return Number((minor * 100n) / 10n ** BigInt(digits));
}

export function money(value: Partial<MoneyAmount>): bigint | undefined {
  const digits = currencyDigits(value.currency);
  if (
    digits === undefined ||
    (value.minorUnitDigits !== undefined && digits !== value.minorUnitDigits)
  )
    return;
  return integer(value.amountMinor);
}

export function correctedSource(row: SourceRow, correction?: Partial<MoneyAmount>): SourceRow {
  return correction
    ? {
        ...row,
        amountMinor: correction.amountMinor ?? row.amountMinor,
        currency: correction.currency ?? row.currency,
        minorUnitDigits: correction.minorUnitDigits ?? row.minorUnitDigits,
      }
    : row;
}

function compare(currency: string, expected: bigint, actual: bigint): CurrencyCheck {
  const difference = actual - expected;
  return {
    currency,
    status: difference === 0n ? 'MATCHED' : 'DIFFERENCE',
    expectedMinor: expected.toString(),
    calculatedMinor: actual.toString(),
    differenceMinor: difference.toString(),
  };
}

function controlAmount(
  rows: ReadonlyMap<number, SourceRow>,
  ordinal: number,
  currency: string,
  disposition: 'balance' | 'subtotal',
): bigint | undefined {
  const row = rows.get(ordinal);
  if (row?.currency === currency && row.disposition === disposition) return money(row);
}

function subtotal(
  rows: ReadonlyMap<number, SourceRow>,
  ordinals: readonly number[],
  currency: string,
): bigint | undefined {
  if (!ordinals.length || new Set(ordinals).size !== ordinals.length) return;
  let total = 0n;
  for (const ordinal of ordinals) {
    const amount = controlAmount(rows, ordinal, currency, 'subtotal');
    if (amount === undefined) return;
    total += amount;
  }
  return total;
}

function cardComponents(drafts: CheckedDraft[]): CurrencyCheck['components'] {
  let purchases = 0n;
  let fees = 0n;
  let refunds = 0n;
  let payments = 0n;
  for (const { data, amount } of drafts) {
    if (amount === undefined) continue;
    if (data.kind === 'TRANSFER') payments += amount;
    else if (data.kind === 'REFUND' || amount > 0n) refunds += amount;
    else if (data.kind === 'FEE') fees -= amount;
    else {
      const included = data.fee?.included ? (money(data.fee) ?? 0n) : 0n;
      fees += included;
      purchases += -amount - included;
    }
  }
  return {
    purchasesMinor: purchases.toString(),
    feesMinor: fees.toString(),
    refundsMinor: refunds.toString(),
    paymentsMinor: payments.toString(),
  };
}

export function missingPages(doc: ReconciliationDocument): boolean {
  return doc.pageCount < 1 || doc.pagesDone !== doc.pageCount;
}

/** 略過或已入帳只影響預覽。原帳單金額仍以所有來源交易核對。 */
export function checkStatement(
  doc: ReconciliationDocument,
  drafts: CheckedDraft[],
  unrepresented: SourceRow[],
  controls: readonly StatementControl[],
  rows: ReadonlyMap<number, SourceRow>,
): CurrencyCheck[] {
  const currencyList = new Set([
    ...controls.map(({ currency }) => currency),
    ...drafts.map(({ data }) => data.currency),
    ...unrepresented.map(({ currency }) => currency),
  ]);
  if (!currencyList.size) currencyList.add(undefined);
  return [...currencyList].map((currency): CurrencyCheck => {
    if (missingPages(doc)) return { currency, status: 'MISSING_PAGES' };
    const matching = controls.filter((control) => control.currency === currency);
    const control = matching.length === 1 ? matching[0] : undefined;
    if (!currency || !control || currencyDigits(currency) === undefined)
      return { currency, status: 'TOTAL_UNAVAILABLE' };
    const entries = drafts.filter(({ data }) => data.currency === currency);
    if (
      unrepresented.some((row) => !row.currency || row.currency === currency) ||
      drafts.some(
        ({ data, amount, issues, sources }) =>
          ((data.currency === currency || !data.currency) && amount === undefined) ||
          ((data.currency === currency || sources.some((source) => source.currency === currency)) &&
            (
              [
                'SOURCE_AMOUNT_MISMATCH',
                'INCLUDED_FEE_LINK_CONFLICT',
                'SETTLEMENT_CURRENCY_MISMATCH',
                'AMOUNT_PRECISION_MISMATCH',
              ] as const
            ).some((issue) => issues.has(issue))),
      )
    )
      return { currency, status: 'UNRESOLVED_AMOUNT' };
    const net = entries.reduce((sum, { amount }) => sum + (amount ?? 0n), 0n);
    if (control.kind === 'NET') {
      const expected =
        'expectedMinor' in control
          ? integer(control.expectedMinor)
          : subtotal(rows, control.subtotalOrdinals, currency);
      return expected === undefined
        ? { currency, status: 'TOTAL_UNAVAILABLE' }
        : compare(currency, expected, net);
    }
    const opening =
      'openingMinor' in control
        ? integer(control.openingMinor)
        : controlAmount(rows, control.openingOrdinal, currency, 'balance');
    const closing =
      'closingMinor' in control
        ? integer(control.closingMinor)
        : controlAmount(rows, control.closingOrdinal, currency, 'balance');
    if (opening === undefined || closing === undefined)
      return { currency, status: 'TOTAL_UNAVAILABLE' };
    const check = compare(currency, closing, opening + (control.kind === 'CARD' ? -net : net));
    return control.kind === 'CARD' ? { ...check, components: cardComponents(entries) } : check;
  });
}

interface ReceiptPart {
  ordinals: number[];
  amount: bigint;
  categoryId?: string;
}

function receiptAmount(row: SourceRow | undefined): bigint | undefined {
  if (row && !['posted', 'pending', 'cancelled', 'clipped', 'overlap'].includes(row.disposition))
    return money(row);
}

/** 折扣與稅額跟著指定品項。每次切換都從來源重新分組。 */
export function checkReceipt(
  doc: ReconciliationDocument,
  receipt: ReceiptControl,
  rows: ReadonlyMap<number, SourceRow>,
  draft?: Pick<CheckedDraft, 'data' | 'amount' | 'sources'>,
): { check: CurrencyCheck; parts: ReceiptPart[] } {
  const paid = rows.get(receipt.paidOrdinal);
  const currency = paid?.currency;
  const unavailable = { check: { currency, status: 'UNRESOLVED_AMOUNT' } as const, parts: [] };
  if (missingPages(doc)) return { check: { currency, status: 'MISSING_PAGES' }, parts: [] };
  if (draft?.data.kind === 'TRANSFER') return unavailable;
  const amountPaid = receiptAmount(paid);
  if (!currency || amountPaid === undefined)
    return { check: { currency, status: 'TOTAL_UNAVAILABLE' }, parts: [] };
  if (
    !draft ||
    draft.data.currency !== currency ||
    draft.amount !== -amountPaid ||
    amountPaid <= 0n ||
    draft.sources.every(({ ordinal }) => ordinal !== receipt.paidOrdinal)
  )
    return unavailable;

  if (paid?.disposition === 'receipt-paid') {
    const otherRows = [...rows.values()].filter((row) => row !== paid);
    if (otherRows.some((row) => !isReceiptContextRow(row))) return unavailable;
    // 無品項的收據只能用唯一實付入帳，不能替它推算品項金額。
    if (
      !otherRows.some(isReceiptComponent) &&
      !receipt.items.length &&
      !receipt.adjustments?.length &&
      (receipt.mode === undefined || receipt.mode === 'TOTAL')
    ) {
      // 小計是對同一次付款的核對值，不可將多列小計相加或忽略其中一列。
      for (const row of otherRows) {
        if (row.disposition !== 'subtotal') continue;
        const amount = receiptAmount(row);
        if (row.currency !== currency || amount === undefined) return unavailable;
        if (amount !== amountPaid)
          return { check: compare(currency, amountPaid, amount), parts: [] };
      }
      return {
        check: compare(currency, amountPaid, amountPaid),
        parts: [
          {
            ordinals: [receipt.paidOrdinal],
            amount: amountPaid,
            categoryId: draft.data.categoryId,
          },
        ],
      };
    }
  }
  if (!receipt.items.length) return unavailable;

  const parts = new Map<number, ReceiptPart>();
  const used = new Set([receipt.paidOrdinal]);
  for (const { ordinal, categoryId } of receipt.items) {
    const row = rows.get(ordinal);
    const amount = receiptAmount(row);
    if (row?.currency !== currency || amount === undefined || amount <= 0n || used.has(ordinal))
      return unavailable;
    parts.set(ordinal, { ordinals: [ordinal], amount, categoryId });
    used.add(ordinal);
  }
  for (const { ordinal, itemOrdinal, kind } of receipt.adjustments ?? []) {
    const row = rows.get(ordinal);
    const amount = receiptAmount(row);
    const part = parts.get(itemOrdinal);
    if (
      row?.currency !== currency ||
      amount === undefined ||
      !part ||
      used.has(ordinal) ||
      (kind === 'DISCOUNT' ? amount > 0n : amount < 0n)
    )
      return unavailable;
    part.amount += amount;
    part.ordinals.push(ordinal);
    used.add(ordinal);
  }
  if (
    [...rows.values()].some((row) => isReceiptComponent(row) && !used.has(row.ordinal)) ||
    [...parts.values()].some(({ amount }) => amount < 0n)
  )
    return unavailable;
  const subtotal = [...parts.values()].reduce((sum, { amount }) => sum + amount, 0n);
  const check = compare(currency, amountPaid, subtotal);
  if (check.status !== 'MATCHED') return { check, parts: [] };
  if (!receipt.mode || receipt.mode === 'TOTAL')
    return {
      check,
      parts: [{ ordinals: [...used], amount: subtotal, categoryId: draft.data.categoryId }],
    };
  if (receipt.mode === 'ITEMS') return { check, parts: [...parts.values()] };
  const grouped = new Map<string | undefined, ReceiptPart>();
  for (const { amount, categoryId, ordinals } of parts.values()) {
    const part = grouped.get(categoryId) ?? { ordinals: [], amount: 0n, categoryId };
    part.amount += amount;
    part.ordinals.push(...ordinals);
    grouped.set(categoryId, part);
  }
  return { check, parts: [...grouped.values()] };
}

/** 依暫存來源標記及名稱辨識收據。核對金額沿用入帳核心。 */
import {
  checkReceipt,
  correctedSource,
  isReceiptComponent,
  isReceiptContextRow,
  isReceiptPaidSource,
  money,
  receiptDirectionIssue,
  receiptDirectionReason,
} from './import-reconciliation-amounts';
import type {
  ReceiptControl,
  ReconciliationDocument,
  ReconciliationOptions,
  ReconciliationReview,
  RowPointer,
} from './import-reconciliation.types';
import { reasonText } from './import-review-reasons';
import type { SourceRow } from './import-staging.types';

type AdjustmentKind = NonNullable<ReceiptControl['adjustments']>[number]['kind'];
type Adjustment = SourceRow & {
  kind: AdjustmentKind;
  sourceItemOrdinal?: number;
  itemOrdinal?: number;
};

export interface ReceiptReview {
  anchor: number;
  draftId?: string;
  mode?: ReceiptControl['mode'];
  paid?: SourceRow;
  items: (SourceRow & { categoryId?: string })[];
  adjustments: Adjustment[];
  difference?: { currency: string; amountMinor: string };
  plannedEntries: number;
  canEdit: boolean;
  claimed: boolean;
  issues: string[];
}

const nonItemLabel =
  /\b(?:tax|vat|gst|discount|coupon|rebate|total|subtotal|paid|payment|balance|change|rounding|fee)\b|稅|折扣|優惠|折抵|合計|小計|實付|應付|收款|找零|四捨五入|手續費/iu;

function title(row: SourceRow): string {
  return row.reference.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function adjustmentLabel(value: string): { kind: AdjustmentKind; item: string } | undefined {
  const label = /^(discount|tax)(?:(?: on | for |: *)([^:]+))?$/i.exec(value);
  if (label)
    return { kind: label[1] === 'discount' ? 'DISCOUNT' : 'TAX', item: label[2]?.trim() ?? '' };
  const chinese = /^(折扣|折抵|稅額|營業稅)(?:: *(.+))?$/.exec(value);
  if (chinese)
    return {
      kind: chinese[1] === '折扣' || chinese[1] === '折抵' ? 'DISCOUNT' : 'TAX',
      item: chinese[2]?.trim() ?? '',
    };
}

export function hasReceiptComponents(doc: Pick<ReconciliationDocument, 'rows'>): boolean {
  return doc.rows.some((row) => row.disposition === 'receipt-paid' || isReceiptComponent(row));
}

/** 品項可能只是附屬來源列。只有草稿或實付列的略過決定代表整張收據已略過。 */
export function isReceiptSkipped(
  doc: Pick<ReconciliationDocument, 'documentId' | 'drafts' | 'rows'>,
  options: ReconciliationOptions,
): boolean {
  return (
    doc.drafts.some(({ id }) => options.decisions?.[id] === 'SKIP') ||
    (options.skippedRows?.some(
      ({ documentId, ordinal }) =>
        documentId === doc.documentId &&
        doc.rows.some((row) => row.ordinal === ordinal && isReceiptPaidSource(row)),
    ) ??
      false)
  );
}

function classifyReceipt(doc: ReconciliationDocument) {
  const issues: string[] = [];
  const paidRows = doc.rows.filter(isReceiptPaidSource);
  const paid = paidRows.length === 1 ? paidRows[0] : undefined;
  const components = doc.rows.filter(isReceiptComponent);
  const items: SourceRow[] = [];
  const adjustments: { row: SourceRow; kind: AdjustmentKind; item: string }[] = [];
  let unknown = false;
  for (const row of components) {
    if (row.disposition === 'receipt-item') {
      if (title(row)) items.push(row);
      else unknown = true;
      continue;
    }
    const name = title(row);
    const label = adjustmentLabel(name);
    if (label) adjustments.push({ row, ...label });
    else if (!/\p{L}/u.test(name) || /^[a-z]+[-_ ]?\d+$/i.test(name) || nonItemLabel.test(name))
      unknown = true;
    else items.push(row);
  }
  const extra = doc.rows.some((row) => row !== paid && !isReceiptContextRow(row));
  const candidate = doc.drafts.length === 1 ? doc.drafts[0] : undefined;
  const draft = paid && candidate?.sourceOrdinals.includes(paid.ordinal) ? candidate : undefined;
  if (paidRows.length > 1 || doc.drafts.length > 1 || (paid && extra))
    issues.push('同份文件有其他來源列，無法確定是同一張收據');
  if (paidRows.length === 0) issues.push('找不到可辨識的實付來源');
  if (paid && !draft) issues.push('實付來源無法對應唯一草稿');
  if (unknown || (!items.length && components.length > 0))
    issues.push('有品項或調整無法從來源辨識');
  if (paid && (money(paid) ?? 0n) <= 0n) issues.push(reasonText.RECEIPT_PAID_REQUIRED);
  if (doc.drafts.some(({ issueCodes }) => issueCodes.includes(receiptDirectionIssue)))
    issues.push(receiptDirectionReason);
  if (doc.status !== 'REVIEW_READY' || doc.pagesDone !== doc.pageCount)
    issues.push('文件尚未完整，請補齊來源');
  const targets = new Map<string, number[]>();
  for (const item of items) {
    const name = title(item);
    targets.set(name, [...(targets.get(name) ?? []), item.ordinal]);
  }
  return {
    paid,
    draftId: draft?.id,
    anchor: (paid ?? components[0] ?? paidRows[0]!).ordinal,
    items,
    adjustments: adjustments.map(({ row, kind, item }): Adjustment => {
      const matches = targets.get(item);
      return { ...row, kind, sourceItemOrdinal: matches?.length === 1 ? matches[0] : undefined };
    }),
    issues,
  };
}

/** 只整理本頁文件。來源金額取自核對結果，以保留生效的單列更正。 */
export function reviewReceipts(
  documents: readonly ReconciliationDocument[],
  review: ReconciliationReview,
  options: ReconciliationOptions,
  page: readonly RowPointer[],
): Map<string, ReceiptReview> {
  const visible = new Set(page.map(({ documentId }) => documentId));
  const rows = new Map<string, ReconciliationReview['rows']>();
  const entryCounts = new Map<string, number>();
  const corrections = new Map(
    options.rowCorrections?.map((correction) => [
      `${correction.documentId}:${correction.ordinal}`,
      correction,
    ]),
  );
  for (const row of review.rows) {
    if (!visible.has(row.documentId)) continue;
    const documentRows = rows.get(row.documentId);
    if (documentRows) documentRows.push(row);
    else rows.set(row.documentId, [row]);
  }
  for (const { draftIds } of review.entries)
    for (const id of draftIds) entryCounts.set(id, (entryCounts.get(id) ?? 0) + 1);

  const receipts = new Map<string, ReceiptReview>();
  for (const doc of documents) {
    if (!visible.has(doc.documentId) || !hasReceiptComponents(doc)) continue;
    const evidence = classifyReceipt(doc);
    const { draftId, paid, anchor } = evidence;
    const saved = options.receipts?.[doc.documentId];
    const documentRows = rows.get(doc.documentId) ?? [];
    const correctedRows = new Map(
      doc.rows.map((source) => [
        source.ordinal,
        correctedSource(source, corrections.get(`${doc.documentId}:${source.ordinal}`)),
      ]),
    );
    const categories = new Map(
      saved?.items.map(({ ordinal, categoryId }) => [ordinal, categoryId]),
    );
    const assignments = new Map(
      saved?.adjustments?.map(({ ordinal, itemOrdinal }) => [ordinal, itemOrdinal]),
    );
    const items = evidence.items.map((item) => ({
      ...(correctedRows.get(item.ordinal) ?? item),
      categoryId: categories.get(item.ordinal),
    }));
    const adjustments = evidence.adjustments.map((row) => ({
      ...row,
      itemOrdinal: saved ? assignments.get(row.ordinal) : row.sourceItemOrdinal,
    }));
    const draft = documentRows.flatMap(({ drafts }) => drafts).find(({ id }) => id === draftId);
    const undone = documentRows.some(({ status }) => status === 'UNDONE');
    const posted = undone || documentRows.some(({ status }) => status === 'POSTED');
    const issues = [...evidence.issues];
    const canEdit = issues.length === 0 && !posted && !isReceiptSkipped(doc, options);
    const unresolved = adjustments.some(({ itemOrdinal }) => itemOrdinal === undefined);
    if (unresolved) issues.push('請指定折扣或稅額所屬的品項');
    const check =
      issues.length === 0 && draft && paid
        ? checkReceipt(
            doc,
            {
              draftId: draft.id,
              mode: saved?.mode,
              paidOrdinal: paid.ordinal,
              items,
              adjustments: adjustments.flatMap(({ ordinal, itemOrdinal, kind }) =>
                itemOrdinal === undefined ? [] : [{ ordinal, itemOrdinal, kind }],
              ),
            },
            correctedRows,
            {
              data: draft,
              amount: money(draft),
              sources: draft.sourceOrdinals.flatMap((ordinal) => correctedRows.get(ordinal) ?? []),
            },
          ).check
        : undefined;
    if (check?.status === 'DIFFERENCE') {
      // 小計差額已顯示於草稿的核對原因。保留有品項收據的細項說明。
      if (items.length) issues.push('品項含折扣與稅額的合計和實付不符');
    } else if (check && check.status !== 'MATCHED')
      issues.push('請核對實付、品項、折扣及稅額的金額');
    if (
      (saved?.mode === 'ITEMS' || saved?.mode === 'CATEGORY') &&
      items.some(({ categoryId }) => !categoryId)
    )
      issues.push('請核對每個品項的分類');
    if (posted) issues.push(undone ? '收據已撤銷' : '收據已入帳');
    receipts.set(doc.documentId, {
      anchor,
      draftId,
      paid,
      items,
      adjustments,
      mode: saved?.mode,
      difference:
        check?.currency && check.differenceMinor !== undefined
          ? { currency: check.currency, amountMinor: check.differenceMinor }
          : undefined,
      plannedEntries: draftId ? (entryCounts.get(draftId) ?? 0) : 0,
      canEdit,
      claimed: posted,
      issues,
    });
  }
  return receipts;
}

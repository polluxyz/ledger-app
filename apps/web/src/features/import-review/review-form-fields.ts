/** 從伺服器快照補齊表單，移除已與伺服器一致的暫存欄位。 */
import type {
  ColumnPreview,
  DraftFields,
  EditableReviewType,
  ReviewCategory,
  ReviewDraft,
  ReviewReceipt,
} from './review-service';

export const REVIEW_CATEGORY_TYPES = {
  EXPENSE: 'EXPENSE',
  INCOME: 'INCOME',
  REFUND: 'INCOME',
  FEE: 'EXPENSE',
  TRANSFER: null,
} as const satisfies Record<EditableReviewType, ReviewCategory['type'] | null>;

export function hasSavedNonzeroAmount(row: ReviewDraft) {
  return Boolean(row.amount) && String(row.money?.minor) !== '0';
}

/** 比對表單金額時忽略前置零與小數末尾的零，保留原有精度。 */
export function normalizedAmountInput(value = '') {
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!parts) return value;
  const whole = parts[1]!.replace(/^0+(?=\d)/, '');
  const fraction = parts[2]?.replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

export function draftTypeDefaults(row: ReviewDraft, categories: ReviewCategory[] = []) {
  const type = row.type ?? null;
  return {
    type,
    flow: hasSavedNonzeroAmount(row) ? (row.flow ?? 'OUT') : ('' as const),
    transferAccountId: row.transferAccountId ?? '',
    // 同一帳本的同類分類名稱唯一。用種類區分同名的收入與支出分類。
    categoryId:
      (type &&
        categories.find(
          (item) => item.type === REVIEW_CATEGORY_TYPES[type] && item.name === row.category,
        )?.id) ||
      '',
  };
}

export function draftDefaults(row: ReviewDraft): DraftFields {
  return {
    title: row.title,
    date: row.date,
    amount: row.amount,
    direction: row.direction,
    account: row.account,
    category: row.category,
    keepDuplicate: row.keepDuplicate,
    settlement: row.settlement ?? '',
    statementTotal: '',
    statementReason: '',
  };
}

export function receiptDetailsDefaults({ date, merchant }: ReviewReceipt) {
  return { date, merchant };
}

export function assignmentDefaults(adjustments: ReviewReceipt['adjustments']) {
  return Object.fromEntries(adjustments.map(({ id, itemId }) => [id, itemId ?? '']));
}

export function columnFormId(data: ColumnPreview) {
  return JSON.stringify([data.sheet, data.headerRow, data.columns]);
}

export function worksheetDefaults(data: ColumnPreview) {
  return { sheet: data.sheet ?? '', headerRow: data.headerRow ?? 1 };
}

export function pruneFields<T extends object>(edits: Partial<T>, defaults: Partial<T>) {
  const matched = (Object.keys(edits) as (keyof T)[]).filter(
    (field) => Object.hasOwn(defaults, field) && Object.is(edits[field], defaults[field]),
  );
  if (!matched.length) return edits;
  const pending = { ...edits };
  for (const field of matched) delete pending[field];
  return pending;
}

export function reconcileSavedFields(
  fields: Map<string, { value: object }>,
  key: string,
  defaults: object,
) {
  const saved = fields.get(key);
  if (!saved) return;
  const value = pruneFields(saved.value, defaults);
  if (value === saved.value) return;
  if (Object.keys(value).length) fields.set(key, { value });
  else fields.delete(key);
}

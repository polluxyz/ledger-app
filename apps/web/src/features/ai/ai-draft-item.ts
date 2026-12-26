import {
  CATEGORY_NAME_MAX_LENGTH,
  centsToInput,
  isDraftComplete,
  parseMoneyInput,
  type Category,
  type LedgerSummary,
  type ManualTransactionType,
  type TransactionDraft,
} from '@ledger/shared';

/** 只保存在這個分頁的草稿及對話資料。 */
export interface AiDraftItem {
  key: string;
  idempotencyKey?: string;
  draft: TransactionDraft;
  error?: string;
  messageId?: number;
  messagePosition?: number;
  note?: string;
  status?: 'superseded' | 'confirmed';
  needsReview?: boolean;
  previousKey?: string;
  replacementType?: ManualTransactionType;
  edit?: DraftEditFields;
  editedFields?: ReadonlySet<RetypeField>;
  retype?: { type: ManualTransactionType; error?: string };
}

export const retypeFields = ['amount', 'title', 'date', 'account', 'note'] as const;
type RetypeField = (typeof retypeFields)[number];

export interface AiMessage {
  id: number;
  text: string;
}

export function canConfirmDraft(item: AiDraftItem): boolean {
  return (
    !item.status &&
    !item.needsReview &&
    !item.edit &&
    !isDraftRetyping(item) &&
    isDraftComplete(item.draft)
  );
}

export function isDraftRetyping(item: AiDraftItem): boolean {
  return item.retype !== undefined && item.retype.error === undefined;
}

export const newCategoryOption = '__new_category__';

export interface DraftEditFields {
  amount: string;
  title: string;
  date: string;
  note: string;
  category: string;
  newCategoryName: string;
  account: string;
  toAccount: string;
}

/** 編輯中可保存未完成的輸入，正式草稿仍維持原內容。 */
export function draftEditFields({
  draft,
  note,
}: Pick<AiDraftItem, 'draft' | 'note'>): DraftEditFields {
  const newCategoryName =
    draft.type !== 'TRANSFER' && !draft.categoryId ? draft.newCategoryName : null;
  return {
    amount: draft.amount === null ? '' : centsToInput(draft.amount),
    title: draft.title ?? '',
    date: draft.date ?? '',
    note: note ?? '',
    category: draft.categoryId ?? (newCategoryName ? newCategoryOption : ''),
    newCategoryName: newCategoryName ?? '',
    account: draft.accountId ?? '',
    toAccount: draft.toAccountId ?? '',
  };
}

/** 轉出帳戶以最後的選擇為準，只有轉入與轉出相同時才清掉轉入帳戶。 */
export function clearMatchingDestination(fields: DraftEditFields): DraftEditFields {
  return fields.toAccount && fields.account === fields.toAccount
    ? { ...fields, toAccount: '' }
    : fields;
}

/** 表單與草稿相同時，移除未更新內容。 */
export function draftEditIfChanged(
  original: DraftEditFields,
  values: DraftEditFields,
): DraftEditFields | undefined {
  const changed = (Object.keys(original) as Array<keyof DraftEditFields>).some(
    (field) =>
      (field !== 'newCategoryName' || values.category === newCategoryOption) &&
      original[field] !== values[field],
  );
  return changed ? values : undefined;
}

/** 欄位操作紀錄跨類型保留，未儲存內容仍依表單值判斷。 */
export function applyDraftFieldEdit(
  item: AiDraftItem,
  field: keyof DraftEditFields,
  value: string,
): AiDraftItem {
  const original = draftEditFields(item);
  const values = clearMatchingDestination({ ...(item.edit ?? original), [field]: value });
  const editedField = retypeFields.find((key) => key === field);
  return {
    ...item,
    edit: draftEditIfChanged(original, values),
    editedFields: editedField
      ? new Set([...(item.editedFields ?? []), editedField])
      : item.editedFields,
  };
}

/** 將表單值整理成草稿，未填或不合法的金額保持空值。 */
export function draftFromEditFields(
  draft: TransactionDraft,
  fields: DraftEditFields,
  ledgerCategories: readonly Pick<Category, 'id' | 'name' | 'type'>[] = [],
): TransactionDraft {
  const cents = parseMoneyInput(fields.amount);
  const transfer = draft.type === 'TRANSFER';
  const addingCategory = fields.category === newCategoryOption;
  const newCategoryName =
    !transfer && addingCategory ? validNewCategoryName(fields.newCategoryName) : null;
  const matchingCategory = newCategoryName
    ? ledgerCategories.find((entry) => entry.type === draft.type && entry.name === newCategoryName)
    : undefined;
  const selectedCategoryId = addingCategory ? matchingCategory?.id : fields.category;
  return {
    ...draft,
    amount: cents !== null && cents > 0 ? cents : null,
    title: fields.title.trim() || null,
    date: fields.date || null,
    accountId: fields.account || null,
    accountCandidateIds: [],
    toAccountId: transfer ? fields.toAccount || null : null,
    toAccountCandidateIds: [],
    categoryId: transfer ? null : selectedCategoryId || null,
    newCategoryName: matchingCategory ? null : newCategoryName,
  };
}

function validNewCategoryName(value: string | null): string | null {
  const name = value?.trim();
  return name && name.length <= CATEGORY_NAME_MAX_LENGTH ? name : null;
}

export function draftLedgerBlockReason(ledger: LedgerSummary | undefined): string | undefined {
  if (!ledger) return '我已退出';
  if (ledger.archivedAt !== null) return '帳本已封存';
  if (ledger.role === 'VIEWER') return '只能檢視';
  return undefined;
}

export function missingDraftFields({ draft }: AiDraftItem): string[] {
  return [
    ...(draft.amount === null ? ['金額'] : []),
    ...(draft.date === null ? ['日期'] : []),
    ...(draft.type !== 'TRANSFER' &&
    !draft.categoryId &&
    !validNewCategoryName(draft.newCategoryName)
      ? ['分類']
      : []),
    ...(draft.accountId === null ? [draft.type === 'TRANSFER' ? '轉出帳戶' : '帳戶'] : []),
    ...(draft.type === 'TRANSFER' && (!draft.toAccountId || draft.accountId === draft.toAccountId)
      ? ['轉入帳戶']
      : []),
  ];
}

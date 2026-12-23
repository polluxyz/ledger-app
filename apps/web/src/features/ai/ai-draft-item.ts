import {
  centsToInput,
  isDraftComplete,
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
  note?: string;
  status?: 'superseded' | 'confirmed';
  needsReview?: boolean;
  previousKey?: string;
  replacementType?: ManualTransactionType;
  edit?: DraftEditFields;
}

export interface AiMessage {
  id: number;
  text: string;
}

export function canConfirmDraft(item: AiDraftItem): boolean {
  return !item.status && !item.needsReview && !item.edit && isDraftComplete(item.draft);
}

export const proposedCategory = '__proposed_category__';

export interface DraftEditFields {
  amount: string;
  title: string;
  date: string;
  note: string;
  category: string;
  account: string;
  toAccount: string;
}

/** 編輯中可保存未完成的輸入，正式草稿仍維持原內容。 */
export function draftEditFields({ draft, note }: AiDraftItem): DraftEditFields {
  return {
    amount: draft.amount === null ? '' : centsToInput(draft.amount),
    title: draft.title ?? '',
    date: draft.date ?? '',
    note: note ?? '',
    category: draft.categoryId ?? (draft.newCategoryName ? proposedCategory : ''),
    account: draft.accountId ?? '',
    toAccount: draft.toAccountId ?? '',
  };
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
    ...(draft.type !== 'TRANSFER' && !draft.categoryId && !draft.newCategoryName ? ['分類'] : []),
    ...(draft.accountId === null ? [draft.type === 'TRANSFER' ? '轉出帳戶' : '帳戶'] : []),
    ...(draft.type === 'TRANSFER' && (!draft.toAccountId || draft.accountId === draft.toAccountId)
      ? ['轉入帳戶']
      : []),
  ];
}

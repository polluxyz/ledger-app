import { isDraftComplete, type ManualTransactionType, type TransactionDraft } from '@ledger/shared';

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
}

export interface AiMessage {
  id: number;
  text: string;
}

export function canConfirmDraft(item: AiDraftItem): boolean {
  return !item.status && !item.needsReview && isDraftComplete(item.draft);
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

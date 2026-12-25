import type { ManualTransactionType, TransactionDraft } from '@ledger/shared';
import {
  clearMatchingDestination,
  draftEditFields,
  draftEditIfChanged,
  draftFromEditFields,
  retypeFields,
  type AiDraftItem,
} from './ai-draft-item';

/** 套用新類型的草稿，保留相容的人工修改，包含尚未更新的表單內容。 */
export function rebuildDraft(
  item: AiDraftItem,
  type: ManualTransactionType,
  parsed?: TransactionDraft,
): Pick<AiDraftItem, 'draft' | 'note' | 'edit'> {
  const base = parsed ?? {
    ...item.draft,
    type,
    categoryId: null,
    newCategoryName: null,
    toAccountId: null,
    toAccountCandidateIds: [],
  };
  const fields = draftEditFields({ draft: base, note: item.note });
  const saved = draftEditFields(item);
  for (const field of retypeFields) {
    if (item.editedFields?.has(field)) fields[field] = saved[field];
  }
  const revised = {
    draft: {
      ...draftFromEditFields(base, clearMatchingDestination(fields)),
      accountCandidateIds: item.editedFields?.has('account') ? [] : base.accountCandidateIds,
      toAccountCandidateIds: base.toAccountCandidateIds,
    },
    note: item.note,
  };

  if (!item.edit) return { ...revised, edit: undefined };
  const original = draftEditFields(revised);
  // 表單的轉出帳戶可能不同，須用清除前的轉入帳戶再比對一次。
  const values = { ...original, toAccount: fields.toAccount };
  for (const field of retypeFields) {
    if (item.editedFields?.has(field)) values[field] = item.edit[field];
  }
  return { ...revised, edit: draftEditIfChanged(original, clearMatchingDestination(values)) };
}

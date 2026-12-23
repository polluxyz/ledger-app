import type { ManualTransactionType, TransactionDraft } from '@ledger/shared';

type ReviewedDraft = { draft: TransactionDraft; note?: string };

/** 保留人工核對過的欄位。原句留給核可後的重新解析介面使用。 */
export function rebuildDraft(
  _sentence: string,
  reviewed: ReviewedDraft,
  type: ManualTransactionType,
): ReviewedDraft {
  return {
    ...reviewed,
    draft: {
      ...reviewed.draft,
      type,
      categoryId: null,
      newCategoryName: null,
      toAccountId: null,
      toAccountCandidateIds: [],
    },
  };
}

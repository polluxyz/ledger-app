import type { TransactionDraft } from '@ledger/shared';
import { describe, expect, it } from 'vitest';
import {
  applyDraftFieldEdit,
  draftEditFields,
  draftEditIfChanged,
  draftFromEditFields,
  missingDraftFields,
  newCategoryOption,
} from './ai-draft-item';

const draft: TransactionDraft = {
  ledgerId: 'ledger-1',
  type: 'EXPENSE',
  amount: 6000,
  date: '2026-10-23',
  title: '餅乾食譜',
  categoryId: null,
  newCategoryName: '書籍',
  accountId: 'acc-cash',
  toAccountId: null,
  accountCandidateIds: [],
  toAccountCandidateIds: [],
};

// 比對表單初始值、暫存值與更新後的草稿，避免隱藏欄位擋住入帳。
describe('草稿的新分類名稱', () => {
  it('從提議預填名稱，從現有分類開始時留空', () => {
    expect(draftEditFields({ draft })).toMatchObject({
      category: newCategoryOption,
      newCategoryName: '書籍',
    });
    expect(
      draftEditFields({ draft: { ...draft, categoryId: 'cat-books', newCategoryName: null } }),
    ).toMatchObject({ category: 'cat-books', newCategoryName: '' });
  });

  it.each(['\u3000 ', '食'.repeat(51)])('將不合法的新名稱列為待補分類', (newCategoryName) => {
    const updated = draftFromEditFields(draft, { ...draftEditFields({ draft }), newCategoryName });
    expect(updated).toMatchObject({ categoryId: null, newCategoryName: null });
    expect(missingDraftFields({ key: 'draft-1', draft: updated })).toEqual(['分類']);
  });

  it('去掉前後空白，並保留 50 字的新名稱', () => {
    const name = '食'.repeat(50);
    const fields = { ...draftEditFields({ draft }), newCategoryName: `\u3000${name} ` };
    expect(draftFromEditFields(draft, fields)).toMatchObject({
      categoryId: null,
      newCategoryName: name,
    });
  });

  it('只用同型別、名稱完全相同的現有分類', () => {
    const fields = { ...draftEditFields({ draft }), newCategoryName: ' Recipe ' };
    const categories = [
      { id: 'income', name: 'Recipe', type: 'INCOME' },
      { id: 'lowercase', name: 'recipe', type: 'EXPENSE' },
      { id: 'exact', name: 'Recipe', type: 'EXPENSE' },
    ] as const;
    expect(draftFromEditFields(draft, fields, categories.slice(0, 2))).toMatchObject({
      categoryId: null,
      newCategoryName: 'Recipe',
    });
    expect(draftFromEditFields(draft, fields, categories)).toMatchObject({
      categoryId: 'exact',
      newCategoryName: null,
    });
  });

  it('現有分類忽略隱藏名稱，提議改回原名會清除暫存', () => {
    const existing = draftEditFields({
      draft: { ...draft, categoryId: 'cat-books', newCategoryName: null },
    });
    expect(draftEditIfChanged(existing, { ...existing, newCategoryName: '烹飪' })).toBeUndefined();

    const item = { key: 'draft-1', draft };
    const edited = applyDraftFieldEdit(item, 'newCategoryName', '烹飪');
    expect(edited.edit).toMatchObject({ newCategoryName: '烹飪' });
    expect(edited.editedFields).toBeUndefined();
    expect(applyDraftFieldEdit(edited, 'newCategoryName', '書籍').edit).toBeUndefined();
  });
});

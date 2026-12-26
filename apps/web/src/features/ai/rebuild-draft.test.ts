import { isDraftComplete, type TransactionDraft } from '@ledger/shared';
import { describe, expect, it } from 'vitest';
import {
  applyDraftFieldEdit,
  draftEditFields,
  draftFromEditFields,
  type AiDraftItem,
  type DraftEditFields,
} from './ai-draft-item';
import { rebuildDraft } from './rebuild-draft';

const operations = [
  '改金額',
  '改回原值',
  '清空',
  '改備註再清空',
  '改帳戶',
  '更新草稿',
  '切換：AI 回相同金額',
  '切換：AI 回不同金額',
  '切換：本機整理',
] as const;
type Operation = (typeof operations)[number];
type ManualField = 'amount' | 'title' | 'date' | 'account' | 'note';

interface ExpectedDraft {
  type: 'EXPENSE' | 'TRANSFER';
  saved: DraftEditFields;
  form: DraftEditFields;
  touched: ReadonlySet<ManualField>;
}

const initialValues: DraftEditFields = {
  amount: '60',
  title: '早餐',
  date: '2026-10-23',
  note: '',
  category: 'food',
  newCategoryName: '',
  account: 'cash',
  toAccount: '',
};

function fixtureDraft(type: ExpectedDraft['type'], fields: DraftEditFields): TransactionDraft {
  const amounts: Record<string, number> = { '60': 6000, '70': 7000, '75': 7500, '99': 9900 };
  return {
    ledgerId: 'ledger-1',
    type,
    amount: amounts[fields.amount] ?? null,
    title: fields.title || null,
    date: fields.date || null,
    categoryId: fields.category || null,
    newCategoryName: null,
    accountId: fields.account || null,
    accountCandidateIds: fields.account ? [] : ['cash', 'bank'],
    toAccountId: fields.toAccount || null,
    toAccountCandidateIds: [],
  };
}

function verify(item: AiDraftItem, expected: ExpectedDraft, history: string) {
  const dirty = !Object.entries(expected.saved).every(
    ([field, value]) => expected.form[field as keyof DraftEditFields] === value,
  );
  const saved = draftEditFields(item);
  const visible = item.edit ?? saved;
  expect(item.draft.type, history).toBe(expected.type);
  expect(saved, history).toEqual(expected.saved);
  expect(item.edit, history).toEqual(dirty ? expected.form : undefined);
  expect(visible, history).toEqual(expected.form);
  expect(item.editedFields ?? new Set(), history).toEqual(expected.touched);
  if (expected.type === 'TRANSFER') {
    if (saved.toAccount) expect(saved.account, history).not.toBe(saved.toAccount);
    if (visible.toAccount) expect(visible.account, history).not.toBe(visible.toAccount);
  }
}

/** 以獨立的已更新值、表單值與使用者操作紀錄，逐步比對所有短操作序列。 */
describe('T17a 移除保護與草稿合併', () => {
  it('列舉 9 種操作組成的所有長度 1 到 4 的順序', () => {
    let checked = 0;

    function edit(item: AiDraftItem, expected: ExpectedDraft, field: ManualField, value: string) {
      const form = { ...expected.form, [field]: value };
      if (form.toAccount === form.account) form.toAccount = '';
      const next = { ...expected, form, touched: new Set([...expected.touched, field]) };
      const result = applyDraftFieldEdit(item, field, value);
      return { item: result, expected: next };
    }

    function walk(item: AiDraftItem, expected: ExpectedDraft, prior: Operation[]) {
      if (prior.length === 4) return;

      for (const operation of operations) {
        const sequence = [...prior, operation];
        const history = sequence.join(' → ');
        let result = item;
        let next = expected;

        switch (operation) {
          case '改金額':
            ({ item: result, expected: next } = edit(item, expected, 'amount', '99'));
            break;
          case '改回原值':
            ({ item: result, expected: next } = edit(
              item,
              expected,
              'amount',
              expected.saved.amount,
            ));
            break;
          case '清空':
            ({ item: result, expected: next } = edit(item, expected, 'amount', ''));
            break;
          case '改備註再清空': {
            const withNote = edit(item, expected, 'note', '人工備註');
            verify(withNote.item, withNote.expected, history + '（填入備註）');
            ({ item: result, expected: next } = edit(withNote.item, withNote.expected, 'note', ''));
            break;
          }
          case '改帳戶': {
            const account = expected.form.account === 'bank' ? 'cash' : 'bank';
            ({ item: result, expected: next } = edit(item, expected, 'account', account));
            break;
          }
          case '更新草稿': {
            const form = item.edit ?? draftEditFields(item);
            const draft = draftFromEditFields(item.draft, form);
            if (isDraftComplete(draft)) {
              result = { ...item, draft, note: form.note, edit: undefined };
            }
            const expectedForm = expected.form;
            const hasTypeFields =
              expected.type === 'TRANSFER' ? expectedForm.toAccount : expectedForm.category;
            if (expectedForm.amount && expectedForm.date && expectedForm.account && hasTypeFields) {
              next = { ...expected, saved: expectedForm };
            }
            break;
          }
          case '切換：AI 回相同金額':
          case '切換：AI 回不同金額':
          case '切換：本機整理': {
            const type = expected.type === 'EXPENSE' ? 'TRANSFER' : 'EXPENSE';
            const same = operation === '切換：AI 回相同金額';
            const local = operation === '切換：本機整理';
            const incoming: DraftEditFields = local
              ? { ...expected.saved, category: '', toAccount: '' }
              : {
                  amount: same ? expected.form.amount : expected.form.amount === '70' ? '75' : '70',
                  title: same ? 'AI 同額' : 'AI 新值',
                  date: same ? '2026-10-24' : '2026-10-25',
                  note: expected.saved.note,
                  category: type === 'TRANSFER' ? '' : 'food',
                  newCategoryName: '',
                  account: same ? 'cash' : type === 'TRANSFER' ? 'bank' : '',
                  toAccount: type === 'TRANSFER' ? (same ? 'bank' : 'cash') : '',
                };
            const saved = { ...incoming };
            const form = { ...incoming };
            for (const field of expected.touched) {
              saved[field] = expected.saved[field];
              form[field] = expected.form[field];
            }
            if (saved.toAccount === saved.account) saved.toAccount = '';
            if (form.toAccount === form.account) form.toAccount = '';
            next = { ...expected, type, saved, form };
            const parsed = local ? undefined : fixtureDraft(type, incoming);
            result = { ...item, ...rebuildDraft(item, type, parsed) };
            if (expected.touched.has('account')) {
              expect(result.draft.accountCandidateIds, history).toEqual([]);
            } else if (parsed) {
              expect(result.draft.accountCandidateIds, history).toEqual(parsed.accountCandidateIds);
            }
            break;
          }
        }

        verify(result, next, history);
        checked += 1;
        walk(result, next, sequence);
      }
    }

    walk(
      { key: '草稿', draft: fixtureDraft('EXPENSE', initialValues) },
      { type: 'EXPENSE', saved: initialValues, form: initialValues, touched: new Set() },
      [],
    );
    expect(checked).toBe(7380);
  }, 15000);
});

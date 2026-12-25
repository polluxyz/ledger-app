import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TransactionDraft } from '@ledger/shared';
import { apiRequest } from '../../lib/api-client';
import { AiDraftList } from './AiDraftList';
import type { AiDraftItem } from './ai-draft-item';

vi.mock('../../lib/api-client', async () => {
  const actual =
    await vi.importActual<typeof import('../../lib/api-client')>('../../lib/api-client');
  return { ...actual, apiRequest: vi.fn() };
});

const requestApi = vi.mocked(apiRequest);
const ledger = {
  id: 'ledger-1',
  name: '日常',
  currency: 'TWD',
  kind: 'PERSONAL',
  archivedAt: null,
  role: 'OWNER',
};
const otherLedger = { ...ledger, id: 'ledger-2', name: '旅行基金' };
const accounts = [
  { id: 'acc-cash', name: '現金', isTemporary: false },
  { id: 'acc-bank', name: '銀行', isTemporary: false },
];
const category = { id: 'cat-food', name: '早餐', type: 'EXPENSE' };

function draft(overrides: Partial<TransactionDraft> = {}): TransactionDraft {
  return {
    ledgerId: ledger.id,
    type: 'EXPENSE',
    amount: 6000,
    date: '2026-10-23',
    title: '早餐',
    categoryId: category.id,
    newCategoryName: null,
    accountId: 'acc-cash',
    toAccountId: null,
    accountCandidateIds: [],
    toAccountCandidateIds: [],
    ...overrides,
  };
}

function renderList(
  items: AiDraftItem[],
  overrides: Partial<React.ComponentProps<typeof AiDraftList>> = {},
) {
  requestApi.mockImplementation((path: string) => {
    if (path === '/accounts') return Promise.resolve(accounts);
    if (path === '/ledgers?includeArchived=true') return Promise.resolve([ledger, otherLedger]);
    if (path.includes('/categories')) return Promise.resolve([category]);
    return Promise.resolve([]);
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AiDraftList
        items={items}
        currentLedgerId={ledger.id}
        onConfirm={vi.fn()}
        onDiscard={vi.fn()}
        onSelect={vi.fn()}
        onUpdateDraftAccount={vi.fn()}
        onConfirmAll={vi.fn()}
        {...overrides}
      />
    </QueryClientProvider>,
  );
}

describe('AI draft list', () => {
  it('W209 displays type, title, amount, date, category, account, transfer pair, other ledger, and missing fields', async () => {
    const items = [
      { key: 'expense', draft: draft() },
      {
        key: 'transfer',
        draft: draft({
          ledgerId: otherLedger.id,
          type: 'TRANSFER',
          categoryId: null,
          title: null,
          accountId: 'acc-cash',
          toAccountId: 'acc-bank',
        }),
      },
      {
        key: 'incomplete',
        draft: draft({
          title: '缺欄',
          amount: null,
          date: null,
          categoryId: null,
          accountId: null,
        }),
      },
    ];
    renderList(items);

    await screen.findByText('旅行基金');
    await screen.findByText('現金');
    const expense = screen.getByRole('button', { name: '編輯草稿：早餐' });
    expect(within(expense).getByText('支出')).toBeInTheDocument();
    expect(within(expense).getByText('$60')).toBeInTheDocument();
    expect(within(expense).getByText('2026-10-23')).toBeInTheDocument();
    expect(within(expense).getAllByText('早餐')).toHaveLength(2);
    expect(within(expense).getByText('現金')).toBeInTheDocument();

    const transfer = screen.getByRole('button', { name: '編輯草稿：名稱未提供' });
    expect(within(transfer).getByText('轉帳')).toBeInTheDocument();
    expect(within(transfer).getByText('現金 → 銀行')).toBeInTheDocument();
    expect(within(transfer).getByText('旅行基金')).toBeInTheDocument();
    expect(within(transfer).getAllByText('名稱未提供')).toHaveLength(2);
    expect(screen.getAllByText('金額未提供')).toHaveLength(1);
    expect(screen.getAllByText('日期未提供')).toHaveLength(1);
    expect(screen.getByText('分類未提供')).toBeInTheDocument();
    expect(screen.getByText('帳戶未提供')).toBeInTheDocument();
    expect(
      within(screen.getByRole('button', { name: '編輯草稿：名稱未提供' })).getAllByText(
        '名稱未提供',
      ),
    ).toHaveLength(2);
    await waitFor(() =>
      expect(requestApi).toHaveBeenCalledWith('/ledgers/ledger-1/categories?type=EXPENSE'),
    );
  });

  it('W210 enables confirmation using shared completeness, keeps an optional null name valid, and discard does not write', async () => {
    const onConfirm = vi.fn();
    const onDiscard = vi.fn();
    const onSelect = vi.fn();
    const onConfirmAll = vi.fn();
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    requestApi.mockImplementation((path: string) => {
      if (path === '/accounts') return Promise.resolve(accounts);
      if (path === '/ledgers?includeArchived=true') return Promise.resolve([ledger]);
      if (path.includes('/categories')) return Promise.resolve([category]);
      return Promise.resolve([]);
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AiDraftList
          items={[
            { key: 'complete', draft: draft({ title: null }) },
            {
              key: 'incomplete',
              draft: draft({ categoryId: null }),
            },
          ]}
          currentLedgerId={ledger.id}
          onConfirm={onConfirm}
          onDiscard={onDiscard}
          onSelect={onSelect}
          onUpdateDraftAccount={vi.fn()}
          onConfirmAll={onConfirmAll}
        />
      </QueryClientProvider>,
    );

    const completeConfirm = screen.getByRole('button', { name: '確認草稿：名稱未提供' });
    const incompleteConfirm = screen.getByRole('button', { name: '確認草稿：早餐' });
    expect(completeConfirm).toBeEnabled();
    expect(incompleteConfirm).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '移除草稿：名稱未提供' }));
    expect(onDiscard).toHaveBeenCalledWith('complete');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onConfirmAll).not.toHaveBeenCalled();
    expect(requestApi).not.toHaveBeenCalledWith(expect.stringContaining('/transactions'));
  });

  it('W240 shows a proposed category as a dashed chip and keeps the draft confirmable', () => {
    renderList([
      {
        key: 'proposal',
        draft: draft({ title: '衛生紙', categoryId: null, newCategoryName: '日用品' }),
      },
    ]);

    const chip = screen.getByRole('note', { name: '變更分類：日用品，確認時新增' });
    expect(chip).toHaveTextContent('＋日用品');
    expect(screen.getByRole('button', { name: '確認草稿：衛生紙' })).toBeEnabled();
  });

  it('SC-AC9 lists only named candidates in account order and allows selecting either transfer end', async () => {
    const user = userEvent.setup();
    const onUpdateDraftAccount = vi.fn();
    renderList(
      [
        {
          key: 'transfer',
          draft: draft({
            type: 'TRANSFER',
            categoryId: null,
            accountId: 'acc-cash',
            toAccountId: 'acc-bank',
            accountCandidateIds: ['acc-bank', 'acc-cash', 'missing'],
            toAccountCandidateIds: ['acc-bank', 'acc-cash', 'missing'],
          }),
        },
      ],
      { onUpdateDraftAccount },
    );
    await user.click(await screen.findByRole('button', { name: '轉入帳戶' }));
    const dialog = screen.getByRole('dialog', { name: '轉入帳戶' });
    const options = within(dialog)
      .getAllByRole('button')
      .filter((button) => button.textContent);
    expect(options.map((button) => button.textContent)).toEqual(['現金', '銀行']);
    expect(within(dialog).getByRole('button', { name: '現金' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: '銀行' }));
    expect(onUpdateDraftAccount).toHaveBeenCalledWith('transfer', 'toAccountId', 'acc-bank');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '轉出帳戶' }));
    const outgoing = screen.getByRole('dialog', { name: '轉出帳戶' });
    expect(within(outgoing).getByRole('button', { name: '銀行' })).toBeDisabled();
    expect(within(outgoing).getByRole('button', { name: '現金' })).toBeEnabled();
  });

  it('SC-AC9 hides candidate buttons when all names are unavailable', async () => {
    renderList([
      { key: 'gone', draft: draft({ accountId: null, accountCandidateIds: ['gone'] }) },
      { key: 'known', draft: draft() },
    ]);
    await screen.findByText('現金');
    expect(screen.queryByRole('button', { name: '選擇帳戶' })).not.toBeInTheDocument();
  });

  it.each([
    { busyKeys: new Set(['candidate']) },
    { editingKey: 'candidate' },
    { blockedReasons: new Map([['candidate', '只能檢視']]) },
    { isConfirmingAll: true },
  ])(
    'SC-AC9 disables candidate selection when busy, editing, blocked or confirming all (%j)',
    async (overrides) => {
      renderList(
        [
          {
            key: 'candidate',
            draft: draft({ accountId: null, accountCandidateIds: ['acc-cash', 'acc-bank'] }),
          },
        ],
        overrides,
      );
      expect(await screen.findByRole('button', { name: '選擇帳戶' })).toBeDisabled();
    },
  );
});

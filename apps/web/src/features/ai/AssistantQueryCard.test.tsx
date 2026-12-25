import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AssistantQuery, LedgerSummary, StatisticsEntries } from '@ledger/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import { AssistantQueryCard } from './AssistantQueryCard';

const mocks = vi.hoisted(() => ({
  apiRequest: vi.fn(),
}));

vi.mock('../../lib/api-client', async () => {
  const actual =
    await vi.importActual<typeof import('../../lib/api-client')>('../../lib/api-client');
  return {
    ...actual,
    apiRequest: mocks.apiRequest,
  };
});

const personalLedger: LedgerSummary = {
  id: 'ledger-personal',
  name: '個人帳本',
  kind: 'PERSONAL',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
};

const sharedLedger: LedgerSummary = {
  id: 'ledger-shared',
  name: '家庭帳本',
  kind: 'SHARED',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
};

const categories = [
  { id: 'cat-food', name: '餐飲', type: 'EXPENSE', icon: null, sortOrder: 1 },
  { id: 'cat-bus', name: '交通', type: 'EXPENSE', icon: null, sortOrder: 2 },
  { id: 'cat-salary', name: '薪資', type: 'INCOME', icon: null, sortOrder: 1 },
];

const baseQuery: AssistantQuery = {
  ledgerId: sharedLedger.id,
  from: '2026-12-01',
  to: '2026-12-31',
  perspective: 'LEDGER',
  direction: 'EXPENSE',
  categoryIds: ['cat-food'],
  includeUncategorized: false,
};

function makeEntries(overrides: Partial<StatisticsEntries> = {}): StatisticsEntries {
  return {
    totals: {
      ledger: { income: 500000, expense: 32000, net: 468000 },
      mine: { income: 250000, expense: 16000, net: 234000 },
    },
    count: 6,
    entries: [
      {
        date: '2026-12-10',
        title: '晚餐',
        category: { id: 'cat-food', name: '餐飲' },
        groupKind: 'CATEGORY',
        direction: 'EXPENSE',
        amount: 12000,
        transactionId: 'tx-1',
      },
      {
        date: '2026-12-09',
        title: null,
        category: null,
        groupKind: 'DIFFERENCE',
        direction: 'EXPENSE',
        amount: 5000,
      },
    ],
    nextOffset: 2,
    version: 'a'.repeat(64),
    ...overrides,
  };
}

function renderCard(
  query: AssistantQuery,
  options: {
    ledgers?: LedgerSummary[];
    onQueryChange?: (next: AssistantQuery) => void;
    onOpenTransaction?: (target: unknown) => void;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ledgers = options.ledgers ?? [personalLedger, sharedLedger];
  const onQueryChange = options.onQueryChange ?? vi.fn();
  const onOpenTransaction = options.onOpenTransaction ?? vi.fn();
  queryClient.setQueryData(['ledgers', true], ledgers);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AssistantQueryCard
          query={query}
          ledgers={ledgers}
          onQueryChange={onQueryChange}
          onOpenTransaction={onOpenTransaction}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, onQueryChange, onOpenTransaction };
}

/** 驗證查詢卡直接使用統計明細端點、口徑呈現、分頁、409 重載與篩選不呼叫 AI。 */
describe('AssistantQueryCard 查詢卡', () => {
  beforeEach(() => {
    mocks.apiRequest.mockReset();
  });

  it('共享帳本預設大字顯示整本帳本、小字顯示我；MINE 口徑時對調', async () => {
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      return Promise.resolve(makeEntries());
    });
    const { rerender } = renderCard(baseQuery);
    const primary = await screen.findByTestId('query-primary-expense');
    const secondary = screen.getByTestId('query-secondary-expense');
    expect(primary).toHaveTextContent('$320');
    expect(secondary).toHaveTextContent('我');
    expect(secondary).toHaveTextContent('$160');

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['ledgers', true], [personalLedger, sharedLedger]);
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AssistantQueryCard
            query={{ ...baseQuery, perspective: 'MINE' }}
            ledgers={[personalLedger, sharedLedger]}
            onQueryChange={vi.fn()}
            onOpenTransaction={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('query-primary-expense')).toHaveTextContent('$160');
    });
    expect(screen.getByTestId('query-secondary-expense')).toHaveTextContent('整本帳本');
    expect(screen.getByTestId('query-secondary-expense')).toHaveTextContent('$320');
  });

  it('私人帳本只顯示 1 個數字', async () => {
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      return Promise.resolve(makeEntries());
    });
    renderCard({ ...baseQuery, ledgerId: personalLedger.id });
    expect(await screen.findByTestId('query-primary-expense')).toHaveTextContent('$320');
    expect(screen.queryByTestId('query-secondary-expense')).not.toBeInTheDocument();
  });

  it('先載入 5 筆，按顯示更多帶 offset 與 version，遇 409 顯示資料已更新並從頭重載', async () => {
    const user = userEvent.setup();
    let calls = 0;
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      calls += 1;
      if (calls === 1) return Promise.resolve(makeEntries());
      if (calls === 2) {
        return Promise.reject(new ApiError(409, 'STATISTICS_ENTRIES_CHANGED', 'changed'));
      }
      return Promise.resolve(
        makeEntries({
          count: 1,
          entries: [
            {
              date: '2026-12-11',
              title: '新晚餐',
              category: { id: 'cat-food', name: '餐飲' },
              groupKind: 'CATEGORY',
              direction: 'EXPENSE',
              amount: 9900,
              transactionId: 'tx-new',
            },
          ],
          nextOffset: null,
          version: 'b'.repeat(64),
        }),
      );
    });
    renderCard(baseQuery);
    expect(await screen.findByText('晚餐')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '顯示更多' }));
    expect(await screen.findByText('資料已更新')).toBeVisible();
    expect(await screen.findByText('新晚餐')).toBeVisible();
    expect(screen.queryByText('晚餐')).not.toBeInTheDocument();

    const entryCalls = mocks.apiRequest.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes('/statistics/entries'));
    expect(entryCalls[0]).toContain('limit=5');
    expect(entryCalls[1]).toContain('limit=20');
    expect(entryCalls[1]).toContain('offset=2');
    expect(entryCalls[1]).toContain(`version=${'a'.repeat(64)}`);
    expect(entryCalls[2]).toContain('limit=5');
    expect(entryCalls[2]).not.toContain('offset=');
  });

  it('空資料顯示 0 元與這段期間沒有紀錄，有編號列可點開，無編號列不可點開', async () => {
    const user = userEvent.setup();
    const onOpenTransaction = vi.fn();
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      return Promise.resolve(
        makeEntries({
          totals: {
            ledger: { income: 0, expense: 0, net: 0 },
            mine: { income: 0, expense: 0, net: 0 },
          },
          count: 0,
          entries: [],
          nextOffset: null,
        }),
      );
    });
    renderCard(baseQuery, { onOpenTransaction });
    expect(await screen.findByText('這段期間沒有紀錄')).toBeVisible();
    expect(screen.getByTestId('query-primary-expense')).toHaveTextContent('$0');
    expect(onOpenTransaction).not.toHaveBeenCalled();

    // 另一張卡驗證可點與不可點
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      return Promise.resolve(makeEntries());
    });
    renderCard({ ...baseQuery, from: '2026-11-01', to: '2026-11-30' }, { onOpenTransaction });
    const rowButton = await screen.findByRole('button', { name: /晚餐/ });
    expect(screen.queryByRole('button', { name: /結清差額/ })).not.toBeInTheDocument();
    await user.click(rowButton);
    expect(onOpenTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ ledgerId: sharedLedger.id, transactionId: 'tx-1', amount: 12000 }),
      rowButton,
    );
  });

  it('讀取失敗可單獨重試，不呼叫 AI 端點', async () => {
    const user = userEvent.setup();
    let failed = true;
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      if (failed) return Promise.reject(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
      return Promise.resolve(makeEntries());
    });
    renderCard(baseQuery);
    const retry = await screen.findByRole('button', { name: '重試' });
    failed = false;
    await user.click(retry);
    expect(await screen.findByText('晚餐')).toBeVisible();
    expect(
      mocks.apiRequest.mock.calls.some(([path]) => String(path).includes('/ai/assistant-turns')),
    ).toBe(false);
  });

  it('改分類條件與看統計連結保持一致，不使用 AI', async () => {
    const user = userEvent.setup();
    const onQueryChange = vi.fn();
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      return Promise.resolve(makeEntries());
    });
    renderCard(baseQuery, { onQueryChange });
    await screen.findByText('晚餐');

    await user.click(screen.getByRole('button', { name: /篩選/ }));
    const dialog = within(screen.getByRole('dialog', { name: '篩選' }));
    await user.click(dialog.getByRole('checkbox', { name: '交通' }));
    await user.click(dialog.getByRole('button', { name: '套用' }));

    expect(onQueryChange).toHaveBeenCalledWith(
      expect.objectContaining({ categoryIds: ['cat-food', 'cat-bus'] }),
    );
    const statsLink = screen.getByRole('link', { name: '看統計' });
    const href = statsLink.getAttribute('href') ?? '';
    expect(href).toContain(`ledger=${sharedLedger.id}`);
    expect(href).toContain('categoryIds=cat-food');
  });

  it('改條件時立刻清除舊金額並顯示載入中，首次失敗重試不帶舊 version', async () => {
    const user = userEvent.setup();
    let resolveNext!: (value: StatisticsEntries) => void;
    let rejectNext!: (error: unknown) => void;
    let phase: 'initial' | 'pending' | 'retry' = 'initial';
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      if (phase === 'initial') return Promise.resolve(makeEntries());
      if (phase === 'pending') {
        return new Promise<StatisticsEntries>((resolve, reject) => {
          resolveNext = resolve;
          rejectNext = reject;
        });
      }
      return Promise.resolve(
        makeEntries({
          totals: {
            ledger: { income: 90000, expense: 0, net: 90000 },
            mine: { income: 45000, expense: 0, net: 45000 },
          },
          count: 1,
          entries: [
            {
              date: '2026-12-12',
              title: '獎金',
              category: { id: 'cat-salary', name: '薪資' },
              groupKind: 'CATEGORY',
              direction: 'INCOME',
              amount: 90000,
              transactionId: 'tx-income-1',
            },
          ],
          nextOffset: null,
          version: 'd'.repeat(64),
        }),
      );
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['ledgers', true], [personalLedger, sharedLedger]);
    const onQueryChange = vi.fn();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AssistantQueryCard
            query={baseQuery}
            ledgers={[personalLedger, sharedLedger]}
            onQueryChange={onQueryChange}
            onOpenTransaction={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('query-primary-expense')).toHaveTextContent('$320');

    // 1a. 改條件後立刻清空舊數字並顯示載入中
    phase = 'pending';
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AssistantQueryCard
            query={{ ...baseQuery, direction: 'INCOME', categoryIds: [] }}
            ledgers={[personalLedger, sharedLedger]}
            onQueryChange={onQueryChange}
            onOpenTransaction={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByText('$320')).not.toBeInTheDocument();
    expect(screen.queryByText('晚餐')).not.toBeInTheDocument();
    expect(screen.getByText('載入中…')).toBeVisible();

    // 1b. 首次讀取失敗後不顯示舊金額，「重試」從頭讀取且不帶 offset/version
    rejectNext(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    const retry = await screen.findByRole('button', { name: '重試' });
    expect(screen.queryByText('$320')).not.toBeInTheDocument();
    phase = 'retry';
    await user.click(retry);
    expect(await screen.findByText('獎金')).toBeVisible();
    const entryCalls = mocks.apiRequest.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes('/statistics/entries'));
    expect(entryCalls.at(-1)).toContain('limit=5');
    expect(entryCalls.at(-1)).not.toContain('offset=');
    expect(entryCalls.at(-1)).not.toContain('version=');
    void resolveNext;
  });

  it('顯示更多途中改條件時重設 loadingMore，按鈕可繼續操作', async () => {
    const user = userEvent.setup();
    let moreResolve!: (value: StatisticsEntries) => void;
    let step = 0;
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      step += 1;
      if (step === 1) return Promise.resolve(makeEntries());
      if (step === 2) {
        return new Promise<StatisticsEntries>((resolve) => {
          moreResolve = resolve;
        });
      }
      return Promise.resolve(makeEntries({ version: 'e'.repeat(64) }));
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['ledgers', true], [personalLedger, sharedLedger]);
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AssistantQueryCard
            query={baseQuery}
            ledgers={[personalLedger, sharedLedger]}
            onQueryChange={vi.fn()}
            onOpenTransaction={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('晚餐');
    await user.click(screen.getByRole('button', { name: '顯示更多' }));
    expect(screen.getByRole('button', { name: '載入中…' })).toBeDisabled();

    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AssistantQueryCard
            query={{ ...baseQuery, from: '2026-11-01', to: '2026-11-30' }}
            ledgers={[personalLedger, sharedLedger]}
            onQueryChange={vi.fn()}
            onOpenTransaction={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const nextMore = await screen.findByRole('button', { name: '顯示更多' });
    expect(nextMore).toBeEnabled();
    moreResolve(makeEntries({ entries: [] }));
  });

  it('改方向時移除型別不符的分類，且清單未載入時絕不顯示分類編號', async () => {
    const user = userEvent.setup();
    const onQueryChange = vi.fn();
    let resolveCats!: (value: typeof categories) => void;
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) {
        return new Promise<typeof categories>((resolve) => {
          resolveCats = resolve;
        });
      }
      return Promise.resolve(makeEntries());
    });
    renderCard(baseQuery, { onQueryChange });
    await screen.findByText('晚餐');
    expect(screen.queryByText('cat-food')).not.toBeInTheDocument();

    resolveCats(categories);
    await screen.findByRole('button', { name: '移除餐飲' });
    await user.click(screen.getByRole('button', { name: '收入' }));
    expect(onQueryChange).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'INCOME', categoryIds: [] }),
    );
  });

  it('方向為全部時，每列清楚標示收入或支出', async () => {
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.includes('/categories')) return Promise.resolve(categories);
      return Promise.resolve(
        makeEntries({
          count: 2,
          entries: [
            {
              date: '2026-12-10',
              title: '早餐',
              category: { id: 'cat-food', name: '餐飲' },
              groupKind: 'CATEGORY',
              direction: 'EXPENSE',
              amount: 6000,
              transactionId: 'tx-e1',
            },
            {
              date: '2026-12-11',
              title: '薪水',
              category: { id: 'cat-salary', name: '薪資' },
              groupKind: 'CATEGORY',
              direction: 'INCOME',
              amount: 3000000,
              transactionId: 'tx-i1',
            },
          ],
          nextOffset: null,
        }),
      );
    });
    renderCard({ ...baseQuery, direction: undefined, categoryIds: [] });
    const expenseRow = await screen.findByRole('button', { name: /早餐/ });
    const incomeRow = screen.getByRole('button', { name: /薪水/ });
    expect(expenseRow).toHaveTextContent('支出');
    expect(incomeRow).toHaveTextContent('收入');
  });
});

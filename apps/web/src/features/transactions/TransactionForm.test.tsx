import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LedgerPerson,
  LedgerSummary,
  Split,
  Transaction,
  TransactionDraft,
} from '@ledger/shared';
import App from '../../App';
import { AuthContext, type AuthContextValue } from '../auth/auth-context';
import { TransactionForm } from './TransactionForm';

/**
 * 交易表單驗證型別切換、帳戶與付款人切換、分帳送出及舊分帳編輯。
 *
 * 測試從真實 `TransactionForm` 出發，只把 API fetch 換成 mock；因此能同時驗證
 * 欄位狀態與送出的 request body，而不用啟動後端。
 *
 * 3b-1 加了第 4 格「借還」：新增模式固定多一格，方塊的寬度與位移照實際格數
 * 算（下面兩條釘住這件事）；編輯模式沒有那一格（借還交易不能編輯）。
 *
 * 策略：從真實的 `App` 出發，只把 `fetch` 換成 mock。表單住在右側欄，要先按
 * 「＋ 新增交易」才會出現，而且是 portal 進外殼的，所以一律用 `findBy*`。
 */
describe('TransactionForm', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

  const trackingLedger: LedgerSummary = {
    id: 'ledger-1',
    name: '我的帳本',
    currency: 'TWD',
    kind: 'PERSONAL',
    archivedAt: null,
    role: 'OWNER',
    createdAt: '2026-09-01T00:00:00.000Z',
  };
  const sharedLedger: LedgerSummary = {
    ...trackingLedger,
    id: 'ledger-shared',
    name: '共享帳本',
    kind: 'SHARED',
  };
  const category = { id: 'cat-1', name: '餐飲', type: 'EXPENSE', icon: null };
  const accounts = [
    {
      id: 'acc-1',
      name: '現金',
      initialBalance: 0,
      balance: 88000,
      isTemporary: false,
      hasTransactions: true,
    },
    {
      id: 'acc-2',
      name: '銀行',
      initialBalance: 0,
      balance: 500000,
      isTemporary: false,
      hasTransactions: true,
    },
    {
      id: 'acc-3',
      name: '存款',
      initialBalance: 0,
      balance: 300000,
      isTemporary: false,
      hasTransactions: true,
    },
    {
      id: 'acc-temp',
      name: '臨時帳戶',
      initialBalance: 0,
      balance: 0,
      isTemporary: true,
      hasTransactions: true,
    },
  ];
  const sharedPeople: LedgerPerson[] = [
    { id: 'person-me', name: 'Alice', userId: 'user-me', status: 'MEMBER' },
    { id: 'person-ming', name: '小明', userId: 'user-ming', status: 'MEMBER' },
    { id: 'person-hua', name: '小華', userId: 'user-hua', status: 'MEMBER' },
    { id: 'person-amei', name: '阿美', userId: null, status: 'GUEST' },
    { id: 'person-left', name: '小安', userId: 'user-left', status: 'LEFT' },
  ];
  const authValue: AuthContextValue = {
    token: 'jwt-abc',
    isAuthenticated: true,
    login: async () => {},
    register: async () => {},
    logout: () => {},
  };

  function routeFetch(
    ledger: LedgerSummary,
    options: {
      items?: unknown[];
      ledgerPeople?: LedgerPerson[];
      accounts?: unknown[];
      categories?: unknown[];
      defaultAccountId?: string | null;
    } = {},
  ) {
    const items = options.items ?? [];
    fetchMock.mockImplementation((url, init) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.includes('/debts/summary')) {
        return json({ items: [] });
      }
      if (url.includes('/transactions/marked')) {
        return json({ items: [], page: 1, limit: 10, total: 0 });
      }
      if (url.includes('/ledger-groups?unpointed=true')) return json([]);
      if (url.includes('/friend-requests?') || url.includes('/debt-proposals?')) {
        return json({ items: [], page: 1, limit: 20, total: 0 });
      }
      if (url.includes('/statistics?')) {
        return json({
          ledgerId: ledger.id,
          from: '2026-10-01',
          to: '2026-10-31',
          ledger: { income: 0, expense: 0, net: 0 },
          mine: { income: 0, expense: 0, net: 0 },
          expenseGroups: [],
          incomeGroups: [],
        });
      }
      if (url.includes('/users/me/record-defaults')) {
        return json({
          ledgerId: ledger.id,
          accountId: options.defaultAccountId === undefined ? 'acc-1' : options.defaultAccountId,
        });
      }
      if (url.endsWith('/users/me')) {
        return json({
          id: 'user-me',
          email: 'me@example.test',
          name: 'Alice',
          createdAt: '2026-09-01T00:00:00.000Z',
        });
      }
      if (url.includes('/people') && init?.method === 'POST') {
        const requestBody =
          typeof init.body === 'string' ? (JSON.parse(init.body) as { name?: string }) : {};
        return json({
          id: `created-${requestBody.name}`,
          name: requestBody.name,
          userId: null,
          status: 'GUEST',
        });
      }
      if (url.includes('/people')) return json(options.ledgerPeople ?? []);
      if (url.includes('/debts')) {
        return json({ items: [], page: 1, limit: 100, total: 0 });
      }
      if (url.includes('/counterparties') && init?.method === 'POST') {
        const requestBody =
          typeof init.body === 'string' ? (JSON.parse(init.body) as { name?: string }) : {};
        return json({ id: `new-${requestBody.name}`, displayName: requestBody.name });
      }
      if (url.includes('/counterparties?askMerge=true')) {
        return json({ items: [], page: 1, limit: 100, total: 0 });
      }
      if (url.includes('/counterparties')) {
        return json({
          items: [
            {
              id: 'cp-1',
              name: '小明',
              displayName: '小明',
              askMerge: false,
              balance: 1500,
              link: null,
              createdAt: '2026-09-01T00:00:00.000Z',
              updatedAt: '2026-09-01T00:00:00.000Z',
            },
          ],
          page: 1,
          limit: 100,
          total: 1,
        });
      }
      if (url.includes('/transactions')) {
        return json({ items, page: 1, limit: 20, total: items.length });
      }
      if (url.endsWith('/splits')) return json({ id: 'split-1' });
      if (url.includes('/categories')) {
        return json(options.categories ?? [category]);
      }
      if (url.includes('/accounts/balance-trend')) {
        return json({ months: [] });
      }
      if (url.includes('/accounts')) {
        return json(options.accounts ?? accounts);
      }
      return json([ledger]);
    });
  }

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ledger.accessToken', 'jwt-abc');
    window.history.pushState({}, '', '/');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const WAIT = { timeout: 5000 };

  /** 按「新增交易」打開右側欄，回傳包住三顆型別鈕的那一條分段控制。 */
  async function openTypeBar(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: '新增交易' }, WAIT));
    const expense = await screen.findByRole('button', { name: '支出' }, WAIT);
    await waitFor(
      () => expect(screen.getByRole('combobox', { name: '帳戶' })).toHaveValue('acc-1'),
      WAIT,
    );
    const bar = expense.parentElement;
    expect(bar).not.toBeNull();
    return bar as HTMLElement;
  }

  async function selectFoodCategory(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('combobox', { name: '分類' }));
    await user.click(
      await within(screen.getByRole('listbox', { name: '分類' })).findByRole(
        'option',
        { name: '餐飲' },
        WAIT,
      ),
    );
  }

  async function postedTransactionBody(): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url.includes('/transactions') && init?.method === 'POST',
      );
      expect(call).toBeDefined();
      const raw = call?.[1]?.body;
      body = JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
    });
    return body;
  }

  async function postedBody(pathPart: string): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url.includes(pathPart) && init?.method === 'POST',
      );
      expect(call).toBeDefined();
      const raw = call?.[1]?.body;
      body = JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
    });
    return body;
  }

  async function patchedBody(pathPart: string): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url.includes(pathPart) && init?.method === 'PATCH',
      );
      expect(call).toBeDefined();
      const raw = call?.[1]?.body;
      body = JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
    });
    return body;
  }

  async function requestDetails(method: 'POST' | 'PATCH', pathPart: string) {
    let request: { method: string; path: string; body: Record<string, unknown> } | null = null;
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url.includes(pathPart) && init?.method === method,
      );
      expect(call).toBeDefined();
      const [url, init] = call!;
      const raw = init?.body;
      request = {
        method,
        path: new URL(url).pathname,
        body: JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>,
      };
    });
    return request!;
  }

  function renderSharedForm(transaction?: Transaction) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={authValue}>
            <TransactionForm ledger={sharedLedger} transaction={transaction} />
          </AuthContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  function renderTrackingForm(draft?: TransactionDraft, idempotencyKey?: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={authValue}>
            <TransactionForm
              ledger={trackingLedger}
              draft={draft}
              idempotencyKey={idempotencyKey}
            />
          </AuthContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function waitForSharedPeople() {
    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([url]) => url);
      expect(urls).toEqual(
        expect.arrayContaining([
          expect.stringContaining('/users/me'),
          expect.stringContaining('/ledgers/ledger-shared/people'),
        ]),
      );
    }, WAIT);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '分帳' })).toBeEnabled(), WAIT);
  }

  function sharedTransaction(overrides: Partial<Transaction> = {}): Transaction {
    return {
      id: 'txn-shared',
      type: 'EXPENSE',
      amount: 150000,
      date: '2026-09-15T04:00:00.000Z',
      title: '晚餐',
      note: null,
      category,
      account: { id: 'acc-1', name: '現金' },
      toAccount: null,
      creator: { id: 'user-me', name: 'Alice' },
      debt: null,
      split: null,
      payer: sharedPeople[0]!,
      ledgerSplit: null,
      settlement: null,
      accountPending: false,
      differenceOfId: null,
      difference: null,
      merge: null,
      marked: false,
      createdAt: '2026-09-15T04:00:00.000Z',
      ...overrides,
    };
  }

  it('marks the pressed type and moves the mark when another type is picked', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();

    render(<App />);
    const bar = await openTypeBar(user);

    // 預設是支出。名稱與 aria-pressed 都不能因為改寫而變。
    expect(within(bar).getByRole('button', { name: '支出' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(bar).getByRole('button', { name: '收入' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    await user.click(within(bar).getByRole('button', { name: '收入' }));

    // 同一時間只有一顆是按下的——三顆各自畫底色的年代這件事靠 variant，
    // 現在靠 aria-pressed 與那個滑動的方塊，狀態本身必須一模一樣。
    expect(within(bar).getByRole('button', { name: '收入' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(bar).getByRole('button', { name: '支出' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(within(bar).getByRole('button', { name: '轉帳' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('sizes the sliding mark by the number of buttons actually drawn', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();

    render(<App />);
    const bar = await openTypeBar(user);

    // 方塊是裝飾，螢幕閱讀器不該讀到它，也不該被當成第五顆按鈕。
    const mark = bar.querySelector('[aria-hidden="true"] > span');
    expect(mark).not.toBeNull();
    // 四格（支出／收入／轉帳／借還）：一格是 1/4 寬，停在第一格（支出）。
    expect(within(bar).getAllByRole('button')).toHaveLength(4);
    expect(mark).toHaveStyle({ width: `${100 / 4}%`, transform: 'translateX(0%)' });

    await user.click(within(bar).getByRole('button', { name: '轉帳' }));

    // 第三格＝往右兩格。位置用 transform 而不是 left，切換時才滑得動。
    expect(mark).toHaveStyle({ transform: 'translateX(200%)' });
  });

  it('keeps the transfer tab for shared ledgers too', async () => {
    routeFetch(sharedLedger);
    const user = userEvent.setup();

    render(<App />);
    const bar = await openTypeBar(user);

    expect(within(bar).getByRole('button', { name: '轉帳' })).toBeInTheDocument();
    const mark = bar.querySelector('[aria-hidden="true"] > span');
    expect(mark).toHaveStyle({ width: `${100 / 4}%` });

    await user.click(within(bar).getByRole('button', { name: '收入' }));

    expect(mark).toHaveStyle({ transform: 'translateX(100%)' });
  });

  it('swaps the transaction fields for the debt entry form when 借還 is picked', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();

    render(<App />);
    const bar = await openTypeBar(user);

    // 第 4 格存在，預設沒選（spec 3b-1 W2）。
    const debtTab = within(bar).getByRole('button', { name: '借還' });
    expect(debtTab).toHaveAttribute('aria-pressed', 'false');

    await user.click(debtTab);

    expect(screen.getByRole('button', { name: '借還' })).toHaveAttribute('aria-pressed', 'true');
    // 借還分頁只有三種往來選項，交易欄位整個換掉。
    expect(await screen.findByRole('button', { name: '借出' }, WAIT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '借入' })).toBeInTheDocument();
    const debtKinds = screen.getByRole('group', { name: '往來種類' });
    expect(
      within(debtKinds)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['借出', '借入', '還款']);
    expect(screen.getByRole('button', { name: '還款' })).toBeDisabled();
    expect(screen.getByLabelText('對象')).toBeInTheDocument();
    expect(screen.getByLabelText('分類')).toBeInTheDocument();
  });

  it('opens on 借還 and pre-fills the counterparty when an initial name is provided', () => {
    routeFetch(trackingLedger);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} initialDebtCounterparty="小明" />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole('button', { name: '借還' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('對象')).toHaveValue('小明');
  });

  it('does not offer the 借還 tab in the edit dialog', async () => {
    // 借還交易不能進編輯表單（后端 409 DEBT_TRANSACTION_READ_ONLY），編輯模式的
    // 分段控制不出現那一格。
    const expense = {
      id: 'txn-1',
      type: 'EXPENSE',
      amount: 12000,
      date: '2026-08-12T04:00:00.000Z',
      note: '午餐',
      category,
      account: { id: 'acc-1', name: '現金' },
      toAccount: null,
      creator: { id: 'u1', name: 'Alice' },
      createdAt: '2026-08-12T04:00:00.000Z',
    };
    routeFetch(trackingLedger, { items: [expense] });
    window.history.pushState({}, '', '/transactions');
    const user = userEvent.setup();

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^編輯/ }, WAIT));

    const dialog = await screen.findByRole('dialog', {}, WAIT);
    expect(within(dialog).queryByRole('button', { name: '借還' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '支出' })).toBeInTheDocument();
  });

  it('keeps merged expenses read-only except for name, category, and account', async () => {
    const otherCategory = { id: 'cat-2', name: '居住', type: 'EXPENSE' as const, icon: null };
    routeFetch(sharedLedger, { categories: [category, otherCategory] });
    const user = userEvent.setup();
    renderSharedForm(
      sharedTransaction({
        id: 'txn-merged-expense',
        account: null,
        merge: { sourceLedgerName: '花蓮三日', share: 5000 },
      }),
    );

    const amount = await screen.findByLabelText('金額', {}, WAIT);
    const date = screen.getByLabelText('日期');
    const type = screen.getByLabelText('類型');
    expect(amount).toHaveAttribute('readonly');
    expect(amount).toHaveValue(1500);
    expect(date).toHaveAttribute('readonly');
    expect(date).toHaveValue('2026-09-15');
    expect(type).toHaveAttribute('readonly');
    expect(type).toHaveValue('支出');
    expect(screen.queryByRole('button', { name: '支出' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '收入' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '轉帳' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('備註')).not.toBeInTheDocument();

    await screen.findByRole('option', { name: '現金' }, WAIT);
    expect(screen.getByRole('combobox', { name: '帳戶' })).toHaveValue('');
    const title = screen.getByLabelText('名稱');
    await user.clear(title);
    await user.type(title, '新的名稱');
    await user.click(screen.getByRole('combobox', { name: '分類' }));
    await user.click(await screen.findByRole('option', { name: '居住' }, WAIT));
    await user.selectOptions(screen.getByRole('combobox', { name: '帳戶' }), 'acc-2');
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails(
      'PATCH',
      '/ledgers/ledger-shared/transactions/txn-merged-expense',
    );
    expect(request.body).toEqual({ title: '新的名稱', categoryId: 'cat-2', accountId: 'acc-2' });
  });

  it('does not assign an account to an accountless merged share unless selected', async () => {
    const otherCategory = { id: 'cat-2', name: '居住', type: 'EXPENSE' as const, icon: null };
    routeFetch(sharedLedger, { categories: [category, otherCategory] });
    const user = userEvent.setup();
    renderSharedForm(
      sharedTransaction({
        id: 'txn-merged-share-without-account',
        account: null,
        merge: { sourceLedgerName: '花蓮三日', share: 5000 },
      }),
    );

    await screen.findByRole('option', { name: '現金' }, WAIT);
    expect(screen.getByRole('combobox', { name: '帳戶' })).toHaveValue('');
    await waitFor(() => expect(screen.getByRole('button', { name: '儲存' })).toBeEnabled(), WAIT);
    await user.clear(screen.getByLabelText('名稱'));
    await user.type(screen.getByLabelText('名稱'), '只改名稱');
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails(
      'PATCH',
      '/ledgers/ledger-shared/transactions/txn-merged-share-without-account',
    );
    expect(request.body).toEqual({ title: '只改名稱', categoryId: 'cat-1' });
  });

  it('lets a merged transfer change both accounts and sends no other fields', async () => {
    routeFetch(sharedLedger);
    const user = userEvent.setup();
    renderSharedForm(
      sharedTransaction({
        id: 'txn-merged-transfer',
        type: 'TRANSFER',
        category: null,
        account: { id: 'acc-1', name: '現金' },
        toAccount: { id: 'acc-2', name: '銀行' },
        merge: { sourceLedgerName: '花蓮三日', share: null },
      }),
    );

    expect(await screen.findByLabelText('類型', {}, WAIT)).toHaveValue('轉帳');
    expect(screen.queryByRole('combobox', { name: '分類' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('轉出帳戶')).toHaveValue('acc-1'), WAIT);
    await waitFor(() => expect(screen.getByRole('button', { name: '儲存' })).toBeEnabled(), WAIT);
    await user.selectOptions(screen.getByLabelText('轉出帳戶'), 'acc-2');
    await user.selectOptions(screen.getByLabelText('轉入帳戶'), 'acc-1');
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails(
      'PATCH',
      '/ledgers/ledger-shared/transactions/txn-merged-transfer',
    );
    expect(request.body).toEqual({ title: '晚餐', accountId: 'acc-2', toAccountId: 'acc-1' });
  });

  it('edits and deletes a merged debt-type transaction without a category field', async () => {
    routeFetch(sharedLedger);
    const user = userEvent.setup();
    renderSharedForm(
      sharedTransaction({
        id: 'txn-merged-debt',
        type: 'LEND',
        category: null,
        debt: null,
        merge: { sourceLedgerName: '花蓮三日', share: null },
      }),
    );

    expect(await screen.findByLabelText('類型', {}, WAIT)).toHaveValue('借出');
    expect(screen.queryByRole('combobox', { name: '分類' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: '儲存' })).toBeEnabled(), WAIT);
    const title = screen.getByLabelText('名稱');
    await user.clear(title);
    await user.type(title, '帳本往來');
    await user.selectOptions(screen.getByRole('combobox', { name: '帳戶' }), 'acc-2');
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails(
      'PATCH',
      '/ledgers/ledger-shared/transactions/txn-merged-debt',
    );
    expect(request.body).toEqual({ title: '帳本往來', accountId: 'acc-2' });

    await user.click(screen.getByRole('button', { name: '刪除' }));
    const confirmation = await screen.findByRole('dialog', {}, WAIT);
    await user.click(within(confirmation).getByRole('button', { name: '刪除' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            url.endsWith('/ledgers/ledger-shared/transactions/txn-merged-debt') &&
            init?.method === 'DELETE',
        ),
      ).toBe(true);
    }, WAIT);
  });

  it('SC-IK12 交易失敗與修改後沿用鍵，成功後換鍵', async () => {
    routeFetch(trackingLedger);
    const original = fetchMock.getMockImplementation()!;
    let writes = 0;
    fetchMock.mockImplementation((url, init) => {
      if (url.endsWith('/transactions') && init?.method === 'POST' && ++writes <= 4) {
        if (writes <= 2) return Promise.reject(new TypeError('network'));
        const errorCode = writes === 3 ? 'IDEMPOTENCY_KEY_REUSED' : 'IDEMPOTENCY_RESOURCE_DELETED';
        return Promise.resolve(
          new Response(JSON.stringify({ statusCode: 409, errorCode, message: 'error' }), {
            status: 409,
          }),
        );
      }
      return original(url, init);
    });
    const user = userEvent.setup();
    const view = render(<App />);
    await openTypeBar(user);
    await user.type(screen.getByLabelText('金額'), '60');
    await selectFoodCategory(user);
    const submit = screen.getByRole('button', { name: /^新增$/ });
    await user.click(submit);
    await screen.findByText(/無法連線到伺服器/);
    await user.click(submit);
    await waitFor(() => expect(writes).toBe(2));
    await user.clear(screen.getByLabelText('金額'));
    await user.type(screen.getByLabelText('金額'), '70');
    await user.click(submit);
    await screen.findByText('已記錄過');
    expect(screen.getByLabelText('金額')).toHaveValue('70');
    await user.click(submit);
    await screen.findByText('這筆已刪除');
    expect(screen.getByLabelText('金額')).toHaveValue('70');
    await user.click(submit);
    await waitFor(() => expect(screen.getByLabelText('金額')).toHaveValue(''));
    await user.type(screen.getByLabelText('金額'), '80');
    await user.click(submit);
    await waitFor(() => expect(writes).toBe(6));
    const calls = fetchMock.mock.calls.filter(
      ([url, init]) => url.endsWith('/transactions') && init?.method === 'POST',
    );
    expect(calls[0]?.[1]?.body).toBe(calls[1]?.[1]?.body);
    const keys = calls.map(
      ([, init]) => (init?.headers as Record<string, string>)['Idempotency-Key'],
    );
    expect(keys[0]).toBeTruthy();
    expect(keys.slice(0, 5)).toEqual([keys[0], keys[0], keys[0], keys[0], keys[0]]);
    expect(keys[5]).not.toBe(keys[0]);
    view.unmount();
    render(<App />);
    await openTypeBar(user);
    await user.type(screen.getByLabelText('金額'), '90');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: /^新增$/ }));
    await waitFor(() => expect(writes).toBe(7));
    const reopened = fetchMock.mock.calls
      .filter(([url, init]) => url.endsWith('/transactions') && init?.method === 'POST')
      .at(-1);
    expect((reopened?.[1]?.headers as Record<string, string>)['Idempotency-Key']).not.toBe(keys[5]);
  });

  it('converts a decimal amount to cents before submitting', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();

    render(<App />);
    await openTypeBar(user);
    await user.type(screen.getByLabelText('金額'), '333.33');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    expect(await postedTransactionBody()).toMatchObject({ amount: 33333 });
  });

  it('W243 preselects and submits the proposed category in draft mode', async () => {
    const otherCategory = { id: 'cat-other', name: '其他', type: 'EXPENSE', icon: null };
    const draft: TransactionDraft = {
      ledgerId: trackingLedger.id,
      type: 'EXPENSE',
      amount: 12000,
      date: '2026-10-05',
      title: '衛生紙',
      categoryId: null,
      newCategoryName: '日用品',
      accountId: 'acc-1',
      toAccountId: null,
      accountCandidateIds: [],
      toAccountCandidateIds: [],
    };
    routeFetch(trackingLedger, { categories: [category, otherCategory] });
    const user = userEvent.setup();
    renderTrackingForm(draft, 'draft-key');

    const picker = await screen.findByRole('combobox', { name: '分類' }, WAIT);
    expect(picker).toHaveAttribute('aria-valuetext', '＋日用品');
    await user.click(picker);
    const options = within(screen.getByRole('listbox', { name: '分類' })).getAllByRole('option');
    expect(options.at(-1)).toHaveTextContent('＋日用品');

    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const body = await postedTransactionBody();
    const request = fetchMock.mock.calls.find(
      ([url, init]) => url.endsWith('/transactions') && init?.method === 'POST',
    );
    expect((request?.[1]?.headers as Record<string, string>)['Idempotency-Key']).toBe('draft-key');
    expect(body).toHaveProperty('newCategoryName', '日用品');
    expect(body).not.toHaveProperty('categoryId');
  });

  it('W243 sends the chosen existing category instead of the draft proposal', async () => {
    const otherCategory = { id: 'cat-other', name: '其他', type: 'EXPENSE', icon: null };
    const draft: TransactionDraft = {
      ledgerId: trackingLedger.id,
      type: 'EXPENSE',
      amount: 12000,
      date: '2026-10-05',
      title: '衛生紙',
      categoryId: null,
      newCategoryName: '日用品',
      accountId: 'acc-1',
      toAccountId: null,
      accountCandidateIds: [],
      toAccountCandidateIds: [],
    };
    routeFetch(trackingLedger, { categories: [category, otherCategory] });
    const user = userEvent.setup();
    renderTrackingForm(draft);

    const picker = await screen.findByRole('combobox', { name: '分類' }, WAIT);
    await user.click(picker);
    await user.click(await screen.findByRole('option', { name: '其他' }, WAIT));
    expect(picker).toHaveAttribute('aria-valuetext', '其他');
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const body = await postedTransactionBody();
    expect(body).toHaveProperty('categoryId', 'cat-other');
    expect(body).not.toHaveProperty('newCategoryName');
  });

  it('W243 does not offer a proposed category in the manual form', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    renderTrackingForm();

    await user.click(await screen.findByRole('combobox', { name: '分類' }, WAIT));

    expect(
      within(screen.getByRole('listbox', { name: '分類' })).queryByRole('option', { name: /＋/ }),
    ).not.toBeInTheDocument();
  });

  it('does not submit an amount with more than two decimal places', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();

    render(<App />);
    await openTypeBar(user);
    await user.type(screen.getByLabelText('金額'), '1.234');

    const submit = screen.getByRole('button', { name: /^新增$/ });
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => url.includes('/transactions') && init?.method === 'POST',
      ),
    ).toBe(false);
  });

  it('renders the expense fields in the specified order without optional markers', async () => {
    routeFetch(trackingLedger);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    const labels = Array.from(container.querySelectorAll('form label'))
      .map((label) => label.textContent?.trim())
      .filter((label) => label !== undefined);
    expect(labels.slice(0, 2)).toEqual(['金額', '日期']);
    expect(screen.getByRole('combobox', { name: '分類' })).toBeInTheDocument();
    expect(labels.slice(2, 6)).toEqual(['帳戶', '名稱', '備註', '分帳']);
    expect(container.textContent).not.toContain('（選填）');
  });

  it('prefills the record default, excludes temporary accounts, and preserves a manual choice', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const accountSelect = await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await waitFor(() => expect(accountSelect).toHaveValue('acc-1'), WAIT);
    expect(accountSelect).toHaveValue('acc-1');
    expect(screen.queryByRole('option', { name: '臨時帳戶' })).not.toBeInTheDocument();

    await user.selectOptions(accountSelect, 'acc-2');
    queryClient.setQueryData(['record-defaults', trackingLedger.id], {
      ledgerId: trackingLedger.id,
      accountId: 'acc-3',
    });

    expect(accountSelect).toHaveValue('acc-2');
  });

  it('does not prefill a temporary account as the record default', async () => {
    routeFetch(trackingLedger, { defaultAccountId: 'acc-temp' });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('combobox', { name: '帳戶' }, WAIT)).toHaveValue('');
  });

  it('SC-IP10 uses only account names in the transaction account selector', async () => {
    routeFetch(trackingLedger, {
      accounts: accounts.map((account) =>
        account.id === 'acc-2'
          ? { ...account, type: 'BANK', institutionId: 'taishin', institutionName: '台新銀行' }
          : account,
      ),
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const accountSelect = await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    expect(
      await within(accountSelect).findByRole('option', { name: '銀行' }, WAIT),
    ).toBeInTheDocument();
    expect(accountSelect).not.toHaveTextContent(/台新銀行|812/);
  });

  it('SC-IK12 分帳失敗與修改後保留鍵及內容，成功後換鍵', async () => {
    routeFetch(trackingLedger);
    const original = fetchMock.getMockImplementation()!;
    let writes = 0;
    fetchMock.mockImplementation((url, init) => {
      if (url.endsWith('/splits') && init?.method === 'POST' && ++writes <= 4) {
        if (writes <= 2) return Promise.reject(new TypeError('network'));
        return Promise.resolve(
          new Response(
            JSON.stringify({
              statusCode: 409,
              errorCode: writes === 3 ? 'IDEMPOTENCY_KEY_REUSED' : 'IDEMPOTENCY_RESOURCE_DELETED',
              message: 'error',
            }),
            { status: 409 },
          ),
        );
      }
      return original(url, init);
    });
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    const amount = screen.getByLabelText('金額');
    await user.type(amount, '750');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const payer = screen.getByRole('combobox', { name: '付款人' });
    await user.type(payer, '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));
    const submit = screen.getByRole('button', { name: /^新增$/ });
    await user.click(submit);
    await screen.findByText(/無法連線到伺服器/);
    await user.click(submit);
    await waitFor(() => expect(writes).toBe(2));
    await user.clear(amount);
    await user.type(amount, '760');
    await user.click(submit);
    await screen.findByText('已記錄過');
    expect(amount).toHaveValue('760');
    await user.click(submit);
    await screen.findByText('這筆已刪除');
    expect(amount).toHaveValue('760');
    await user.click(submit);
    await waitFor(() => expect(amount).toHaveValue(''));
    await user.type(amount, '770');
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    await user.type(screen.getByRole('combobox', { name: '付款人' }), '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));
    await user.click(submit);
    await waitFor(() => expect(writes).toBe(6));
    const calls = fetchMock.mock.calls.filter(
      ([url, init]) => url.endsWith('/splits') && init?.method === 'POST',
    );
    expect(calls[0]?.[1]?.body).toBe(calls[1]?.[1]?.body);
    const keys = calls.map(
      ([, init]) => (init?.headers as Record<string, string>)['Idempotency-Key'],
    );
    expect(keys[0]).toBeTruthy();
    expect(keys.slice(0, 5)).toEqual([keys[0], keys[0], keys[0], keys[0], keys[0]]);
    expect(keys[5]).not.toBe(keys[0]);
    view.unmount();
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '780');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    await user.type(screen.getByRole('combobox', { name: '付款人' }), '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));
    await user.click(screen.getByRole('button', { name: /^新增$/ }));
    await waitFor(() => expect(writes).toBe(7));
    const reopened = fetchMock.mock.calls
      .filter(([url, init]) => url.endsWith('/splits') && init?.method === 'POST')
      .at(-1);
    expect((reopened?.[1]?.headers as Record<string, string>)['Idempotency-Key']).not.toBe(keys[5]);
  });

  it('uses POST /splits for another payer and previews my full share when splitting is off', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '750');
    await selectFoodCategory(user);
    await user.type(screen.getByLabelText('名稱'), '晚餐');
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const payer = screen.getByRole('combobox', { name: '付款人' });
    await user.type(payer, '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));

    expect(screen.queryByRole('region', { name: '分帳' })).not.toBeInTheDocument();
    expect(screen.getByText('你欠小明 $750')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '改為選帳戶' }));
    expect(
      within(screen.getByRole('region', { name: '分帳' })).getByRole('checkbox', { name: '分帳' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const secondPayer = screen.getByRole('combobox', { name: '付款人' });
    await user.type(secondPayer, '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const body = await postedBody('/splits');
    expect(body).toMatchObject({
      type: 'EXPENSE',
      categoryId: 'cat-1',
      title: '晚餐',
      total: 75000,
      payer: { counterpartyId: 'cp-1' },
      method: 'EQUAL',
      participants: [{ counterpartyId: null }],
    });
    expect(body).not.toHaveProperty('accountId');
  });

  it('retries a split without recreating a typed counterparty', async () => {
    routeFetch(trackingLedger);
    const route = fetchMock.getMockImplementation()!;
    let splitAttempts = 0;
    fetchMock.mockImplementation((url, init) => {
      if (url.endsWith('/splits') && init?.method === 'POST' && ++splitAttempts === 1) {
        return Promise.reject(new TypeError('connection lost'));
      }
      return route(url, init);
    });
    const user = userEvent.setup();
    renderTrackingForm();
    await user.type(screen.getByLabelText('金額'), '750');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    await user.type(screen.getByRole('combobox', { name: '付款人' }), '新對象');
    const submit = screen.getByRole('button', { name: /^新增$/ });
    await user.click(submit);
    await screen.findByRole('alert');
    await user.click(submit);
    await waitFor(() => expect(splitAttempts).toBe(2));

    const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes.filter(([url]) => url.endsWith('/counterparties'))).toHaveLength(1);
    const splitWrites = writes.filter(([url]) => url.endsWith('/splits'));
    expect(splitWrites[1]?.[1]?.body).toBe(splitWrites[0]?.[1]?.body);
    expect(splitWrites[1]?.[1]?.headers).toEqual(splitWrites[0]?.[1]?.headers);
  });

  it('starts the payer picker blank and never offers me', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const payer = screen.getByRole('combobox', { name: '付款人' });
    expect(payer).toHaveValue('');
    await user.click(payer);

    expect(await screen.findByRole('option', { name: '小明' }, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '我' })).not.toBeInTheDocument();
  });

  it('keeps the split list when choosing another payer and restores the toggle on account mode', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '3000');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('checkbox', { name: '分帳' }));
    const addPerson = screen.getByRole('combobox', { name: '＋ 新增分帳對象' });
    await user.type(addPerson, '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));

    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const payer = screen.getByRole('combobox', { name: '付款人' });
    await user.type(payer, '小華');
    await user.click(await screen.findByRole('option', { name: '＋ 新增「小華」' }, WAIT));
    expect(screen.queryByRole('region', { name: '分帳' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '改為選帳戶' }));
    const splitSection = screen.getByRole('region', { name: '分帳' });
    expect(within(splitSection).getByRole('checkbox', { name: '分帳' })).toBeChecked();
    expect(within(splitSection).getAllByRole('listitem')).toHaveLength(2);
    expect(within(splitSection).getAllByRole('listitem')[1]).toHaveTextContent('小明');
    expect(within(splitSection).queryByText('小華')).not.toBeInTheDocument();
  });

  it('applies the blank recipient picker and one-person request to income', async () => {
    const incomeCategory = { id: 'cat-income', name: '薪資', type: 'INCOME', icon: null };
    routeFetch(trackingLedger, { categories: [incomeCategory] });
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.click(screen.getByRole('button', { name: '收入' }));
    await user.type(screen.getByLabelText('金額'), '750');
    await user.click(screen.getByRole('combobox', { name: '分類' }));
    await user.click(await screen.findByRole('option', { name: incomeCategory.name }, WAIT));
    await user.click(screen.getByRole('button', { name: '改為選收款人' }));
    const payee = screen.getByRole('combobox', { name: '收款人' });
    expect(payee).toHaveValue('');
    await user.click(payee);
    expect(await screen.findByRole('option', { name: '小明' }, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '我' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: '小明' }));

    expect(screen.queryByRole('region', { name: '分帳' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    expect(await postedBody('/splits')).toMatchObject({
      type: 'INCOME',
      categoryId: incomeCategory.id,
      total: 75000,
      payer: { counterpartyId: 'cp-1' },
      method: 'EQUAL',
      participants: [{ counterpartyId: null }],
    });
  });

  it('edits an older payer split using my share and saves it as one-person equal', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const legacySplit: Split = {
      id: 'split-legacy',
      type: 'EXPENSE',
      ledgerId: 'ledger-1',
      category: { id: 'cat-1', name: '餐飲' },
      total: 320000,
      date: '2026-08-12T04:00:00.000Z',
      title: '晚餐',
      note: null,
      payer: { counterpartyId: 'cp-1', name: '小明' },
      payerEntryId: null,
      account: null,
      method: 'EQUAL',
      precision: 'CENT',
      participants: [
        {
          counterpartyId: 'cp-1',
          name: '小明',
          share: 80000,
          ratio: null,
          entryId: null,
          sync: null,
        },
        {
          counterpartyId: 'cp-2',
          name: '小華',
          share: 80000,
          ratio: null,
          entryId: null,
          sync: null,
        },
        { counterpartyId: null, name: null, share: 80000, ratio: null, entryId: null, sync: null },
        {
          counterpartyId: 'cp-3',
          name: '阿美',
          share: 80000,
          ratio: null,
          entryId: null,
          sync: null,
        },
      ],
      createdAt: '2026-08-12T04:00:00.000Z',
      updatedAt: '2026-08-12T04:00:00.000Z',
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} split={legacySplit} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByLabelText('分類', {}, WAIT);
    expect(screen.getByLabelText('金額')).toHaveValue('800');
    expect(screen.queryByRole('region', { name: '分帳' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '儲存' }));

    expect(await patchedBody('/splits/split-legacy')).toMatchObject({
      total: 80000,
      payer: { counterpartyId: 'cp-1' },
      method: 'EQUAL',
      participants: [{ counterpartyId: null }],
    });
    const patch = fetchMock.mock.calls.find(
      ([url, init]) => url.endsWith('/splits/split-legacy') && init?.method === 'PATCH',
    );
    expect((patch?.[1]?.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
  });

  it('submits an equal split with the selected account and all four participants', async () => {
    routeFetch(trackingLedger);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TransactionForm ledger={trackingLedger} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '3000');
    await selectFoodCategory(user);
    await user.type(screen.getByLabelText('名稱'), '晚餐');
    await user.click(screen.getByRole('checkbox', { name: '分帳' }));
    const addPerson = screen.getByRole('combobox', { name: '＋ 新增分帳對象' });
    await user.type(addPerson, '小明');
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));
    await user.type(addPerson, '小華');
    await user.click(await screen.findByRole('option', { name: '＋ 新增「小華」' }, WAIT));
    await user.type(addPerson, '阿美');
    await user.click(await screen.findByRole('option', { name: '＋ 新增「阿美」' }, WAIT));

    const splitSection = screen.getByRole('region', { name: '分帳' });
    const participants = within(splitSection).getAllByRole('listitem');
    expect(participants).toHaveLength(4);
    participants.forEach((participant) => {
      expect(within(participant).getByText('$750')).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const body = await postedBody('/splits');
    expect(body).toMatchObject({
      type: 'EXPENSE',
      categoryId: 'cat-1',
      title: '晚餐',
      total: 300000,
      accountId: 'acc-1',
      method: 'EQUAL',
    });
    expect(body.participants).toHaveLength(4);
    expect(body.participants).toEqual(
      expect.arrayContaining([
        { counterpartyId: null },
        { counterpartyId: 'cp-1' },
        { counterpartyId: 'new-小華' },
        { counterpartyId: 'new-阿美' },
      ]),
    );
  });

  it('SC-W87 shared expense starts with member shares and POSTs a keyed ledger split', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();

    const section = await screen.findByRole('region', { name: '分帳' }, WAIT);
    expect(within(section).getByRole('checkbox', { name: '分帳' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '我' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '小明' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '小華' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '阿美' })).not.toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '小安' })).not.toBeChecked();

    await user.type(screen.getByLabelText('金額'), '6000');
    await selectFoodCategory(user);
    const participantRows = within(section).getAllByRole('listitem');
    for (const name of ['我', '小明', '小華']) {
      const row = participantRows.find((item) => item.textContent?.includes(name));
      expect(row).toBeDefined();
      expect(within(row!).getByText('$2,000')).toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const request = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(request.method).toBe('POST');
    expect(request.body).toMatchObject({
      type: 'EXPENSE',
      amount: 600000,
      ledgerSplit: {
        method: 'EQUAL',
        precision: 'CENT',
        shares: [
          { personId: 'person-me' },
          { personId: 'person-ming' },
          { personId: 'person-hua' },
        ],
      },
    });
    expect(request.body).not.toHaveProperty('payerPersonId');
  });

  it('SC-W88 selects another payer without an account and keeps the shared split active', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();

    await screen.findByLabelText('帳戶', {}, WAIT);
    await user.type(screen.getByLabelText('金額'), '1500');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const payer = screen.getByRole('combobox', { name: '付款人' });
    expect(payer).toHaveValue('');
    await user.click(payer);
    expect(screen.queryByRole('option', { name: '我' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: '小明' }, WAIT));

    expect(screen.queryByRole('combobox', { name: '帳戶' })).not.toBeInTheDocument();
    const section = screen.getByRole('region', { name: '分帳' });
    expect(within(section).getByRole('checkbox', { name: '分帳' })).toBeChecked();
    expect(screen.getByText('你欠小明 $500')).toBeInTheDocument();
    expect(screen.getByText('小華欠小明 $500')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const request = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(request.method).toBe('POST');
    expect(request.body).toMatchObject({
      payerPersonId: 'person-ming',
      amount: 150000,
      ledgerSplit: { method: 'EQUAL' },
    });
    const submittedSplit = request.body.ledgerSplit as { shares?: unknown[] };
    expect(Array.isArray(submittedSplit.shares)).toBe(true);
    expect(request.body).not.toHaveProperty('accountId');
  });

  it('SC-W89 keeps unchecked people visible, restores their preview, then POSTs the checked keys', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();

    const section = await screen.findByRole('region', { name: '分帳' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '1500');
    await selectFoodCategory(user);
    const huaCheckbox = within(section).getByRole('checkbox', { name: '小華' });
    await user.click(huaCheckbox);
    const huaRow = within(section)
      .getAllByRole('listitem')
      .find((item) => item.textContent?.includes('小華'))!;
    expect(huaRow).toHaveTextContent('小華');
    expect(huaRow).not.toHaveTextContent('$500');
    for (const name of ['我', '小明']) {
      const row = within(section)
        .getAllByRole('listitem')
        .find((item) => item.textContent?.includes(name));
      expect(row).toBeDefined();
      expect(within(row!).getByText('$750')).toBeInTheDocument();
    }

    await user.click(huaCheckbox);
    for (const name of ['我', '小明', '小華']) {
      const row = within(section)
        .getAllByRole('listitem')
        .find((item) => item.textContent?.includes(name));
      expect(row).toBeDefined();
      expect(within(row!).getByText('$500')).toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const request = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(request.method).toBe('POST');
    expect(request.body).toMatchObject({
      ledgerSplit: {
        shares: [
          { personId: 'person-me' },
          { personId: 'person-ming' },
          { personId: 'person-hua' },
        ],
      },
    });

    await user.type(screen.getByLabelText('金額'), '100');
    for (const name of ['我', '小明', '小華']) {
      await user.click(within(section).getByRole('checkbox', { name }));
    }
    expect(screen.getByRole('button', { name: /^新增$/ })).toBeDisabled();
  });

  it('SC-W90 creates a typed payer once even if the form submits twice before rendering', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();

    await screen.findByRole('combobox', { name: '帳戶' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '500');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    await user.type(screen.getByRole('combobox', { name: '付款人' }), '新客人');
    const submit = screen.getByRole('button', { name: /^新增$/ });
    expect(submit).toBeEnabled();
    const form = submit.closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });

    const peopleRequest = await requestDetails('POST', '/ledgers/ledger-shared/people');
    const transactionRequest = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(peopleRequest.path.endsWith('/ledgers/ledger-shared/people')).toBe(true);
    expect(peopleRequest.method).toBe('POST');
    expect(peopleRequest.body).toEqual({ name: '新客人' });
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) => url.endsWith('/ledgers/ledger-shared/people') && init?.method === 'POST',
      ),
    ).toHaveLength(1);
    const peopleCallIndex = fetchMock.mock.calls.findIndex(
      ([url, init]) => url.endsWith('/ledgers/ledger-shared/people') && init?.method === 'POST',
    );
    const transactionCallIndex = fetchMock.mock.calls.findIndex(
      ([url, init]) =>
        url.endsWith('/ledgers/ledger-shared/transactions') && init?.method === 'POST',
    );
    expect(peopleCallIndex).toBeGreaterThanOrEqual(0);
    expect(transactionCallIndex).toBeGreaterThan(peopleCallIndex);
    expect(transactionRequest.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(transactionRequest.method).toBe('POST');
    expect(transactionRequest.body).toMatchObject({
      payerPersonId: 'created-新客人',
      ledgerSplit: { method: 'EQUAL' },
    });
    const submittedSplit = transactionRequest.body.ledgerSplit as { shares?: unknown[] };
    expect(Array.isArray(submittedSplit.shares)).toBe(true);
  });

  it('reuses the created payer when retrying before the people query has refreshed', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const route = fetchMock.getMockImplementation()!;
    let transactionAttempts = 0;
    fetchMock.mockImplementation((url, init) => {
      if (url.endsWith('/transactions') && init?.method === 'POST' && ++transactionAttempts === 1) {
        return Promise.reject(new TypeError('connection lost'));
      }
      return route(url, init);
    });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();
    await user.type(screen.getByLabelText('金額'), '500');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    await user.type(screen.getByRole('combobox', { name: '付款人' }), '新客人');
    const submit = screen.getByRole('button', { name: /^新增$/ });
    await user.click(submit);
    await screen.findByRole('alert');
    await user.click(submit);
    await waitFor(() => expect(transactionAttempts).toBe(2));

    const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    const payerWrites = writes.filter(([url]) => url.endsWith('/people'));
    const transactionWrites = writes.filter(([url]) => url.endsWith('/transactions'));
    expect(payerWrites).toHaveLength(1);
    expect(transactionWrites[1]?.[1]?.body).toBe(transactionWrites[0]?.[1]?.body);
    expect(transactionWrites[1]?.[1]?.headers).toEqual(transactionWrites[0]?.[1]?.headers);
  });

  it('SC-W91 opens a legacy shared transaction with no split and PATCHes current members only', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm(sharedTransaction({ ledgerSplit: null }));
    await waitForSharedPeople();

    const section = await screen.findByRole('region', { name: '分帳' }, WAIT);
    const toggle = within(section).getByRole('checkbox', { name: '分帳' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(within(section).getByRole('checkbox', { name: '我' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '小明' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '小華' })).toBeChecked();
    expect(within(section).getByRole('checkbox', { name: '阿美' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails('PATCH', '/ledgers/ledger-shared/transactions/txn-shared');
    const patch = fetchMock.mock.calls.find(
      ([url, init]) => url.endsWith('/transactions/txn-shared') && init?.method === 'PATCH',
    );
    expect((patch?.[1]?.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions/txn-shared')).toBe(true);
    expect(request.method).toBe('PATCH');
    expect(request.body).toMatchObject({
      payerPersonId: 'person-me',
      ledgerSplit: {
        method: 'EQUAL',
        shares: [
          { personId: 'person-me' },
          { personId: 'person-ming' },
          { personId: 'person-hua' },
        ],
      },
    });
  });

  it('SC-W91 PATCHes ledgerSplit null when an existing shared split is switched off', async () => {
    const existingSplit = {
      method: 'EQUAL' as const,
      precision: 'CENT' as const,
      shares: sharedPeople.slice(0, 3).map((person) => ({ person, share: 50000, ratio: null })),
    };
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm(
      sharedTransaction({ ledgerSplit: existingSplit, payer: sharedPeople[1]!, account: null }),
    );
    await waitForSharedPeople();

    const section = await screen.findByRole('region', { name: '分帳' }, WAIT);
    expect(screen.getByRole('combobox', { name: '付款人' })).toHaveValue('小明');
    await screen.findByRole('checkbox', { name: '小明' }, WAIT);
    const toggle = within(section).getByRole('checkbox', { name: '分帳' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails('PATCH', '/ledgers/ledger-shared/transactions/txn-shared');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions/txn-shared')).toBe(true);
    expect(request.method).toBe('PATCH');
    expect(request.body).toMatchObject({ payerPersonId: 'person-ming', ledgerSplit: null });
  });

  it('SC-W99 keeps a LEFT person unmarked in both lists and can POST them as payer and share', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();

    const section = await screen.findByRole('region', { name: '分帳' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '1500');
    await selectFoodCategory(user);
    const leftCheckbox = within(section).getByRole('checkbox', { name: '小安' });
    expect(leftCheckbox).not.toBeChecked();
    expect(section).not.toHaveTextContent('已離開');
    await user.click(leftCheckbox);
    await user.click(screen.getByRole('button', { name: '改為選付款人' }));
    const payer = screen.getByRole('combobox', { name: '付款人' });
    await user.click(payer);
    await user.click(await screen.findByRole('option', { name: '小安' }, WAIT));
    expect(screen.queryByText('已離開')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const request = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(request.method).toBe('POST');
    expect(request.body).toMatchObject({
      payerPersonId: 'person-left',
    });
    const submittedSplit = request.body.ledgerSplit as { shares?: { personId: string }[] };
    expect(submittedSplit.shares?.map((share) => share.personId)).toContain('person-left');
  });

  it('PATCHes my person id and a newly selected account when another payer changes back to me', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm(
      sharedTransaction({ payer: sharedPeople[1]!, account: null, ledgerSplit: null }),
    );
    await waitForSharedPeople();

    await user.click(screen.getByRole('button', { name: '改為選帳戶' }));
    await user.selectOptions(screen.getByRole('combobox', { name: '帳戶' }), 'acc-2');
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const request = await requestDetails('PATCH', '/ledgers/ledger-shared/transactions/txn-shared');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions/txn-shared')).toBe(true);
    expect(request.method).toBe('PATCH');
    expect(request.body).toMatchObject({ payerPersonId: 'person-me', accountId: 'acc-2' });
  });

  it('submits filled custom amounts that match the preview after the total changes', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();

    await user.type(screen.getByLabelText('金額'), '3000');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '分帳選項' }));
    await user.click(screen.getByRole('tab', { name: '金額' }));
    await user.clear(screen.getByLabelText('我 金額'));
    await user.type(screen.getByLabelText('我 金額'), '1000');
    expect(screen.getByLabelText('小明 金額')).toHaveValue('1000');
    expect(screen.getByLabelText('小華 金額')).toHaveValue('1000');
    await user.click(screen.getByRole('button', { name: '儲存' }));

    const total = screen.getByLabelText('金額');
    await user.clear(total);
    await user.type(total, '6000');
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const request = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(request.method).toBe('POST');
    const splitInput = request.body.ledgerSplit as {
      shares: Array<{ personId: string; amount?: number }>;
    };
    expect(splitInput.shares.reduce((sum, share) => sum + (share.amount ?? 0), 0)).toBe(600000);
    expect(splitInput.shares.find((share) => share.personId === 'person-me')?.amount).toBe(100000);
  });

  it('submits positive ratios adding to 10000 after rechecking a previously excluded person', async () => {
    routeFetch(sharedLedger, { ledgerPeople: sharedPeople });
    const user = userEvent.setup();
    renderSharedForm();
    await waitForSharedPeople();

    const section = await screen.findByRole('region', { name: '分帳' }, WAIT);
    await user.type(screen.getByLabelText('金額'), '3000');
    await selectFoodCategory(user);
    await user.click(screen.getByRole('button', { name: '分帳選項' }));
    await user.click(screen.getByRole('tab', { name: '比例' }));
    await user.clear(screen.getByLabelText('我 比例'));
    await user.type(screen.getByLabelText('我 比例'), '20');
    expect(screen.getByLabelText('小明 比例')).toHaveValue(40);
    expect(screen.getByLabelText('小華 比例')).toHaveValue(40);
    await user.click(screen.getByRole('button', { name: '儲存' }));

    await user.click(within(section).getByRole('checkbox', { name: '阿美' }));
    await user.click(screen.getByRole('button', { name: /^新增$/ }));

    const request = await requestDetails('POST', '/ledgers/ledger-shared/transactions');
    expect(request.path.endsWith('/ledgers/ledger-shared/transactions')).toBe(true);
    expect(request.method).toBe('POST');
    const splitInput = request.body.ledgerSplit as {
      shares: Array<{ personId: string; ratio?: number }>;
    };
    const ratios = splitInput.shares.map((share) => share.ratio ?? 0);
    expect(ratios.every((ratio) => ratio > 0)).toBe(true);
    expect(ratios.reduce((sum, ratio) => sum + ratio, 0)).toBe(10000);
  });
});

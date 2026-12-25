import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  AssistantTurnRequest,
  AssistantTurnResponse,
  LedgerSummary,
  StatisticsEntries,
  Transaction,
} from '@ledger/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageToolbarSlotProvider } from '../../app/PageToolbarSlotProvider';
import { usePageToolbarSlot } from '../../app/PageToolbarSlotContext';
import { RightPanel } from '../../app/RightPanel';
import { RightPanelProvider } from '../../app/RightPanelProvider';
import { ApiError } from '../../lib/api-client';
import { clearToken, writeToken } from '../../lib/token-storage';
import { AuthContext } from '../auth/auth-context';
import { AiAssistant } from './AiAssistant';
import { AiSessionProvider } from './ai-session';

const mocks = vi.hoisted(() => ({
  token: 'token-a',
  userId: 'user-a',
  authenticated: true,
  ledgers: [] as LedgerSummary[],
  apiRequest: vi.fn(),
}));

vi.mock('../auth/use-current-user', () => ({
  useCurrentUser: () => ({ data: mocks.authenticated ? { id: mocks.userId } : undefined }),
}));
vi.mock('../import-review/use-import-capability', () => ({
  useImportCapability: () => ({
    desktop: true,
    status: 'not-open',
    observed: 'not-open',
    generation: 1,
    token: mocks.token,
    retry: vi.fn(),
  }),
}));
vi.mock('../../lib/api-client', async () => {
  const actual =
    await vi.importActual<typeof import('../../lib/api-client')>('../../lib/api-client');
  return {
    ...actual,
    apiRequest: mocks.apiRequest,
  };
});

const writableLedger: LedgerSummary = {
  id: 'ledger-w',
  name: '日常帳本',
  kind: 'PERSONAL',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
};

const viewerLedger: LedgerSummary = {
  id: 'ledger-v',
  name: '家庭檢視',
  kind: 'SHARED',
  role: 'VIEWER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
};

const archivedLedger: LedgerSummary = {
  id: 'ledger-a',
  name: '去年帳本',
  kind: 'PERSONAL',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: '2026-11-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const draftFixture = {
  ledgerId: writableLedger.id,
  type: 'EXPENSE' as const,
  amount: 12000,
  date: '2026-12-25',
  title: '午餐',
  categoryId: 'cat-food',
  newCategoryName: null,
  accountId: 'acc-card',
  toAccountId: null,
  accountCandidateIds: [],
  toAccountCandidateIds: [],
};

const entriesFixture: StatisticsEntries = {
  totals: {
    ledger: { income: 0, expense: 12000, net: -12000 },
    mine: { income: 0, expense: 6000, net: -6000 },
  },
  count: 1,
  entries: [
    {
      date: '2026-12-12',
      title: '合吃晚餐',
      category: { id: 'cat-food', name: '餐飲' },
      groupKind: 'CATEGORY',
      direction: 'EXPENSE',
      amount: 6000,
      transactionId: 'tx-split-1',
    },
  ],
  nextOffset: null,
  version: 'c'.repeat(64),
};

const txDetailFixture: Transaction = {
  id: 'tx-split-1',
  ledgerId: viewerLedger.id,
  type: 'EXPENSE',
  amount: 12000,
  currency: 'TWD',
  date: '2026-12-12T04:00:00.000Z',
  title: '合吃晚餐',
  note: '聚餐',
  categoryId: 'cat-food',
  category: { id: 'cat-food', name: '餐飲', type: 'EXPENSE', icon: null },
  accountId: 'acc-card',
  account: { id: 'acc-card', name: '信用卡', type: 'CREDIT_CARD' },
  toAccountId: null,
  toAccount: null,
  createdAt: '2026-12-12T04:00:00.000Z',
  updatedAt: '2026-12-12T04:00:00.000Z',
  createdBy: 'user-a',
  deletedAt: null,
  split: null,
  debt: null,
  marked: false,
} as unknown as Transaction;

function Slot() {
  const { setElement } = usePageToolbarSlot();
  return <div ref={setElement} />;
}

function renderPanel(initialLedger: LedgerSummary = writableLedger) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const auth = {
    token: mocks.authenticated ? mocks.token : null,
    isAuthenticated: mocks.authenticated,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    setToken: vi.fn(),
  };
  function Harness({ ledger }: { ledger: LedgerSummary }) {
    return (
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={auth}>
          <MemoryRouter>
            <RightPanelProvider>
              <PageToolbarSlotProvider>
                <AiSessionProvider activeLedgerId={ledger.id}>
                  <Slot />
                  <RightPanel />
                  <AiAssistant ledger={ledger} activeDraftKey={null} onSelect={vi.fn()} />
                </AiSessionProvider>
              </PageToolbarSlotProvider>
            </RightPanelProvider>
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>
    );
  }
  const view = render(<Harness ledger={initialLedger} />);
  return {
    ...view,
    switchLedger: (next: LedgerSummary) => view.rerender(<Harness ledger={next} />),
    logout: () => {
      mocks.authenticated = false;
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={{ ...auth, token: null, isAuthenticated: false }}>
            <MemoryRouter>
              <RightPanelProvider>
                <PageToolbarSlotProvider>
                  <AiSessionProvider activeLedgerId={initialLedger.id}>
                    <Slot />
                    <RightPanel />
                    <AiAssistant ledger={initialLedger} activeDraftKey={null} onSelect={vi.fn()} />
                  </AiSessionProvider>
                </PageToolbarSlotProvider>
              </RightPanelProvider>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );
    },
  };
}

/** 驗證對話式助手面板的 9 種回應、權限、接續提問、取消與晚到回應丟棄。 */
describe('對話式助手面板（4e 第 1 段 S3）', () => {
  beforeEach(() => {
    mocks.token = 'token-a';
    writeToken(mocks.token);
    mocks.userId = 'user-a';
    mocks.authenticated = true;
    mocks.ledgers = [writableLedger, viewerLedger, archivedLedger];
    mocks.apiRequest.mockReset();
    mocks.apiRequest.mockImplementation((path: string) => {
      if (path.startsWith('/ledgers')) {
        if (path.includes('/statistics/entries')) return Promise.resolve(entriesFixture);
        if (path.includes('/transactions/tx-split-1')) return Promise.resolve(txDetailFixture);
        if (path.includes('/categories'))
          return Promise.resolve([{ id: 'cat-food', name: '餐飲', type: 'EXPENSE', icon: null }]);
        return Promise.resolve(mocks.ledgers);
      }
      if (path === '/accounts') return Promise.resolve([{ id: 'acc-card', name: '信用卡' }]);
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    clearToken();
    vi.restoreAllMocks();
  });

  it('SC-P63 依序呈現 9 種回應與 DRAFTS 額外提示，且只呼叫 /ai/assistant-turns', async () => {
    const user = userEvent.setup();
    const responses: AssistantTurnResponse[] = [
      {
        kind: 'DRAFTS',
        drafts: [draftFixture],
        hasOtherRequest: true,
        skippedReadOnlyCount: 2,
      },
      {
        kind: 'QUERY',
        ledgerId: writableLedger.id,
        from: '2026-12-01',
        to: '2026-12-31',
        perspective: 'LEDGER',
        direction: 'EXPENSE',
        categoryIds: ['cat-food'],
        includeUncategorized: false,
      },
      { kind: 'HELP', code: 'IMPORT_HISTORY' },
      { kind: 'ENTRY_ACTION', action: 'CONFIRM' },
      { kind: 'UNSUPPORTED', code: 'ACCOUNT_BALANCE' },
      { kind: 'NOT_FOUND', target: 'LEDGER', term: '露營帳本' },
      { kind: 'REJECTED', reason: 'RANGE_TOO_LONG' },
      { kind: 'REJECTED', reason: 'LEDGER_READ_ONLY', ledgerName: '家庭檢視' },
      { kind: 'OUT_OF_SCOPE' },
      { kind: 'UNCLEAR' },
    ];
    let index = 0;
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation((path: string, options?: unknown) => {
      if (path === '/ai/assistant-turns') {
        const reply = responses[index++];
        return Promise.resolve(reply);
      }
      return baseImpl(path, options);
    });

    renderPanel();
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const input = screen.getByRole('textbox', { name: '記帳或查詢' });
    expect(input).toHaveAttribute('placeholder', '記一筆，或問這個月花多少');

    const send = async (text: string) => {
      await user.clear(input);
      await user.type(input, text);
      await user.click(screen.getByRole('button', { name: '送出' }));
    };

    await send('午餐 120');
    expect(await screen.findByText('其他要求請分開輸入')).toBeVisible();
    expect(screen.getByText('有 2 筆的帳本只能檢視')).toBeVisible();

    await send('這個月吃飯花多少');
    expect(await screen.findByTestId('query-primary-expense')).toHaveTextContent('$120');

    await send('怎麼撤銷上次匯入');
    expect(await screen.findByText('查看匯入紀錄與撤銷')).toBeVisible();

    await send('全部入帳');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '確認入帳：午餐' })).toHaveFocus(),
    );

    await send('我帳戶剩多少');
    expect(await screen.findByText('目前還不能這樣做')).toBeVisible();

    await send('露營帳本花多少');
    expect(await screen.findByText('找不到帳本「露營帳本」')).toBeVisible();

    await send('2000 年到現在');
    expect(await screen.findByText('查詢期間最多 366 天')).toBeVisible();

    await send('家庭檢視午餐 100');
    expect(await screen.findByText('帳本「家庭檢視」只能檢視')).toBeVisible();

    await send('推薦一部電影');
    expect(await screen.findByText('我只能處理記帳相關的事')).toBeVisible();

    await send('啊啊啊');
    expect(await screen.findByText('我看不懂這句，請換個說法')).toBeVisible();

    expect(mocks.apiRequest.mock.calls.some(([path]) => path === '/ai/parse-transaction')).toBe(
      false,
    );
  }, 15_000);

  it('SC-P70 接續提問帶上修改後的條件；換帳本與新對話後不帶', async () => {
    const user = userEvent.setup();
    const sentBodies: AssistantTurnRequest[] = [];
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation(
      (path: string, options?: { body?: AssistantTurnRequest }) => {
        if (path === '/ai/assistant-turns' && options?.body) {
          sentBodies.push(options.body);
          return Promise.resolve({
            kind: 'QUERY',
            ledgerId: options.body.ledgerId,
            from: '2026-12-01',
            to: '2026-12-31',
            perspective: 'LEDGER',
            direction: 'EXPENSE',
            categoryIds: [],
            includeUncategorized: false,
          } satisfies AssistantTurnResponse);
        }
        return baseImpl(path, options);
      },
    );

    const { switchLedger } = renderPanel(writableLedger);
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const input = screen.getByRole('textbox', { name: '記帳或查詢' });

    await user.type(input, '這個月花多少');
    await user.click(screen.getByRole('button', { name: '送出' }));
    await screen.findByTestId('query-primary-expense');

    // 修改方向為收入
    await user.click(screen.getByRole('button', { name: '收入' }));
    await user.type(input, '那上個月呢');
    await user.click(screen.getByRole('button', { name: '送出' }));

    await waitFor(() => expect(sentBodies).toHaveLength(2));
    expect(sentBodies[0]?.previousQuery).toBeUndefined();
    expect(sentBodies[1]?.previousQuery).toMatchObject({
      ledgerId: writableLedger.id,
      direction: 'INCOME',
    });

    // 換帳本後不帶 previousQuery
    switchLedger(viewerLedger);
    await user.type(input, '這個月花多少');
    await user.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(sentBodies).toHaveLength(3));
    expect(sentBodies[2]?.previousQuery).toBeUndefined();

    // 開新對話後不帶 previousQuery
    await user.click(screen.getByRole('button', { name: '新對話' }));
    await user.type(input, '再問一次');
    await user.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(sentBodies).toHaveLength(4));
    expect(sentBodies[3]?.previousQuery).toBeUndefined();
  });

  it('決策 567 檢視者與已封存帳本可開啟查詢，隱藏記帳與附件操作', async () => {
    const user = userEvent.setup();
    const { switchLedger } = renderPanel(viewerLedger);
    const launcher = screen.getByRole('button', { name: 'AI 記帳' });
    expect(launcher).toBeEnabled();
    await user.click(launcher);
    const panel = screen.getByRole('region', { name: 'AI 記帳助手' });
    expect(within(panel).getByRole('textbox', { name: '查詢帳本' })).toHaveAttribute(
      'placeholder',
      '問這個月花多少',
    );
    expect(within(panel).queryByRole('button', { name: '加入附件' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: '匯入尚未開放' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: '記一筆' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: '上傳收據或帳單' })).not.toBeInTheDocument();

    switchLedger(archivedLedger);
    expect(within(panel).getByRole('textbox', { name: '查詢帳本' })).toHaveAttribute(
      'placeholder',
      '問這個月花多少',
    );
    expect(within(panel).queryByRole('button', { name: '記一筆' })).not.toBeInTheDocument();
  });

  it('點開明細列顯示整筆交易金額標示，返回時恢復焦點', async () => {
    const user = userEvent.setup();
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation((path: string, options?: unknown) => {
      if (path === '/ai/assistant-turns') {
        return Promise.resolve({
          kind: 'QUERY',
          ledgerId: viewerLedger.id,
          from: '2026-12-01',
          to: '2026-12-31',
          perspective: 'MINE',
          direction: 'EXPENSE',
          categoryIds: [],
          includeUncategorized: false,
        } satisfies AssistantTurnResponse);
      }
      return baseImpl(path, options);
    });

    renderPanel(viewerLedger);
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    await user.type(screen.getByRole('textbox', { name: '查詢帳本' }), '我這個月花多少');
    await user.click(screen.getByRole('button', { name: '送出' }));
    const row = await screen.findByRole('button', { name: /合吃晚餐/ });
    const panel = screen.getByRole('region', { name: 'AI 記帳助手' });
    await user.click(row);
    const detail = await within(panel).findByRole('region', { name: '交易明細' });
    expect(within(detail).getByText('整筆交易金額')).toBeVisible();
    expect(within(detail).getByText(/\$120/)).toBeVisible();
    await user.click(within(panel).getByRole('button', { name: '返回' }));
    expect(row).toHaveFocus();
  });

  it('SC-P76 取消等待後晚到的回應丟棄', async () => {
    const user = userEvent.setup();
    let resolveTurn!: (value: AssistantTurnResponse) => void;
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation((path: string, options?: unknown) => {
      if (path === '/ai/assistant-turns') {
        return new Promise<AssistantTurnResponse>((resolve) => {
          resolveTurn = resolve;
        });
      }
      return baseImpl(path, options);
    });

    renderPanel();
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const panel = screen.getByRole('region', { name: 'AI 記帳助手' });
    await user.type(within(panel).getByRole('textbox', { name: '記帳或查詢' }), '推薦一部電影');
    await user.click(within(panel).getByRole('button', { name: '送出' }));
    expect(await within(panel).findByText('處理中')).toBeVisible();
    await user.click(within(panel).getByRole('button', { name: '取消' }));
    resolveTurn({ kind: 'OUT_OF_SCOPE' });
    await waitFor(() => expect(within(panel).queryByText('處理中')).not.toBeInTheDocument());
    expect(within(panel).queryByText('我只能處理記帳相關的事')).not.toBeInTheDocument();
  });

  it('處理中頭像顯示閃爍形狀，回覆後消失', async () => {
    const user = userEvent.setup();
    let resolveTurn!: (value: AssistantTurnResponse) => void;
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation((path: string, options?: unknown) => {
      if (path === '/ai/assistant-turns') {
        return new Promise<AssistantTurnResponse>((resolve) => {
          resolveTurn = resolve;
        });
      }
      return baseImpl(path, options);
    });

    renderPanel();
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const panel = screen.getByRole('region', { name: 'AI 記帳助手' });
    expect(panel.querySelectorAll('[data-twinkle]')).toHaveLength(0);

    await user.type(within(panel).getByRole('textbox', { name: '記帳或查詢' }), '推薦一部電影');
    await user.click(within(panel).getByRole('button', { name: '送出' }));
    const processing = await within(panel).findByText('處理中');
    expect(processing).toBeVisible();
    const avatar = processing.parentElement?.parentElement?.parentElement?.querySelector('svg');
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar?.querySelectorAll('[data-spark]')).toHaveLength(2);
    expect(avatar?.querySelectorAll('[data-twinkle]')).toHaveLength(6);

    resolveTurn({ kind: 'OUT_OF_SCOPE' });
    await waitFor(() => expect(within(panel).queryByText('處理中')).not.toBeInTheDocument());
    expect(within(panel).getByText('我只能處理記帳相關的事')).toBeVisible();
    expect(panel.querySelectorAll('[data-twinkle]')).toHaveLength(0);
  });

  it('可以做什麼不使用 AI 且停用匯入時不列匯入說明；錯誤狀態下仍可用', async () => {
    const user = userEvent.setup();
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation((path: string, options?: unknown) => {
      if (path === '/ai/assistant-turns') {
        return Promise.reject(new ApiError(503, 'AI_NOT_CONFIGURED', 'disabled'));
      }
      return baseImpl(path, options);
    });

    renderPanel();
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const panel = screen.getByRole('region', { name: 'AI 記帳助手' });
    await user.type(within(panel).getByRole('textbox', { name: '記帳或查詢' }), '午餐 120');
    await user.click(within(panel).getByRole('button', { name: '送出' }));
    expect(await within(panel).findByText('AI 記帳還沒啟用。')).toBeVisible();
    await user.click(within(panel).getByRole('button', { name: '可以做什麼' }));
    const heading = await within(panel).findByRole('heading', { name: '可以做什麼' });
    const helpView = heading.closest('header')!.nextElementSibling as HTMLElement;
    expect(within(helpView).queryByText('上傳收據或帳單')).not.toBeInTheDocument();
    expect(within(helpView).getByText('用一句話記帳')).toBeVisible();
    expect(
      mocks.apiRequest.mock.calls.filter(([path]) => path === '/ai/assistant-turns'),
    ).toHaveLength(1);
  });

  it.each([
    ['switchLedger', 'QUERY'],
    ['switchLedger', 'DRAFTS'],
    ['logout', 'QUERY'],
    ['logout', 'DRAFTS'],
  ] as const)('SC-P76 %s 後晚到的 %s 回應不顯示', async (action, kind) => {
    const user = userEvent.setup();
    let resolveTurn!: (value: AssistantTurnResponse) => void;
    const baseImpl = mocks.apiRequest.getMockImplementation() as (
      path: string,
      options?: unknown,
    ) => Promise<unknown>;
    mocks.apiRequest.mockImplementation((path: string, options?: unknown) => {
      if (path === '/ai/assistant-turns') {
        return new Promise<AssistantTurnResponse>((resolve) => {
          resolveTurn = resolve;
        });
      }
      return baseImpl(path, options);
    });

    const harness = renderPanel(writableLedger);
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const panel = screen.getByRole('region', { name: 'AI 記帳助手' });
    await user.type(within(panel).getByRole('textbox', { name: '記帳或查詢' }), '午餐 120');
    await user.click(within(panel).getByRole('button', { name: '送出' }));
    expect(await within(panel).findByText('處理中')).toBeVisible();

    if (action === 'switchLedger') harness.switchLedger(viewerLedger);
    else harness.logout();

    resolveTurn(
      kind === 'QUERY'
        ? {
            kind: 'QUERY',
            ledgerId: writableLedger.id,
            from: '2026-12-01',
            to: '2026-12-31',
            perspective: 'LEDGER',
            direction: 'EXPENSE',
            categoryIds: [],
            includeUncategorized: false,
          }
        : {
            kind: 'DRAFTS',
            drafts: [draftFixture],
            hasOtherRequest: false,
            skippedReadOnlyCount: 0,
          },
    );

    await waitFor(() => expect(within(panel).queryByText('處理中')).not.toBeInTheDocument());
    expect(within(panel).queryByTestId('query-primary-expense')).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: '確認入帳：午餐' })).not.toBeInTheDocument();
  });
});

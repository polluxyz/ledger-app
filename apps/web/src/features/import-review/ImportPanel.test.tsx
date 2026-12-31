/** 以離線 HTTP 回應驗證登入路由、確認與失權時的工作區行為。 */
import { StrictMode, useLayoutEffect, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import type { LedgerSummary } from '@ledger/shared';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '../auth/auth-context';
import { ActiveLedgerContext } from '../ledgers/active-ledger-context';
import { LedgerSwitcher } from '../ledgers/LedgerSwitcher';
import { writeToken, clearToken } from '../../lib/token-storage';
import { invalidateAfterMoneyWrite } from '../../lib/invalidate-after-money-write';
import { importRequestTrace, writeFailures } from './import-write-test-cases';
import { RightPanel, RightPanelContent } from '../../app/RightPanel';
import { RightPanelProvider } from '../../app/RightPanelProvider';
import { useRightPanel } from '../../app/right-panel-context';
import { PageToolbarSlotProvider } from '../../app/PageToolbarSlotProvider';
import { usePageToolbarSlot } from '../../app/PageToolbarSlotContext';
import { AppProviders } from '../../app/providers';
import StatsPage from '../../pages/StatsPage';
import TransactionsPage from '../../pages/TransactionsPage';
import { AiAssistant } from '../ai/AiAssistant';
import { AiSessionProvider } from '../ai/ai-session';
import { ImportReviewProvider } from './ImportReviewProvider';
import { useImportReviewSession } from './import-review-context';
import { useImportDesktop } from './use-import-capability';
import { createProductionReviewService } from './production-review-service';
import { useSessionState } from './use-import-review-session-state';
import {
  INITIAL_SCOPE,
  type ReviewDraft,
  type ReviewReceipt,
  type ReviewView,
} from './review-service';

const ledger: LedgerSummary = {
  id: 'ledger-a',
  name: '測試第一本',
  kind: 'PERSONAL',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-12-18T00:00:00Z',
};
const second = { ...ledger, id: 'ledger-b', name: '測試第二本' };
const batch = { id: 'batch', title: '測試匯入批次', pending: 2, expiryNotice: null };
const view: ReviewView = {
  batch,
  scope: INITIAL_SCOPE,
  version: 'display-version',
  reviewVersion: { filter: 'ALL', version: 'accounting-version' },
  documents: [],
  rows: [],
  pages: 1,
  bulkCount: 0,
  canMatch: false,
  accounts: [],
  categories: [],
  batchTotals: { sourceRows: 2, drafts: 2, booked: 0, undone: 0 },
  counts: {
    all: 2,
    ready: 2,
    missing: 0,
    issue: 0,
    duplicate: 0,
    match: 0,
    skipped: 0,
    booked: 0,
    undone: 0,
  },
  selection: {
    selected: 2,
    remaining: 0,
    expected: 2,
    links: 0,
    notices: [],
    canSummarize: true,
    totals: [],
  },
};
const postingApproval = {
  review: view.reviewVersion,
  previewId: 'posting-preview',
  groupIds: ['first', 'second'],
};
const posting = {
  approval: postingApproval,
  summary: {
    counts: { sourceRows: 2, drafts: 2, linkOnly: 0, plannedEntries: 2, remainingDrafts: 0 },
    entries: [
      {
        date: '2026-12-18',
        kind: 'EXPENSE',
        currency: 'TWD',
        amountMinor: '-12345',
        minorUnitDigits: 2,
        sources: [],
      },
    ],
    links: [],
    proposals: [],
    totals: [{ currency: 'TWD', incomeMinor: '0', expenseMinor: '-12345', transferMinor: '0' }],
    settlementTotals: [],
  },
};

const receiptMoney = (minor: string) => ({ currency: 'TWD', minor, decimalPlaces: 2 });
const receipt: ReviewReceipt = {
  date: '2026-12-18',
  merchant: '',
  mode: 'TOTAL',
  paid: {
    id: 'paid',
    title: '實付來源',
    positions: ['第 1 頁第 7 列'],
    money: receiptMoney('50000'),
  },
  items: [
    {
      id: 'milk',
      title: '牛奶',
      categoryId: 'food',
      positions: ['第 1 頁第 1 列'],
      money: receiptMoney('10000'),
    },
    {
      id: 'eggs',
      title: '雞蛋',
      categoryId: 'food',
      positions: ['第 1 頁第 2 列'],
      money: receiptMoney('8000'),
    },
    {
      id: 'paper',
      title: '衛生紙',
      categoryId: 'daily',
      positions: ['第 1 頁第 3 列'],
      money: receiptMoney('12000'),
    },
    {
      id: 'soap',
      title: '洗衣精',
      categoryId: 'daily',
      positions: ['第 1 頁第 4 列'],
      money: receiptMoney('20000'),
    },
  ],
  adjustments: [],
  categories: [
    { id: 'food', name: '食品' },
    { id: 'daily', name: '日用品' },
  ],
  difference: receiptMoney('0'),
  plannedEntries: 1,
  canEdit: true,
  issues: [],
};

const receiptDraft: ReviewDraft = {
  id: 'receipt-display-row',
  draftId: 'receipt-draft',
  documentId: 'receipt-doc',
  title: '虛構商店收據',
  date: '2026-12-18',
  status: 'ready',
  reasons: [],
  positions: ['第 1 頁'],
  money: receiptMoney('50000'),
  sourceMoney: receiptMoney('50000'),
  amount: '500.00',
  direction: '支出',
  account: '現金',
  category: '食品',
  selection: 'bulk',
  selected: true,
  canReviewIndividually: false,
  canEdit: true,
  canSkip: false,
  duplicateReference: null,
  group: null,
  keepDuplicate: false,
};

function receiptView(
  detail: ReviewReceipt,
  version: string,
  status: ReviewDraft['status'] = 'ready',
): ReviewView {
  const canSummarize = detail.issues.length === 0 && status !== 'booked' && status !== 'undone';
  return {
    ...view,
    version,
    reviewVersion: { filter: 'ALL', version: `accounting-${version}` },
    documents: [
      {
        id: 'receipt-doc',
        name: '虛構收據.png',
        state: 'ready',
        pageCount: 1,
        draftCount: 1,
        exclusion: null,
        error: null,
      },
    ],
    rows: [
      {
        ...receiptDraft,
        receipt: detail,
        status,
        ...(canSummarize ? {} : { selection: 'none', selected: false }),
      },
    ],
    selection: {
      ...view.selection,
      selected: canSummarize ? 1 : 0,
      expected: canSummarize ? detail.plannedEntries : 0,
      canSummarize,
    },
  };
}
const now = '2026-12-18T00:00:00Z';
const historyItem = {
  batchId: 'batch',
  confirmationId: 'record',
  createdAt: now,
  groupCount: 2,
  undoneGroupCount: 0,
  transactionCount: 2,
  sourceTypes: ['PDF'],
};
const source = {
  sourceType: 'PDF',
  documentId: 'source-doc',
  ordinal: 1,
  positions: [{ page: 2, row: 4 }],
};
const record = {
  id: 'record',
  createdAt: now,
  groups: [
    {
      groupId: 'first',
      protectedAt: null,
      undo: null,
      sources: [{ ...source, transactionIds: ['txn'] }],
      transactions: [{ transactionId: 'txn', disposition: 'CREATED', deleted: false }],
    },
  ],
};
const undoApproval = {
  confirmationId: 'record',
  previewId: 'undo-preview',
  groups: [
    { groupId: 'first', version: 'v1', eligible: true },
    { groupId: 'second', version: 'v2', eligible: false },
  ],
};
const undo = {
  approval: undoApproval,
  groups: [
    {
      ...undoApproval.groups[0],
      reason: 'ELIGIBLE',
      expectedTransactionCount: 1,
      members: [{ transactionId: 'txn', reason: 'ELIGIBLE' }],
    },
    {
      ...undoApproval.groups[1],
      reason: 'GROUP_PROTECTED',
      expectedTransactionCount: 2,
      members: [
        { transactionId: 'protected', reason: 'EDITED' },
        { transactionId: 'partner', reason: 'GROUP_PROTECTED' },
      ],
    },
  ],
};

function page<T>(items: T[], pageNumber = 1, limit = 20, total = items.length) {
  return { page: pageNumber, limit, total, items };
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

function holdResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function controlDesktop() {
  let desktop = true;
  const viewport = new EventTarget();
  vi.stubGlobal('matchMedia', (query: string) =>
    Object.assign(viewport, { matches: !desktop && query === '(max-width: 900px)' }),
  );
  return (next: boolean) => {
    act(() => {
      desktop = next;
      viewport.dispatchEvent(new Event('change'));
    });
  };
}

function offlineResponse(url: string, init: RequestInit) {
  const { pathname, searchParams } = new URL(url);
  if (init.method === 'POST' && pathname.endsWith('/import-batches'))
    return json({ id: batch.id, version: 1 }, 201);
  if (init.method === 'POST' && pathname.endsWith('/documents'))
    return json(
      { version: Number(new Headers(init.headers).get('Import-Batch-Version')) + 1 },
      201,
    );
  if (pathname.endsWith('/import-batches'))
    return json(
      page(
        pathname.includes(second.id) ? [] : [{ id: batch.id }],
        1,
        20,
        pathname.includes(second.id) ? 0 : 1,
      ),
    );
  if (pathname.endsWith('/import-batches/batch'))
    return json({ id: batch.id, version: 1, counts: { drafts: 2 } });
  if (pathname.endsWith('/reviews')) return json(view);
  if (pathname.endsWith('/confirmation-previews')) return json(posting);
  if (pathname.endsWith('/confirmations')) {
    const { resume } = JSON.parse(init.body as string) as { resume?: boolean };
    return json(
      {
        confirmationId: 'record',
        groups: [
          { groupId: 'first', status: 'POSTED', transactionIds: ['txn'] },
          resume
            ? { groupId: 'second', status: 'POSTED', transactionIds: ['txn2'] }
            : { groupId: 'second', status: 'PENDING' },
        ],
      },
      201,
    );
  }
  if (pathname.endsWith('/import-confirmations')) {
    return json(
      searchParams.get('page') === '2'
        ? page([historyItem], 2, 20, 21)
        : page([historyItem], 1, 20, 21),
    );
  }
  if (pathname.endsWith('/confirmations/record')) return json(record);
  if (pathname.endsWith('/undo-previews')) return json(undo);
  if (pathname.endsWith('/undos'))
    return json(
      { groups: [{ id: 'undo', groupId: 'first', createdAt: now, transactionIds: ['txn'] }] },
      201,
    );
  if (pathname.endsWith('/transactions/txn'))
    return json({ id: 'txn', type: 'EXPENSE', title: '虛構交易', amount: 12345, date: now });
  if (pathname.endsWith('/transactions/txn/import-sources'))
    return json([{ batchId: 'batch', confirmationId: 'record', source }]);
  throw new Error(`Unexpected request: ${pathname}`);
}

function Slot() {
  const { setElement } = usePageToolbarSlot();
  const location = useLocation();
  return <div ref={setElement} data-testid="location" data-path={location.pathname} />;
}

function Fixture({
  active,
  token,
  children,
  unmountInNarrow,
  form,
}: {
  active: LedgerSummary;
  token: string | null;
  children?: ReactNode;
  unmountInNarrow: boolean;
  form?: ReactNode;
}) {
  const client = useQueryClient();
  const desktop = useImportDesktop();
  return (
    <ImportReviewProvider
      identity={token ?? ''}
      ledgerId={active.id}
      production
      createService={() => createProductionReviewService(active.id)}
      onMoneyWrite={() => invalidateAfterMoneyWrite(client)}
    >
      {children}
      <RightPanelProvider>
        <PageToolbarSlotProvider>
          <Slot />
          <LedgerSwitcher />
          <button type="button">面板外操作</button>
          <RightPanel />
          {form}
          {token && (
            <AiSessionProvider>
              {(!unmountInNarrow || desktop) && (
                <AiAssistant ledger={active} activeDraftKey={null} onSelect={() => {}} />
              )}
            </AiSessionProvider>
          )}
        </PageToolbarSlotProvider>
      </RightPanelProvider>
    </ImportReviewProvider>
  );
}

function mount(
  children?: ReactNode,
  unmountInNarrow = false,
  { strict = false, form }: { strict?: boolean; form?: ReactNode } = {},
) {
  const client = new QueryClient();
  const switchLedger = vi.fn();
  function element(active = ledger, token: string | null = 'session-a') {
    return (
      <QueryClientProvider client={client}>
        <AuthContext.Provider
          value={{
            token,
            isAuthenticated: token !== null,
            login: vi.fn(),
            register: vi.fn(),
            logout: vi.fn(),
          }}
        >
          <MemoryRouter initialEntries={['/transactions']}>
            <ActiveLedgerContext.Provider
              value={{
                ledger: active,
                ledgers: [ledger, second],
                setActiveLedgerId: switchLedger,
                isLoading: false,
                error: null,
              }}
            >
              <Fixture active={active} token={token} unmountInNarrow={unmountInNarrow} form={form}>
                {children}
              </Fixture>
            </ActiveLedgerContext.Provider>
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>
    );
  }
  return { ...render(element(), { reactStrictMode: strict }), element, switchLedger };
}

function TestTransactionForm() {
  const { requestFocus } = useRightPanel();
  return (
    <>
      <button type="button" onClick={requestFocus}>
        新增測試交易
      </button>
      <RightPanelContent>
        <input aria-label="測試交易金額" />
      </RightPanelContent>
    </>
  );
}

/** 確認只有使用者點擊會送出寫入，並在切換時丟棄失效的範圍。 */
describe('正式桌機匯入', () => {
  const serve = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const requestCount = (suffix: string) =>
    serve.mock.calls.filter(([url]) => new URL(url).pathname.endsWith(suffix)).length;
  async function continueBatch(user: ReturnType<typeof userEvent.setup>, title = batch.title) {
    await user.click(await screen.findByRole('button', { name: /^續辦 \d+ 批/ }));
    await user.click(await screen.findByRole('button', { name: `續辦 ${title}` }));
  }

  async function openBatch(user: ReturnType<typeof userEvent.setup>) {
    await openChat(user);
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await screen.findByRole('heading', { name: batch.title });
  }

  async function openRecord(user: ReturnType<typeof userEvent.setup>) {
    await openChat(user);
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
  }

  it.each(
    ['/transactions', '/stats'].flatMap((pagePath) =>
      (['有快取', '待重讀', '不存在', '空值', '空白'] as const).map((state) => ({
        pagePath,
        state,
      })),
    ),
  )('第 5 次複查 1：$pagePath 帳本清單 $state', async ({ pagePath, state }) => {
    const user = userEvent.setup();
    serve.mockImplementation((url) => {
      const endpoint = new URL(url).pathname;
      if (endpoint.includes('/statistics')) return Promise.resolve(json(null));
      return Promise.resolve(json(endpoint.endsWith('/transactions') ? page([]) : []));
    });
    function RoutedLedger() {
      const [active, setActive] = useState(ledger);
      const [failed, setFailed] = useState(state !== '不存在');
      const location = useLocation();
      const ledgerState = {
        ledger: active,
        ledgers: state === '不存在' || (failed && state === '待重讀') ? [ledger] : [ledger, second],
        setActiveLedgerId: (id: string) => setActive(id === second.id ? second : ledger),
        isLoading: false,
        error: failed ? new Error('帳本讀取失敗') : null,
        retryLedgers: () => setFailed(false),
      };
      return (
        <ActiveLedgerContext.Provider value={ledgerState}>
          <output data-testid="active-ledger">{active.id}</output>
          <output data-testid="route-ledger">
            {new URLSearchParams(location.search).get('ledger')}
          </output>
          <RightPanelProvider>
            <PageToolbarSlotProvider>
              <AiSessionProvider>
                {pagePath === '/stats' ? <StatsPage /> : <TransactionsPage />}
              </AiSessionProvider>
            </PageToolbarSlotProvider>
          </RightPanelProvider>
        </ActiveLedgerContext.Provider>
      );
    }
    const unspecified = state === '空值' || state === '空白';
    const ledgerParam = state === '空值' ? '' : state === '空白' ? '%20+' : second.id;
    render(
      <StrictMode>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AuthContext.Provider
            value={{
              token: 'session-a',
              isAuthenticated: true,
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
            }}
          >
            <MemoryRouter initialEntries={[`${pagePath}?ledger=${ledgerParam}`]}>
              <RoutedLedger />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      </StrictMode>,
    );
    if (state === '待重讀') {
      expect(screen.queryByRole('button', { name: '新增交易' })).toBeNull();
      expect(screen.getByTestId('route-ledger')).toHaveTextContent(second.id);
      expect(screen.getByRole('alert')).toBeVisible();
      await user.click(screen.getByRole('button', { name: '重試帳本清單' }));
    }
    const expected = state === '不存在' || unspecified ? ledger : second;
    expect(screen.getByTestId('active-ledger')).toHaveTextContent(expected.id);
    if (!unspecified) expect(screen.getByTestId('route-ledger')).toHaveTextContent(expected.id);
    expect(screen.queryByRole('alert')).toBeNull();
    if (pagePath === '/transactions') {
      expect(screen.getByRole('button', { name: '新增交易' })).toBeEnabled();
      if (state === '不存在') expect(screen.getByText(expected.name)).toBeVisible();
      else
        expect(screen.getByRole('group', { name: '作用中帳本' })).toHaveTextContent(expected.name);
    }
  });

  async function postFirstGroup(user: ReturnType<typeof userEvent.setup>) {
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    expect(await screen.findByText('已完成 1 / 2 組')).toBeVisible();
  }

  async function openPostedTransaction(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: '查看交易 txn' }));
    await screen.findByRole('heading', { name: '入帳交易' });
  }

  it('第 5 次複查 2：有入帳結果的批次仍輪詢及續辦讀取', async () => {
    const resize = controlDesktop();
    const user = userEvent.setup();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let pagesDone = 0;
      const initial = receiptView(receipt, 'initial');
      serve.mockImplementation((url, init) => {
        if (new URL(url).pathname.endsWith('/reviews'))
          return Promise.resolve(
            json({
              ...initial,
              documents: [{ ...initial.documents[0], state: 'reading', pageCount: 2, pagesDone }],
            }),
          );
        return Promise.resolve(offlineResponse(url, init));
      });
      mount();
      await postFirstGroup(user);
      resize(false);
      resize(true);
      expect(await screen.findByText('辨識中 · 0／2 頁')).toBeVisible();
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
      let reads = requestCount('/batch/reviews');
      pagesDone = 1;
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(requestCount('/batch/reviews')).toBe(reads + 1);
      expect(new URL(reviewRequests('/batch/reviews').at(-1)![0]).searchParams.has('resume')).toBe(
        false,
      );
      expect(screen.getByText('辨識中 · 1／2 頁')).toBeVisible();
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1');
      reads = requestCount('/batch/reviews');
      await continueBatch(user);
      expect(requestCount('/batch/reviews')).toBe(reads + 1);
      expect(new URL(reviewRequests('/batch/reviews').at(-1)![0]).searchParams.get('resume')).toBe(
        'true',
      );
      await user.click(await screen.findByRole('button', { name: '開始核對' }));
      expect(screen.getByText('已完成 1 / 2 組')).toBeVisible();
      expect(requestCount('/confirmations')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('第 5 次複查 3：同批核對已略過會讀取篩選並關閉舊結果', async () => {
    const user = userEvent.setup();
    const resize = controlDesktop();
    let posted = false;
    serve.mockImplementation((url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/confirmations') && init.method === 'POST') posted = true;
      if (pathname.endsWith('/reviews') && posted)
        return Promise.resolve(
          json({
            ...view,
            scope: {
              ...INITIAL_SCOPE,
              filter: searchParams.get('filter') === 'skipped' ? 'skipped' : 'all',
            },
            counts: { ...view.counts, ready: 0, booked: 1, skipped: 1 },
            rows: [{ ...receiptDraft, status: 'skipped', canSkip: true }],
          }),
        );
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await postFirstGroup(user);
    await openPostedTransaction(user);
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(await screen.findByText('已完成 1 / 2 組')).toBeVisible();
    resize(false);
    resize(true);
    await user.click(await screen.findByRole('button', { name: '匯入紀錄' }));
    const reads = requestCount('/batch/reviews');
    await user.click(await screen.findByRole('button', { name: `核對已略過批次 ${batch.title}` }));
    expect(requestCount('/batch/reviews')).toBe(reads + 1);
    expect(new URL(reviewRequests('/batch/reviews').at(-1)![0]).searchParams.get('filter')).toBe(
      'skipped',
    );
    expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
    expect(await screen.findByRole('button', { name: `核對 ${receiptDraft.title}` })).toBeEnabled();
    expect(requestCount('/confirmations')).toBe(1);
  });

  it.each([503, 409, 404])('第 5 次複查 4：回核對重讀 %s 時鎖住入帳結果的續辦', async (status) => {
    const user = userEvent.setup();
    const initial = {
      ...view,
      scope: { ...INITIAL_SCOPE, documentId: 'receipt-doc' },
      documents: receiptView(receipt, 'initial').documents,
    };
    let errors = 0;
    serve.mockImplementation((url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/reviews')) {
        if (errors && searchParams.get('documentId') === 'receipt-doc') {
          errors--;
          return Promise.resolve(
            json(
              {
                errorCode:
                  status === 409
                    ? 'IMPORT_VERSION_CONFLICT'
                    : status === 404
                      ? 'NOT_FOUND'
                      : 'INTERNAL_ERROR',
              },
              status,
            ),
          );
        }
        return Promise.resolve(
          json({
            ...initial,
            scope:
              searchParams.has('documentId') || searchParams.has('resume')
                ? initial.scope
                : INITIAL_SCOPE,
          }),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await postFirstGroup(user);
    await openPostedTransaction(user);
    errors = status === 409 ? 3 : 1;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '返回' }));
        await vi.advanceTimersByTimeAsync(1000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(errors).toBe(0);
    const result = within(screen.getByRole('dialog', { name: '入帳結果' }));
    expect(result.getByText('已完成 1 / 2 組')).toBeVisible();
    expect(result.getByRole('alert')).toHaveTextContent('無法讀取最新匯入進度');
    const resume = result.getByRole('button', { name: '續辦未完成組別' });
    expect.soft(resume).toBeDisabled();
    await user.click(resume);
    expect(requestCount('/confirmations')).toBe(1);
    await user.click(result.getByRole('button', { name: '重新讀取進度' }));
    expect(resume).toBeEnabled();
    expect(
      new URL(reviewRequests('/batch/reviews').at(-1)![0]).searchParams.get('documentId'),
    ).toBe(status === 404 ? null : 'receipt-doc');
    await user.click(resume);
    expect(await screen.findByText('已完成 2 / 2 組')).toBeVisible();
    expect(requestCount('/confirmations')).toBe(2);
  });

  it('背景讀取失敗後，直接呼叫續辦也要等重讀成功', async () => {
    const initial = receiptView(receipt, 'initial');
    let fail = false;
    serve.mockImplementation((url, init) => {
      if (!new URL(url).pathname.endsWith('/reviews'))
        return Promise.resolve(offlineResponse(url, init));
      return Promise.resolve(
        fail
          ? json({ errorCode: 'INTERNAL_ERROR' }, 503)
          : json({
              ...initial,
              documents: [
                { ...initial.documents[0], state: 'reading', pageCount: 2, pagesDone: 1 },
              ],
            }),
      );
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { result } = renderHook(() =>
        useSessionState({
          identity: 'session-a',
          ledgerId: ledger.id,
          createService: () => createProductionReviewService(ledger.id),
          production: true,
        }),
      );
      await act(() => Promise.resolve(result.current.panel.resumePanel(batch.id)));
      await act(() => {
        result.current.setDialogScreen('review', batch.id);
        return Promise.resolve(result.current.summarize());
      });
      const summary = result.current.dialog;
      if (summary?.kind !== 'summary') throw new Error('應有入帳摘要');
      await act(() => Promise.resolve(result.current.post(summary, false, true)));
      const partial = result.current.panel.posting;
      expect(partial?.result.groups.map(({ status }) => status)).toEqual(['POSTED', 'PENDING']);
      if (!partial) throw new Error('應有入帳結果');

      const reads = requestCount('/batch/reviews');
      fail = true;
      await act(async () => vi.advanceTimersByTimeAsync(7500));
      expect(requestCount('/batch/reviews')).toBe(reads + 3);
      expect(result.current.panel.panelRefresh?.source).toBe('poll');
      expect(result.current.panel.posting).toBe(partial);
      await act(() => Promise.resolve(result.current.post(partial, true, true)));
      expect(requestCount('/confirmations')).toBe(1);

      fail = false;
      await act(() => Promise.resolve(result.current.panel.retryProgress()));
      expect(result.current.panel.panelRefresh).toBeNull();
      expect(result.current.panel.posting).toBe(partial);
      await act(() => Promise.resolve(result.current.post(partial, true, true)));
      expect(requestCount('/confirmations')).toBe(2);
      expect(result.current.panel.posting?.result.groups.map(({ status }) => status)).toEqual([
        'POSTED',
        'POSTED',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([403, 404, 409, 410, 503, '連線中斷'] as const)(
    '入帳結果的續辦遇到 %s',
    async (failure) => {
      const user = userEvent.setup();
      serve.mockImplementation((url, init) => {
        if (
          !new URL(url).pathname.endsWith('/confirmations') ||
          requestCount('/confirmations') !== 2
        )
          return Promise.resolve(offlineResponse(url, init));
        if (failure === '連線中斷') return Promise.reject(new TypeError('Failed to fetch'));
        const errorCode =
          failure === 403
            ? 'FORBIDDEN'
            : failure === 409
              ? 'IMPORT_SNAPSHOT_CHANGED'
              : failure === 503
                ? 'INTERNAL_ERROR'
                : 'NOT_FOUND';
        return Promise.resolve(json({ errorCode }, failure));
      });
      mount();
      await postFirstGroup(user);
      const resume = screen.getByRole('button', { name: '續辦未完成組別' });
      await user.click(resume);
      expect(requestCount('/confirmations')).toBe(2);
      if (failure === 503 || failure === '連線中斷') {
        const result = within(screen.getByRole('dialog', { name: '入帳結果' }));
        expect(result.getByText('已完成 1 / 2 組')).toBeVisible();
        expect(result.getByRole('alert')).toBeVisible();
        await user.click(resume);
        expect(await result.findByText('已完成 2 / 2 組')).toBeVisible();
        const keys = reviewRequests('/confirmations').map(([, init]) =>
          new Headers(init.headers).get('Idempotency-Key'),
        );
        expect(keys).toEqual([keys[0], keys[0], keys[0]]);
        expect(keys[0]).toBeTruthy();
      } else {
        if (failure === 403)
          expect(await screen.findByText('目前無法操作這本帳本的匯入。')).toBeVisible();
        else expect(await screen.findByRole('alert')).toBeVisible();
        expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
        expect(screen.queryByRole('button', { name: '續辦未完成組別' })).toBeNull();
        expect(requestCount('/confirmations')).toBe(2);
      }
    },
  );

  it.each(['關閉並返回對話', '換批次', '換帳本'])('%s後不顯示原批次的入帳結果', async (action) => {
    const user = userEvent.setup();
    const resize = controlDesktop();
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/other/reviews')
          ? json({ ...view, batch: otherBatch })
          : action === '換批次'
            ? otherBatchResponse(url, init)
            : offlineResponse(url, init),
      ),
    );
    const app = mount();
    await postFirstGroup(user);
    if (action === '關閉並返回對話') {
      const reads = requestCount('/batch/reviews');
      await user.click(screen.getByRole('button', { name: '返回審核' }));
      expect(requestCount('/batch/reviews')).toBe(reads + 1);
      expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
      await user.click(screen.getByRole('button', { name: '返回' }));
      await user.click(await screen.findByRole('button', { name: '開始核對' }));
      expect(screen.getByRole('heading', { name: batch.title })).toBeVisible();
    } else if (action === '換批次') {
      resize(false);
      resize(true);
      await continueBatch(user, otherBatch.title);
      await user.click(await screen.findByRole('button', { name: '開始核對' }));
      expect(screen.getByRole('heading', { name: otherBatch.title })).toBeVisible();
      expect(new URL(reviewRequests('/other/reviews').at(-1)![0]).searchParams.get('resume')).toBe(
        'true',
      );
    } else {
      app.rerender(app.element(second));
      expect(screen.queryByRole('heading', { name: batch.title })).toBeNull();
      expect(screen.queryByRole('button', { name: '續辦 1 批' })).toBeNull();
    }
    expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
    expect(screen.queryByRole('button', { name: '續辦未完成組別' })).toBeNull();
    expect(requestCount('/confirmations')).toBe(1);
  });

  it('第 6 次複查：從對話撤銷後清除保留的入帳結果', async () => {
    const user = userEvent.setup();
    const resize = controlDesktop();
    mount();
    await postFirstGroup(user);
    resize(false);
    resize(true);
    expect(screen.getByRole('button', { name: '開始核對' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    await user.click(await screen.findByRole('button', { name: '確認撤銷' }));
    expect(await screen.findByText('已撤銷 1 組。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '返回紀錄' }));
    await screen.findByRole('button', { name: '預覽撤銷' });
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    expect(await screen.findByRole('heading', { name: batch.title })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
    expect(requestCount('/undos')).toBe(1);
    expect(requestCount('/confirmations')).toBe(1);
  });

  it('第 6 次複查：入帳結果重讀原範圍並保留未套用的更正', async () => {
    const user = userEvent.setup();
    const initial = receiptView(receipt, 'initial');
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews')) return Promise.resolve(json(initial));
      if (path.endsWith('/decisions'))
        return Promise.resolve(json({ errorCode: 'INTERNAL_ERROR' }, 503));
      return Promise.resolve(offlineResponse(url, init));
    });
    let session: ReturnType<typeof useImportReviewSession> = null;
    function ObserveSession() {
      const current = useImportReviewSession();
      useLayoutEffect(() => {
        session = current;
      }, [current]);
      return null;
    }
    function getSession() {
      if (!session) throw new Error('應有匯入審核狀態');
      return session;
    }
    mount(<ObserveSession />);
    await openBatch(user);
    await typeCorrection(user);
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    expect(await screen.findByText('已完成 1 / 2 組')).toBeVisible();

    // 由既有更正流程觸發非讀取錯誤，重讀因此沿用核對範圍。
    await act(() =>
      Promise.resolve(
        getSession().apply(
          {
            kind: 'correctRow',
            id: receiptDraft.draftId ?? receiptDraft.id,
            itemId: 'eggs',
            amount: '80',
            reason: '金額誤讀',
          },
          true,
        ),
      ),
    );
    expect(requestCount('/decisions')).toBe(1);
    expect(getSession().needsRefresh).toBe(true);
    expect(getSession().panel.panelRefresh).toBeNull();
    const result = within(screen.getByRole('dialog', { name: '入帳結果' }));
    const resume = result.getByRole('button', { name: '續辦未完成組別' });
    expect(resume).toBeDisabled();
    const reads = requestCount('/batch/reviews');
    await user.click(result.getByRole('button', { name: '重新讀取進度' }));
    expect(requestCount('/batch/reviews')).toBe(reads + 1);
    expect(resume).toBeEnabled();
    expect(requestCount('/confirmations')).toBe(1);

    await user.click(result.getByRole('button', { name: '返回審核' }));
    await openReceipt(user);
    await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
    expect(screen.getByLabelText('更正金額')).toHaveValue('81.25');
  });

  it.each(['套用', '改版'])('第 4 次複查 1：縮放後保留集中配對，%s後清除暫存', async (next) => {
    const resize = controlDesktop();
    const user = userEvent.setup();
    const matchingView = {
      ...view,
      canMatch: true,
      accounts: ['現金', '存款'],
      categories: ['飲食', '交通'],
    };
    let revision = 'matching-v1';
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews') || (path.endsWith('/matching') && init.method === 'POST'))
        return Promise.resolve(json(matchingView));
      if (path.endsWith('/matching'))
        return Promise.resolve(
          json({
            revision,
            account: { name: '現金', kind: 'CASH', institution: '' },
            category: '飲食',
            candidates: [
              { id: 'first', title: '候選甲', source: '帳單', exception: null },
              { id: 'second', title: '候選乙', source: '帳單', exception: null },
            ],
            suggestedIds: ['first'],
          }),
        );
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openBatch(user);
    async function matching() {
      await user.click(screen.getByRole('button', { name: '集中配對' }));
      return within(await screen.findByRole('dialog', { name: '集中配對' }));
    }
    const initial = await matching();
    await user.selectOptions(initial.getByLabelText('帳戶'), '存款');
    await user.selectOptions(initial.getByLabelText('分類'), '交通');
    await user.click(initial.getByRole('checkbox', { name: /候選乙/ }));
    resize(false);
    expect(screen.queryByRole('dialog', { name: '集中配對' })).toBeNull();
    resize(true);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    const reopened = await matching();
    expect(reopened.getByLabelText('帳戶')).toHaveValue('存款');
    expect(reopened.getByLabelText('分類')).toHaveValue('交通');
    expect(reopened.getByRole('checkbox', { name: /候選乙/ })).toBeChecked();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(true);
    if (next === '套用') {
      await user.click(reopened.getByRole('button', { name: '套用至 2 筆' }));
      expect(lastBody('/matching')).toMatchObject({
        action: { revision, ids: ['first', 'second'], account: '存款', category: '交通' },
      });
    } else {
      await user.click(reopened.getByRole('button', { name: '取消' }));
      revision = 'matching-v2';
    }
    const fresh = await matching();
    expect(fresh.getByLabelText('帳戶')).toHaveValue('現金');
    expect(fresh.getByLabelText('分類')).toHaveValue('飲食');
    expect(fresh.getByRole('checkbox', { name: /候選乙/ })).not.toBeChecked();
    expect(leave()).toBe(false);
  });

  it.each(['/transactions', '/stats'])(
    '第 4 次複查 2：%s 帳本清單重試後採用網址的帳本',
    async (path) => {
      const user = userEvent.setup();
      serve.mockImplementation((url) => {
        const endpoint = new URL(url).pathname;
        if (endpoint.includes('/statistics')) return Promise.resolve(json(null));
        return Promise.resolve(json(endpoint.endsWith('/transactions') ? page([]) : []));
      });
      function RetryFromPage() {
        const [active, setActive] = useState(ledger);
        const [failed, setFailed] = useState(true);
        const location = useLocation();
        return (
          <ActiveLedgerContext.Provider
            value={{
              ledger: active,
              ledgers: failed ? [ledger] : [ledger, second],
              setActiveLedgerId: (id) => setActive(id === second.id ? second : ledger),
              isLoading: false,
              error: failed ? new Error('清單讀取失敗') : null,
            }}
          >
            <output data-testid="active-ledger">{active.id}</output>
            <output data-testid="route-ledger">
              {new URLSearchParams(location.search).get('ledger')}
            </output>
            <button type="button" onClick={() => setFailed(false)}>
              重試帳本
            </button>
            <RightPanelProvider>
              <PageToolbarSlotProvider>
                <AiSessionProvider>
                  {path === '/stats' ? <StatsPage /> : <TransactionsPage />}
                </AiSessionProvider>
              </PageToolbarSlotProvider>
            </RightPanelProvider>
          </ActiveLedgerContext.Provider>
        );
      }
      render(
        <StrictMode>
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <AuthContext.Provider
              value={{
                token: 'session-a',
                isAuthenticated: true,
                login: vi.fn(),
                register: vi.fn(),
                logout: vi.fn(),
              }}
            >
              <MemoryRouter initialEntries={[`${path}?ledger=${second.id}`]}>
                <RetryFromPage />
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </StrictMode>,
      );
      expect(screen.getByTestId('active-ledger')).toHaveTextContent(ledger.id);
      expect(screen.getByTestId('route-ledger')).toHaveTextContent(second.id);
      await user.click(screen.getByRole('button', { name: '重試帳本' }));
      expect(screen.getByTestId('active-ledger')).toHaveTextContent(second.id);
      expect(screen.getByTestId('route-ledger')).toHaveTextContent(second.id);
    },
  );

  it('第 4 次複查 3：新上傳建立失敗時顯示當次錯誤', async () => {
    let creations = 0;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/import-batches') && init.method === 'POST' && ++creations === 2)
        return Promise.resolve(
          json({ errorCode: 'INTERNAL_ERROR', message: '這次無法建立批次' }, 503),
        );
      if (path.endsWith('/documents') && init.method === 'POST')
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await user.upload(
      await openUpload(user),
      new File(['fake'], '舊檔.pdf', { type: 'application/pdf' }),
    );
    await user.click(screen.getByRole('button', { name: '送出' }));
    expect(await screen.findByText(/已到期、已清除/)).toBeVisible();
    await user.upload(
      await openUpload(user),
      new File(['fake'], '新檔.pdf', { type: 'application/pdf' }),
    );
    await user.click(screen.getByRole('button', { name: '送出' }));
    expect(creations).toBe(2);
    expect(screen.queryByText(/已到期、已清除/)).toBeNull();
    expect(screen.getByRole('button', { name: '移除 新檔.pdf' })).toBeEnabled();
    expect(screen.getByText('發生未預期的錯誤，請稍後再試。')).toBeVisible();
  });

  it.each(['縮放', '查看交易'])('第 4 次複查 4：%s後仍可查看入帳結果及續辦', async (exit) => {
    const resize = controlDesktop();
    const user = userEvent.setup();
    const held = holdResponse();
    serve.mockImplementation((url, init) => {
      if (
        new URL(url).pathname.endsWith('/confirmations') &&
        init.method === 'POST' &&
        requestCount('/confirmations') === 1
      )
        return held.promise;
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    if (exit === '縮放') resize(false);
    await act(async () => {
      held.resolve(
        json(
          {
            confirmationId: 'record',
            groups: [
              { groupId: 'first', status: 'POSTED', transactionIds: ['txn'] },
              { groupId: 'second', status: 'PENDING' },
            ],
          },
          201,
        ),
      );
      await held.promise;
    });
    if (exit === '縮放') {
      resize(true);
      await user.click(await screen.findByRole('button', { name: '開始核對' }));
    } else {
      await screen.findByText('已完成 1 / 2 組');
      await user.click(screen.getByRole('button', { name: '查看交易 txn' }));
      await screen.findByRole('heading', { name: '入帳交易' });
      await user.click(screen.getByRole('button', { name: '返回' }));
    }
    expect(screen.getByText('已完成 1 / 2 組')).toBeVisible();
    expect(requestCount('/confirmations')).toBe(1);
    await user.click(screen.getByRole('button', { name: '續辦未完成組別' }));
    expect(await screen.findByText('已完成 2 / 2 組')).toBeVisible();
    const requests = reviewRequests('/confirmations');
    expect(requests).toHaveLength(2);
    expect(new Headers(requests[1]![1].headers).get('Idempotency-Key')).toBe(
      new Headers(requests[0]![1].headers).get('Idempotency-Key'),
    );
  });

  it('第 4 次複查 5：移除失敗檔仍可續辦同次成功檔', async () => {
    let submissions = 0;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/import-batches') && init.method !== 'POST')
        return Promise.resolve(json(page(submissions ? [batch] : [])));
      if (path.endsWith('/documents') && init.method === 'POST' && ++submissions === 2)
        return Promise.resolve(json({ errorCode: 'INTERNAL_ERROR' }, 503));
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await user.upload(
      await openUpload(user),
      ['已送.pdf', '失敗.pdf'].map((name) => new File(['fake'], name, { type: 'application/pdf' })),
    );
    expect(screen.queryByRole('button', { name: /^續辦/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: '送出' }));
    await user.click(screen.getByRole('button', { name: '移除 失敗.pdf' }));
    expect(screen.getByText('已送.pdf')).toBeVisible();
    await continueBatch(user);
    expect(await screen.findByRole('button', { name: '開始核對' })).toBeEnabled();
    expect(submissions).toBe(2);
    expect(new URL(reviewRequests('/reviews').at(-1)![0]).searchParams.get('resume')).toBe('true');
  });

  const otherBatch = { ...batch, id: 'other', title: '乙批' };

  function skippedView() {
    return {
      ...view,
      batch: otherBatch,
      counts: { ...view.counts, ready: 0, skipped: 2 },
      rows: [{ ...receiptDraft, title: '乙批草稿', status: 'skipped' as const, canSkip: true }],
    };
  }

  function otherBatchResponse(url: string, init: RequestInit) {
    const path = new URL(url).pathname;
    if (path.endsWith('/import-batches')) return json(page([batch, otherBatch]));
    if (path.endsWith('/import-batches/other')) return json(otherBatch);
    if (path.endsWith('/other/reviews')) return json(skippedView());
    if (path.endsWith('/import-confirmations'))
      return json(page([{ ...historyItem, batchId: otherBatch.id }]));
    return offlineResponse(url, init);
  }

  it.each(['撤銷', '更正'])('第 3 次複查 1：縮放關閉%s視窗並保留核對與附件操作', async (kind) => {
    const resize = controlDesktop();
    const user = userEvent.setup();
    const old = receiptView(receipt, 'initial');
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/batch/reviews')
          ? json(old)
          : otherBatchResponse(url, init),
      ),
    );
    mount();
    await openBatch(user);
    if (kind === '撤銷') {
      await user.click(screen.getByRole('button', { name: '返回' }));
      await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
      await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
      await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
      await screen.findByRole('dialog', { name: '撤銷前預覽' });
    } else {
      await openReceipt(user);
      await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
      await user.type(screen.getByLabelText('更正金額'), '81.25');
    }
    resize(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    resize(true);
    if (kind === '更正') {
      await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    }
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    expect(await screen.findByRole('heading', { name: batch.title })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requestCount('/undos')).toBe(0);
    if (kind === '更正') {
      await openReceipt(user);
      await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
      expect(screen.getByLabelText('更正金額')).toHaveValue('81.25');
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
      await user.click(screen.getByRole('button', { name: '返回' }));
    }
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(await screen.findByRole('button', { name: '加入附件' })).toBeEnabled();
  });

  it('第 3 次複查 2：背景先發現所選的乙批到期，核對顯示到期並可返回', async () => {
    const user = userEvent.setup();
    const background = holdResponse();
    const foreground = holdResponse();
    let hold = false;
    let readDetail = false;
    let readReview = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (hold && path.pathname.endsWith('/import-batches/other')) {
        readDetail = true;
        return background.promise;
      }
      if (
        path.pathname.endsWith('/other/reviews') &&
        path.searchParams.get('filter') === 'skipped'
      ) {
        readReview = true;
        return foreground.promise;
      }
      return Promise.resolve(otherBatchResponse(url, init));
    });
    mount();
    await openChat(user);
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await screen.findByRole('button', { name: '核對已略過批次 乙批' });
    await user.click(screen.getByRole('button', { name: '返回' }));
    hold = true;
    await continueBatch(user);
    await screen.findByRole('button', { name: '開始核對' });
    await waitFor(() => expect(readDetail).toBe(true));
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '核對已略過批次 乙批' }));
    expect(readReview).toBe(true);
    await act(async () => {
      background.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      await background.promise;
    });
    // 就算被取消的讀取稍後成功，也不能用快照蓋掉到期狀態。
    await act(async () => {
      foreground.resolve(json(skippedView()));
      await foreground.promise;
    });
    expect(screen.getByRole('alert')).toHaveTextContent('已到期');
    expect(screen.queryByRole('button', { name: '核對 乙批草稿' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重新讀取進度' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(
      within(screen.getByRole('region', { name: '匯入工作區' })).getByRole('heading', {
        name: '匯入紀錄',
      }),
    ).toBeVisible();
  });

  it('第 3 次複查 3：乙批到期後不再提供甲批的重讀', async () => {
    const user = userEvent.setup();
    let fail = false;
    serve.mockImplementation((url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (fail && pathname.endsWith('/batch/reviews')) {
        fail = false;
        return Promise.resolve(json({ errorCode: 'INTERNAL_ERROR' }, 503));
      }
      if (pathname.endsWith('/other/reviews') && searchParams.get('filter') === 'skipped')
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 410));
      return Promise.resolve(otherBatchResponse(url, init));
    });
    mount();
    await openBatch(user);
    fail = true;
    await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('無法讀取最新匯入進度');
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '核對已略過批次 乙批' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('已到期');
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.queryByRole('button', { name: '重新讀取' })).toBeNull();
    expect(screen.queryByRole('button', { name: '開始核對' })).toBeNull();
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    expect(await screen.findByRole('heading', { name: batch.title })).toBeVisible();
    expect(new URL(reviewRequests('/batch/reviews').at(-1)![0]).searchParams.get('resume')).toBe(
      'true',
    );
  });

  it.each([
    ['/transactions', false],
    ['/transactions', true],
    ['/stats', false],
  ] as const)(
    '第 3 次複查 4：瀏覽器返回 %s 遇到改帳本，只詢問一次（確認 %s）',
    async (target, confirmed) => {
      const user = userEvent.setup();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(confirmed);
      serveReceipt(receiptView(receipt, 'initial'));
      const ordinary = serve.getMockImplementation()!;
      serve.mockImplementation((url, init) => {
        const path = new URL(url).pathname;
        if (/\/(accounts|categories|marks|ledgers)$/.test(path)) return Promise.resolve(json([]));
        if (path.endsWith('/transactions')) return Promise.resolve(json(page([])));
        if (path.includes('/statistics')) return Promise.resolve(json(null));
        return ordinary(url, init);
      });
      function RoutedPages() {
        const route = useLocation();
        const navigate = useNavigate();
        return (
          <>
            <output data-testid="route-ledger">
              {new URLSearchParams(route.search).get('ledger')}
            </output>
            <button type="button" onClick={() => void navigate(-1)}>
              瀏覽器上一頁
            </button>
            <button type="button" onClick={() => void navigate(1)}>
              瀏覽器下一頁
            </button>
            {route.pathname === '/stats' ? <StatsPage /> : <TransactionsPage />}
          </>
        );
      }
      function Ledgers() {
        const [active, setActive] = useState(ledger);
        return (
          <ActiveLedgerContext.Provider
            value={{
              ledger: active,
              ledgers: [ledger, second],
              setActiveLedgerId: (id) => setActive(id === second.id ? second : ledger),
              isLoading: false,
              error: null,
            }}
          >
            <ImportReviewProvider
              identity="session-a"
              ledgerId={active.id}
              production
              createService={() => createProductionReviewService(active.id)}
            >
              <RightPanelProvider>
                <PageToolbarSlotProvider>
                  <Slot />
                  <RightPanel />
                  <AiSessionProvider>
                    <RoutedPages />
                  </AiSessionProvider>
                </PageToolbarSlotProvider>
              </RightPanelProvider>
            </ImportReviewProvider>
          </ActiveLedgerContext.Provider>
        );
      }
      render(
        <StrictMode>
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <AuthContext.Provider
              value={{
                token: 'session-a',
                isAuthenticated: true,
                login: vi.fn(),
                register: vi.fn(),
                logout: vi.fn(),
              }}
            >
              <MemoryRouter
                initialEntries={[`${target}?ledger=${second.id}`, '/transactions']}
                initialIndex={1}
              >
                <Ledgers />
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await openBatch(user);
      await typeCorrection(user);
      await user.click(screen.getByRole('button', { name: '瀏覽器上一頁' }));
      expect(confirm).toHaveBeenCalledExactlyOnceWith('目前表單有未儲存的內容。要放棄修改嗎？');
      expect(screen.getByTestId('location')).toHaveAttribute('data-path', target);
      expect(screen.getByTestId('route-ledger')).toHaveTextContent(
        confirmed ? second.id : ledger.id,
      );
      if (confirmed) return;
      await user.click(screen.getByRole('button', { name: '瀏覽器下一頁' }));
      expect(screen.getByTestId('route-ledger')).toBeEmptyDOMElement();
      if (
        !screen.queryByRole('button', { name: '開始核對' }) &&
        !screen.queryByRole('button', { name: '更正 牛奶 金額' })
      )
        await openChat(user);
      const start = screen.queryByRole('button', { name: '開始核對' });
      if (start) {
        await user.click(start);
        await openReceipt(user);
      }
      await user.click(await screen.findByRole('button', { name: '更正 牛奶 金額' }));
      expect(screen.getByLabelText('更正金額')).toHaveValue('81.25');
      expect(confirm).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    '第 3 次複查 5：背景採用輸入後，移除日期暫存（關閉視窗 %s）',
    async (closed) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const user = userEvent.setup();
        const initial = receiptView(receipt, 'initial');
        const reading = {
          ...initial,
          documents: [{ ...initial.documents[0]!, state: 'reading' as const }],
          rows: [receiptDraft],
        };
        const replace = serveReceipt(reading);
        mount();
        await openBatch(user);
        await user.click(screen.getByRole('button', { name: `核對 ${receiptDraft.title}` }));
        await user.click(screen.getByRole('button', { name: '修正草稿' }));
        const date = () => within(screen.getByRole('dialog')).getByLabelText('日期');
        fireEvent.change(date(), { target: { value: '2026-12-21' } });
        if (closed)
          await user.click(
            within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }),
          );
        const before = requestCount('/reviews');
        for (const latest of ['2026-12-21', '2026-12-22']) {
          replace({ ...reading, version: latest, rows: [{ ...receiptDraft, date: latest }] });
          await act(async () => vi.advanceTimersByTimeAsync(2500));
        }
        expect(requestCount('/reviews')).toBe(before + 2);
        if (closed) await user.click(screen.getByRole('button', { name: '修正草稿' }));
        expect(date()).toHaveValue('2026-12-22');
        const leave = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(leave);
        expect(leave.defaultPrevented).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  const interleavings = ([404, 410] as const).flatMap((status) =>
    (['甲先重讀', '乙先到期'] as const).map((order) => ({ status, order })),
  );

  it.each(interleavings)('批次交錯 $order、乙回 $status', async ({ status, order }) => {
    const resize = controlDesktop();
    const alpha = {
      ...view,
      scope: { ...INITIAL_SCOPE, filter: 'ready' as const, page: 2 },
      pages: 2,
      rows: [receiptDraft],
    };
    const beta = { ...skippedView(), scope: { ...INITIAL_SCOPE, filter: 'skipped' as const } };
    let response = 200;
    const traffic: string[] = [];
    serve.mockImplementation((url, init) => {
      const { pathname, search, searchParams } = new URL(url);
      const path = pathname.split(`/ledgers/${ledger.id}/`).at(-1);
      const trace = `${init.method ?? 'GET'} ${path}${search}`;
      if (pathname.endsWith('/decisions')) {
        traffic.push(`${trace} ${init.body as string}`);
        return Promise.resolve(json(beta));
      }
      if (
        pathname.endsWith('/reviews') &&
        (searchParams.has('resume') || searchParams.get('filter') !== 'all')
      ) {
        traffic.push(`${trace} ${response}`);
        if (response !== 200)
          return Promise.resolve(
            json({ errorCode: response === 503 ? 'INTERNAL_ERROR' : 'NOT_FOUND' }, response),
          );
        return Promise.resolve(json(pathname.endsWith('/batch/reviews') ? alpha : beta));
      }
      traffic.push(trace);
      if (pathname.endsWith('/users/me')) return Promise.resolve(json(null));
      return Promise.resolve(otherBatchResponse(url, init));
    });
    const button = (name: string) => screen.getByRole('button', { name });
    const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();
    function heading(name: string) {
      expect(
        within(screen.getByRole('region', { name: '匯入工作區' })).getByRole('heading', { name }),
      ).toBeVisible();
    }
    function alphaReady() {
      heading(batch.title);
      expect(button(`核對 ${receiptDraft.title}`)).toBeEnabled();
      absent('核對 乙批草稿');
    }
    function betaReady() {
      heading('乙批');
      expect(button('核對 乙批草稿')).toBeEnabled();
      absent(`核對 ${receiptDraft.title}`);
    }
    function chat(next?: string) {
      expect(screen.getByRole('textbox', { name: '記帳或查詢' })).toBeVisible();
      if (next) expect(button(next)).toBeEnabled();
      else absent('開始核對');
    }
    const probe = ['GET import-batches?page=1&limit=1', 'GET import-confirmations?page=1&limit=1'];
    const inventory = ['GET import-batches?page=1&limit=20', 'GET import-batches/batch'];
    const betaDetail = 'GET import-batches/other';
    const alphaListRead = 'GET import-batches/batch/reviews?filter=all&page=1';
    const betaListRead = 'GET import-batches/other/reviews?filter=all&page=1';
    const betaExpiredInventory = [...inventory, alphaListRead];
    async function step(
      action: string | (() => void),
      check: () => void,
      requests: { action?: string; background?: string[] } = {},
    ) {
      traffic.length = 0;
      await act(async () => {
        if (typeof action === 'string') {
          const control = button(action);
          expect(control).toBeEnabled();
          fireEvent.click(control);
        } else action();
        await Promise.resolve();
      });
      check();
      const expected = [
        ...(requests.action ? [requests.action] : []),
        ...(requests.background ?? []),
      ];
      expect(traffic, typeof action === 'string' ? action : '調整寬度').toEqual(expected);
    }
    const resumeAlpha = async (betaExpired = false) => {
      await step('續辦 1 批', () => chat(`續辦 ${batch.title}`));
      await step(`續辦 ${batch.title}`, () => chat('開始核對'), {
        action: 'GET import-batches/batch/reviews?filter=all&page=1&resume=true 200',
        background: betaExpired ? inventory : [...inventory, betaDetail, betaListRead],
      });
      await step('開始核對', alphaReady);
    };
    const retryAlpha = async (betaExpired = false) => {
      response = 503;
      await step(
        '重新讀取進度',
        () => {
          expect(screen.getByRole('alert')).toHaveTextContent('無法讀取最新匯入進度');
          expect(button(`核對 ${receiptDraft.title}`)).toBeDisabled();
        },
        { action: 'GET import-batches/batch/reviews?filter=ready&page=2 503', background: probe },
      );
      if (status === 410) {
        await shrink();
        await step(
          () => resize(true),
          () => chat('重新讀取'),
          {
            background: [
              ...probe,
              ...inventory,
              ...(betaExpired ? [] : [betaDetail, betaListRead]),
            ],
          },
        );
      } else await step('返回', () => chat('重新讀取'));
      response = 200;
      await step('重新讀取', () => chat('開始核對'), {
        action: 'GET import-batches/batch/reviews?filter=ready&page=2 200',
      });
      await step('開始核對', alphaReady);
    };
    const shrink = async () =>
      step(
        () => resize(false),
        () => {
          absent('重新讀取進度');
          expect(button('匯入紀錄')).toBeDisabled();
        },
      );

    mount();
    expect(traffic).toEqual(['GET /api/users/me']);
    await step('AI 記帳', () => chat('續辦 1 批'), {
      background: [...probe, ...inventory, betaDetail, alphaListRead, betaListRead],
    });
    await resumeAlpha();
    if (order === '甲先重讀') await retryAlpha();
    await step('返回', () => chat('匯入紀錄'));
    await step(
      '匯入紀錄',
      () => {
        heading('匯入紀錄');
        expect(button('核對已略過批次 乙批')).toBeEnabled();
      },
      { action: 'GET import-confirmations?page=1&limit=20' },
    );
    await step('核對已略過批次 乙批', betaReady, {
      action: 'GET import-batches/other/reviews?filter=skipped&page=1 200',
      background: [...inventory, betaDetail, alphaListRead],
    });
    await step('核對 乙批草稿', () => {
      expect(button('復原略過')).toBeEnabled();
      absent(`核對 ${receiptDraft.title}`);
    });
    await step('復原略過', () => expect(button('復原略過')).toBeEnabled(), {
      action: `POST import-batches/other/decisions ${JSON.stringify({
        scope: { ...INITIAL_SCOPE, filter: 'skipped' },
        version: beta.version,
        action: { kind: 'skip', id: receiptDraft.id, skipped: false },
      })}`,
    });
    if (order === '甲先重讀') {
      await shrink();
      await step(
        () => resize(true),
        () => chat('開始核對'),
        { background: [...probe, ...inventory, betaDetail, alphaListRead] },
      );
      await step('開始核對', betaReady);
    } else if (status === 410) {
      await step('返回', betaReady);
    }
    response = status;
    await step(
      '重新讀取進度',
      () => {
        expect(screen.getByRole('alert')).toHaveTextContent('已到期');
        expect(button('返回')).toBeEnabled();
        absent('復原略過');
        absent('重新讀取進度');
      },
      {
        action: `GET import-batches/other/reviews?filter=skipped&page=1 ${status}`,
        background: [...probe, ...betaExpiredInventory],
      },
    );
    response = 200;
    if (order === '乙先到期') {
      if (status === 404) {
        await step('返回', () => {
          heading('匯入紀錄');
          absent('核對已略過批次 乙批');
        });
      }
      await shrink();
      await step(
        () => resize(true),
        () => {
          chat();
          expect(screen.getByText(/已到期、已清除/)).toBeVisible();
        },
        { background: [...probe, ...betaExpiredInventory] },
      );
    } else await step('返回', () => chat());
    absent('重新讀取');
    await resumeAlpha(true);
    if (order === '乙先到期') await retryAlpha(true);
  });

  it('複查 1：只改日期後集中配對，隱藏的帳戶與分類送出新值', async () => {
    const initial = receiptView(receipt, 'initial');
    const row = { ...receiptDraft, staged: true };
    let latest = {
      ...initial,
      rows: [row],
      canMatch: true,
      accounts: ['新帳戶'],
      categories: ['新分類'],
    };
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews')) return Promise.resolve(json(latest));
      if (path.endsWith('/matching') && init.method === 'POST') {
        latest = { ...latest, rows: [{ ...row, account: '新帳戶', category: '新分類' }] };
        return Promise.resolve(json(latest));
      }
      if (path.endsWith('/matching'))
        return Promise.resolve(
          json({
            revision: 'match',
            account: { name: '新帳戶', kind: 'CASH', institution: '' },
            category: '新分類',
            candidates: [{ id: row.id, title: row.title, source: '收據', exception: null }],
            suggestedIds: [row.id],
          }),
        );
      if (path.endsWith('/decisions')) return Promise.resolve(json(latest));
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: `核對 ${row.title}` }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('日期'), {
      target: { value: '2026-12-21' },
    });
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: '集中配對' }));
    await user.click(await screen.findByRole('button', { name: '套用至 1 筆' }));
    await user.click(await screen.findByRole('button', { name: '修正草稿' }));
    expect(within(screen.getByRole('dialog')).queryByLabelText('帳戶')).toBeNull();
    await user.click(screen.getByRole('button', { name: '儲存修正' }));
    expect(lastBody('/decisions')).toMatchObject({
      action: {
        kind: 'edit',
        fields: { date: '2026-12-21', account: '新帳戶', category: '新分類' },
      },
    });
  });

  it('複查 1：更正視窗仍開著時，背景更新的欄位也以新值送出', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const user = userEvent.setup();
      const initial = receiptView(receipt, 'before');
      const row = { ...receiptDraft, staged: true };
      const reading: ReviewView = {
        ...initial,
        documents: [{ ...initial.documents[0]!, state: 'reading' }],
        rows: [row],
      };
      let latest = reading;
      serve.mockImplementation((url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/reviews') || path.endsWith('/decisions'))
          return Promise.resolve(json(latest));
        return Promise.resolve(offlineResponse(url, init));
      });
      mount();
      await openBatch(user);
      await user.click(screen.getByRole('button', { name: `核對 ${row.title}` }));
      await user.click(screen.getByRole('button', { name: '修正草稿' }));
      const date = within(screen.getByRole('dialog')).getByLabelText('日期');
      fireEvent.change(date, { target: { value: '2026-12-21' } });
      latest = {
        ...reading,
        version: 'after',
        rows: [{ ...row, account: '新帳戶', category: '新分類' }],
      };
      const before = requestCount('/reviews');
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(requestCount('/reviews')).toBe(before + 1);
      expect(date).toHaveValue('2026-12-21');
      await user.click(screen.getByRole('button', { name: '儲存修正' }));
      expect(lastBody('/decisions')).toMatchObject({
        action: {
          kind: 'edit',
          fields: { date: '2026-12-21', account: '新帳戶', category: '新分類' },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([404, 410])('複查 2：略過批次讀取回 %i 前後不顯示甲批', async (status) => {
    const user = userEvent.setup();
    let resolve!: (response: Response) => void;
    const held = new Promise<Response>((done) => {
      resolve = done;
    });
    const other = { ...batch, id: 'skipped', title: '乙批' };
    const old = { ...view, rows: [receiptDraft] };
    serve.mockImplementation((url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/import-batches')) return Promise.resolve(json(page([batch, other])));
      if (pathname.endsWith('/import-batches/skipped')) return Promise.resolve(json(other));
      if (pathname.endsWith('/batch/reviews')) return Promise.resolve(json(old));
      if (pathname.endsWith('/skipped/reviews')) {
        if (searchParams.get('filter') === 'skipped') return held;
        return Promise.resolve(
          json({ ...view, batch: other, counts: { ...view.counts, ready: 0, skipped: 2 } }),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '核對已略過批次 乙批' }));
    const oldHeading = screen.queryByRole('heading', { name: batch.title });
    await act(async () => {
      resolve(json({ errorCode: 'NOT_FOUND' }, status));
      await held;
    });
    expect(oldHeading).toBeNull();
    expect(await screen.findByRole('alert')).toHaveTextContent('已到期');
    expect(screen.queryByRole('button', { name: `核對 ${receiptDraft.title}` })).toBeNull();
    expect(screen.queryByRole('button', { name: '查看確認前摘要' })).toBeNull();
  });

  it.each([true, false])(
    '複查 3：可翻頁撤銷，開始核對會重讀原範圍（前置 503 %s）',
    async (failed) => {
      const scope = { filter: 'ready', documentId: 'receipt-doc', page: 2 } as const;
      const old = { ...view, scope, pages: 2, rows: [receiptDraft] };
      let denied = false;
      let undone = false;
      serve.mockImplementation((url, init) => {
        const path = new URL(url);
        if (path.pathname.endsWith('/undos')) undone = true;
        if (path.pathname.endsWith('/reviews')) {
          if (denied && !undone && path.searchParams.get('page') === '2')
            return Promise.resolve(json({ errorCode: 'INTERNAL_ERROR' }, 503));
          return Promise.resolve(
            json(
              undone
                ? {
                    ...old,
                    rows: [{ ...receiptDraft, title: '撤銷後的草稿' }],
                  }
                : old,
            ),
          );
        }
        return Promise.resolve(offlineResponse(url, init));
      });
      const user = userEvent.setup();
      mount();
      await openBatch(user);
      if (failed) {
        denied = true;
        await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('無法讀取最新匯入進度');
      }
      await user.click(screen.getByRole('button', { name: '返回' }));
      await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
      const next = await screen.findByRole('button', { name: '下一頁' });
      expect(next).toBeEnabled();
      await user.click(next);
      await screen.findByText('第 2 / 2 頁');
      await user.click(screen.getByRole('button', { name: '查看紀錄' }));
      const preview = await screen.findByRole('button', { name: '預覽撤銷' });
      expect(preview).toBeEnabled();
      await user.click(preview);
      await user.click(await screen.findByRole('button', { name: '確認撤銷' }));
      await user.click(await screen.findByRole('button', { name: '返回紀錄' }));
      await user.click(await screen.findByRole('button', { name: '返回' }));
      await user.click(await screen.findByRole('button', { name: '返回' }));
      const reads = requestCount('/batch/reviews');
      await user.click(await screen.findByRole('button', { name: '開始核對' }));
      expect(await screen.findByRole('button', { name: '核對 撤銷後的草稿' })).toBeVisible();
      expect(requestCount('/batch/reviews')).toBe(reads + 1);
      expect(new URL(reviewRequests('/reviews').at(-1)![0]).searchParams.toString()).toBe(
        'filter=ready&page=2&documentId=receipt-doc',
      );
    },
  );

  async function typeCorrection(user: ReturnType<typeof userEvent.setup>) {
    await openReceipt(user);
    await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
    await user.type(screen.getByLabelText('更正金額'), '81.25');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
  }

  it.each([false, true])('複查 4：切帳本前詢問並依確認結果 %s 切換', async (confirmed) => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(confirmed);
    serveReceipt(receiptView(receipt, 'initial'));
    const { switchLedger } = mount();
    await openBatch(user);
    await typeCorrection(user);
    await user.click(within(screen.getByRole('group', { name: '作用中帳本' })).getByRole('button'));
    await user.click(screen.getByRole('option', { name: /測試第二本/ }));
    expect(confirm).toHaveBeenCalledExactlyOnceWith('目前表單有未儲存的內容。要放棄修改嗎？');
    expect(switchLedger).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    if (confirmed) expect(switchLedger).toHaveBeenCalledWith(second.id);
    else {
      await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
      expect(screen.getByLabelText('更正金額')).toHaveValue('81.25');
    }
  });

  it('複查 4：縮窄再放寬，同帳本仍可續填更正', async () => {
    let narrow = false;
    const viewport = new EventTarget();
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(viewport, {
        matches: narrow && query === '(max-width: 900px)',
      }),
    );
    const user = userEvent.setup();
    serveReceipt(receiptView(receipt, 'initial'));
    const ordinary = serve.getMockImplementation()!;
    serve.mockImplementation((url, init) =>
      new URL(url).pathname.endsWith('/ledgers')
        ? Promise.resolve(json([ledger, second]))
        : ordinary(url, init),
    );
    function DesktopAssistant() {
      const desktop = useImportDesktop();
      return desktop ? (
        <AiAssistant ledger={ledger} activeDraftKey={null} onSelect={() => {}} />
      ) : null;
    }
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/transactions']}>
          <AiSessionProvider>
            <RightPanelProvider>
              <PageToolbarSlotProvider>
                <Slot />
                <RightPanel />
                <DesktopAssistant />
              </PageToolbarSlotProvider>
            </RightPanelProvider>
          </AiSessionProvider>
        </MemoryRouter>
      </AppProviders>,
    );
    await openBatch(user);
    await typeCorrection(user);
    act(() => {
      narrow = true;
      viewport.dispatchEvent(new Event('change'));
    });
    expect(screen.queryByRole('button', { name: '加入附件' })).toBeNull();
    act(() => {
      narrow = false;
      viewport.dispatchEvent(new Event('change'));
    });
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await openReceipt(user);
    await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
    expect(screen.getByLabelText('更正金額')).toHaveValue('81.25');
  });

  it('複查 1：全部改回原值後不攔截離頁', async () => {
    const user = userEvent.setup();
    serveReceipt(receiptView(receipt, 'initial'));
    mount();
    await openBatch(user);
    await typeCorrection(user);
    await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
    const leaving = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leaving()).toBe(true);
    await user.clear(screen.getByLabelText('更正金額'));
    expect(leaving()).toBe(false);
  });

  it('複查 4：來源遭拒後清除未送出欄位，恢復權限也不帶回', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm');
    serveReceipt(receiptView(receipt, 'initial'));
    const ordinary = serve.getMockImplementation()!;
    serve.mockImplementation((url, init) =>
      new URL(url).pathname.endsWith('/transactions/txn/import-sources')
        ? Promise.resolve(json({ errorCode: 'FORBIDDEN' }, 403))
        : ordinary(url, init),
    );
    mount();
    await openBatch(user);
    await typeCorrection(user);
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '查看交易 txn' }));
    expect(await screen.findByText('目前無法操作這本帳本的匯入。')).toBeVisible();
    expect(confirm).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '重試' }));
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await openReceipt(user);
    await user.click(screen.getByRole('button', { name: '更正 牛奶 金額' }));
    expect(screen.getByLabelText('更正金額')).toHaveValue('');
  });

  it('複查 5：甲批背景到期不關乙批的撤銷預覽', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const user = userEvent.setup();
      let expired = false;
      const sample = receiptView(receipt, 'before');
      const reading = { ...sample, documents: [{ ...sample.documents[0]!, state: 'reading' }] };
      serve.mockImplementation((url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/batch/reviews'))
          return Promise.resolve(expired ? json({ errorCode: 'NOT_FOUND' }, 410) : json(reading));
        if (path.endsWith('/import-confirmations'))
          return Promise.resolve(json(page([{ ...historyItem, batchId: 'other' }])));
        return Promise.resolve(offlineResponse(url, init));
      });
      mount();
      await openBatch(user);
      await user.click(screen.getByRole('button', { name: '返回' }));
      await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
      await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
      await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
      const dialog = await screen.findByRole('dialog', { name: '撤銷前預覽' });
      const reads = requestCount('/batch/reviews');
      expired = true;
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(requestCount('/batch/reviews')).toBe(reads + 1);
      expect(dialog).toBeVisible();
      expect(within(dialog).getByRole('button', { name: '確認撤銷' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('R3-5 清單續辦快照衝突後仍以 resume 讀取點選的批次', async () => {
    const reads: string[] = [];
    let continuing = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (continuing && path.pathname.endsWith('/reviews')) {
        reads.push(`${path.pathname.split('/').at(-2)}:${path.searchParams.get('resume')}`);
        return Promise.resolve(
          reads.length <= 3 ? json({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409) : json(view),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    continuing = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: `續辦 ${batch.title}` }));
        await vi.advanceTimersByTimeAsync(1000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(reads).toEqual(Array.from({ length: 3 }, () => 'batch:true'));
    await user.click(screen.getByRole('button', { name: '重新讀取' }));
    expect(reads).toEqual(Array.from({ length: 4 }, () => 'batch:true'));
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await screen.findByRole('heading', { name: batch.title });
  });

  it('A2 匯入紀錄可找回全數略過的批次並復原草稿', async () => {
    const skipped = {
      ...view,
      counts: { ...view.counts, ready: 0, skipped: 2 },
      rows: [{ ...receiptDraft, status: 'skipped' as const, canSkip: true }],
    };
    const post = vi.fn();
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews')) return Promise.resolve(json(skipped));
      if (path.endsWith('/decisions')) {
        post(JSON.parse(init.body as string) as unknown);
        return Promise.resolve(json(skipped));
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    expect(screen.queryByRole('button', { name: /^續辦/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: `核對已略過批次 ${batch.title}` }));
    await user.click(await screen.findByRole('button', { name: /^核對 虛構商店收據/ }));
    await user.click(screen.getByRole('button', { name: '復原略過' }));
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        action: { kind: 'skip', id: receiptDraft.id, skipped: false },
      }),
    );
  });

  it('A3 入帳後繞過結果的返回按鈕，回核對仍重讀原範圍', async () => {
    let posted = false;
    serve.mockImplementation((url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/confirmations')) posted = true;
      if (pathname.endsWith('/reviews')) {
        return Promise.resolve(
          json({
            ...view,
            pages: 2,
            scope: {
              filter: searchParams.get('filter') === 'ready' ? 'ready' : 'all',
              page: Number(searchParams.get('page') ?? 1),
            },
            ...(posted && {
              batchTotals: { ...view.batchTotals, booked: 2 },
              selection: { ...view.selection, selected: 0, canSummarize: false },
            }),
          }),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    await user.click(screen.getByRole('button', { name: `續辦 ${batch.title}` }));
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await user.click(screen.getByRole('button', { name: '可入帳 2' }));
    await user.click(await screen.findByRole('button', { name: '下一頁' }));
    expect(new URL(reviewRequests('/reviews').at(-1)![0]).search).toBe('?filter=ready&page=2');
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    await user.click(await screen.findByRole('button', { name: '查看匯入紀錄' }));
    await screen.findByRole('button', { name: '預覽撤銷' });
    const reads = requestCount('/reviews');
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(await screen.findByText('已選 0 筆 · 留待續辦 0 筆')).toBeVisible();
    expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
    expect(requestCount('/reviews')).toBe(reads + 1);
    expect(new URL(reviewRequests('/reviews').at(-1)![0]).search).toBe('?filter=ready&page=2');
  });

  it('A4 交易仍可查但來源回 403 時清除單批紀錄', async () => {
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/transactions/txn/import-sources')
          ? json({ errorCode: 'FORBIDDEN' }, 403)
          : offlineResponse(url, init),
      ),
    );
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '查看交易 txn' }));
    expect(await screen.findByText('目前無法操作這本帳本的匯入。')).toBeVisible();
    expect(screen.queryByRole('button', { name: '返回' })).toBeNull();
    expect(screen.queryByText('虛構交易')).toBeNull();
  });

  it('A3 撤銷後返回原頁，先重讀再顯示新的撤銷數', async () => {
    let undone = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (path.pathname.endsWith('/undos')) undone = true;
      if (undone && path.pathname.endsWith('/import-confirmations'))
        return Promise.resolve(json(page([{ ...historyItem, undoneGroupCount: 1 }], 2, 20, 21)));
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await user.click(await screen.findByRole('button', { name: '下一頁' }));
    await screen.findByText('第 2 / 2 頁');
    await user.click(screen.getByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    await user.click(await screen.findByRole('button', { name: '確認撤銷' }));
    await user.click(await screen.findByRole('button', { name: '返回紀錄' }));
    await user.click(await screen.findByRole('button', { name: '返回' }));
    expect(await screen.findByText(/已撤銷 1 \/ 2 組/)).toBeVisible();
    expect(screen.getByText('第 2 / 2 頁')).toBeVisible();
    expect(
      new URL(reviewRequests('/import-confirmations').at(-1)![0]).searchParams.get('page'),
    ).toBe('2');
  });

  it('A6 更正金額關閉後可續填，文件換版後丟棄原輸入', async () => {
    const initial = receiptView(receipt, 'initial');
    initial.documents[0] = { ...initial.documents[0]!, contentVersion: 1 };
    const setReview = serveReceipt(initial);
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    await openReceipt(user);
    const correction = screen.getByRole('button', { name: '更正 牛奶 金額' });
    await user.click(correction);
    await user.type(screen.getByLabelText('更正金額'), '81.25');
    await user.type(screen.getByLabelText('更正理由'), '虛構原件');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(correction);
    expect(screen.getByLabelText('更正金額')).toHaveValue('81.25');
    expect(screen.getByLabelText('更正理由')).toHaveValue('虛構原件');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    setReview({ ...initial, documents: [{ ...initial.documents[0], contentVersion: 2 }] });
    await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
    const fresh = screen.queryByRole('region', { name: '收據核對' }) ?? (await openReceipt(user));
    await user.click(within(fresh).getByRole('button', { name: '更正 牛奶 金額' }));
    expect(screen.getByLabelText('更正金額')).toHaveValue('');
    expect(screen.getByLabelText('更正理由')).toHaveValue('');
    expect(requestCount('/decisions')).toBe(0);
  });

  it('A8 同一交易有多列來源時，返回原先點選的來源列', async () => {
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/confirmations/record')
          ? json({
              ...record,
              groups: record.groups.map((group) => ({
                ...group,
                sources: [...group.sources, { ...group.sources[0], ordinal: 2 }],
              })),
            })
          : offlineResponse(url, init),
      ),
    );
    const user = userEvent.setup();
    mount();
    await openRecord(user);
    await user.click((await screen.findAllByRole('button', { name: '查看交易 txn' }))[1]!);
    await screen.findByRole('heading', { name: '虛構交易' });
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect((await screen.findAllByRole('button', { name: '查看交易 txn' }))[1]).toHaveFocus();
  });

  it('A9 略過後已離開可入帳篩選，回到清單並聚焦鄰列', async () => {
    const first = { ...receiptDraft, canSkip: true };
    const secondDraft = { ...first, id: 'next', title: '鄰列' };
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      const scope = { ...INITIAL_SCOPE, filter: path.searchParams.get('filter') ?? 'all' };
      if (path.pathname.endsWith('/reviews'))
        return Promise.resolve(json({ ...view, scope, rows: [first, secondDraft] }));
      if (path.pathname.endsWith('/decisions'))
        return Promise.resolve(
          json({ ...view, scope: { ...scope, filter: 'ready' }, rows: [secondDraft] }),
        );
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '可入帳 2' }));
    await user.click(await screen.findByRole('button', { name: '核對 虛構商店收據' }));
    await user.click(screen.getByRole('button', { name: '略過這筆' }));
    expect(await screen.findByRole('heading', { name: '核對清單' })).toBeVisible();
    expect(screen.getByRole('button', { name: '核對 鄰列' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('textbox', { name: '記帳或查詢' })).toBeVisible();
  });

  it('F6 續辦後可從核對清單補件', async () => {
    serve.mockImplementation((url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/reviews'))
        return Promise.resolve(
          json({
            ...view,
            documents: [
              {
                id: 'original',
                name: '待補件 PDF',
                state: 'paused',
                pageCount: 1,
                draftCount: 0,
                contentVersion: 1,
                exclusion: null,
                error: 'IMPORT_DOCUMENT_REQUIRED',
              },
            ],
          }),
        );
      if (pathname.endsWith('/documents') && init.method === 'POST')
        return Promise.resolve(json({ version: 2 }, 201));
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    const user = userEvent.setup();
    await openBatch(user);
    await user.click(await screen.findByRole('button', { name: '補上 待補件 PDF' }));
    expect(document.querySelectorAll('dialog')).toHaveLength(1);
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('選擇附件'), {
      target: { files: [new File(['fictional'], 'replacement.pdf', { type: 'application/pdf' })] },
    });
    await user.click(screen.getByRole('button', { name: '補上檔案' }));
    await waitFor(() =>
      expect(
        serve.mock.calls.some(
          ([url, init]) => new URL(url).pathname.endsWith('/documents') && init.method === 'POST',
        ),
      ).toBe(true),
    );
  });

  it('欄位建議忙碌時保留已選欄位與同意，使用原副本重試', async () => {
    const doc = {
      id: 'table',
      name: '虛構匯出.csv',
      state: 'columns' as const,
      pageCount: 1,
      draftCount: 0,
      exclusion: null,
      error: null,
    };
    const columns = {
      revision: 'table-copy',
      columns: ['Day', 'Note', 'Value'],
      fields: { date: '', title: '', amount: '', direction: '', currency: '', transfer: '' },
      sample: [['2026-12-23', '—', '-1.25']],
      canSuggest: true,
      suggested: false,
      disclosure: { recipient: '替身', purpose: '辨識', fields: '表頭', retention: '暫存' },
    };
    const submitted: string[] = [];
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews')) return Promise.resolve(json({ ...view, documents: [doc] }));
      if (path.endsWith('/columns')) {
        if (init.method !== 'POST') return Promise.resolve(json(columns));
        if (typeof init.body !== 'string') throw new Error('預期收到欄位建議請求');
        const { action } = JSON.parse(init.body) as { action: { revision: string } };
        submitted.push(action.revision);
        return Promise.resolve(
          submitted.length === 1
            ? json({ statusCode: 409, errorCode: 'IMPORT_RECOGNITION_BUSY', message: 'busy' }, 409)
            : json({ ...columns, suggested: true }),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '檢查欄位' }));
    let dialog = await screen.findByRole('dialog', { name: '檢查表格欄位' });
    await user.selectOptions(within(dialog).getByLabelText('日期欄'), 'Day');
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    const disclosure = screen.getByRole('button', { name: '請 Claude 建議欄位' });
    await user.click(disclosure);
    const suggest = screen.getByRole('button', { name: '同意並取得建議' });
    await user.click(suggest);
    expect(await screen.findByText('辨識忙碌，請稍後再試。')).toBeInTheDocument();
    expect(suggest).toBeEnabled();
    await user.click(suggest);
    dialog = await screen.findByRole('dialog', { name: '檢查表格欄位' });
    expect(await within(dialog).findByText('已取得欄位建議')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('日期欄')).toHaveValue('Day');
    expect(submitted).toEqual(['table-copy', 'table-copy']);
  });

  async function openReceipt(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: '核對 虛構商店收據' }));
    return screen.findByRole('region', { name: '收據核對' });
  }

  function serveReceipt(initial: ReviewView, previews: string[][] = []) {
    let latest = initial;
    const sameScope = (path: string) => new URL(path).pathname.split('/').at(-1);
    serve.mockImplementation((url, init) => {
      switch (sameScope(url)) {
        case 'reviews':
          return Promise.resolve(json(latest));
        case 'decisions':
          // 決定成功後須重讀，畫面應採用 GET 的最新資料。
          return Promise.resolve(json(initial));
        case 'selections':
          return Promise.resolve(json(latest));
        case 'confirmation-previews': {
          const amounts = previews.shift();
          if (!amounts) throw new Error('未預期的收據預覽');
          return Promise.resolve(
            json({
              approval: {
                ...postingApproval,
                review: latest.reviewVersion,
                previewId: latest.version,
              },
              summary: {
                ...posting.summary,
                counts: { ...posting.summary.counts, plannedEntries: amounts.length },
                entries: amounts.map((amountMinor) => ({
                  ...posting.summary.entries[0],
                  amountMinor,
                })),
                totals: [
                  { currency: 'TWD', incomeMinor: '0', expenseMinor: '-50000', transferMinor: '0' },
                ],
              },
            }),
          );
        }
        default:
          return Promise.resolve(offlineResponse(url, init));
      }
    });
    return (next: ReviewView) => {
      latest = next;
    };
  }

  function reviewRequests(suffix: string) {
    return serve.mock.calls.filter(([url]) => new URL(url).pathname.endsWith(suffix));
  }

  function lastBody(suffix: string) {
    return JSON.parse(reviewRequests(suffix).at(-1)![1].body as string) as unknown;
  }
  beforeEach(() => {
    serve.mockReset();
    serve.mockImplementation((url, init) => Promise.resolve(offlineResponse(url, init)));
    vi.stubGlobal('fetch', serve);
    writeToken('session-a');
  });
  afterEach(() => {
    clearToken();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function openUpload(user: ReturnType<typeof userEvent.setup>) {
    const back = screen.queryByRole('button', { name: '返回' });
    if (back) await user.click(back);
    else if (!screen.queryByRole('textbox', { name: '記帳或查詢' })) await openChat(user);
    const button = await screen.findByRole('button', { name: '加入附件' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    return document.querySelector<HTMLInputElement>('input[type="file"]')!;
  }

  async function openChat(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'AI 記帳' }));
    const field = await screen.findByRole('textbox', { name: '記帳或查詢' });
    return field;
  }

  const nextActions = ['送下一句', '加入檔案', '關閉再打開'] as const;
  type NextAction = (typeof nextActions)[number];
  const syntheticFile = new File(['fake'], '下一份文件.pdf', { type: 'application/pdf' });
  const composer = () => screen.getByRole('textbox', { name: '記帳或查詢' });
  const resultCard = () => screen.queryByRole('region', { name: '對話入帳結果' });

  async function nextConversationAction(
    user: ReturnType<typeof userEvent.setup>,
    action: NextAction,
  ) {
    if (action === '送下一句') {
      await user.type(composer(), '下一句測試');
      await user.click(screen.getByRole('button', { name: '送出' }));
    } else if (action === '加入檔案') {
      await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
      fireEvent.drop(composer(), { dataTransfer: { files: [syntheticFile] } });
      expect(screen.getByText(syntheticFile.name)).toBeVisible();
    } else {
      await user.click(screen.getByRole('button', { name: '關閉助手' }));
      await user.click(screen.getByRole('button', { name: /^AI 記帳/ }));
    }
  }

  function serveConversationText(total: number, fails = false) {
    let parses = 0;
    let writes = 0;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/users/me')) return Promise.resolve(json({ id: 'user-a' }));
      if (path.endsWith('/ledgers')) return Promise.resolve(json([ledger]));
      if (path.endsWith('/ai/assistant-turns')) {
        const drafts = Array.from({ length: ++parses === 1 ? total : 0 }, (_, index) => ({
          ledgerId: ledger.id,
          type: 'EXPENSE',
          amount: 2500,
          date: '2026-12-18',
          title: `文字草稿 ${index + 1}`,
          categoryId: 'category-a',
          accountId: 'account-a',
          newCategoryName: null,
          toAccountId: null,
          accountCandidateIds: [],
          toAccountCandidateIds: [],
        }));
        return Promise.resolve(
          json({ kind: 'DRAFTS', drafts, hasOtherRequest: false, skippedReadOnlyCount: 0 }),
        );
      }
      if (path.endsWith('/transactions') && init.method === 'POST')
        return Promise.resolve(
          ++writes === 2 && fails ? json({ errorCode: 'INTERNAL_ERROR' }, 503) : json({}, 201),
        );
      return Promise.resolve(offlineResponse(url, init));
    });
  }

  /** 模擬瀏覽器仍在播放，操作與狀態必須能在動畫結束前完成。 */
  describe('AP-21 助手動畫', () => {
    const cancel = vi.fn<() => void>();
    const animate = vi.fn<
      (
        frames: Keyframe[],
        timing: KeyframeAnimationOptions,
      ) => {
        cancel: () => void;
        finished: Promise<Animation>;
      }
    >();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'animate');

    beforeEach(() => {
      animate.mockReset();
      cancel.mockClear();
      animate.mockImplementation(() => ({
        cancel: vi.fn(() => cancel()),
        finished: new Promise(() => {}),
      }));
      Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate });
    });

    afterEach(() => {
      document.documentElement.removeAttribute('data-motion');
      if (original) Object.defineProperty(Element.prototype, 'animate', original);
      else Reflect.deleteProperty(Element.prototype, 'animate');
    });

    async function sendText(user: ReturnType<typeof userEvent.setup>) {
      await user.type(composer(), '測試用午餐');
      await user.click(screen.getByRole('button', { name: '送出' }));
      return screen.findByRole('button', { name: '確認入帳：文字草稿 1' });
    }

    const plays = (property: keyof Keyframe, value: string | number) =>
      animate.mock.calls.filter(([frames]) => frames[0]?.[property] === value).length;

    it('M4 在輸入框取得焦點前就啟用外欄過渡，退場途中重開也一樣', async () => {
      const focusFrames: { open: boolean; width: string | null | undefined }[] = [];
      const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus').mockImplementation(function (
        this: HTMLTextAreaElement,
        options?: FocusOptions,
      ) {
        const column = this.closest('[data-registered]');
        focusFrames.push({
          open: column?.hasAttribute('data-open') ?? false,
          width: column?.getAttribute('data-assistant-width'),
        });
        HTMLElement.prototype.focus.call(this, options);
      });
      try {
        mount();
        const user = userEvent.setup();
        await openChat(user);
        await nextConversationAction(user, '關閉再打開');
        expect(focusFrames).toEqual([
          { open: true, width: 'opening' },
          { open: true, width: 'opening' },
        ]);
      } finally {
        focus.mockRestore();
      }
    });

    it('M4 重開時播放，跨斷點時不重播 M4、M6、M7', async () => {
      const resize = controlDesktop();
      serveConversationText(1);
      mount(undefined, true);
      const user = userEvent.setup();
      const field = await openChat(user);
      expect(field).toHaveFocus();
      expect(plays('transform', 'translateX(22px)')).toBe(1);
      expect(field.closest('[data-registered]')).toHaveAttribute('data-assistant-width', 'opening');
      await sendText(user);
      expect(plays('transform', 'translateX(4px)')).toBe(1);
      expect(plays('transform', 'translateY(6px)')).toBe(1);
      await nextConversationAction(user, '關閉再打開');
      expect(plays('transform', 'translateX(22px)')).toBe(2);
      expect(plays('transform', 'translateX(5px)')).toBe(4);
      resize(false);
      expect(screen.queryByRole('region', { name: 'AI 記帳助手' })).toBeNull();
      resize(true);
      expect(await screen.findByRole('button', { name: '確認入帳：文字草稿 1' })).toBeEnabled();
      expect(composer().closest('[data-registered]')).not.toHaveAttribute('data-assistant-width');
      expect(plays('transform', 'translateX(22px)')).toBe(2);
      expect(plays('transform', 'translateX(5px)')).toBe(4);
      expect(plays('transform', 'translateX(4px)')).toBe(1);
      expect(plays('transform', 'translateY(6px)')).toBe(1);
    });

    it('M1、M2 每次滑過與按住都播放', async () => {
      mount();
      const user = userEvent.setup();
      const entry = await screen.findByRole('button', { name: 'AI 記帳' });
      for (let attempt = 0; attempt < 2; attempt++) {
        await user.hover(entry);
        await user.unhover(entry);
        fireEvent.pointerDown(entry);
        fireEvent.pointerUp(entry);
      }
      const endings = animate.mock.calls.map(([frames]) => frames.at(-1)?.transform);
      expect(endings.filter((value) => value === 'translateY(-1px)')).toHaveLength(2);
      expect(endings.filter((value) => value === 'scale(.91)')).toHaveLength(2);
    });

    it('M3 每次打開都回正圖示，換斷點不播放', async () => {
      const resize = controlDesktop();
      mount(undefined, true);
      const user = userEvent.setup();
      await openChat(user);
      await nextConversationAction(user, '關閉再打開');
      expect(plays('transform', 'scale(.91)')).toBe(2);
      resize(false);
      resize(true);
      expect(await screen.findByRole('textbox', { name: '記帳或查詢' })).toBeVisible();
      expect(plays('transform', 'scale(.91)')).toBe(2);
    });

    it('M3 從縮小開始，結尾沿用圖示當下的樣式', async () => {
      mount();
      await openChat(userEvent.setup());
      const frames = animate.mock.calls.find(
        ([frames]) => frames[0]?.transform === 'scale(.91)',
      )?.[0];
      expect(frames?.[0]).toEqual({ offset: 0, transform: 'scale(.91)' });
      expect(frames?.slice(1).every((frame) => frame.transform === undefined)).toBe(true);
    });

    it('StrictMode 略過探測掛載，草稿進場維持播放且跨斷點不重播', async () => {
      const resize = controlDesktop();
      serveConversationText(1);
      mount(undefined, true, { strict: true });
      const user = userEvent.setup();
      await openChat(user);
      await sendText(user);
      const animation = animate.mock.results.find(
        (_, index) => animate.mock.calls[index]?.[0][0]?.transform === 'translateY(6px)',
      )?.value as { cancel: () => void } | undefined;
      expect(animation?.cancel).not.toHaveBeenCalled();
      expect(plays('transform', 'translateY(6px)')).toBe(1);
      resize(false);
      resize(true);
      expect(await screen.findByRole('button', { name: '確認入帳：文字草稿 1' })).toBeEnabled();
      expect(plays('transform', 'translateY(6px)')).toBe(1);
    });

    it('M5 開啟交易表單立即移除退場畫面', async () => {
      mount(undefined, false, { form: <TestTransactionForm /> });
      const user = userEvent.setup();
      await openChat(user);
      await user.click(screen.getByRole('button', { name: '關閉助手' }));
      const old = screen
        .getAllByText('你好，今天想記下什麼？')
        .find((node) => node.closest('[aria-hidden="true"][inert]'));
      expect(old).toBeInTheDocument();
      expect(document.querySelector('[data-registered]')).toHaveAttribute(
        'data-assistant-width',
        'closing',
      );
      await user.click(screen.getByRole('button', { name: '新增測試交易' }));
      expect(screen.getByRole('textbox', { name: '測試交易金額' })).toBeVisible();
      expect(old).not.toBeInTheDocument();
      expect(document.querySelector('[data-registered]')).not.toHaveAttribute(
        'data-assistant-width',
      );
    });

    it('M5 每次關閉都退場，即使上一個退場已中斷', async () => {
      mount();
      const user = userEvent.setup();
      await openChat(user);
      await nextConversationAction(user, '關閉再打開');
      await user.click(screen.getByRole('button', { name: '關閉助手' }));
      expect(
        animate.mock.calls.filter(([frames]) => frames.at(-1)?.transform === 'translateX(22px)'),
      ).toHaveLength(2);
    });

    it.each([0, 1])('解析失敗且有 %i 筆草稿時，按鈕與通知保留筆數', async (total) => {
      serveConversationText(total);
      const base = serve.getMockImplementation()!;
      mount();
      const user = userEvent.setup();
      await openChat(user);
      if (total) await sendText(user);
      serve.mockImplementation((url, init) =>
        new URL(url).pathname.endsWith('/ai/assistant-turns')
          ? Promise.resolve(json({ errorCode: 'AI_UNAVAILABLE' }, 503))
          : base(url, init),
      );
      await user.type(composer(), '無法解析的句子');
      await user.click(screen.getByRole('button', { name: '送出' }));
      const liveError = await waitFor(() => {
        const node = screen
          .getAllByRole('status')
          .find((status) => status.textContent.includes('AI 暫時沒有回應，請稍後再試。'));
        expect(node).toBeDefined();
        return node;
      });
      if (total) expect(liveError).toHaveTextContent('有 1 筆草稿待核對');
      await user.click(screen.getByRole('button', { name: '關閉助手' }));
      const label = total ? 'AI 記帳，1 筆草稿' : 'AI 記帳';
      expect(screen.getByRole('button', { name: label })).toHaveTextContent(total ? '1' : '!');
    });

    it('M11、M12 畫勾時可繼續入帳及查看紀錄', async () => {
      serveConversationText(2);
      mount();
      const user = userEvent.setup();
      await openChat(user);
      await user.click(await sendText(user));
      await screen.findByRole('region', { name: '已確認入帳' });
      expect(plays('strokeDashoffset', 1)).toBe(1);
      await user.click(screen.getByRole('button', { name: '確認入帳：文字草稿 2' }));
      expect(await screen.findByRole('link', { name: '查看紀錄' })).toHaveAttribute(
        'href',
        '/transactions',
      );
      expect(plays('transform', 'translateY(3px)')).toBe(1);
    });

    it('M8 同一附件返回面板時不重播，移除仍可立即操作', async () => {
      mount();
      const user = userEvent.setup();
      await openChat(user);
      await nextConversationAction(user, '加入檔案');
      expect(plays('transform', 'translateY(4px)')).toBe(1);
      await nextConversationAction(user, '關閉再打開');
      expect(plays('transform', 'translateY(4px)')).toBe(1);
      await user.click(screen.getByRole('button', { name: `移除 ${syntheticFile.name}` }));
      expect(composer()).toBeEnabled();
    });

    it('M5 關閉時立即交還焦點，重開會中斷退場', async () => {
      mount();
      const user = userEvent.setup();
      await openChat(user);
      const entry = screen.getByRole('button', { name: 'AI 記帳' });
      await user.click(screen.getByRole('button', { name: '關閉助手' }));
      expect(entry).toHaveFocus();
      expect(screen.queryByRole('region', { name: 'AI 記帳助手' })).toBeNull();
      expect(
        screen
          .getAllByText('你好，今天想記下什麼？')
          .some((node) => node.closest('[aria-hidden="true"][inert]')),
      ).toBe(true);
      await user.click(entry);
      expect(composer()).toHaveFocus();
      expect(screen.getAllByText('你好，今天想記下什麼？')).toHaveLength(1);
    });

    it('M13 當下清除草稿，淡出的內容不能取得焦點或送出', async () => {
      serveConversationText(1);
      mount();
      const user = userEvent.setup();
      await openChat(user);
      await sendText(user);
      await user.click(screen.getByRole('button', { name: '新對話' }));
      await user.click(screen.getByRole('button', { name: '放棄' }));
      const old = screen.getByText('測試用午餐').closest('[inert]');
      expect(old).toHaveAttribute('aria-hidden', 'true');
      expect(old?.querySelector('button:not(:disabled), a[href], [tabindex]')).toBeNull();
      const names = '[aria-label], [aria-labelledby], [aria-description], [aria-describedby]';
      expect(old?.matches(names)).toBe(false);
      expect(old?.querySelector(names)).toBeNull();
      expect(screen.queryByRole('button', { name: /確認入帳/ })).toBeNull();
      expect(screen.getByRole('heading', { name: '你好，今天想記下什麼？' })).toBeVisible();
      expect(composer()).toBeEnabled();
      expect(requestCount('/transactions')).toBe(0);
    });

    it.each(['換帳本', '失權', '登出'])('M13 淡出途中%s，立即移除舊畫面', async (action) => {
      serveConversationText(1);
      const page = mount();
      const user = userEvent.setup();
      await openChat(user);
      await user.click(await sendText(user));
      await screen.findByRole('link', { name: '查看紀錄' });
      await user.click(screen.getByRole('button', { name: '新對話' }));
      expect(screen.getByText('測試用午餐')).toBeInTheDocument();
      if (action === '換帳本') page.rerender(page.element(second));
      else if (action === '失權') page.rerender(page.element({ ...ledger, role: 'VIEWER' }));
      else page.rerender(page.element(ledger, null));
      expect(screen.queryByText('測試用午餐')).toBeNull();
    });

    it('設定關閉後停止正在播放的動畫，新增內容直接可用', async () => {
      serveConversationText(1);
      mount();
      const user = userEvent.setup();
      await openChat(user);
      expect(animate).toHaveBeenCalled();
      cancel.mockClear();
      document.documentElement.setAttribute('data-motion', 'off');
      await waitFor(() => expect(cancel).toHaveBeenCalled());
      animate.mockClear();
      expect(await sendText(user)).toBeEnabled();
      expect(animate).not.toHaveBeenCalled();
    });
  });

  it.each([1, 3].flatMap((total) => nextActions.map((action) => [total, action] as const)))(
    'AP-19 文字 %i 筆完成後，%s 清除對話',
    async (total, action) => {
      serveConversationText(total);
      mount();
      const user = userEvent.setup();
      await user.type(await openChat(user), '原本的記帳句子');
      await user.click(screen.getByRole('button', { name: '送出' }));
      for (let index = 1; index <= total; index++) {
        const confirm = await screen.findByRole('button', { name: `確認入帳：文字草稿 ${index}` });
        await waitFor(() => expect(confirm).toBeEnabled());
        await user.click(confirm);
      }
      const result = await screen.findByRole('region', { name: '對話入帳結果' });
      expect(result).toHaveTextContent(`已入帳 ${total} 筆`);
      expect(within(result).getByRole('link', { name: '查看紀錄' })).toHaveAttribute(
        'href',
        '/transactions',
      );
      await nextConversationAction(user, action);
      expect(resultCard()).toBeNull();
      expect(screen.queryByText('原本的記帳句子')).toBeNull();
      expect(requestCount('/transactions')).toBe(total);
    },
  );

  it.each([false, true])('AP-20 未確認或入帳失敗時保留文字草稿（失敗=%s）', async (fails) => {
    serveConversationText(2, fails);
    mount();
    const user = userEvent.setup();
    await user.type(await openChat(user), '原本的記帳句子');
    await user.click(screen.getByRole('button', { name: '送出' }));
    const first = await screen.findByRole('button', { name: '確認入帳：文字草稿 1' });
    await waitFor(() => expect(first).toBeEnabled());
    await user.click(first);
    const confirm = await screen.findByRole('button', { name: '確認入帳：文字草稿 2' });
    if (fails) {
      await waitFor(() => expect(confirm).toBeEnabled());
      await user.click(confirm);
      await waitFor(() => expect(confirm).toBeEnabled());
    }
    await nextConversationAction(user, '關閉再打開');
    expect(screen.getByText('原本的記帳句子')).toBeVisible();
    expect(screen.getByRole('button', { name: '確認入帳：文字草稿 2' })).toBeVisible();
    expect(resultCard()).toBeNull();
    expect(requestCount('/transactions')).toBe(fails ? 2 : 1);
  });

  it('AP-20 文字已入帳時，未送附件仍保留同一個對話', async () => {
    serveConversationText(1);
    mount();
    const user = userEvent.setup();
    await user.type(await openChat(user), '原本的記帳句子');
    await user.click(screen.getByRole('button', { name: '送出' }));
    const confirm = await screen.findByRole('button', { name: '確認入帳：文字草稿 1' });
    await nextConversationAction(user, '加入檔案');
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    await waitFor(() => expect(confirm).not.toBeInTheDocument());
    await nextConversationAction(user, '關閉再打開');
    expect(screen.getByText(syntheticFile.name)).toBeVisible();
    expect(screen.getByText('原本的記帳句子')).toBeVisible();
    expect(resultCard()).toBeNull();
    expect(requestCount('/transactions')).toBe(1);
  });

  const reviewDocument = {
    id: 'doc',
    name: '本次匯入.pdf',
    state: 'ready' as const,
    pageCount: 1,
    draftCount: 2,
    exclusion: null,
    error: null,
  };

  function serveConversationImport(
    outcome: '成功' | '失敗' | '回應遺失' | '部分失敗',
    scenario?:
      | '略過'
      | '只有連結'
      | '另一分頁'
      | '拒收'
      | '兩批'
      | '保留草稿'
      | '跨分頁復原'
      | '無草稿的來源'
      | '單一文件'
      | '多文件限定一份',
  ) {
    const next = { ...batch, id: 'second-batch', title: '第二批文件' };
    const rejected = {
      ...reviewDocument,
      id: 'bad-file',
      name: '拒收檔.pdf',
      state: 'failed',
      uploadRejected: true,
    };
    const nextPosting =
      scenario === '略過' ||
      scenario === '保留草稿' ||
      scenario === '跨分頁復原' ||
      scenario === '無草稿的來源' ||
      scenario === '單一文件' ||
      scenario === '多文件限定一份'
        ? {
            approval: { ...postingApproval, groupIds: ['first'] },
            summary: {
              ...posting.summary,
              counts: {
                ...posting.summary.counts,
                sourceRows: 1,
                drafts: 1,
                remainingDrafts:
                  scenario === '無草稿的來源' || scenario === '多文件限定一份' ? 0 : 1,
              },
            },
          }
        : posting;
    let posted = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (scenario === '兩批' && path.endsWith('/import-batches'))
        return Promise.resolve(json(page([batch, next], 1, 20, 2)));
      if (scenario === '兩批' && path.endsWith(`/import-batches/${next.id}`))
        return Promise.resolve(json({ id: next.id, version: 1, counts: { drafts: 2 } }));
      if (path.endsWith('/reviews')) {
        const restored = scenario === '跨分頁復原' && posted;
        const documentScope = scenario === '單一文件' || scenario === '多文件限定一份';
        return Promise.resolve(
          json({
            ...view,
            batch: path.includes(next.id) ? next : batch,
            batchTotals:
              scenario === '無草稿的來源' ? { ...view.batchTotals, drafts: 1 } : view.batchTotals,
            version: restored ? 'restored-in-another-tab' : view.version,
            scope: documentScope ? { ...view.scope, documentId: reviewDocument.id } : view.scope,
            documents:
              scenario === '拒收'
                ? [reviewDocument, rejected]
                : scenario === '多文件限定一份'
                  ? [reviewDocument, { ...reviewDocument, id: 'other-doc' }]
                  : [reviewDocument],
            counts:
              scenario === '略過' || (scenario === '跨分頁復原' && !restored)
                ? { ...view.counts, ready: 1, skipped: 1 }
                : restored
                  ? { ...view.counts, ready: 1, booked: 1 }
                  : scenario === '無草稿的來源'
                    ? { ...view.counts, ready: 1, duplicate: 1 }
                    : documentScope
                      ? { ...view.counts, all: 1, ready: 1 }
                      : view.counts,
          }),
        );
      }
      if (scenario === '只有連結' && path.endsWith('/confirmation-previews')) {
        return Promise.resolve(
          json({
            ...posting,
            summary: {
              ...posting.summary,
              counts: { ...posting.summary.counts, plannedEntries: 0, linkOnly: 2 },
              entries: [],
            },
          }),
        );
      }
      if (path.endsWith('/confirmation-previews')) return Promise.resolve(json(nextPosting));
      if (path.endsWith('/ai/assistant-turns'))
        return Promise.resolve(
          json({ kind: 'DRAFTS', drafts: [], hasOtherRequest: false, skippedReadOnlyCount: 0 }),
        );
      if (path.endsWith('/confirmations')) {
        if (outcome === '回應遺失') return Promise.reject(new TypeError('Failed to fetch'));
        if (outcome === '失敗') return Promise.resolve(json({ errorCode: 'INTERNAL_ERROR' }, 503));
        posted = true;
        return Promise.resolve(
          json(
            {
              confirmationId: scenario === '另一分頁' ? undefined : 'record',
              progressSynced: true,
              groups: [
                {
                  groupId: 'first',
                  status: 'POSTED',
                  transactionIds: scenario === '另一分頁' ? [] : ['txn'],
                },
                ...(nextPosting.approval.groupIds.length === 1
                  ? []
                  : [
                      outcome === '部分失敗'
                        ? { groupId: 'second', status: 'FAILED', code: 'NOT_FOUND' }
                        : {
                            groupId: 'second',
                            status: 'POSTED',
                            transactionIds: scenario === '另一分頁' ? [] : ['txn2'],
                          },
                    ]),
              ],
            },
            201,
          ),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
  }

  async function postConversationImport(user: ReturnType<typeof userEvent.setup>) {
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
  }

  async function leavePostingResult(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: '返回審核' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '返回' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '返回' }));
  }

  it.each(['跨分頁復原', '無草稿的來源', '多文件限定一份'] as const)(
    '第 11 輪：%s 仍有未處理來源',
    async (scenario) => {
      serveConversationImport('成功', scenario);
      mount();
      const user = userEvent.setup();
      await postConversationImport(user);
      await leavePostingResult(user);
      expect(resultCard()).toBeNull();
      await nextConversationAction(user, '關閉再打開');
      expect(screen.getByRole('button', { name: '開始核對' })).toBeVisible();
      expect(resultCard()).toBeNull();
    },
  );

  it('分 2 次入帳，全部處理完後要顯示完成', async () => {
    const docA = { ...reviewDocument, id: 'doc-a', name: '文件一.pdf' };
    const docB = { ...reviewDocument, id: 'doc-b', name: '文件二.pdf' };
    let postedCount = 0;
    const statusFor = (count: number) => ({
      READY: 2 - count,
      NEEDS_DATA: 0,
      DUPLICATE: 0,
      NEEDS_MATCH: 0,
      RECONCILIATION_ISSUE: 0,
      SKIPPED: 0,
      POSTED: count,
      UNDONE: 0,
    });
    serve.mockImplementation((url, init) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/reviews')) {
        const docId = parsed.searchParams.get('documentId') ?? '';
        const docBooked =
          docId === 'doc-a'
            ? Number(postedCount >= 1)
            : docId === 'doc-b'
              ? Number(postedCount >= 2)
              : postedCount;
        const docTotal = docId ? 1 : 2;
        return Promise.resolve(
          json({
            ...view,
            version: `v-${postedCount}-${docId || 'all'}`,
            reviewVersion: {
              filter: 'ALL',
              version: `acc-${postedCount}`,
              ...(docId ? { documentId: docId } : {}),
            },
            scope: { ...view.scope, documentId: docId },
            documents: [docA, docB],
            statusCounts: statusFor(postedCount),
            batchTotals: { sourceRows: 2, drafts: 2, booked: postedCount, undone: 0 },
            counts: {
              ...view.counts,
              all: docTotal,
              ready: docTotal - docBooked,
              booked: docBooked,
              undone: 0,
            },
            selection: {
              ...view.selection,
              selected: docTotal - docBooked,
              expected: docTotal - docBooked,
            },
          }),
        );
      }
      if (path.endsWith('/confirmation-previews')) {
        return Promise.resolve(
          json({
            approval: { ...postingApproval, groupIds: [postedCount === 0 ? 'first' : 'second'] },
            summary: {
              ...posting.summary,
              counts: {
                ...posting.summary.counts,
                sourceRows: 1,
                drafts: 1,
                remainingDrafts: 1 - postedCount,
              },
            },
          }),
        );
      }
      if (path.endsWith('/confirmations')) {
        postedCount += 1;
        return Promise.resolve(
          json(
            {
              confirmationId: `record-${postedCount}`,
              progressSynced: true,
              groups: [
                {
                  groupId: postedCount === 1 ? 'first' : 'second',
                  status: 'POSTED',
                  transactionIds: [`txn-${postedCount}`],
                },
              ],
            },
            201,
          ),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    const user = userEvent.setup();
    await openBatch(user);
    await user.selectOptions(screen.getByLabelText('來源文件篩選'), 'doc-a');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    await user.click(await screen.findByRole('button', { name: '返回審核' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '返回' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(resultCard()).toBeNull();
    await user.click(screen.getByRole('button', { name: '開始核對' }));
    await user.selectOptions(screen.getByLabelText('來源文件篩選'), 'doc-b');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    await leavePostingResult(user);
    expect(resultCard()).toHaveTextContent('已處理完成');
  }, 15000);

  it('切換篩選後仍要顯示完成', async () => {
    const docA = { ...reviewDocument, id: 'doc-a', name: '文件一.pdf' };
    const docB = { ...reviewDocument, id: 'doc-b', name: '文件二.pdf' };
    let posted = false;
    serve.mockImplementation((url, init) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/reviews')) {
        const docId = parsed.searchParams.get('documentId') ?? '';
        const filter = (parsed.searchParams.get('filter') ??
          'all') as ReviewView['scope']['filter'];
        const docTotal = docId ? 1 : 2;
        const docBooked = posted ? docTotal : 0;
        return Promise.resolve(
          json({
            ...view,
            version: `v-${posted ? 1 : 0}-${docId || 'all'}-${filter}`,
            scope: { ...view.scope, filter, documentId: docId },
            documents: [docA, docB],
            statusCounts: {
              READY: posted ? 0 : 2,
              NEEDS_DATA: 0,
              DUPLICATE: 0,
              NEEDS_MATCH: 0,
              RECONCILIATION_ISSUE: 0,
              SKIPPED: 0,
              POSTED: posted ? 2 : 0,
              UNDONE: 0,
            },
            batchTotals: { sourceRows: 2, drafts: 2, booked: posted ? 2 : 0, undone: 0 },
            counts: {
              ...view.counts,
              all: docTotal,
              ready: docTotal - docBooked,
              booked: docBooked,
              undone: 0,
            },
            selection: {
              ...view.selection,
              selected: docTotal - docBooked,
              expected: docTotal - docBooked,
            },
          }),
        );
      }
      if (path.endsWith('/confirmation-previews')) return Promise.resolve(json(posting));
      if (path.endsWith('/confirmations')) {
        posted = true;
        return Promise.resolve(
          json(
            {
              confirmationId: 'record',
              progressSynced: true,
              groups: [
                { groupId: 'first', status: 'POSTED', transactionIds: ['txn-1'] },
                { groupId: 'second', status: 'POSTED', transactionIds: ['txn-2'] },
              ],
            },
            201,
          ),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    const user = userEvent.setup();
    await postConversationImport(user);
    await user.click(await screen.findByRole('button', { name: '返回審核' }));
    await waitFor(() => expect(screen.getByLabelText('來源文件篩選')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('來源文件篩選'), 'doc-a');
    await waitFor(() => expect(screen.getByRole('button', { name: '返回' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(resultCard()).toHaveTextContent('已處理完成');
  }, 15000);

  it('別的分頁撤銷整批後，不可再顯示完成', async () => {
    let undoneInOtherTab = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews')) {
        return Promise.resolve(
          json({
            ...view,
            // 故意沿用原版本，確認撤銷狀態本身就能讓完成判定失效。
            version: view.version,
            documents: [reviewDocument],
            statusCounts: {
              READY: undoneInOtherTab ? 0 : 2,
              NEEDS_DATA: 0,
              DUPLICATE: 0,
              NEEDS_MATCH: 0,
              RECONCILIATION_ISSUE: 0,
              SKIPPED: 0,
              POSTED: 0,
              UNDONE: undoneInOtherTab ? 2 : 0,
            },
            batchTotals: {
              sourceRows: 2,
              drafts: 2,
              booked: 0,
              undone: undoneInOtherTab ? 2 : 0,
            },
            counts: {
              ...view.counts,
              all: 2,
              ready: undoneInOtherTab ? 0 : 2,
              booked: 0,
              undone: undoneInOtherTab ? 2 : 0,
            },
          }),
        );
      }
      if (path.endsWith('/confirmation-previews')) return Promise.resolve(json(posting));
      if (path.endsWith('/confirmations')) {
        return Promise.resolve(
          json(
            {
              confirmationId: 'record',
              progressSynced: true,
              groups: [
                { groupId: 'first', status: 'POSTED', transactionIds: ['txn-1'] },
                { groupId: 'second', status: 'POSTED', transactionIds: ['txn-2'] },
              ],
            },
            201,
          ),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    const user = userEvent.setup();
    await postConversationImport(user);
    await user.click(await screen.findByRole('button', { name: '返回審核' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '已撤銷 0' })).toBeEnabled());
    undoneInOtherTab = true;
    await user.click(screen.getByRole('button', { name: '已撤銷 0' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '已撤銷 2' })).toBeVisible());
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(resultCard()).toBeNull();
    await nextConversationAction(user, '關閉再打開');
    expect(resultCard()).toBeNull();
    expect(screen.getByRole('button', { name: '開始核對' })).toBeVisible();
  });

  it('第 11 輪：全批只有所選文件時，單筆入帳後完成', async () => {
    serveConversationImport('成功', '單一文件');
    mount();
    const user = userEvent.setup();
    await postConversationImport(user);
    await leavePostingResult(user);
    expect(resultCard()).toHaveTextContent('已處理完成');
  });

  it.each(['略過', '只有連結', '另一分頁', '拒收', '保留草稿'] as const)(
    'T17g 判斷匯入是否處理完：%s',
    async (scenario) => {
      serveConversationImport('成功', scenario);
      mount();
      const user = userEvent.setup();
      await postConversationImport(user);
      await leavePostingResult(user);
      if (scenario === '保留草稿') {
        expect(resultCard()).toBeNull();
        return;
      }
      if (scenario === '拒收') {
        expect(resultCard()).toBeNull();
        await user.click(screen.getByRole('button', { name: '移除 拒收檔.pdf' }));
      }
      const result = await screen.findByRole('region', { name: '對話入帳結果' });
      expect(result).toHaveTextContent('已處理完成');
      expect(result).not.toHaveTextContent('已入帳');
      await user.click(within(result).getByRole('button', { name: '查看紀錄' }));
      if (scenario === '另一分頁') {
        expect(await screen.findByRole('region', { name: '匯入紀錄' })).toBeVisible();
        expect(screen.queryByRole('heading', { name: '單批紀錄' })).toBeNull();
      } else expect(await screen.findByRole('heading', { name: '單批紀錄' })).toBeVisible();
    },
  );

  it('T17g 兩批處理完後開啟匯入紀錄清單', async () => {
    serveConversationImport('成功', '兩批');
    mount();
    const user = userEvent.setup();
    await openChat(user);
    await continueBatch(user, '第二批文件');
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    await leavePostingResult(user);
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    await leavePostingResult(user);
    const result = await screen.findByRole('region', { name: '對話入帳結果' });
    await user.click(within(result).getByRole('button', { name: '查看紀錄' }));
    expect(await screen.findByRole('region', { name: '匯入紀錄' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '單批紀錄' })).toBeNull();
  });

  it('T17g 完成後加入有效與無效附件，保留略過原因', async () => {
    serveConversationImport('成功');
    mount();
    const user = userEvent.setup();
    await postConversationImport(user);
    await leavePostingResult(user);
    await screen.findByRole('region', { name: '對話入帳結果' });
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    fireEvent.drop(composer(), {
      dataTransfer: {
        files: [syntheticFile, new File(['fake'], '略過.txt', { type: 'text/plain' })],
      },
    });
    expect(screen.getByText(syntheticFile.name)).toBeVisible();
    expect(screen.getByText(/不支援此檔案格式。已略過 略過.txt/)).toBeVisible();
    expect(resultCard()).toBeNull();
  });

  it('T17g 重新檢整期間停用新對話', async () => {
    serveConversationText(1);
    const parse = serve.getMockImplementation()!;
    const held = holdResponse();
    serve.mockImplementation((url, init) =>
      new URL(url).pathname.endsWith('/ai/parse-transaction') &&
      typeof init.body === 'string' &&
      init.body.includes('requestedType')
        ? held.promise
        : parse(url, init),
    );
    mount();
    const user = userEvent.setup();
    await user.type(await openChat(user), '文字草稿測試');
    await user.click(screen.getByRole('button', { name: '送出' }));
    await user.click(await screen.findByRole('button', { name: '切換類型' }));
    await user.click(screen.getByRole('radio', { name: /^收入/ }));
    await user.click(screen.getByRole('button', { name: '重新檢整' }));
    expect(await screen.findByRole('button', { name: '新對話' })).toBeDisabled();
    await act(() => {
      held.resolve(json({ drafts: [] }));
      return held.promise;
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '新對話' })).toBeEnabled());
  });

  it('T17g 文字加匯入使用匯入摘要，撤銷後保留對話', async () => {
    serveConversationText(1);
    const text = serve.getMockImplementation()!;
    serveConversationImport('成功');
    const imports = serve.getMockImplementation()!;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      return [
        '/users/me',
        '/ledgers',
        '/ai/assistant-turns',
        '/ai/parse-transaction',
        '/transactions',
      ].some((suffix) => path.endsWith(suffix))
        ? text(url, init)
        : imports(url, init);
    });
    mount();
    const user = userEvent.setup();
    await user.type(await openChat(user), '文字草稿測試');
    await user.click(screen.getByRole('button', { name: '送出' }));
    const confirm = await screen.findByRole('button', { name: '確認入帳：文字草稿 1' });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    expect(await screen.findByRole('region', { name: '對話入帳結果' })).toHaveTextContent(
      '已入帳 1 筆',
    );
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
    await user.click(await screen.findByRole('button', { name: '確認入帳' }));
    await leavePostingResult(user);
    const completed = await screen.findByRole('region', { name: '對話入帳結果' });
    expect(completed).toHaveTextContent('已處理完成');
    await user.click(within(completed).getByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    await user.click(await screen.findByRole('button', { name: '確認撤銷' }));
    await user.click(await screen.findByRole('button', { name: '返回紀錄' }));
    await screen.findByRole('button', { name: '預覽撤銷' });
    await user.click(screen.getByRole('button', { name: '返回' }));
    await nextConversationAction(user, '關閉再打開');
    expect(resultCard()).toBeNull();
    expect(screen.getByText('文字草稿測試')).toBeVisible();
    expect(requestCount('/undos')).toBe(1);
  });

  it.each(nextActions)('AP-19 匯入 1 批完成後，%s 清除對話', async (action) => {
    serveConversationImport('成功');
    mount();
    const user = userEvent.setup();
    await postConversationImport(user);
    await user.click(await screen.findByRole('button', { name: '返回審核' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    const result = await screen.findByRole('region', { name: '對話入帳結果' });
    expect(result).toHaveTextContent('已處理完成');
    expect(within(result).getByRole('button', { name: '查看紀錄' })).toBeVisible();
    await nextConversationAction(user, action);
    expect(resultCard()).toBeNull();
    expect(screen.queryByText(reviewDocument.name)).toBeNull();
    expect(requestCount('/confirmations')).toBe(1);
  });

  it.each(['失敗', '回應遺失', '部分失敗'] as const)(
    'AP-20 匯入%s時，關閉再打開仍保留批次',
    async (outcome) => {
      serveConversationImport(outcome);
      mount();
      const user = userEvent.setup();
      await postConversationImport(user);
      if (outcome === '部分失敗') {
        expect(await screen.findByText('已完成 1 / 2 組')).toBeVisible();
      } else {
        const dialog = screen.getByRole('dialog', { name: '確認前摘要' });
        expect(await within(dialog).findByRole('alert')).toBeVisible();
      }
      await user.click(screen.getByRole('button', { name: '返回審核' }));
      await user.click(screen.getByRole('button', { name: '返回' }));
      await nextConversationAction(user, '關閉再打開');
      expect(screen.getByRole('button', { name: '開始核對' })).toBeVisible();
      expect(resultCard()).toBeNull();
      expect(requestCount('/confirmations')).toBe(1);
    },
  );

  it('停用時附件入口不可用，切換帳本後重查，登出銷毀入口', async () => {
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/ledger-a/import-batches')
          ? json({ errorCode: 'IMPORT_NOT_OPEN' }, 404)
          : offlineResponse(url, init),
      ),
    );
    const user = userEvent.setup();
    const { rerender, element } = mount();
    const input = await openChat(user);
    const closed = await screen.findByRole('button', { name: '匯入尚未開放' });
    expect(closed).toBeDisabled();
    expect(screen.queryByRole('link', { name: '交易匯入' })).toBeNull();
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['fake'], 'image.png', { type: 'image/png' })] },
    });
    expect(screen.queryByText('image.png')).toBeNull();
    rerender(element(second));
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    rerender(element(second, null));
    expect(screen.queryByRole('button', { name: '加入附件' })).toBeNull();
  });

  it('AP-15 900 像素開啟助手時不探測匯入服務', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 900px)' }));
    const user = userEvent.setup();
    mount();
    expect(await openChat(user)).toBeEnabled();
    expect(screen.queryByRole('button', { name: '加入附件' })).not.toBeInTheDocument();
    expect(requestCount('/import-batches')).toBe(0);
    expect(requestCount('/import-confirmations')).toBe(0);
  });

  it('匯入尚未開放時仍可從歷史開啟紀錄與預覽撤銷', async () => {
    const user = userEvent.setup();
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/import-batches')
          ? json({ statusCode: 403, errorCode: 'IMPORT_NOT_OPEN' }, 403)
          : offlineResponse(url, init),
      ),
    );
    mount();
    await openChat(user);
    expect(await screen.findByRole('button', { name: '匯入尚未開放' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    expect(screen.queryByRole('heading', { name: '續辦匯入' })).not.toBeInTheDocument();
    const history = await screen.findByRole('region', { name: '匯入紀錄' });
    await user.click(within(history).getByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    expect(requestCount('/undo-previews')).toBe(1);
  });

  it.each(['明細不存在', '紀錄讀取失敗'])('匯入關閉且%s時仍可重試紀錄', async (failure) => {
    const user = userEvent.setup();
    let failed = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/import-batches'))
        return Promise.resolve(json({ errorCode: 'IMPORT_NOT_OPEN' }, 403));
      if (!failed && failure === '明細不存在' && path.endsWith('/confirmations/record')) {
        failed = true;
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      }
      if (!failed && failure === '紀錄讀取失敗' && path.endsWith('/import-confirmations')) {
        failed = true;
        return Promise.resolve(json({}, 503));
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openChat(user);
    await screen.findByRole('button', { name: '匯入尚未開放' });
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    if (failure === '明細不存在')
      await user.click(await screen.findByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '重新讀取進度' }));
    expect(await screen.findByRole('region', { name: '匯入紀錄' })).toBeInTheDocument();
    expect(
      requestCount(failure === '明細不存在' ? '/confirmations/record' : '/import-confirmations'),
    ).toBe(2);
  });

  it.each([401, 403])('匯入關閉且歷史回 %i 時隱藏重試按鈕', async (status) => {
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/import-batches'))
        return Promise.resolve(json({ errorCode: 'IMPORT_NOT_OPEN' }, 403));
      if (path.endsWith('/import-confirmations')) return Promise.resolve(json({}, status));
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await screen.findByRole('button', { name: '匯入尚未開放' });
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    await waitFor(() => expect(requestCount('/import-confirmations')).toBe(1));
    expect(screen.queryByRole('button', { name: '重新讀取進度' })).not.toBeInTheDocument();
  });

  it('AP-05、PD7 選檔留在原面板，切換帳本後清除同一份檔案', async () => {
    const user = userEvent.setup();
    const { element, rerender } = mount();
    await openChat(user);
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    const image = new File(['fake'], '助手的虛構圖片.png', { type: 'image/png' });
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, image);
    expect(screen.getByText(image.name)).toBeVisible();
    expect(screen.queryByRole('button', { name: '開啟相機' })).toBeNull();
    expect(serve.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0);

    rerender(element(second));
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    rerender(element(ledger));
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    expect(screen.queryByText(image.name)).toBeNull();
    expect(screen.getByRole('button', { name: '送出' })).toBeDisabled();
    expect(serve.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0);
  });

  it('從匯入入口選檔、拖曳及貼上，僅在操作後把每份附件暫存一次', async () => {
    const user = userEvent.setup();
    mount();
    const input = await openChat(user);
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const bill = new File(['fake bill'], '虛構帳單.pdf', { type: 'application/pdf' });
    const image = new File(['fake image'], '虛構截圖.png', { type: 'image/png' });
    const clipboardImage = new File(['fake clipboard'], 'image.png', { type: 'image/png' });
    await user.upload(fileInput, bill);
    fireEvent.drop(input, { dataTransfer: { files: [image] } });
    const getAsFile = vi.fn(() => clipboardImage);
    const data = {
      files: [clipboardImage],
      items: [{ kind: 'file', getAsFile }],
    } as unknown as DataTransfer;
    const outside = screen.getByRole('button', { name: '面板外操作' });
    const outsidePaste = vi.fn<(event: Event) => void>();
    outside.addEventListener('paste', outsidePaste);
    await user.click(outside);
    await user.paste(data);
    expect(outsidePaste).toHaveBeenCalledTimes(1);
    expect(outsidePaste.mock.calls[0]?.[0].defaultPrevented).toBe(false);
    expect(screen.queryByText('image.png')).toBeNull();
    expect(input).toBeDisabled();
    const send = screen.getByRole('button', { name: '送出' });
    send.focus();
    await user.paste(data);
    const unnamed = new File(['fake fallback'], '', { type: 'image/png' });
    await user.paste({
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => unnamed }],
    } as unknown as DataTransfer);
    expect(screen.getAllByText('image.png')).toHaveLength(1);
    expect(getAsFile).not.toHaveBeenCalled();
    expect(serve.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(requestCount('/documents')).toBe(4));
    const writes = serve.mock.calls.filter(([, init]) => init.method === 'POST');
    expect(writes.map(([url]) => new URL(url).pathname.split('/').at(-1))).toEqual([
      'import-batches',
      'documents',
      'documents',
      'documents',
      'documents',
    ]);
    expect(
      writes.slice(1).map(([, init]) => ((init.body as FormData).get('file') as File).name),
    ).toEqual([bill.name, image.name, clipboardImage.name, '貼上的圖片.png']);
    expect(requestCount('/consents')).toBe(0);
    expect(requestCount('/confirmations')).toBe(0);
  });

  it('PD7 拖入待送附件後切換帳本，檔案與預備上傳皆清除', async () => {
    const user = userEvent.setup();
    const { element, rerender } = mount();
    const input = await openChat(user);
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    const image = new File(['fake'], '第一本的虛構截圖.png', { type: 'image/png' });
    fireEvent.drop(input, { dataTransfer: { files: [image] } });
    expect(screen.getByText(image.name)).toBeVisible();
    rerender(element(second));
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    expect(screen.queryByText(image.name)).toBeNull();
    expect(screen.getByRole('button', { name: '送出' })).toBeDisabled();
    expect(serve.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0);
  });

  it('T17 小修：寫入入帳確認時仍無法關閉摘要', async () => {
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    const summary = await screen.findByRole('dialog', { name: '確認前摘要' });
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    serve.mockReturnValueOnce(pending);
    await user.click(within(summary).getByRole('button', { name: '確認入帳' }));
    await user.click(within(summary).getByRole('button', { name: '關閉' }));
    expect(summary).toBeVisible();
    expect(within(summary).getByRole('button', { name: '返回審核' })).toBeDisabled();
    expect(requestCount('/confirmations')).toBe(1);
    const [url, init] = serve.mock.lastCall!;
    act(() => finish(offlineResponse(url, init)));
    expect(await screen.findByText('已完成 1 / 2 組')).toBeInTheDocument();
    expect(requestCount('/confirmations')).toBe(1);
  });

  it('分開預覽、入帳、部分成功續辦與整組撤銷', async () => {
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    expect(screen.queryByText(/虛構資料|36 筆示範/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    const preview = await screen.findByRole('dialog', { name: '確認前摘要' });
    expect(within(preview).getByText('支出 TWD −123.45')).toBeInTheDocument();
    expect(requestCount('/confirmations')).toBe(0);
    const previewRequest = serve.mock.lastCall?.[1];
    expect(JSON.parse(previewRequest?.body as string)).toEqual(view.reviewVersion);
    await user.click(within(preview).getByRole('button', { name: '確認入帳' }));
    expect(await screen.findByText('已完成 1 / 2 組')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '續辦未完成組別' }));
    expect(await screen.findByText('已完成 2 / 2 組')).toBeInTheDocument();
    const postingRequests = serve.mock.calls.filter(([url]) =>
      new URL(url).pathname.endsWith('/confirmations'),
    );
    const keys = postingRequests.map(([, init]) =>
      new Headers(init.headers).get('Idempotency-Key'),
    );
    expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    await user.click(screen.getByRole('button', { name: '查看匯入紀錄' }));
    expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    const undoDialog = await screen.findByRole('dialog', { name: '撤銷前預覽' });
    expect(within(undoDialog).getByText(/入帳後已修改/)).toBeInTheDocument();
    expect(within(undoDialog).getAllByText(/同組有受保護的交易/)).toHaveLength(2);
    expect(requestCount('/undos')).toBe(0);
    await user.click(within(undoDialog).getByRole('button', { name: '確認撤銷' }));
    expect(await screen.findByText('已撤銷 1 組。')).toBeInTheDocument();
    expect(JSON.parse(serve.mock.lastCall?.[1].body as string)).toEqual({
      ...undoApproval,
      confirmed: true,
    });
    await user.click(screen.getByRole('button', { name: '返回紀錄' }));
    await screen.findByRole('button', { name: '預覽撤銷' });
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(await screen.findByRole('heading', { name: batch.title })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: '入帳結果' })).toBeNull();
    expect(requestCount('/confirmations')).toBe(2);
    expect(requestCount('/undos')).toBe(1);
  });

  it('AP-08／AP-14 鍵盤確認回應遺失，展開收合與重回面板後沿用防重鍵', async () => {
    const keys: (string | null)[] = [];
    serve.mockImplementation((url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/confirmations') && init.method === 'POST') {
        keys.push(new Headers(init.headers).get('Idempotency-Key'));
        if (keys.length === 1) return Promise.reject(new Error('回應遺失'));
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    await user.click(screen.getByRole('button', { name: `續辦 ${batch.title}` }));
    (await screen.findByRole('button', { name: '開始核對' })).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: '核對清單' })).toHaveFocus();
    screen.getByRole('button', { name: '查看確認前摘要' }).focus();
    await user.keyboard('{Enter}');
    (await screen.findByRole('button', { name: '確認入帳' })).focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: '返回審核' }));
    await user.click(screen.getByRole('button', { name: '展開' }));
    await user.click(screen.getByRole('button', { name: '收合' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '開始核對' }));
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    await user.click(screen.getByRole('button', { name: '確認入帳' }));
    expect(await screen.findByText('已完成 1 / 2 組')).toBeVisible();
    expect(keys).toEqual([expect.stringMatching(/^[a-f0-9-]{36}$/), keys[0]]);
    expect(requestCount('/confirmation-previews')).toBe(1);
    expect(screen.getByTestId('location')).toHaveAttribute('data-path', '/transactions');
  });

  it('AP-13／AP-14 匯入紀錄與交易逐層返回，焦點回到原入口', async () => {
    const user = userEvent.setup();
    mount();
    await openChat(user);
    await user.click(screen.getByRole('button', { name: '匯入紀錄' }));
    const entry = await screen.findByRole('button', { name: '查看紀錄' });
    entry.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: '單批紀錄' })).toHaveFocus();
    const transaction = await screen.findByRole('button', { name: '查看交易 txn' });
    transaction.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: '入帳交易' })).toHaveFocus();
    expect(await screen.findByRole('heading', { name: '虛構交易' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('button', { name: '查看交易 txn' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('button', { name: '查看紀錄' })).toHaveFocus();
    expect(screen.getByTestId('location')).toHaveAttribute('data-path', '/transactions');
  });

  it('反覆切換總額、逐項及分類，重讀 1、4、2 筆各 500 元，並更新品項分類', async () => {
    const user = userEvent.setup();
    const setReview = serveReceipt(receiptView({ ...receipt, mode: null }, 'initial'), [
      ['-50000'],
      ['-10000', '-8000', '-12000', '-20000'],
      ['-18000', '-32000'],
      ['-50000'],
    ]);
    mount();
    await openBatch(user);
    const panel = await openReceipt(user);
    expect(within(panel).getByText('虛構收據.png')).toBeInTheDocument();
    expect(within(panel).getByText('第 1 頁第 7 列')).toBeInTheDocument();
    expect(within(panel).getByText('TWD 500.00')).toBeInTheDocument();
    expect(within(panel).getByText('第 1 頁第 1 列')).toBeInTheDocument();

    const modes = [
      { mode: 'TOTAL', label: '總額', count: 1 },
      { mode: 'ITEMS', label: '逐項', count: 4 },
      { mode: 'CATEGORY', label: '分類', count: 2 },
      { mode: 'TOTAL', label: '總額', count: 1 },
    ] as const;
    let version = 'initial';
    for (const [index, { mode, label, count }] of modes.entries()) {
      const nextVersion = `mode-${index}`;
      setReview(receiptView({ ...receipt, mode, plannedEntries: count }, nextVersion));
      await user.click(within(panel).getByRole('button', { name: label }));
      await waitFor(() =>
        expect(within(panel).getByRole('button', { name: label })).toHaveAttribute(
          'aria-pressed',
          'true',
        ),
      );
      expect(within(panel).getByText(`${count} 筆`)).toBeInTheDocument();
      expect(
        serve.mock.calls
          .filter(([url]) => /\/(reviews|decisions)$/.test(new URL(url).pathname))
          .slice(-2)
          .map(([url]) => new URL(url).pathname.split('/').at(-1)),
      ).toEqual(['decisions', 'reviews']);
      expect(reviewRequests('/reviews').at(-1)?.[1]).toMatchObject({ cache: 'no-store' });
      expect(lastBody('/decisions')).toEqual({
        scope: INITIAL_SCOPE,
        version,
        action: {
          kind: 'receipt',
          id: receiptDraft.draftId,
          mode,
          paid: 'paid',
          items: [
            { id: 'milk', categoryId: 'food' },
            { id: 'eggs', categoryId: 'food' },
            { id: 'paper', categoryId: 'daily' },
            { id: 'soap', categoryId: 'daily' },
          ],
          adjustments: [],
        },
      });
      await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
      const summary = await screen.findByRole('dialog', { name: '確認前摘要' });
      expect(within(summary).getByText(new RegExp(`預計入帳 ${count} 筆`))).toBeInTheDocument();
      expect(within(summary).getByText('支出 TWD −500')).toBeInTheDocument();
      await user.click(within(summary).getByText('草稿與來源列', { selector: 'summary' }));
      expect(summary.querySelectorAll('details ol li')).toHaveLength(count);
      expect(lastBody('/confirmation-previews')).toEqual({
        filter: 'ALL',
        version: `accounting-${nextVersion}`,
      });
      await user.click(within(summary).getByRole('button', { name: '返回審核' }));
      version = nextVersion;
    }

    const updated = {
      ...receipt,
      items: receipt.items.map((item) =>
        item.id === 'milk' ? { ...item, categoryId: 'daily' } : item,
      ),
    };
    setReview(receiptView(updated, 'category-change'));
    await user.selectOptions(within(panel).getByLabelText('牛奶分類'), 'daily');
    await waitFor(() => expect(within(panel).getByLabelText('牛奶分類')).toHaveValue('daily'));
    expect(lastBody('/decisions')).toEqual({
      scope: INITIAL_SCOPE,
      version,
      action: {
        kind: 'receipt',
        id: receiptDraft.draftId,
        mode: 'TOTAL',
        paid: 'paid',
        items: updated.items.map(({ id, categoryId }) => ({ id, categoryId })),
        adjustments: [],
      },
    });
    expect(screen.queryByRole('dialog', { name: '確認前摘要' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '選取 虛構商店收據' }));
    await waitFor(() =>
      expect(lastBody('/selections')).toEqual({
        scope: INITIAL_SCOPE,
        version: 'category-change',
        action: { kind: 'select', id: receiptDraft.id, selected: false },
      }),
    );
    expect(requestCount('/confirmation-previews')).toBe(4);
    expect(requestCount('/confirmations')).toBe(0);
  });

  it('待核對的折扣與稅額須逐一明選品項，才能送出記法', async () => {
    const user = userEvent.setup();
    const adjustments: ReviewReceipt['adjustments'] = [
      {
        id: 'discount',
        kind: 'DISCOUNT',
        itemId: null,
        title: '會員優惠',
        positions: [],
        money: null,
      },
      { id: 'tax', kind: 'TAX', itemId: null, title: '營業稅', positions: [], money: null },
    ];
    const setReview = serveReceipt(
      receiptView({ ...receipt, adjustments, mode: null, plannedEntries: 0 }, 'unassigned'),
    );
    mount();
    await openBatch(user);
    const panel = await openReceipt(user);
    const mode = within(panel).getByRole('button', { name: '逐項' });
    const discount = within(panel).getByLabelText('會員優惠所屬品項');
    const tax = within(panel).getByLabelText('營業稅所屬品項');
    const before = requestCount('/decisions');
    expect(discount).toHaveValue('');
    expect(tax).toHaveValue('');
    expect(mode).toBeDisabled();
    await user.selectOptions(discount, 'milk');
    expect(mode).toBeDisabled();
    expect(requestCount('/decisions')).toBe(before);
    await user.selectOptions(tax, 'eggs');
    expect(mode).toBeEnabled();
    expect(requestCount('/decisions')).toBe(before);
    const assigned = [
      { ...adjustments[0]!, itemId: 'milk' },
      { ...adjustments[1]!, itemId: 'eggs' },
    ];
    setReview(
      receiptView(
        { ...receipt, adjustments: assigned, mode: 'ITEMS', plannedEntries: 4 },
        'assigned',
      ),
    );
    await user.click(mode);
    await waitFor(() => expect(mode).toHaveAttribute('aria-pressed', 'true'));
    expect(lastBody('/decisions')).toMatchObject({
      version: 'unassigned',
      action: {
        kind: 'receipt',
        adjustments: [
          { id: 'discount', itemId: 'milk', kind: 'DISCOUNT' },
          { id: 'tax', itemId: 'eggs', kind: 'TAX' },
        ],
      },
    });
  });

  it('顯示折扣、稅額、差 1 元與阻擋原因，附理由更正後才重做預覽', async () => {
    const user = userEvent.setup();
    const adjustments: ReviewReceipt['adjustments'] = [
      {
        id: 'discount',
        kind: 'DISCOUNT',
        itemId: 'milk',
        title: '會員優惠',
        positions: ['第 1 頁第 5 列'],
        money: receiptMoney('-1000'),
      },
      {
        id: 'tax',
        kind: 'TAX',
        itemId: 'soap',
        title: '營業稅',
        positions: ['第 1 頁第 6 列'],
        money: receiptMoney('1000'),
      },
    ];
    const withAdjustments = { ...receipt, adjustments };
    const setReview = serveReceipt(receiptView(withAdjustments, 'before'), [
      ['-50000'],
      ['-18000', '-32000'],
    ]);
    mount();
    await openBatch(user);
    const panel = await openReceipt(user);
    const summarize = screen.getByRole('button', { name: '查看確認前摘要' });
    await user.click(summarize);
    const old = await screen.findByRole('dialog', { name: '確認前摘要' });
    await user.click(within(old).getByRole('button', { name: '返回審核' }));

    const issue = '品項含調整與收據實付相差 1 元。';
    const blocked = {
      ...withAdjustments,
      mode: 'CATEGORY' as const,
      plannedEntries: 0,
      difference: receiptMoney('100'),
      issues: [issue],
      items: receipt.items.map((item) =>
        item.id === 'milk' ? { ...item, money: receiptMoney('10100') } : item,
      ),
    };
    setReview(receiptView(blocked, 'blocked', 'issue'));
    await user.click(within(panel).getByRole('button', { name: '分類' }));
    expect(await within(panel).findByText(issue)).toBeInTheDocument();
    expect(lastBody('/decisions')).toMatchObject({
      action: {
        adjustments: [
          { id: 'discount', itemId: 'milk', kind: 'DISCOUNT' },
          { id: 'tax', itemId: 'soap', kind: 'TAX' },
        ],
      },
    });
    for (const value of [
      '折扣 · 會員優惠',
      '第 1 頁第 5 列',
      'TWD −10.00',
      '稅額 · 營業稅',
      '第 1 頁第 6 列',
      'TWD 10.00',
      'TWD 1.00',
    ]) {
      expect(within(panel).getByText(value)).toBeInTheDocument();
    }
    expect(summarize).toBeDisabled();
    expect(screen.queryByRole('dialog', { name: '確認前摘要' })).not.toBeInTheDocument();
    expect(requestCount('/confirmation-previews')).toBe(1);

    await user.click(within(panel).getByRole('button', { name: '更正 牛奶 金額' }));
    const correction = await screen.findByRole('dialog', { name: '更正品項金額' });
    const amount = within(correction).getByLabelText('更正金額');
    const save = within(correction).getByRole('button', { name: '儲存更正' });
    await user.type(amount, '100.00');
    expect(save).toBeDisabled();
    await user.type(within(correction).getByLabelText('更正理由'), '原收據列為 100 元');
    setReview(
      receiptView({ ...withAdjustments, mode: 'CATEGORY', plannedEntries: 2 }, 'corrected'),
    );
    await user.click(save);
    await waitFor(() => expect(correction).not.toBeInTheDocument());
    expect(lastBody('/decisions')).toEqual({
      scope: INITIAL_SCOPE,
      version: 'blocked',
      action: {
        kind: 'correctRow',
        id: receiptDraft.draftId,
        itemId: 'milk',
        amount: '100.00',
        reason: '原收據列為 100 元',
      },
    });
    expect(within(panel).queryByText(issue)).not.toBeInTheDocument();
    expect(summarize).toBeEnabled();
    expect(requestCount('/confirmation-previews')).toBe(1);
    await user.click(summarize);
    const fresh = await screen.findByRole('dialog', { name: '確認前摘要' });
    expect(within(fresh).getByText(/預計入帳 2 筆/)).toBeInTheDocument();
    expect(lastBody('/confirmation-previews')).toEqual({
      filter: 'ALL',
      version: 'accounting-corrected',
    });
    expect(requestCount('/confirmations')).toBe(0);
  });

  it.each(['版本衝突', '重讀失敗'] as const)(
    'A5 收據變更%s後，以新快照解除確認鎖且不重送',
    async (failure) => {
      const user = userEvent.setup();
      const setReview = serveReceipt(receiptView(receipt, 'before'));
      mount();
      await openBatch(user);
      const panel = await openReceipt(user);
      const before = requestCount('/reviews');
      const fresh = receiptView({ ...receipt, mode: 'CATEGORY', plannedEntries: 2 }, 'fresh');
      if (failure === '版本衝突') {
        setReview(fresh);
        serve.mockResolvedValueOnce(json({ errorCode: 'IMPORT_VERSION_CONFLICT' }, 409));
      } else {
        serve
          .mockResolvedValueOnce(json(receiptView(receipt, 'before')))
          .mockRejectedValueOnce(new Error('offline'));
      }
      await user.click(within(panel).getByRole('button', { name: '逐項' }));
      await screen.findByRole('alert');
      expect(screen.queryByRole('dialog', { name: '確認前摘要' })).not.toBeInTheDocument();
      expect(requestCount('/decisions')).toBe(1);
      expect(requestCount('/confirmation-previews')).toBe(0);
      if (failure === '重讀失敗') {
        expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
        setReview(fresh);
        await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
      }
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled(),
      );
      const freshReceipt =
        screen.queryByRole('region', { name: '收據核對' }) ?? (await openReceipt(user));
      expect(within(freshReceipt).getByRole('button', { name: '分類' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(requestCount('/reviews')).toBe(before + (failure === '重讀失敗' ? 2 : 1));
      expect(requestCount('/decisions')).toBe(1);
      expect(requestCount('/confirmations')).toBe(0);
    },
  );

  it('已撤銷列顯示標籤與篩選筆數，不能選取或修正', async () => {
    const user = userEvent.setup();
    const current: ReviewView = {
      ...view,
      documents: [reviewDocument],
      batchTotals: { sourceRows: 2, drafts: 2, booked: 0, undone: 1 },
      counts: { ...view.counts, all: 2, ready: 1, undone: 1 },
      rows: [
        {
          ...receiptDraft,
          status: 'undone',
          selection: 'none',
          selected: false,
          canEdit: false,
          canSkip: false,
        },
      ],
      selection: { ...view.selection, selected: 0, expected: 0, canSummarize: false },
    };
    serveReceipt(current);
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '展開' }));
    expect(screen.getByRole('button', { name: '已撤銷 1' })).toBeInTheDocument();
    const table = screen.getByRole('table', { name: '逐列草稿' });
    expect(within(table).getByText('已撤銷')).toBeInTheDocument();
    expect(within(table).getByRole('checkbox', { name: /^選取 / })).toBeDisabled();
    expect(
      within(table).getByRole('checkbox', { name: '選取本頁可批次選取的草稿' }),
    ).toBeDisabled();
    await user.click(within(table).getByRole('button', { name: /^核對 / }));
    expect(screen.queryByRole('button', { name: '修正草稿' })).not.toBeInTheDocument();
    expect(requestCount('/decisions')).toBe(0);
  });

  it('修正其他品項時把已刪除的分類當成未分類', async () => {
    const user = userEvent.setup();
    const stale = {
      ...receipt,
      items: receipt.items.map((item) =>
        item.id === 'eggs' ? { ...item, categoryId: 'deleted' } : item,
      ),
    };
    serveReceipt(receiptView(stale, 'deleted-category'));
    mount();
    await openBatch(user);
    const panel = await openReceipt(user);
    expect(within(panel).getByLabelText('雞蛋分類')).toHaveValue('');
    await user.selectOptions(within(panel).getByLabelText('牛奶分類'), 'daily');
    expect(lastBody('/decisions')).toMatchObject({
      action: {
        items: [
          { id: 'milk', categoryId: 'daily' },
          { id: 'eggs', categoryId: null },
          { id: 'paper', categoryId: 'daily' },
          { id: 'soap', categoryId: 'daily' },
        ],
      },
    });
  });

  it.each([
    ['已入帳', 'booked', true],
    ['已撤銷', 'undone', true],
    ['已略過', 'skipped', true],
    ['不能編輯', 'issue', false],
    ['缺草稿識別碼', 'issue', true],
  ] as const)('%s時仍可追查收據，但無法改記', async (state, status, canEdit) => {
    const user = userEvent.setup();
    const current = receiptView({ ...receipt, canEdit }, 'locked', status);
    if (state === '缺草稿識別碼') current.rows[0]!.draftId = undefined;
    serveReceipt(current);
    mount();
    await openBatch(user);
    const panel = await openReceipt(user);
    expect(within(panel).getByText('第 1 頁第 7 列')).toBeInTheDocument();
    expect(within(panel).getByLabelText('日期')).toBeDisabled();
    expect(within(panel).getByLabelText('店名')).toBeDisabled();
    expect(within(panel).getByRole('button', { name: '儲存' })).toBeDisabled();
    await user.click(within(panel).getByRole('button', { name: '逐項' }));
    expect(within(panel).getByRole('button', { name: '逐項' })).toBeDisabled();
    expect(within(panel).queryByRole('button', { name: '更正 牛奶 金額' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '修正草稿' })).not.toBeInTheDocument();
    expect(requestCount('/decisions')).toBe(0);
  });

  it('從歷史回讀交易，再循來源回查原批次紀錄與分頁', async () => {
    const user = userEvent.setup();
    mount();
    await openRecord(user);
    await user.click(await screen.findByRole('button', { name: /查看交易/ }));
    expect(await screen.findByRole('heading', { name: '虛構交易' })).toBeInTheDocument();
    await user.click(await screen.findByText('匯入來源', { selector: 'summary' }));
    expect(screen.getByText(/第 2 頁 · 第 4 列/)).toBeInTheDocument();
    const backlink = screen.getByRole('button', { name: '回查匯入紀錄' });
    expect(screen.getByTestId('location')).toHaveAttribute('data-path', '/transactions');
    await user.click(backlink);
    expect(await screen.findByRole('region', { name: '匯入紀錄' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    const history = await screen.findByRole('region', { name: '匯入紀錄' });
    await user.click(within(history).getByRole('button', { name: '下一頁' }));
    expect(await within(history).findByText('第 2 / 2 頁')).toBeInTheDocument();
    await user.click(within(history).getByRole('button', { name: '查看紀錄' }));
    expect(await screen.findByRole('button', { name: '預覽撤銷' })).toBeInTheDocument();
  });

  it.each(['換帳本', '登出'])('%s時中止晚到的預覽並清掉舊審核', async (change) => {
    const user = userEvent.setup();
    const { rerender, element } = mount();
    await openBatch(user);
    let finish: (value: Response) => void = () => {};
    const response = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    serve.mockReturnValueOnce(response);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    const signal = serve.mock.lastCall?.[1].signal;
    rerender(change === '換帳本' ? element(second) : element(ledger, null));
    expect(signal?.aborted).toBe(true);
    await act(() => {
      finish(json(posting));
      return response;
    });
    expect(screen.queryByRole('heading', { name: batch.title })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '確認前摘要' })).not.toBeInTheDocument();
    expect(requestCount('/confirmations')).toBe(0);
  });

  it.each([403, 409, 410])('收到 %s 時移除入帳確認，不再沿用舊核可', async (status) => {
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    const preview = await screen.findByRole('dialog', { name: '確認前摘要' });
    serve.mockResolvedValueOnce(
      json({ statusCode: status, errorCode: 'IMPORT_VERSION_CONFLICT' }, status),
    );
    await user.click(within(preview).getByRole('button', { name: '確認入帳' }));
    if (status === 403) {
      expect(await screen.findByText('目前無法操作這本帳本的匯入。')).toBeVisible();
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent(
        status === 409 ? '匯入進度已更新，請重新檢查。' : '這筆匯入資料已到期、已清除或無法存取。',
      );
    }
    expect(screen.queryByRole('button', { name: '確認入帳' })).not.toBeInTheDocument();
    if (status === 409)
      expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled();
    else expect(screen.queryByRole('heading', { name: batch.title })).not.toBeInTheDocument();
  });
  it('R4-1 快照衝突作廢入帳摘要，先重讀同批再確認', async () => {
    const user = userEvent.setup();
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    serve.mockResolvedValueOnce(json({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409));
    await user.click(screen.getByRole('button', { name: '確認入帳' }));
    await screen.findByRole('alert');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['transactions'] });
    expect(screen.queryByRole('button', { name: '確認入帳' })).toBeNull();
    expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled(),
    );
    expect(requestCount('/batch/reviews')).toBe(3);
    expect(requestCount('/confirmations')).toBe(1);
  });

  it('R4-3 面板上傳發現批次失效後，新檔建立另一批', async () => {
    const user = userEvent.setup();
    mount();
    const dialog = await openUpload(user);
    await user.upload(dialog, new File(['a'], 'old.pdf', { type: 'application/pdf' }));
    let created = 0;
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (init.method === 'POST' && path.endsWith('/import-batches'))
        return Promise.resolve(json({ id: ++created === 1 ? 'batch' : 'new', version: 1 }, 201));
      if (path.endsWith('/batch/documents'))
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      if (path.endsWith('/new/reviews'))
        return Promise.resolve(json({ ...view, batch: { ...batch, id: 'new' } }));
      return Promise.resolve(offlineResponse(url, init));
    });
    await user.click(screen.getByRole('button', { name: '送出' }));
    expect(await screen.findByText(/已到期、已清除/)).toBeVisible();
    expect(screen.getByRole('button', { name: '送出' })).toBeDisabled();
    const next = await openUpload(user);
    await user.upload(next, new File(['b'], 'new.pdf', { type: 'application/pdf' }));
    await user.click(screen.getByRole('button', { name: '送出' }));
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await screen.findByRole('heading', { name: batch.title });
    expect(requestCount('/batch/documents')).toBe(1);
    expect(requestCount('/new/documents')).toBe(1);
    expect(created).toBe(2);
  });

  it('R4-4 撤銷確認回 404 後不能用舊預覽重送', async () => {
    const user = userEvent.setup();
    mount();
    await openRecord(user);
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    serve.mockResolvedValueOnce(json({ errorCode: 'NOT_FOUND' }, 404));
    await user.click(screen.getByRole('button', { name: '確認撤銷' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: '確認撤銷' })).toBeNull();
    expect(screen.queryByRole('button', { name: '預覽撤銷' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '預覽撤銷' })).toBeEnabled());
    expect(requestCount('/confirmations/record')).toBe(2);
    expect(requestCount('/undos')).toBe(1);
  });

  it('R4-5 切換面板批次期間舊清單不可操作', async () => {
    const user = userEvent.setup();
    let resolve!: (response: Response) => void;
    const delayed = new Promise<Response>((done) => {
      resolve = done;
    });
    const other = { ...batch, id: 'new', title: '新選批次' };
    let loadedOther = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (path.pathname.endsWith('/import-batches'))
        return Promise.resolve(json(page([batch, other])));
      if (path.pathname.endsWith('/import-batches/new')) return Promise.resolve(json(other));
      if (path.pathname.endsWith('/batch/reviews') && loadedOther)
        return Promise.resolve(json({ ...view, batch: { ...batch, title: '甲批清單已重讀' } }));
      if (path.pathname.endsWith('/new/reviews')) {
        return path.searchParams.has('resume')
          ? delayed
          : Promise.resolve(json({ ...view, batch: other }));
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openChat(user);
    await continueBatch(user);
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await user.click(screen.getByRole('button', { name: '返回' }));
    const resumed = (id: string) =>
      reviewRequests(`/${id}/reviews`).filter(([url]) => new URL(url).searchParams.has('resume'));
    expect(resumed(batch.id)).toHaveLength(1);
    await continueBatch(user, other.title);
    expect(screen.queryByRole('button', { name: '開始核對' })).toBeNull();
    const req = serve.mock.calls.find(
      ([url]) => url.includes('/new/reviews') && url.includes('resume=true'),
    );
    expect(req?.[1].signal?.aborted).toBe(false);
    await act(async () => {
      loadedOther = true;
      resolve(json({ ...view, batch: other }));
      await delayed;
    });
    await user.click(await screen.findByRole('button', { name: '開始核對' }));
    await screen.findByRole('heading', { name: other.title });
    await user.click(screen.getByRole('button', { name: '返回' }));
    await user.click(await screen.findByRole('button', { name: '續辦 2 批' }));
    await screen.findByRole('button', { name: '續辦 甲批清單已重讀' });
    expect(reviewRequests('/batch/reviews')).toHaveLength(3);
    expect(reviewRequests('/new/reviews')).toHaveLength(3);
    expect(resumed(batch.id)).toHaveLength(1);
    expect(resumed(other.id)).toHaveLength(1);
  });

  it('R5-1 完整核對收到補件 409 後先作廢舊的重試', async () => {
    const user = userEvent.setup();
    const document = {
      id: 'old',
      name: 'old.pdf',
      state: 'failed',
      pageCount: 2,
      contentVersion: 1,
      draftCount: 0,
      error: null,
      exclusion: null,
    };
    let retries = 0;
    serve.mockImplementation((url, init) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/reviews'))
        return Promise.resolve(
          json({
            ...view,
            documents: [
              retries
                ? { ...document, state: 'paused', error: 'IMPORT_DOCUMENT_REQUIRED' }
                : document,
            ],
          }),
        );
      if (pathname.endsWith('/retries')) {
        retries++;
        return Promise.resolve(json({ errorCode: 'IMPORT_DOCUMENT_REQUIRED' }, 409));
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '重試 old.pdf' }));
    expect(await screen.findByText('請補上原始文件。')).toBeVisible();
    expect(screen.queryByRole('button', { name: '重試 old.pdf' })).toBeNull();
    expect(screen.getByRole('button', { name: '補上 old.pdf' })).toBeEnabled();
    expect(requestCount('/retries')).toBe(1);
    expect(requestCount('/batch/reviews')).toBe(2);
  });

  it('R5-3 續辦過期批次後重開助手，不再提供該批入口', async () => {
    const user = userEvent.setup();
    let reopened = false;
    const later = { ...otherBatch, title: '重開後待辦批次' };
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (reopened && path.pathname.endsWith('/import-batches'))
        return Promise.resolve(json(page([batch, later])));
      if (path.pathname.endsWith('/import-batches/other')) return Promise.resolve(json(later));
      if (path.pathname.endsWith('/other/reviews'))
        return Promise.resolve(json({ ...view, batch: later }));
      if (path.pathname.endsWith('/batch/reviews') && path.searchParams.has('resume'))
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openChat(user);
    await continueBatch(user);
    expect(await screen.findByText(/已到期、已清除/)).toBeVisible();
    const detailReads = requestCount('/import-batches/batch');
    await user.click(screen.getByRole('button', { name: '關閉助手' }));
    reopened = true;
    await openChat(user);
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    expect(await screen.findByRole('button', { name: '續辦 重開後待辦批次' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: `續辦 ${batch.title}` })).toBeNull();
    expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled();
    expect(requestCount('/import-batches/batch')).toBe(detailReads);
    expect(reviewRequests('/batch/reviews').map(([url]) => new URL(url).search)).toEqual([
      '?filter=all&page=1',
      '?filter=all&page=1&resume=true',
    ]);
  });

  it('R5-3 批次於背景清單未完成時到期，清單不再讀取該批核對', async () => {
    const user = userEvent.setup();
    const detail = holdResponse();
    const later = { ...otherBatch, title: '背景更新完成' };
    let reopening = false;
    let waiting = false;
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (reopening && path.pathname.endsWith('/import-batches'))
        return Promise.resolve(json(page([batch, later])));
      if (path.pathname.endsWith('/import-batches/other')) {
        waiting = true;
        return detail.promise;
      }
      if (path.pathname.endsWith('/other/reviews'))
        return Promise.resolve(json({ ...view, batch: later }));
      if (path.pathname.endsWith('/batch/reviews') && path.searchParams.has('resume'))
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await openChat(user);
    await screen.findByRole('button', { name: '續辦 1 批' });
    await user.click(screen.getByRole('button', { name: '關閉助手' }));
    reopening = true;
    await openChat(user);
    await waitFor(() => expect(waiting).toBe(true));
    await continueBatch(user);
    expect(await screen.findByText(/已到期、已清除/)).toBeVisible();
    await act(async () => {
      detail.resolve(json(later));
      await detail.promise;
    });
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    expect(await screen.findByRole('button', { name: '續辦 背景更新完成' })).toBeEnabled();
    expect(reviewRequests('/batch/reviews').map(([url]) => new URL(url).search)).toEqual([
      '?filter=all&page=1',
      '?filter=all&page=1&resume=true',
    ]);
  });

  it('R5-3 完整核對遇 410 後取消上傳仍顯示原因及下一步', async () => {
    const user = userEvent.setup();
    mount();
    await openBatch(user);
    await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
    serve.mockResolvedValueOnce(json({ errorCode: 'NOT_FOUND' }, 410));
    await user.click(screen.getByRole('button', { name: '確認入帳' }));
    await screen.findByRole('alert');
    await openUpload(user);
    expect(screen.getByText(/已到期、已清除/)).toBeVisible();
    expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^續辦/ })).toBeNull();
  });

  /** 以完整頁的實際按鈕驗證寫入後只讀正確的目標。 */
  describe('R4 寫入組合／助手面板', () => {
    const flows = [
      { entry: '面板上傳', path: '/documents', submit: '送出', key: true },
      { entry: '草稿編輯', path: '/decisions', submit: '儲存修正', key: false },
      { entry: '入帳確認', path: '/confirmations', submit: '確認入帳', key: true },
      { entry: '撤銷確認', path: '/undos', submit: '確認撤銷', key: true },
    ] as const;
    const cases = flows.flatMap((flow) =>
      writeFailures
        .filter(({ failure }) => failure !== '文件 404' || flow.entry === '草稿編輯')
        .map((failure) => ({ ...flow, ...failure })),
    );
    it.each(cases)(
      '$entry／$failure',
      async ({ entry, path, submit, key, failure, status, errorCode }) => {
        const user = userEvent.setup();
        const upload = entry === '面板上傳';
        const edit = entry === '草稿編輯';
        const undo = entry === '撤銷確認';
        const terminal = !undo && (status === 410 || (status === 404 && upload));
        const file = new File(['fictional'], '面板附件.pdf', { type: 'application/pdf' });
        const row = { ...receiptDraft, title: '測試草稿', staged: false };
        const testView = { ...view, rows: [row] };
        const trace: ReturnType<typeof importRequestTrace>[] = [];
        let created = 0;
        let submitted = 0;
        serve.mockImplementation((url, init) => {
          const req = importRequestTrace(url, init);
          trace.push(req);
          if (req.method === 'POST' && req.path.endsWith(path)) {
            submitted++;
            if (submitted === 1) return Promise.resolve(json({ errorCode }, status));
            if (edit) return Promise.resolve(json(testView));
          }
          if (req.method === 'POST' && req.path.endsWith('/import-batches'))
            return Promise.resolve(
              json({ id: ++created === 1 && !submitted ? batch.id : 'new', version: 1 }, 201),
            );
          if (req.path.endsWith('/reviews')) {
            if (!upload && submitted && failure === '批次 404')
              return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
            return Promise.resolve(json({ ...testView, batch: { ...batch, id: req.batchId } }));
          }
          if (
            undo &&
            submitted &&
            failure === '批次 404' &&
            req.path.endsWith('/confirmations/record')
          )
            return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
          return Promise.resolve(offlineResponse(url, init));
        });
        mount();
        if (undo) await openRecord(user);
        else if (!upload) await openBatch(user);
        if (upload) {
          const dialog = await openUpload(user);
          await user.upload(dialog, file);
        } else if (edit) {
          await user.click(await screen.findByRole('button', { name: '核對 測試草稿' }));
          await user.click(screen.getByRole('button', { name: '修正草稿' }));
          fireEvent.change(screen.getByLabelText('摘要'), { target: { value: '保留的摘要' } });
        } else if (undo) {
          await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
        } else {
          await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
        }
        const beforeAttempt = trace.length;
        await user.click(await screen.findByRole('button', { name: submit }));
        const failed = trace.find((req) => req.method === 'POST' && req.path.endsWith(path));
        expect(failed).toMatchObject({ method: 'POST', batchId: batch.id });
        if (upload) {
          const message = terminal
            ? /已到期、已清除/
            : status === 503
              ? /發生未預期的錯誤/
              : failure === '409 版本'
                ? /匯入進度已更新/
                : /匯入資料或權限已變更/;
          await screen.findByText(message);
        } else {
          await screen.findByRole('alert');
        }
        if (status === 503) {
          const retry = screen.getByRole('button', { name: submit });
          await waitFor(() => expect(retry).toBeEnabled());
          if (edit) expect(screen.getByLabelText('摘要')).toHaveValue('保留的摘要');
          if (upload)
            expect(screen.getByRole('button', { name: '移除 面板附件.pdf' })).toBeVisible();
          const before = trace.length;
          await user.click(retry);
          expect(trace.slice(before).find((req) => req.method === 'POST')).toEqual(failed);
          if (key) expect(failed?.key).toEqual(expect.any(String));
          return;
        }
        if (!upload) expect(screen.queryByRole('button', { name: submit })).toBeNull();
        expect(submitted).toBe(1);
        if (terminal) {
          const dialog = await openUpload(user);
          await user.upload(dialog, file);
          const before = trace.length;
          await user.click(screen.getByRole('button', { name: '送出' }));
          await screen.findByRole('button', { name: '開始核對' });
          const actions = trace
            .slice(before)
            .filter(({ path, method }) => method === 'POST' || path.endsWith('/new/reviews'));
          expect(actions.map(({ method, batchId }) => [method, batchId])).toEqual([
            ['POST', ''],
            ['POST', 'new'],
            ['GET', 'new'],
          ]);
          return;
        }
        const automatic = failure === '409 版本' && !undo;
        const startRead = automatic ? beforeAttempt : trace.length;
        if (!automatic)
          await user.click(
            screen.getByRole('button', { name: upload ? '重新讀取' : '重新讀取進度' }),
          );
        const endpoint = undo ? /\/confirmations\/record$/ : /\/reviews$/;
        expect(
          trace
            .slice(startRead)
            .filter(({ method, path }) => method === 'GET' && endpoint.test(path)),
        ).toEqual([expect.objectContaining({ batchId: batch.id })]);
        if (failure === '批次 404') {
          await user.click(screen.getByRole('button', { name: '返回' }));
          if (undo) await user.click(screen.getByRole('button', { name: '返回' }));
          expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled();
        } else if (undo) {
          expect(await screen.findByRole('button', { name: '預覽撤銷' })).toBeEnabled();
        } else if (!upload) {
          expect(await screen.findByRole('button', { name: '查看確認前摘要' })).toBeEnabled();
        }
        expect(submitted).toBe(1);
      },
    );
  });
});

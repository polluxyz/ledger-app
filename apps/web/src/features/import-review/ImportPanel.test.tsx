/** 以離線 HTTP 回應驗證登入路由、確認與失權時的工作區行為。 */
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import type { LedgerSummary } from '@ledger/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '../auth/auth-context';
import { ActiveLedgerContext } from '../ledgers/active-ledger-context';
import { writeToken, clearToken } from '../../lib/token-storage';
import { invalidateAfterMoneyWrite } from '../../lib/invalidate-after-money-write';
import { importRequestTrace, writeFailures } from './import-write-test-cases';
import { RightPanel, RightPanelContent } from '../../app/RightPanel';
import { RightPanelProvider } from '../../app/RightPanelProvider';
import { useRightPanel } from '../../app/right-panel-context';
import { PageToolbarSlotProvider } from '../../app/PageToolbarSlotProvider';
import { usePageToolbarSlot } from '../../app/PageToolbarSlotContext';
import { AiAssistant } from '../ai/AiAssistant';
import { AiSessionProvider } from '../ai/ai-session';
import { ReviewSession } from './ImportReviewApp';
import { TransactionDetail } from './ImportedTransactionDetail';
import { ImportReviewProvider } from './ImportReviewProvider';
import { useImportReviewSession } from './import-review-context';
import { useImportCapability, useImportDesktop } from './use-import-capability';
import { createProductionReviewService } from './production-review-service';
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
  batchTotals: { sourceRows: 2, drafts: 2, booked: 0 },
  counts: { all: 2, ready: 2, missing: 0, issue: 0, duplicate: 0, match: 0, skipped: 0, booked: 0 },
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
    totals: [{ currency: 'TWD', incomeMinor: '0', expenseMinor: '-12345' }],
    settlementTotals: [],
  },
};

const receiptMoney = (minor: string) => ({ currency: 'TWD', minor, decimalPlaces: 2 });
const receipt: ReviewReceipt = {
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
  const canSummarize = detail.issues.length === 0 && status !== 'booked';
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

/** 核對與入帳測試直接啟動面板工作區，切批時沿用同一個提供者。 */
function ScenarioPanel({
  active,
  initialTarget,
  nextTarget,
}: {
  active: LedgerSummary;
  initialTarget: string;
  nextTarget?: string;
}) {
  const [target, setTarget] = useState(initialTarget);
  const [transactionId, setTransactionId] = useState<string>();
  const { openAssistant } = useRightPanel();
  const shared = useImportReviewSession();
  const { desktop, available, status } = useImportCapability(active);
  const params = new URLSearchParams(target);
  const batchId = params.get('batch') ?? undefined;
  const confirmationId = params.get('confirmation') ?? undefined;
  const reviewTarget = params.get('review') === '1' ? batchId : undefined;
  useLayoutEffect(() => openAssistant(), [openAssistant]);
  return (
    <>
      {nextTarget && (
        <button type="button" onClick={() => setTarget(nextTarget)}>
          切換驗收批次
        </button>
      )}
      <RightPanelContent layer="assistant">
        {transactionId ? (
          <TransactionDetail
            ledger={active}
            transactionId={transactionId}
            onRecord={(batch, confirmation) => {
              setTarget(new URLSearchParams({ batch, confirmation }).toString());
              setTransactionId(undefined);
            }}
          />
        ) : desktop && shared?.accounting && (available || status === 'not-open') ? (
          <ReviewSession
            production={{
              ledgerId: active.id,
              ledgerName: active.name,
              ledgerControl: <span>{active.name}</span>,
              service: shared.accounting,
              importClosed: status === 'not-open',
              reviewTarget,
              historyTarget: batchId && !reviewTarget ? { batchId, confirmationId } : undefined,
            }}
            onTransaction={setTransactionId}
          />
        ) : !desktop ? (
          <p role="status">請使用桌機開啟匯入審核。</p>
        ) : null}
      </RightPanelContent>
    </>
  );
}

function Fixture({
  active,
  token,
  target,
  nextTarget,
}: {
  active: LedgerSummary;
  token: string | null;
  target: string;
  nextTarget?: string;
}) {
  const desktop = useImportDesktop();
  const client = useQueryClient();
  return (
    <ImportReviewProvider
      identity={desktop ? (token ?? '') : ''}
      ledgerId={active.id}
      production
      createService={() => createProductionReviewService(active.id)}
      onMoneyWrite={() => invalidateAfterMoneyWrite(client)}
    >
      <RightPanelProvider>
        <PageToolbarSlotProvider>
          <Slot />
          <RightPanel />
          {target === '對話' && token ? (
            <AiSessionProvider>
              <AiAssistant ledger={active} activeDraftKey={null} onSelect={() => {}} />
            </AiSessionProvider>
          ) : (
            <ScenarioPanel active={active} initialTarget={target} nextTarget={nextTarget} />
          )}
        </PageToolbarSlotProvider>
      </RightPanelProvider>
    </ImportReviewProvider>
  );
}

function mount(initialTarget = '', nextTarget?: string) {
  const client = new QueryClient();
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
                setActiveLedgerId: vi.fn(),
                isLoading: false,
                error: null,
              }}
            >
              <Fixture
                active={active}
                token={token}
                target={initialTarget}
                nextTarget={nextTarget}
              />
            </ActiveLedgerContext.Provider>
          </MemoryRouter>
        </AuthContext.Provider>
      </QueryClientProvider>
    );
  }
  return { ...render(element()), element };
}

/** 確認只有使用者點擊會送出寫入，並在切換時丟棄失效的範圍。 */
describe('正式桌機匯入', () => {
  const serve = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const requestCount = (suffix: string) =>
    serve.mock.calls.filter(([url]) => new URL(url).pathname.endsWith(suffix)).length;
  const openBatch = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: /續辦 匯入批次/ }));
    await screen.findByRole('heading', { name: batch.title });
  };

  it('A 切換面板批次後只重讀目前批次', async () => {
    const reads: string[] = [];
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/reviews')) {
        const id = path.split('/').at(-2)!;
        reads.push(id);
        return Promise.resolve(
          id === 'old'
            ? json({ errorCode: 'INTERNAL_ERROR' }, 503)
            : json({ ...view, batch: { ...batch, id, title: '目前批次' } }),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount('batch=old&review=1', 'batch=new&review=1');
    const user = userEvent.setup();
    await screen.findByRole('button', { name: '重新讀取進度' });
    await user.click(screen.getByRole('button', { name: '切換驗收批次' }));
    await screen.findByRole('heading', { name: '目前批次' });
    await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
    await waitFor(() => expect(reads).toEqual(['old', 'new', 'new']));
  });

  it('R3-5 清單續辦快照衝突後仍以 resume 讀取點選的批次', async () => {
    const reads: string[] = [];
    serve.mockImplementation((url, init) => {
      const path = new URL(url);
      if (path.pathname.endsWith('/reviews')) {
        reads.push(`${path.pathname.split('/').at(-2)}:${path.searchParams.get('resume')}`);
        return Promise.resolve(
          reads.length <= 3 ? json({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409) : json(view),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await screen.findByRole('button', { name: '續辦 匯入批次 batch' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '續辦 匯入批次 batch' }));
        await vi.advanceTimersByTimeAsync(1000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(reads).toEqual(Array.from({ length: 3 }, () => 'batch:true'));
    await userEvent.click(screen.getByRole('button', { name: '重新讀取進度' }));
    expect(reads).toEqual(Array.from({ length: 4 }, () => 'batch:true'));
    await screen.findByRole('heading', { name: batch.title });
  });

  it('F6 直接核對不必先讀批次清單就能補件', async () => {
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
    mount('batch=batch&review=1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '補上 待補件 PDF' }));
    fireEvent.change(screen.getByLabelText('選擇附件'), {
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
    await openBatch(user);
    await user.click(screen.getByRole('button', { name: '檢查欄位 虛構匯出.csv' }));
    const dialog = await screen.findByRole('dialog', { name: '檢查表格欄位' });
    const date = within(dialog).getByLabelText('日期欄');
    await user.selectOptions(date, 'Day');
    const consent = within(dialog).getByRole('checkbox', { name: '同意送出表頭與遮蔽樣本' });
    await user.click(consent);
    const suggest = within(dialog).getByRole('button', { name: '同意外傳並取得建議' });
    await user.click(suggest);
    expect(await within(dialog).findByText('辨識忙碌，請稍後再試。')).toBeInTheDocument();
    expect(date).toHaveValue('Day');
    expect(consent).toBeChecked();
    expect(suggest).toBeEnabled();
    await user.click(suggest);
    expect(await screen.findByText('已取得欄位建議')).toBeInTheDocument();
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
                totals: [{ currency: 'TWD', incomeMinor: '0', expenseMinor: '-50000' }],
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
    const button = await screen.findByRole('button', { name: '上傳附件' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    return screen.getByRole('dialog', { name: '上傳交易附件' });
  }

  async function openChat(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'AI 記帳' }));
    const field = await screen.findByRole('textbox', { name: '用一句話記帳' });
    return field;
  }

  it('停用時附件入口不可用，切換帳本後重查，登出銷毀入口', async () => {
    serve.mockImplementation((url, init) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/ledger-a/import-batches')
          ? json({ errorCode: 'IMPORT_NOT_OPEN' }, 404)
          : offlineResponse(url, init),
      ),
    );
    const user = userEvent.setup();
    const { rerender, element } = mount('對話');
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
    mount('對話');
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
    expect(await screen.findByText('匯入尚未開放')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上傳附件' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '續辦匯入' })).not.toBeInTheDocument();
    const history = await screen.findByRole('region', { name: '匯入歷史' });
    await user.click(within(history).getByRole('button', { name: '查看紀錄' }));
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    expect(requestCount('/undo-previews')).toBe(1);
  });

  it.each(['明細不存在', '歷史讀取失敗'])('匯入關閉且%s時仍可重試歷史', async (failure) => {
    const user = userEvent.setup();
    let failHistory = failure === '歷史讀取失敗';
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/import-batches'))
        return Promise.resolve(json({ errorCode: 'IMPORT_NOT_OPEN' }, 403));
      if (path.endsWith('/confirmations/missing'))
        return Promise.resolve(json({ errorCode: 'NOT_FOUND' }, 404));
      if (failHistory && path.endsWith('/import-confirmations')) {
        failHistory = false;
        return Promise.resolve(json({}, 503));
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount(failure === '明細不存在' ? 'batch=batch&confirmation=missing' : '');
    await user.click(await screen.findByRole('button', { name: '查看匯入歷史' }));
    expect(await screen.findByRole('region', { name: '匯入歷史' })).toBeInTheDocument();
  });

  it.each([401, 403])('匯入關閉且歷史回 %i 時隱藏重試按鈕', async (status) => {
    serve.mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/import-batches'))
        return Promise.resolve(json({ errorCode: 'IMPORT_NOT_OPEN' }, 403));
      if (path.endsWith('/import-confirmations')) return Promise.resolve(json({}, status));
      return Promise.resolve(offlineResponse(url, init));
    });
    mount();
    await waitFor(() => expect(requestCount('/import-confirmations')).toBe(1));
    expect(screen.queryByRole('button', { name: '查看匯入歷史' })).not.toBeInTheDocument();
  });

  it('AP-05、PD7 選檔留在原面板，切換帳本後清除同一份檔案', async () => {
    const user = userEvent.setup();
    const { element, rerender } = mount('對話');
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
    mount('對話');
    const input = await openChat(user);
    await waitFor(() => expect(screen.getByRole('button', { name: '加入附件' })).toBeEnabled());
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const bill = new File(['fake bill'], '虛構帳單.pdf', { type: 'application/pdf' });
    const image = new File(['fake image'], '虛構截圖.png', { type: 'image/png' });
    const clipboardImage = new File(['fake clipboard'], 'image.png', { type: 'image/png' });
    await user.upload(fileInput, bill);
    fireEvent.drop(input, { dataTransfer: { files: [image] } });
    const getAsFile = vi.fn(() => clipboardImage);
    fireEvent.paste(input, {
      clipboardData: { files: [clipboardImage], items: [{ kind: 'file', getAsFile }] },
    });
    const unnamed = new File(['fake fallback'], '', { type: 'image/png' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => unnamed }],
      },
    });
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
    const { element, rerender } = mount('對話');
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
    expect(within(preview).getByText(/收入 TWD 0 · 支出 TWD −123.45/)).toBeInTheDocument();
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
    mount('對話');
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
    mount('對話');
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
        serve.mock.calls.slice(-2).map(([url]) => new URL(url).pathname.split('/').at(-1)),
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
      expect(within(summary).getByText('收入 TWD 0 · 支出 TWD −500')).toBeInTheDocument();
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

  it.each(['衝突', '重讀失敗'] as const)(
    '收據變更%s時停用確認，手動重讀後才恢復',
    async (failure) => {
      const user = userEvent.setup();
      const setReview = serveReceipt(receiptView(receipt, 'before'));
      mount();
      await openBatch(user);
      const panel = await openReceipt(user);

      if (failure === '衝突') {
        serve.mockResolvedValueOnce(json({ errorCode: 'IMPORT_VERSION_CONFLICT' }, 409));
      } else {
        serve
          .mockResolvedValueOnce(json(receiptView(receipt, 'before')))
          .mockRejectedValueOnce(new Error('offline'));
      }
      await user.click(within(panel).getByRole('button', { name: '逐項' }));
      await screen.findByRole('alert');
      expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
      expect(screen.queryByRole('dialog', { name: '確認前摘要' })).not.toBeInTheDocument();
      expect(requestCount('/decisions')).toBe(1);
      expect(requestCount('/confirmation-previews')).toBe(0);
      setReview(receiptView({ ...receipt, mode: 'CATEGORY', plannedEntries: 2 }, 'fresh'));
      await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled(),
      );
      const fresh = await openReceipt(user);
      expect(within(fresh).getByRole('button', { name: '分類' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(requestCount('/decisions')).toBe(1);
      expect(requestCount('/confirmations')).toBe(0);
    },
  );

  it.each(['已入帳', '缺草稿識別碼'] as const)('%s時仍可追查收據，但無法改記', async (state) => {
    const user = userEvent.setup();
    const isBooked = state === '已入帳';
    const current = receiptView(
      { ...receipt, canEdit: !isBooked },
      'locked',
      isBooked ? 'booked' : 'issue',
    );
    if (!isBooked) current.rows[0]!.draftId = undefined;
    serveReceipt(current);
    mount();
    await openBatch(user);
    const panel = await openReceipt(user);
    expect(within(panel).getByText('第 1 頁第 7 列')).toBeInTheDocument();
    if (!isBooked) expect(within(panel).getByText(/待核對/)).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '逐項' }));
    expect(within(panel).getByRole('button', { name: '逐項' })).toBeDisabled();
    expect(within(panel).queryByRole('button', { name: '更正 牛奶 金額' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '修正草稿' })).not.toBeInTheDocument();
    expect(requestCount('/decisions')).toBe(0);
  });

  it('從歷史回讀交易，再循來源回查原批次紀錄與分頁', async () => {
    const user = userEvent.setup();
    mount('batch=batch&confirmation=record');
    await user.click(await screen.findByRole('button', { name: /查看交易/ }));
    expect(await screen.findByRole('heading', { name: '虛構交易' })).toBeInTheDocument();
    await user.click(await screen.findByText('匯入來源', { selector: 'summary' }));
    expect(screen.getByText(/第 2 頁 · 第 4 列/)).toBeInTheDocument();
    const backlink = screen.getByRole('button', { name: '回查匯入紀錄' });
    expect(screen.getByTestId('location')).toHaveAttribute('data-path', '/transactions');
    await user.click(backlink);
    expect(await screen.findByRole('region', { name: '匯入紀錄' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看匯入歷史' }));
    const history = await screen.findByRole('region', { name: '匯入歷史' });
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
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '確認入帳' })).not.toBeInTheDocument();
    if (status === 409)
      expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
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
    expect(requestCount('/batch/reviews')).toBe(2);
    expect(requestCount('/confirmations')).toBe(1);
  });

  it('R4-3 整頁上傳發現批次失效後，新檔建立另一批', async () => {
    const user = userEvent.setup();
    mount();
    const dialog = await openUpload(user);
    await user.upload(
      within(dialog).getByLabelText('選擇附件'),
      new File(['a'], 'old.pdf', { type: 'application/pdf' }),
    );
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
    await user.click(within(dialog).getByRole('button', { name: '建立匯入批次' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: '建立匯入批次' })).toBeNull();
    const next = await openUpload(user);
    await user.upload(
      within(next).getByLabelText('選擇附件'),
      new File(['b'], 'new.pdf', { type: 'application/pdf' }),
    );
    await user.click(within(next).getByRole('button', { name: '建立匯入批次' }));
    await screen.findByRole('heading', { name: batch.title });
    expect(requestCount('/batch/documents')).toBe(1);
    expect(requestCount('/new/documents')).toBe(1);
    expect(created).toBe(2);
  });

  it('R4-4 撤銷確認回 404 後不能用舊預覽重送', async () => {
    const user = userEvent.setup();
    mount('batch=batch&confirmation=record');
    await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
    serve.mockResolvedValueOnce(json({ errorCode: 'NOT_FOUND' }, 404));
    await user.click(screen.getByRole('button', { name: '確認撤銷' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: '確認撤銷' })).toBeNull();
    expect(screen.getByRole('button', { name: '預覽撤銷' })).toBeDisabled();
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
    serve.mockImplementation((url, init) =>
      new URL(url).pathname.endsWith('/new/reviews')
        ? delayed
        : Promise.resolve(offlineResponse(url, init)),
    );
    mount('', 'batch=new&review=1');
    await screen.findByRole('button', { name: '續辦 匯入批次 batch' });
    await user.click(screen.getByRole('button', { name: '切換驗收批次' }));
    await waitFor(() => expect(requestCount('/new/reviews')).toBe(1));
    expect(screen.queryByRole('button', { name: '續辦 匯入批次 batch' })).toBeNull();
    const req = serve.mock.calls.find(([url]) => url.includes('/new/reviews'));
    expect(req?.[1].signal?.aborted).toBe(false);
    await act(async () => {
      resolve(json({ ...view, batch: { ...batch, id: 'new', title: '新選批次' } }));
      await delayed;
    });
    await screen.findByRole('heading', { name: '新選批次' });
    expect(requestCount('/batch/reviews')).toBe(0);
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
    await screen.findByRole('alert');
    const stale = screen.getByRole('button', { name: '重試 old.pdf' });
    await user.click(stale);
    expect(requestCount('/retries')).toBe(1);
    expect(stale).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
    expect(await screen.findByRole('button', { name: '補上 old.pdf' })).toBeEnabled();
    expect(requestCount('/batch/reviews')).toBe(2);
  });

  it.each([200, 404])('R5-3 面板重開已失效批次時重新確認一次（%i）', async (status) => {
    const user = userEvent.setup();
    let reads = 0;
    serve.mockImplementation((url, init) => {
      if (new URL(url).pathname.endsWith('/batch/reviews')) {
        reads++;
        return Promise.resolve(
          reads === 1 || status === 404 ? json({ errorCode: 'NOT_FOUND' }, 404) : json(view),
        );
      }
      return Promise.resolve(offlineResponse(url, init));
    });
    mount('', 'batch=batch&review=1');
    await user.click(await screen.findByRole('button', { name: /續辦 匯入批次/ }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: '切換驗收批次' }));
    await waitFor(() =>
      expect(screen.getByRole('region', { name: '匯入工作區' })).toHaveAttribute(
        'aria-busy',
        'false',
      ),
    );
    expect(reads).toBe(2);
    expect(screen.queryByText('讀取批次中。')).toBeNull();
    if (status === 200) {
      await screen.findByRole('heading', { name: batch.title });
      await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
      await waitFor(() => expect(reads).toBe(3));
    } else {
      expect(screen.getByRole('alert')).toHaveTextContent('已到期');
      expect(screen.getByRole('button', { name: '上傳附件' })).toBeEnabled();
      await user.click(screen.getByRole('button', { name: '重讀批次' }));
      await screen.findByText('目前沒有可續辦的批次。');
      expect(reads).toBe(2);
    }
  });

  it('R5-3 完整核對遇 410 後取消上傳仍顯示原因及下一步', async () => {
    const user = userEvent.setup();
    mount('batch=batch&review=1');
    await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
    serve.mockResolvedValueOnce(json({ errorCode: 'NOT_FOUND' }, 410));
    await user.click(screen.getByRole('button', { name: '確認入帳' }));
    await screen.findByRole('alert');
    const dialog = await openUpload(user);
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByText('讀取批次中。')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('已到期');
    expect(screen.getByRole('button', { name: '上傳附件' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '重讀批次' })).toBeEnabled();
  });

  /** 以完整頁的實際按鈕驗證寫入後只讀正確的目標。 */
  describe('R4 寫入組合／完整頁', () => {
    const flows = [
      { entry: '完整頁上傳', path: '/documents', submit: '建立匯入批次', key: true },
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
        const upload = entry === '完整頁上傳';
        const edit = entry === '草稿編輯';
        const undo = entry === '撤銷確認';
        const terminal = !undo && (status === 410 || (status === 404 && upload));
        const file = new File(['fictional'], '完整頁附件.pdf', { type: 'application/pdf' });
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
        mount(undo ? 'batch=batch&confirmation=record' : upload ? '' : 'batch=batch&review=1');
        if (upload) {
          const dialog = await openUpload(user);
          await user.upload(within(dialog).getByLabelText('選擇附件'), file);
        } else if (edit) {
          await user.click(await screen.findByRole('button', { name: '核對 測試草稿' }));
          await user.click(screen.getByRole('button', { name: '修正草稿' }));
          fireEvent.change(screen.getByLabelText('摘要'), { target: { value: '保留的摘要' } });
        } else if (undo) {
          await user.click(await screen.findByRole('button', { name: '預覽撤銷' }));
        } else {
          await user.click(await screen.findByRole('button', { name: '查看確認前摘要' }));
        }
        await user.click(await screen.findByRole('button', { name: submit }));
        const failed = trace.find((req) => req.method === 'POST' && req.path.endsWith(path));
        expect(failed).toMatchObject({ method: 'POST', batchId: batch.id });
        await screen.findByRole('alert');
        if (status === 503) {
          const retry = screen.getByRole('button', { name: submit });
          await waitFor(() => expect(retry).toBeEnabled());
          if (edit) expect(screen.getByLabelText('摘要')).toHaveValue('保留的摘要');
          if (upload)
            expect(screen.getByRole('button', { name: '移除 完整頁附件.pdf' })).toBeVisible();
          const before = trace.length;
          await user.click(retry);
          expect(trace[before]).toEqual(failed);
          if (key) expect(failed?.key).toEqual(expect.any(String));
        } else {
          expect(screen.queryByRole('button', { name: submit })).toBeNull();
          expect(submitted).toBe(1);
          if (terminal) {
            const dialog = await openUpload(user);
            await user.upload(within(dialog).getByLabelText('選擇附件'), file);
            const before = trace.length;
            await user.click(within(dialog).getByRole('button', { name: '建立匯入批次' }));
            expect(trace.slice(before).map(({ method, batchId }) => [method, batchId])).toEqual([
              ['POST', ''],
              ['POST', 'new'],
              ['GET', 'new'],
            ]);
          } else {
            const before = trace.length;
            await user.click(screen.getByRole('button', { name: '重新讀取進度' }));
            expect(trace[before]).toMatchObject({
              method: 'GET',
              batchId: batch.id,
            });
            expect(trace[before]?.path).toMatch(undo ? /\/confirmations\/record$/ : /\/reviews$/);
            if (failure === '批次 404')
              expect(screen.getByRole('button', { name: '上傳附件' })).toBeEnabled();
            else if (undo) expect(screen.getByRole('button', { name: '預覽撤銷' })).toBeEnabled();
            else expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled();
            expect(submitted).toBe(1);
          }
        }
      },
    );
  });
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParseTransactionResponse, TransactionDraft } from '@ledger/shared';
import { ApiError, apiRequest } from '../lib/api-client';
import App from '../App';

vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiRequest: vi.fn() };
});

const requestApi = vi.mocked(apiRequest);

const personalLedger = {
  id: 'ledger-1',
  name: '日常',
  currency: 'TWD',
  kind: 'PERSONAL',
  archivedAt: null,
  role: 'OWNER',
  createdAt: '2026-10-01T00:00:00.000Z',
};
const sharedLedger = {
  ...personalLedger,
  id: 'ledger-2',
  name: '旅行基金',
  kind: 'SHARED',
  role: 'EDITOR',
};
const accounts = [
  { id: 'acc-cash', name: '現金', initialBalance: 0, balance: 0, isTemporary: false },
  { id: 'acc-bank', name: '銀行', initialBalance: 0, balance: 0, isTemporary: false },
];
const me = { id: 'person-me', name: 'Alice', userId: 'user-1', status: 'MEMBER' };
const other = { id: 'person-other', name: '小明', userId: 'user-2', status: 'MEMBER' };

let parseResponses: Array<ParseTransactionResponse | Error> = [];
let transactionResponses: Array<Record<string, unknown> | Error | Promise<unknown>> = [];
let ledgerResponses = [personalLedger, sharedLedger];
let importProbe: (() => Promise<unknown>) | undefined;
let transactionRequests: Array<{ path: string; body: Record<string, unknown> }> = [];

function parseBody(options?: { body?: unknown }): Record<string, unknown> {
  return (options?.body ?? {}) as Record<string, unknown>;
}

function makeDraft(overrides: Partial<TransactionDraft> = {}): TransactionDraft {
  return {
    ledgerId: personalLedger.id,
    type: 'EXPENSE',
    amount: 6000,
    date: '2026-10-23',
    title: '早餐',
    categoryId: 'cat-food',
    newCategoryName: null,
    accountId: 'acc-cash',
    toAccountId: null,
    accountCandidateIds: [],
    toAccountCandidateIds: [],
    ...overrides,
  };
}

function configureApi() {
  requestApi.mockImplementation((path: string, options?: { method?: string; body?: unknown }) => {
    const method = options?.method ?? 'GET';
    if (path === '/ai/parse-transaction' && method === 'POST') {
      const response = parseResponses.shift() ?? { drafts: [] };
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response);
    }
    if (path.includes('/import-batches') && importProbe) return importProbe();
    if (path.includes('/transactions') && method === 'POST') {
      transactionRequests.push({ path, body: parseBody(options) });
      const response = transactionResponses.shift() ?? {
        id: `txn-${transactionRequests.length}`,
      };
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response);
    }
    if (path.includes('/transactions')) {
      return Promise.resolve({ items: [], page: 1, limit: 20, total: 0 });
    }
    if (path === '/accounts') return Promise.resolve(accounts);
    if (path === '/users/me')
      return Promise.resolve({ id: 'user-1', email: 'alice@example.test', name: 'Alice' });
    if (path.includes('/users/me/record-defaults')) {
      const ledgerId = new URLSearchParams(path.split('?')[1]).get('ledgerId');
      return Promise.resolve({ ledgerId, accountId: 'acc-cash' });
    }
    if (path.endsWith('/people')) return Promise.resolve([me, other]);
    if (path.includes('/categories')) {
      return Promise.resolve([
        {
          id: path.includes('ledger-2') ? 'cat-travel' : 'cat-food',
          name: path.includes('ledger-2') ? '交通' : '早餐',
          type: 'EXPENSE',
        },
      ]);
    }
    if (path === '/ledgers?includeArchived=true') return Promise.resolve(ledgerResponses);
    if (path === '/ledgers') return Promise.resolve(ledgerResponses);
    return Promise.resolve([]);
  });
}

describe('AI drafts on the transactions page', () => {
  beforeEach(() => {
    // 既有測試繼續覆蓋 900px 以下的原表單與橫條入口。
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 900px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    localStorage.clear();
    localStorage.setItem('ledger.accessToken', 'jwt-abc');
    window.history.pushState({}, '', '/transactions');
    parseResponses = [];
    transactionResponses = [];
    transactionRequests = [];
    ledgerResponses = [personalLedger, sharedLedger];
    importProbe = undefined;
    configureApi();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  const WAIT = { timeout: 5000 };

  function deferredResponse() {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>((finish) => {
      resolve = finish;
    });
    return { promise, resolve };
  }

  async function openDesktopDrafts(drafts: TransactionDraft[]) {
    const user = userEvent.setup();
    parseResponses.push({ drafts });
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^AI 記帳/ }, WAIT));
    const assistant = screen.getByRole('region', { name: 'AI 記帳助手' });
    await user.type(
      within(assistant).getByRole('textbox', { name: '用一句話記帳' }),
      '早餐 60 現金{Enter}',
    );
    await within(assistant).findAllByRole('button', { name: /^確認入帳：/ }, WAIT);
    return { assistant, user };
  }

  it.each([true, false])('R1 儲存中禁止切層與關閉，批次=%s', async (batch) => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([
      makeDraft(),
      makeDraft({ title: '午餐' }),
    ]);
    const pending = deferredResponse();
    transactionResponses.push(pending.promise);
    await user.click(
      within(assistant).getByRole('button', { name: batch ? '全部確認' : '確認入帳：早餐' }),
    );
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    try {
      await user.click(screen.getByRole('button', { name: '新增交易' }));
      expect(assistant).toBeVisible();
      expect(within(assistant).getByRole('button', { name: '確認入帳：午餐' })).toBeDisabled();
      await user.click(within(assistant).getByRole('button', { name: '關閉助手' }));
      expect(assistant).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
      expect(assistant).toBeVisible();
    } finally {
      await act(async () => {
        pending.resolve({ id: 'saved' });
        await pending.promise;
      });
    }
  });

  it.each(['token', 'role'])('R2 批次下一筆重新檢查 %s', async (change) => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([
      makeDraft(),
      makeDraft({ title: '午餐', ledgerId: sharedLedger.id, categoryId: 'cat-travel' }),
    ]);
    const pending = deferredResponse();
    transactionResponses.push(pending.promise);
    await user.click(within(assistant).getByRole('button', { name: '全部確認' }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    if (change === 'token') localStorage.removeItem('ledger.accessToken');
    else ledgerResponses = [personalLedger, { ...sharedLedger, role: 'VIEWER' }];
    await act(async () => {
      pending.resolve({ id: 'saved' });
      await pending.promise;
    });
    await waitFor(
      () =>
        expect(
          within(assistant).queryByRole('button', { name: '確認中…' }),
        ).not.toBeInTheDocument(),
      WAIT,
    );
    expect(transactionRequests).toHaveLength(1);
    if (change === 'role') {
      const second = within(assistant).getByRole('button', { name: '確認入帳：午餐' });
      expect(second).toBeDisabled();
      expect(within(second.closest('section')!).getByText('只能檢視')).toBeVisible();
    }
  });

  it.each(['views', 'imports'])('R3 保護既有新增表單 %s', async (route) => {
    vi.unstubAllGlobals();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const user = userEvent.setup();
      parseResponses.push({ drafts: [makeDraft()] });
      render(<App />);
      await user.click(await screen.findByRole('button', { name: '新增交易' }, WAIT));
      const amount = within(screen.getByRole('group', { name: '新增一筆交易' })).getByLabelText(
        '金額',
      );
      await user.type(amount, '725');
      if (route === 'views') {
        const tabs = screen.getByRole('group', { name: '檢視' });
        await user.click(within(tabs).getByRole('button', { name: '借還' }));
        await user.click(within(tabs).getByRole('button', { name: '明細' }));
      }
      await user.click(screen.getByRole('button', { name: /^AI 記帳/ }));
      const assistant = screen.getByRole('region', { name: 'AI 記帳助手' });
      if (route === 'imports') {
        await user.click(within(assistant).getByRole('link', { name: '匯入紀錄' }));
        expect(window.location.pathname).toBe('/transactions');
      } else {
        await user.type(within(assistant).getByRole('textbox'), '早餐 60 現金{Enter}');
        await user.click(
          await within(assistant).findByRole('button', { name: '修改草稿：早餐' }, WAIT),
        );
      }
      expect(confirm).toHaveBeenCalledTimes(1);
      await user.click(within(assistant).getByRole('button', { name: '回到編輯' }));
      expect(amount).toHaveValue('725');
      expect(amount).toBeVisible();
      const reload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(reload);
      expect(reload.defaultPrevented).toBe(true);
    } finally {
      confirm.mockRestore();
    }
  });

  it.each(['Escape', '‹'])('R3 %s 返回保留草稿修改，確認和移除受保護', async (back) => {
    vi.unstubAllGlobals();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const { assistant, user } = await openDesktopDrafts([
        makeDraft(),
        makeDraft({ title: '午餐' }),
      ]);
      const edit = within(assistant).getByRole('button', { name: '修改草稿：早餐' });
      await user.click(edit);
      await user.type(screen.getByLabelText('備註'), '未更新');
      if (back === 'Escape') await user.keyboard('{Escape}');
      else await user.click(screen.getByRole('button', { name: '回到助手' }));
      expect(within(assistant).getByRole('button', { name: '確認入帳：早餐' })).toBeDisabled();
      expect(within(assistant).queryByText('未更新')).not.toBeInTheDocument();
      expect(confirm).not.toHaveBeenCalled();
      await user.click(edit);
      expect(screen.getByLabelText('備註')).toHaveValue('未更新');
      await user.click(screen.getByRole('button', { name: /^AI 記帳/ }));
      await user.click(within(assistant).getByRole('button', { name: '移除草稿：早餐' }));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(edit).toBeVisible();
    } finally {
      confirm.mockRestore();
    }
  });

  it.each(['drop', 'paste'] as const)('R4 %s 顯示讀取中、錯誤、重試和停用', async (kind) => {
    vi.unstubAllGlobals();
    const pending = deferredResponse();
    importProbe = () => pending.promise;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^AI 記帳/ }, WAIT));
    const assistant = screen.getByRole('region', { name: 'AI 記帳助手' });
    const input = within(assistant).getByRole('textbox');
    await user.click(input);
    await user.paste('原句仍在');
    const image = new File(['fake'], 'fixture.png', { type: 'image/png' });
    const attach = () =>
      kind === 'drop'
        ? fireEvent.drop(input, { dataTransfer: { files: [image] } })
        : fireEvent.paste(input, { clipboardData: { files: [image] } });
    attach();
    expect(within(assistant).getByRole('status')).toHaveTextContent(
      '正在確認能否匯入，請稍後再拖入',
    );
    await act(async () => {
      pending.resolve({ items: null });
      await pending.promise;
    });
    attach();
    expect(within(assistant).getByRole('status')).toHaveTextContent(/重試/);
    importProbe = () => Promise.reject(new ApiError(404, 'NOT_FOUND', 'fixture'));
    await user.click(within(assistant).getByRole('button', { name: '重試' }));
    await within(assistant).findByRole('button', { name: '匯入尚未開放' }, WAIT);
    attach();
    expect(within(assistant).getByRole('status')).toHaveTextContent('匯入尚未開放');
    expect(input).toHaveValue('原句仍在');
  });

  it('R5 縮窄視窗後，既有草稿備註仍帶入窄版並送出', async () => {
    vi.unstubAllGlobals();
    let narrow = false;
    const viewport = new EventTarget();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return query === '(max-width: 900px)' && narrow;
      },
      addEventListener: viewport.addEventListener.bind(viewport),
      removeEventListener: viewport.removeEventListener.bind(viewport),
    }));
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    await user.click(within(assistant).getByRole('button', { name: '修改草稿：早餐' }));
    await user.type(screen.getByLabelText('備註'), '跨寬度保留');
    narrow = true;
    act(() => {
      viewport.dispatchEvent(new Event('change'));
    });
    expect(screen.getByLabelText('備註')).toHaveValue('跨寬度保留');
    await user.click(screen.getByRole('button', { name: '更新草稿' }));
    await user.click(screen.getByRole('button', { name: '編輯草稿：早餐' }));
    const form = screen.getByRole('group', { name: '新增一筆交易' });
    expect(within(form).getByLabelText('備註')).toHaveValue('跨寬度保留');
    await user.click(within(form).getByRole('button', { name: '新增' }));
    await waitFor(() => expect(transactionRequests[0]?.body.note).toBe('跨寬度保留'), WAIT);
  });

  it('R6 修改名稱上限為 100', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    await user.click(within(assistant).getByRole('button', { name: '修改草稿：早餐' }));
    expect(screen.getByLabelText('名稱')).toHaveAttribute('maxlength', '100');
  });

  it('畫面 5 只有一筆可確認時不顯示全部確認', async () => {
    vi.unstubAllGlobals();
    const { assistant } = await openDesktopDrafts([
      makeDraft(),
      makeDraft({ title: '未完成', amount: null }),
    ]);
    expect(within(assistant).queryByRole('button', { name: '全部確認' })).not.toBeInTheDocument();
    expect(within(assistant).getByRole('button', { name: '確認入帳：早餐' })).toBeEnabled();
  });

  it('R7 待補依尚未存入的欄位更新，卡片欄位只列已有值', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([
      makeDraft({ type: 'TRANSFER', categoryId: null, title: '轉帳', toAccountId: null }),
    ]);
    const card = within(assistant).getByRole('region', { name: '請核對交易草稿' });
    expect(within(card).queryByText('轉入帳戶', { selector: 'dt' })).not.toBeInTheDocument();
    expect(within(card).queryByText('—')).not.toBeInTheDocument();
    await user.click(within(assistant).getByRole('button', { name: '補欄位草稿：轉帳' }));
    const editor = within(screen.getByRole('region', { name: '修改轉帳草稿' }));
    expect(editor.getByText('待補')).toBeVisible();
    await user.selectOptions(editor.getByLabelText('轉入帳戶'), 'acc-bank');
    expect(editor.queryByText('待補')).not.toBeInTheDocument();
  });

  it('R8 目前類型停用，焦點落在第一個可選類型', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    await user.click(within(assistant).getByRole('button', { name: '切換類型' }));
    expect(within(assistant).getByRole('radio', { name: /^支出/ })).toBeDisabled();
    expect(within(assistant).getByRole('radio', { name: /^收入/ })).toHaveFocus();
  });

  it('R9 修改頁依示範排欄位，焦點移到返回按鈕', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    await user.click(within(assistant).getByRole('button', { name: '修改草稿：早餐' }));
    expect(screen.getByRole('button', { name: '回到助手' })).toHaveFocus();
    const editor = screen.getByRole('region', { name: '修改支出草稿' });
    expect(Array.from(editor.querySelectorAll('label'), (label) => label.textContent)).toEqual([
      '金額',
      '日期',
      '分類',
      '帳戶',
      '名稱',
      '備註',
    ]);
  });

  it('AP-02/AP-04 renders both drafts in the assistant and requires review after a type change', async () => {
    vi.unstubAllGlobals();
    const user = userEvent.setup();
    parseResponses.push({ drafts: [makeDraft(), makeDraft({ title: '午餐' })] });
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'AI 記帳' }, WAIT));
    const assistant = screen.getByRole('region', { name: 'AI 記帳助手' });
    const input = within(assistant).getByRole('textbox', { name: '用一句話記帳' });
    expect(input).toHaveFocus();
    await user.type(input, '早餐 60 現金、午餐 60 現金{Enter}');
    const confirm = await within(assistant).findByRole('button', { name: '確認入帳：早餐' }, WAIT);
    expect(within(assistant).getByText('早餐 60 現金、午餐 60 現金')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '草稿' })).not.toBeInTheDocument();
    const original = confirm.closest('section')!;
    const switchType = within(original).getByRole('button', { name: '切換類型' });
    await user.click(switchType);
    await user.keyboard('{Escape}');
    const restoredSwitch = within(assistant).getAllByRole('button', { name: '切換類型' })[0]!;
    expect(restoredSwitch).toHaveFocus();
    await user.click(restoredSwitch);
    await user.click(within(assistant).getByRole('radio', { name: /^轉帳/ }));
    await user.click(within(assistant).getByRole('button', { name: '重新檢整' }));
    const oldCard = within(assistant).getByRole('region', { name: '原草稿已取代' });
    expect(within(oldCard).queryByRole('button', { name: /確認入帳/ })).not.toBeInTheDocument();
    const replacement = within(assistant).getByRole('region', { name: '已重新檢整' });
    expect(within(replacement).getByRole('button', { name: '確認入帳：早餐' })).toBeDisabled();
    await user.click(within(replacement).getByRole('button', { name: '補欄位草稿：早餐' }));
    const review = screen.getByRole('region', { name: '修改轉帳草稿' });
    expect(within(review).queryByLabelText('分類')).not.toBeInTheDocument();
    expect(within(review).getByLabelText('轉出帳戶')).toHaveValue('acc-cash');
    expect(within(review).getByLabelText('轉入帳戶')).toHaveValue('');
    await user.selectOptions(within(review).getByLabelText('轉入帳戶'), 'acc-bank');
    await user.type(within(review).getByLabelText('備註'), '測試備註');
    await user.click(within(review).getByRole('button', { name: '更新草稿' }));
    expect(transactionRequests).toHaveLength(0);
    await user.click(within(assistant).getByRole('button', { name: '確認入帳：早餐' }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    expect(transactionRequests[0]?.body).toMatchObject({
      type: 'TRANSFER',
      accountId: 'acc-cash',
      toAccountId: 'acc-bank',
      note: '測試備註',
    });
    expect(requestApi.mock.calls.filter(([path]) => path === '/ai/parse-transaction')).toHaveLength(
      1,
    );
  });

  it('AP-03 keeps transaction fields and asks before replacing them with a draft', async () => {
    vi.unstubAllGlobals();
    const confirmReplace = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const user = userEvent.setup();
      parseResponses.push({ drafts: [makeDraft()] });
      render(<App />);
      await user.click(await screen.findByRole('button', { name: '新增交易' }, WAIT));
      const form = screen.getByRole('group', { name: '新增一筆交易' });
      const amount = within(form).getByLabelText('金額');
      const note = within(form).getByLabelText('備註');
      await user.type(amount, '725');
      await user.type(note, '未存的備註');
      await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
      expect(amount.closest('[inert]')).not.toBeNull();
      const assistant = screen.getByRole('region', { name: 'AI 記帳助手' });
      await user.type(
        within(assistant).getByRole('textbox', { name: '用一句話記帳' }),
        '早餐 60 現金{Enter}',
      );
      await user.click(
        await within(assistant).findByRole('button', { name: '修改草稿：早餐' }, WAIT),
      );
      expect(confirmReplace).toHaveBeenCalledTimes(1);
      await user.click(within(assistant).getByRole('button', { name: '回到編輯' }));
      expect(amount).toHaveValue('725');
      expect(note).toHaveValue('未存的備註');
      expect(note).toHaveFocus();
      expect(amount.closest('[inert]')).toBeNull();
    } finally {
      confirmReplace.mockRestore();
    }
  });

  async function parseDrafts(user: ReturnType<typeof userEvent.setup>, drafts: TransactionDraft[]) {
    parseResponses.push({ drafts });
    const toggle = await screen.findByRole('button', { name: 'AI 記帳' }, WAIT);
    if (toggle.getAttribute('aria-expanded') !== 'true') await user.click(toggle);
    const input = await screen.findByRole('textbox', { name: '用一句話記帳' }, WAIT);
    await user.type(input, '早餐 60 現金');
    await user.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(
      () =>
        expect(screen.getAllByRole('button', { name: /^編輯草稿/ })).toHaveLength(drafts.length),
      WAIT,
    );
  }

  it('W246 portals the icon and expanded input to the toolbar and appends returned drafts', async () => {
    const user = userEvent.setup();
    parseResponses.push({ drafts: [makeDraft()] });
    render(<App />);

    const toggle = await screen.findByRole('button', { name: 'AI 記帳' }, WAIT);
    const details = await screen.findByText(
      '還沒有任何交易，從上方新增第一筆吧。',
      undefined,
      WAIT,
    );
    expect(toggle.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    const input = await screen.findByRole('textbox', { name: '用一句話記帳' }, WAIT);
    await user.type(input, '早餐 60 現金');
    await user.click(screen.getByRole('button', { name: '送出' }));

    expect(await screen.findByRole('button', { name: '確認草稿：早餐' }, WAIT)).toBeInTheDocument();
    const parseCall = requestApi.mock.calls.find(([path]) => path === '/ai/parse-transaction');
    expect(parseCall?.[1]?.body).toMatchObject({
      ledgerId: personalLedger.id,
      text: '早餐 60 現金',
    });
  });

  it('W210 confirms one complete draft, removes it only on success, and discards without writing', async () => {
    const user = userEvent.setup();
    render(<App />);
    await parseDrafts(user, [makeDraft(), makeDraft({ title: '午餐', amount: 12000 })]);

    await user.click(screen.getByRole('button', { name: '移除草稿：午餐' }));
    expect(screen.queryByRole('button', { name: '編輯草稿：午餐' })).not.toBeInTheDocument();
    expect(transactionRequests).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: '確認草稿：早餐' }));
    await waitFor(
      () =>
        expect(screen.queryByRole('button', { name: '編輯草稿：早餐' })).not.toBeInTheDocument(),
      WAIT,
    );
    expect(transactionRequests).toHaveLength(1);
    expect(transactionRequests[0]?.path).toBe('/ledgers/ledger-1/transactions');
  });

  it('W242 confirms proposal, existing-category, and transfer drafts with only their applicable category fields', async () => {
    const user = userEvent.setup();
    render(<App />);
    await parseDrafts(user, [
      makeDraft({ title: '衛生紙', categoryId: null, newCategoryName: '日用品' }),
      makeDraft({ title: '早餐' }),
      makeDraft({
        title: '轉帳',
        type: 'TRANSFER',
        categoryId: null,
        accountId: 'acc-cash',
        toAccountId: 'acc-bank',
      }),
    ]);

    for (const title of ['衛生紙', '早餐', '轉帳']) {
      await user.click(screen.getByRole('button', { name: `確認草稿：${title}` }));
      await waitFor(
        () =>
          expect(transactionRequests).toHaveLength(['衛生紙', '早餐', '轉帳'].indexOf(title) + 1),
        WAIT,
      );
    }

    expect(transactionRequests[0]?.body).toHaveProperty('newCategoryName', '日用品');
    expect(transactionRequests[0]?.body).not.toHaveProperty('categoryId');
    expect(transactionRequests[1]?.body).toHaveProperty('categoryId', 'cat-food');
    expect(transactionRequests[1]?.body).not.toHaveProperty('newCategoryName');
    expect(transactionRequests[2]?.body).not.toHaveProperty('categoryId');
    expect(transactionRequests[2]?.body).not.toHaveProperty('newCategoryName');
  });

  it('W242 confirm-all writes one request per draft using either categoryId or newCategoryName', async () => {
    const user = userEvent.setup();
    render(<App />);
    await parseDrafts(user, [
      makeDraft({ title: '衛生紙', categoryId: null, newCategoryName: '日用品' }),
      makeDraft({ title: '早餐' }),
    ]);

    await user.click(screen.getByRole('button', { name: '全部確認' }));
    await waitFor(() => expect(transactionRequests).toHaveLength(2), WAIT);

    expect(transactionRequests.map(({ body }) => body.title)).toEqual(['衛生紙', '早餐']);
    expect(transactionRequests[0]?.body).toHaveProperty('newCategoryName', '日用品');
    expect(transactionRequests[0]?.body).not.toHaveProperty('categoryId');
    expect(transactionRequests[1]?.body).toHaveProperty('categoryId', 'cat-food');
    expect(transactionRequests[1]?.body).not.toHaveProperty('newCategoryName');
  });

  it('W210 keeps a failed single confirmation and shows its row error', async () => {
    const user = userEvent.setup();
    render(<App />);
    await parseDrafts(user, [makeDraft({ title: '早餐' })]);
    transactionResponses.push(new ApiError(400, 'VALIDATION_ERROR', 'private error detail'));

    await user.click(screen.getByRole('button', { name: '確認草稿：早餐' }));

    const draftRow = screen.getByRole('button', { name: '編輯草稿：早餐' }).closest('li');
    expect(await within(draftRow!).findByRole('alert')).toHaveTextContent('寫入失敗，請稍後再試。');
    expect(screen.getByRole('button', { name: '編輯草稿：早餐' })).toBeInTheDocument();
    expect(screen.queryByText('private error detail')).not.toBeInTheDocument();
  });

  it.each([
    {
      first: '確認草稿：早餐',
      retry: '新增',
      overrides: {},
    },
    {
      first: '全部確認',
      retry: '新增',
      overrides: { title: '衛生紙', categoryId: null, newCategoryName: '日用品' },
    },
    {
      first: '新增',
      retry: '確認草稿：轉帳',
      overrides: { title: '轉帳', type: 'TRANSFER', categoryId: null, toAccountId: 'acc-bank' },
    },
    {
      first: '新增',
      retry: '全部確認',
      overrides: { title: '午餐', amount: 12345 },
    },
  ] satisfies Array<{ first: string; retry: string; overrides: Partial<TransactionDraft> }>)(
    'W290 resends the same draft from $first to $retry',
    async ({ first, retry, overrides }) => {
      const user = userEvent.setup();
      const draft = makeDraft(overrides);
      render(<App />);
      await parseDrafts(user, [draft]);
      transactionResponses.push(new TypeError('connection lost'));

      const editor = screen.getByRole('button', { name: `編輯草稿：${draft.title}` });
      const form = () => screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
      async function submitDraft(entry: string) {
        if (entry === '新增') {
          await user.click(editor);
          await user.click(within(await form()).getByRole('button', { name: entry }));
        } else {
          await user.click(screen.getByRole('button', { name: entry }));
        }
      }

      await submitDraft(first);
      if (first === '新增') {
        expect(await within(await form()).findByRole('alert')).toBeVisible();
        await user.click(screen.getByRole('button', { name: '收起新增面板' }));
      } else {
        expect(await screen.findByText('尚未確認，請重試')).toBeVisible();
      }
      expect(editor).toBeVisible();
      await submitDraft(retry);
      await waitFor(() => expect(editor).not.toBeInTheDocument(), WAIT);

      const writes = requestApi.mock.calls
        .filter(([path, options]) => path.endsWith('/transactions') && options?.method === 'POST')
        .map(([path, options]) => ({
          path,
          key: options?.idempotencyKey,
          // JSON 會省略值為 undefined 的欄位，這裡比對實際傳送的內容。
          body: JSON.parse(JSON.stringify(options?.body)) as Record<string, unknown>,
        }));
      expect(writes).toHaveLength(2);
      expect(writes[0]?.key).toBeTruthy();
      expect(writes[1]).toEqual(writes[0]);
      expect(writes[1]?.body).toMatchObject({
        date: '2026-10-23T00:00:00.000Z',
        amount: draft.amount,
        ...(draft.type === 'TRANSFER'
          ? { toAccountId: draft.toAccountId }
          : draft.categoryId === null
            ? { newCategoryName: draft.newCategoryName }
            : { categoryId: draft.categoryId }),
      });
    },
  );

  it('W211 writes complete A, skips incomplete B, stops when C fails, and retry does not write A again', async () => {
    const user = userEvent.setup();
    render(<App />);
    await parseDrafts(user, [
      makeDraft({ title: 'A' }),
      makeDraft({ title: 'B', categoryId: null }),
      makeDraft({ title: 'C' }),
      makeDraft({ title: 'D' }),
    ]);
    transactionResponses = [{ id: 'txn-A' }, new ApiError(400, 'VALIDATION_ERROR', 'safe failure')];

    await user.click(screen.getByRole('button', { name: '全部確認' }));
    await waitFor(
      () => expect(screen.getByRole('alert')).toHaveTextContent('寫入失敗，請稍後再試。'),
      WAIT,
    );
    expect(screen.queryByRole('button', { name: '編輯草稿：A' })).not.toBeInTheDocument();
    const failedDraft = screen.getByRole('button', { name: '編輯草稿：C' }).closest('li');
    expect(within(failedDraft!).getByRole('alert')).toHaveTextContent('寫入失敗，請稍後再試。');
    for (const title of ['B', 'C', 'D']) {
      expect(screen.getByRole('button', { name: `編輯草稿：${title}` })).toBeInTheDocument();
    }
    expect(transactionRequests.map((request) => request.body.title)).toEqual(['A', 'C']);

    await user.click(screen.getByRole('button', { name: '全部確認' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '編輯草稿：B' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '編輯草稿：C' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '編輯草稿：D' })).not.toBeInTheDocument();
    }, WAIT);
    expect(transactionRequests.map((request) => request.body.title)).toEqual(['A', 'C', 'C', 'D']);
    expect(
      transactionRequests.every(
        ({ body }) => !('payerPersonId' in body) && !('ledgerSplit' in body),
      ),
    ).toBe(true);
  }, 15000);

  it('W212 keeps null fields blank, switches drafts, uses the draft ledger, and starts shared entries without a split', async () => {
    const user = userEvent.setup();
    render(<App />);
    const emptyDraft = makeDraft({
      title: null,
      amount: null,
      date: null,
      categoryId: null,
      accountId: null,
    });
    const sharedDraft = makeDraft({
      ledgerId: sharedLedger.id,
      title: '計程車',
      amount: 25000,
      date: '2026-10-22',
      categoryId: 'cat-travel',
      accountId: 'acc-bank',
    });
    const transferDraft = makeDraft({
      type: 'TRANSFER',
      title: '轉帳',
      amount: 10000,
      date: '2026-10-21',
      categoryId: null,
      accountId: 'acc-cash',
      toAccountId: 'acc-bank',
    });
    await parseDrafts(user, [emptyDraft, sharedDraft, transferDraft]);

    await user.click(screen.getByRole('button', { name: '編輯草稿：名稱未提供' }));
    const form = await screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
    expect(within(form).getByLabelText('金額')).toHaveValue('');
    expect(within(form).getByLabelText('日期')).toHaveValue('');
    expect(within(form).getByLabelText('帳戶')).toHaveValue('');
    expect(within(form).getByLabelText('名稱')).toHaveValue('');
    expect(within(form).getByRole('combobox', { name: '分類' })).toHaveAttribute(
      'aria-valuetext',
      '請選擇分類',
    );
    expect(screen.getByRole('button', { name: '確認草稿：名稱未提供' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '全部確認' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '編輯草稿：轉帳' }));
    const transferForm = await screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
    expect(within(transferForm).getByRole('button', { name: '轉帳' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(transferForm).getByLabelText('金額')).toHaveValue('100');
    expect(within(transferForm).getByLabelText('日期')).toHaveValue('2026-10-21');
    expect(within(transferForm).getByLabelText('轉出帳戶')).toHaveValue('acc-cash');
    expect(within(transferForm).getByLabelText('轉入帳戶')).toHaveValue('acc-bank');

    await user.click(screen.getByRole('button', { name: '編輯草稿：計程車' }));
    const sharedForm = await screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
    await waitFor(
      () => expect(within(sharedForm).getByLabelText('日期')).toHaveValue('2026-10-22'),
      WAIT,
    );
    expect(within(sharedForm).getByLabelText('金額')).toHaveValue('250');
    expect(within(sharedForm).getByLabelText('帳戶')).toHaveValue('acc-bank');
    expect(within(sharedForm).getByLabelText('名稱')).toHaveValue('計程車');
    expect(within(sharedForm).getByRole('combobox', { name: '分類' })).toHaveAttribute(
      'aria-valuetext',
      '交通',
    );
    expect(
      within(screen.getByRole('region', { name: '分帳' })).getByRole('checkbox', { name: '分帳' }),
    ).not.toBeChecked();

    await user.click(within(sharedForm).getByRole('button', { name: '新增' }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    expect(transactionRequests[0]).toMatchObject({
      path: '/ledgers/ledger-2/transactions',
      body: {
        type: 'EXPENSE',
        amount: 25000,
        date: '2026-10-22T00:00:00.000Z',
        accountId: 'acc-bank',
      },
    });
    expect(transactionRequests[0]?.body).not.toHaveProperty('payerPersonId');
    expect(transactionRequests[0]?.body).not.toHaveProperty('ledgerSplit');
    expect(screen.queryByRole('button', { name: '編輯草稿：計程車' })).not.toBeInTheDocument();
  });

  it('W212 keeps a draft after closing and after a failed form write', async () => {
    const user = userEvent.setup();
    render(<App />);
    await parseDrafts(user, [makeDraft({ amount: 8000 })]);

    await user.click(screen.getByRole('button', { name: '編輯草稿：早餐' }));
    let form = await screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
    await user.clear(within(form).getByLabelText('金額'));
    await user.type(within(form).getByLabelText('金額'), '99');
    const discard = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await user.click(screen.getByRole('button', { name: '收起新增面板' }));
      expect(discard).toHaveBeenCalledTimes(1);
    } finally {
      discard.mockRestore();
    }
    expect(screen.getByRole('button', { name: '編輯草稿：早餐' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '編輯草稿：早餐' }));
    form = await screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
    expect(within(form).getByLabelText('金額')).toHaveValue('80');
    transactionResponses.push(new ApiError(400, 'VALIDATION_ERROR', '安全錯誤'));
    await user.click(within(form).getByRole('button', { name: '新增' }));
    expect(await screen.findByText('安全錯誤', undefined, WAIT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '編輯草稿：早餐' })).toBeInTheDocument();
  });

  it('W250 keeps a response and its draft across route changes, but a fresh page lifetime starts empty', async () => {
    const user = userEvent.setup();
    let resolveParse: ((value: ParseTransactionResponse) => void) | undefined;
    requestApi.mockImplementation((path: string, options?: { method?: string; body?: unknown }) => {
      if (path === '/ai/parse-transaction') {
        return new Promise<ParseTransactionResponse>((resolve) => {
          resolveParse = resolve;
        });
      }
      return configureFallback(path, options);
    });
    const { unmount } = render(<App />);
    await user.click(await screen.findByRole('button', { name: 'AI 記帳' }, WAIT));
    const input = await screen.findByRole('textbox', { name: '用一句話記帳' }, WAIT);
    await user.type(input, '晚餐 180 現金');
    await user.click(screen.getByRole('button', { name: '送出' }));
    await user.click(screen.getByRole('link', { name: '帳戶' }));
    resolveParse?.({ drafts: [makeDraft({ title: '晚餐' })] });
    await user.click(await screen.findByRole('link', { name: '交易' }, WAIT));
    expect(await screen.findByRole('button', { name: 'AI 記帳' }, WAIT)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '編輯草稿：晚餐' }, WAIT)).toBeInTheDocument();

    unmount();
    render(<App />);
    expect(await screen.findByRole('button', { name: 'AI 記帳' }, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '編輯草稿：晚餐' })).not.toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(localStorage.getItem('ledger.aiDrafts')).toBeNull();
    expect(sessionStorage.getItem('ledger.aiDrafts')).toBeNull();
  });
});

function configureFallback(path: string, options?: { method?: string; body?: unknown }) {
  const method = options?.method ?? 'GET';
  if (path.includes('/transactions') && method === 'POST') {
    transactionRequests.push({ path, body: parseBody(options) });
    return Promise.resolve({ id: `txn-${transactionRequests.length}` });
  }
  if (path.includes('/transactions')) {
    return Promise.resolve({ items: [], page: 1, limit: 20, total: 0 });
  }
  if (path === '/accounts') return Promise.resolve(accounts);
  if (path.endsWith('/users/me'))
    return Promise.resolve({ id: 'user-1', email: 'alice@example.test', name: 'Alice' });
  if (path.includes('/users/me/record-defaults')) {
    const ledgerId = new URLSearchParams(path.split('?')[1]).get('ledgerId');
    return Promise.resolve({ ledgerId, accountId: 'acc-cash' });
  }
  if (path.endsWith('/people')) return Promise.resolve([me, other]);
  if (path.includes('/categories')) {
    return Promise.resolve([
      {
        id: path.includes('ledger-2') ? 'cat-travel' : 'cat-food',
        name: path.includes('ledger-2') ? '交通' : '早餐',
        type: 'EXPENSE',
      },
    ]);
  }
  if (path === '/ledgers?includeArchived=true' || path === '/ledgers') {
    return Promise.resolve([personalLedger, sharedLedger]);
  }
  return Promise.resolve([]);
}

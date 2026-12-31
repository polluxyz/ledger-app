import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LedgerPerson,
  LedgerSummary,
  ParseTransactionResponse,
  Transaction,
  TransactionDraft,
} from '@ledger/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import { RightPanel } from '../app/RightPanel';
import { RightPanelProvider } from '../app/RightPanelProvider';
import { useRightPanel } from '../app/right-panel-context';
import { AuthProvider } from '../features/auth/AuthProvider';
import { categoriesKey } from '../features/categories/use-categories';
import { RECORD_DEFAULTS_KEY } from '../features/accounts/use-record-defaults';
import { COUNTERPARTIES_KEY } from '../features/debts/use-debts';
import {
  TransactionWorkbench,
  type PanelTarget,
} from '../features/transactions/TransactionWorkbench';
import { useSetTransactionMark } from '../features/transactions/use-marks';
import { ApiError, apiRequest } from '../lib/api-client';
import App from '../App';

vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiRequest: vi.fn() };
});

const requestApi = vi.mocked(apiRequest);

const personalLedger: LedgerSummary = {
  id: 'ledger-1',
  name: '日常',
  currency: 'TWD',
  kind: 'PERSONAL',
  archivedAt: null,
  role: 'OWNER',
  createdAt: '2026-10-01T00:00:00.000Z',
};
const sharedLedger: LedgerSummary = {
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
const me: LedgerPerson = { id: 'person-me', name: 'Alice', userId: 'user-1', status: 'MEMBER' };
const other: LedgerPerson = {
  id: 'person-other',
  name: '小明',
  userId: 'user-2',
  status: 'MEMBER',
};

let parseResponses: Array<ParseTransactionResponse | Error | Promise<unknown>> = [];
let transactionResponses: Array<Record<string, unknown> | Error | Promise<unknown>> = [];
let ledgerResponses = [personalLedger, sharedLedger];
let importProbe: (() => Promise<unknown>) | undefined;
let transactionRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
let listedTransactions: unknown[] = [];
let debtCounterparties: {
  id: string;
  name: string | null;
  displayName: string;
  balance: number;
  link: null;
}[] = [];
let debtWrite: (() => Promise<unknown>) | undefined;
let markWrite: (() => Promise<unknown>) | undefined;
let peopleResponse: (() => Promise<unknown>) | undefined;
let recentAccountId: string;
let recentResponse: (() => Promise<unknown>) | undefined;
let currentUserResponse: (() => Promise<unknown>) | undefined;

const lunch = {
  ...makeDraft({ amount: 12000, title: '午餐' }),
  id: 'txn-lunch',
  category: { id: 'cat-food', name: '飲食', type: 'EXPENSE', icon: null },
  account: { id: 'acc-cash', name: '現金' },
  toAccount: null,
  creator: { id: 'user-1', name: 'Alice' },
  createdAt: '2026-10-23T04:00:00.000Z',
};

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
    if (path === '/ai/assistant-turns' && method === 'POST') {
      const response: unknown = parseResponses.shift() ?? { drafts: [] };
      if (response instanceof Error) return Promise.reject(response);
      if (response instanceof Promise) return response;
      if (typeof response === 'object' && response !== null && 'kind' in response) {
        return Promise.resolve(response);
      }
      const drafts =
        typeof response === 'object' && response !== null && 'drafts' in response
          ? (response as { drafts: TransactionDraft[] }).drafts
          : [];
      return Promise.resolve({
        kind: 'DRAFTS',
        drafts,
        hasOtherRequest: false,
        skippedReadOnlyCount: 0,
      });
    }
    if (path.endsWith('/confirmations/record'))
      return Promise.resolve({ id: 'record', createdAt: '2026-12-23', groups: [] });
    if (path.includes('/import-batches') && importProbe) return importProbe();
    if (path.includes('/import-confirmations'))
      return Promise.resolve({ items: [], page: 1, limit: 20, total: 0 });
    if (path.endsWith('/import-sources'))
      return Promise.resolve(
        importProbe
          ? [
              {
                batchId: 'batch',
                confirmationId: 'record',
                source: {
                  documentId: 'document',
                  ordinal: 1,
                  sourceType: 'PDF',
                  positions: [{ page: 2 }],
                },
              },
            ]
          : [],
      );
    if (path.endsWith('/mark') && method === 'PUT' && markWrite) return markWrite();
    if (path === '/debt-entries' && method === 'POST' && debtWrite) return debtWrite();
    if (path.startsWith('/counterparties'))
      return Promise.resolve({
        items: debtCounterparties,
        page: 1,
        limit: 100,
        total: debtCounterparties.length,
      });
    if (path.includes('/transactions') && method === 'POST') {
      transactionRequests.push({ path, body: parseBody(options) });
      const response = transactionResponses.shift() ?? {
        id: `txn-${transactionRequests.length}`,
      };
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response);
    }
    if (path.endsWith('/transactions/txn-lunch') && method === 'PATCH') {
      const saved = { ...lunch, ...parseBody(options) };
      listedTransactions = listedTransactions.map((item) => (item === lunch ? saved : item));
      return Promise.resolve(saved);
    }
    if (path.includes('/transactions')) {
      return Promise.resolve({
        items: listedTransactions,
        page: 1,
        limit: 20,
        total: listedTransactions.length,
      });
    }
    if (path === '/accounts') return Promise.resolve(accounts);
    if (path === '/users/me')
      return (
        currentUserResponse?.() ??
        Promise.resolve({ id: 'user-1', email: 'alice@example.test', name: 'Alice' })
      );
    if (path.includes('/users/me/record-defaults')) {
      const ledgerId = new URLSearchParams(path.split('?')[1]).get('ledgerId');
      return recentResponse?.() ?? Promise.resolve({ ledgerId, accountId: recentAccountId });
    }
    if (path.endsWith('/people')) return peopleResponse?.() ?? Promise.resolve([me, other]);
    if (path.includes('/categories')) {
      if (path.includes('INCOME')) {
        return Promise.resolve([{ id: 'cat-salary', name: '薪資', type: 'INCOME' }]);
      }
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
    // 既有手動表單測試在 900px 以下執行，另有案例切至桌機助手。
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
    listedTransactions = [];
    debtCounterparties = [];
    debtWrite = undefined;
    markWrite = undefined;
    peopleResponse = undefined;
    recentAccountId = 'acc-cash';
    recentResponse = undefined;
    currentUserResponse = undefined;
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

  async function resolveResponse(response: ReturnType<typeof deferredResponse>, value: unknown) {
    await act(async () => {
      response.resolve(value);
      await response.promise;
    });
  }

  function newForm() {
    return within(screen.getByRole('group', { name: '新增一筆交易' }));
  }

  function editForm() {
    return within(screen.getByRole('dialog', { name: '編輯交易' }));
  }

  async function openNew(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: '新增交易' }, WAIT));
  }

  async function selectCategory(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(newForm().getByRole('combobox', { name: '分類' }));
    await user.click(await screen.findByRole('option', { name }, WAIT));
  }

  it('修正 3｜1 標註尚未完成時仍能在交易表單輸入 725', async () => {
    vi.unstubAllGlobals();
    const user = userEvent.setup();
    const pending = deferredResponse();
    markWrite = () => pending.promise;
    listedTransactions = [lunch];
    render(<App />);
    await openNew(user);
    const amount = newForm().getByLabelText('金額');
    await user.type(amount, '7');
    await user.click(screen.getByRole('button', { name: /更多交易動作/ }));
    await user.click(screen.getByRole('menuitem', { name: '標註' }));
    try {
      await waitFor(() =>
        expect(requestApi).toHaveBeenCalledWith(
          expect.stringMatching(/\/mark$/),
          expect.objectContaining({ method: 'PUT' }),
        ),
      );
      await user.type(amount, '25');
      expect(amount).toHaveValue('725');
    } finally {
      await resolveResponse(pending, { ...lunch, marked: true });
    }
  });

  it('修正 3｜2 由收入進借還再回支出，不會送出薪資分類', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openNew(user);
    await user.click(newForm().getByRole('button', { name: '收入' }));
    await selectCategory(user, '薪資');
    await user.type(newForm().getByLabelText('金額'), '725');
    await user.click(newForm().getByRole('button', { name: '借還' }));
    await waitFor(() => expect(newForm().getByLabelText('從哪個帳戶借出')).toHaveValue('acc-cash'));
    await user.click(newForm().getByRole('button', { name: '支出' }));
    expect(newForm().getByRole('combobox', { name: '分類' })).toHaveTextContent('請選擇分類');
    const submit = newForm().getByRole('button', { name: '新增' });
    fireEvent.submit(submit.closest('form')!);
    await act(async () => {});
    expect(transactionRequests).toHaveLength(0);
    expect(submit).toBeDisabled();
    expect(newForm().getByLabelText('金額')).toHaveValue('725');
  });

  it('修正 3｜2 從借還返回原本的收入會保留薪資分類', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openNew(user);
    await user.click(newForm().getByRole('button', { name: '收入' }));
    await selectCategory(user, '薪資');
    await user.click(newForm().getByRole('button', { name: '借還' }));
    await user.click(newForm().getByRole('button', { name: '收入' }));
    expect(newForm().getByRole('combobox', { name: '分類' })).toHaveTextContent('薪資');
  });

  it('修正 3｜2 分類清單重取移除目前選項時，即使觸發表單送出也不會寫入', async () => {
    const user = userEvent.setup();
    const client = renderPanelTestBed({ kind: 'new' });
    await user.click(screen.getByRole('button', { name: '開表單' }));
    await selectCategory(user, '交通');
    await user.type(newForm().getByLabelText('金額'), '725');
    const submit = newForm().getByRole('button', { name: '新增' });
    await waitFor(() => expect(submit).toBeEnabled());
    act(() => {
      client.setQueryData([...categoriesKey(sharedLedger.id), 'EXPENSE'], []);
    });
    await waitFor(() => expect(submit).toBeDisabled());
    act(() => {
      fireEvent.submit(submit.closest('form')!);
    });
    expect(transactionRequests).toHaveLength(0);
  });

  it.each([false, true])('修正 3｜3甲 成員晚到，備註是否有改：%s', async (edited) => {
    const user = userEvent.setup();
    const pending = deferredResponse();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      localStorage.setItem('ledger.activeLedgerId', sharedLedger.id);
      listedTransactions = [
        { ...lunch, ledgerId: sharedLedger.id, payer: { id: me.id, name: me.name } },
      ];
      peopleResponse = () => pending.promise;
      render(<App />);
      await user.click(await screen.findByText('午餐'));
      if (edited) await user.type(editForm().getByLabelText('備註'), '測試備註');
      await resolveResponse(pending, [me, other]);
      await editForm().findByRole('combobox', { name: '帳戶' });
      await user.click(editForm().getByRole('button', { name: '關閉' }));
      expect(confirm).toHaveBeenCalledTimes(edited ? 1 : 0);
      if (edited) expect(editForm().getByLabelText('備註')).toHaveValue('測試備註');
    } finally {
      pending.resolve([me, other]);
      confirm.mockRestore();
    }
  });

  it('修正 3｜3甲 目前使用者晚到，保留使用者輸入與初值', async () => {
    const user = userEvent.setup();
    const pending = deferredResponse();
    currentUserResponse = () => pending.promise;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      localStorage.setItem('ledger.activeLedgerId', sharedLedger.id);
      listedTransactions = [{ ...lunch, ledgerId: sharedLedger.id, payer: me }];
      render(<App />);
      await user.click(await screen.findByText('午餐'));
      const note = editForm().getByLabelText('備註');
      await user.type(note, '測試備註');
      await resolveResponse(pending, { id: 'user-1', name: 'Alice' });
      await editForm().findByRole('combobox', { name: '帳戶' });
      await user.click(editForm().getByRole('button', { name: '關閉' }));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(note).toHaveValue('測試備註');
      await user.clear(note);
      await user.click(editForm().getByRole('button', { name: '關閉' }));
      expect(confirm).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve({ id: 'user-1', name: 'Alice' });
      confirm.mockRestore();
    }
  });

  it.each(['交易', '借還'] as const)(
    '修正 3｜3乙 %s先選銀行，最近用銀行晚到仍保留初值',
    async (kind) => {
      const user = userEvent.setup();
      const pending = deferredResponse();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      try {
        recentResponse = () => pending.promise;
        const client = renderPanelTestBed({ kind: 'new' });
        await user.click(screen.getByRole('button', { name: '開表單' }));
        if (kind === '借還') await user.click(newForm().getByRole('button', { name: '借還' }));
        const account = newForm().getByLabelText(kind === '借還' ? '從哪個帳戶借出' : '帳戶');
        await newForm().findByRole('option', { name: '銀行' });
        const initialAccount = kind === '借還' ? '' : 'acc-cash';
        expect(account).toHaveValue(initialAccount);
        await user.selectOptions(account, 'acc-bank');
        await resolveResponse(pending, { ledgerId: sharedLedger.id, accountId: 'acc-bank' });
        await waitFor(() =>
          expect(client.getQueryData([...RECORD_DEFAULTS_KEY, sharedLedger.id])).toMatchObject({
            accountId: 'acc-bank',
          }),
        );
        expect(account).toHaveValue('acc-bank');
        await user.click(newFormClose());
        expect(confirm).toHaveBeenCalledTimes(1);
        await user.selectOptions(account, initialAccount);
        await user.click(newFormClose());
        expect(confirm).toHaveBeenCalledTimes(1);
      } finally {
        pending.resolve({ ledgerId: sharedLedger.id, accountId: 'acc-bank' });
        confirm.mockRestore();
      }
    },
  );

  it('修正 3｜3乙 用銀行存交易再存借出，預設更新後可以直接收起', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      render(<App />);
      await openNew(user);
      await waitFor(() => expect(newForm().getByLabelText('帳戶')).toHaveValue('acc-cash'));
      await user.selectOptions(newForm().getByLabelText('帳戶'), 'acc-bank');
      await user.type(newForm().getByLabelText('金額'), '100');
      await selectCategory(user, '早餐');
      await user.click(newForm().getByRole('button', { name: '新增' }));
      await waitFor(() => expect(newForm().getByLabelText('金額')).toHaveValue(''));
      expect(transactionRequests[0]?.body).toMatchObject({ accountId: 'acc-bank', amount: 10000 });
      recentAccountId = 'acc-bank';
      debtWrite = () => Promise.resolve({ counterparty: { id: 'person-debt', balance: 12000 } });
      await user.click(newForm().getByRole('button', { name: '借還' }));
      await waitFor(() =>
        expect(newForm().getByLabelText('從哪個帳戶借出')).toHaveValue('acc-bank'),
      );
      await user.type(newForm().getByRole('combobox', { name: '對象' }), '測試對象');
      await user.type(newForm().getByLabelText('金額'), '120');
      await user.click(newForm().getByRole('button', { name: '新增' }));
      await waitFor(() => expect(newForm().getByLabelText('金額')).toHaveValue(''));
      await user.click(newFormClose());
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it('修正 3｜4 寫入失敗後回到送出控制項，鍵盤可繼續操作', async () => {
    const user = userEvent.setup();
    const pending = deferredResponse();
    transactionResponses.push(
      pending.promise.then(() => {
        throw new Error('測試寫入失敗');
      }),
    );
    render(<App />);
    await openNew(user);
    await selectCategory(user, '早餐');
    await user.type(newForm().getByLabelText('金額'), '120');
    const submit = newForm().getByRole('button', { name: '新增' });
    submit.focus();
    await user.keyboard('{Enter}');
    try {
      await waitFor(() => expect(submit).toBeDisabled());
      // 代替瀏覽器停用已聚焦按鈕時將焦點退回文件的行為。
      document.body.tabIndex = -1;
      document.body.focus();
      expect(document.body).toHaveFocus();
    } finally {
      document.body.removeAttribute('tabindex');
      await resolveResponse(pending, undefined);
    }
    await newForm().findByRole('alert');
    await waitFor(() => expect(submit).toBeEnabled());
    await waitFor(() => expect(submit).toHaveFocus());
    expect(newForm().getByLabelText('金額')).toHaveValue('120');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(transactionRequests).toHaveLength(2));
  });

  function PanelTestBed({ initialTarget }: { initialTarget: PanelTarget }) {
    const panel = useRightPanel();
    const [target, setTarget] = useState<PanelTarget>(initialTarget);
    const mark = useSetTransactionMark();
    return (
      <>
        <button onClick={panel.open}>開表單</button>
        <button
          onClick={() => {
            if (!panel.canReplaceForm()) return;
            setTarget({ kind: 'new' });
            panel.open();
          }}
        >
          換表單
        </button>
        <button
          onClick={() =>
            mark.mutate({
              ledgerId: sharedLedger.id,
              transactionId: 'other-row',
              currentlyMarked: false,
            })
          }
        >
          標註另一列
        </button>
        <RightPanel />
        <TransactionWorkbench
          ledger={sharedLedger}
          target={target}
          onClose={panel.close}
          protectForm
        />
      </>
    );
  }

  function renderPanelTestBed(target: PanelTarget) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <AuthProvider>
            <RightPanelProvider>
              <PanelTestBed initialTarget={target} />
            </RightPanelProvider>
          </AuthProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    return client;
  }

  function fullTransaction(overrides: Partial<Transaction> = {}): Transaction {
    return {
      ...lunch,
      type: 'EXPENSE',
      amount: 12000,
      date: lunch.createdAt,
      note: null,
      payer: null,
      ledgerSplit: null,
      settlement: null,
      split: null,
      debt: null,
      difference: null,
      differenceOfId: null,
      accountPending: false,
      merge: null,
      marked: false,
      ...overrides,
    };
  }

  function specialPanelTarget(kind: '補帳戶' | '結清'): PanelTarget {
    return kind === '補帳戶'
      ? { kind: 'fillAccount', transaction: fullTransaction({ accountPending: true }) }
      : {
          kind: 'settlement',
          settlement: fullTransaction({
            type: 'TRANSFER',
            category: null,
            settlement: { id: 'settlement-id', from: me, to: other },
          }),
        };
  }

  function renderSpecialPanel(kind: '補帳戶' | '結清', respond: () => Promise<unknown>) {
    const base = requestApi.getMockImplementation()!;
    requestApi.mockImplementation((path, options) => {
      if (path.endsWith('/account') && options?.method === 'PUT') return respond();
      if (path.endsWith('/settlements/settlement-id') && options?.method === 'PATCH')
        return respond();
      return base(path, options);
    });
    renderPanelTestBed(specialPanelTarget(kind));
  }

  describe.each(['補帳戶', '結清'] as const)('修正 3｜%s表單', (kind) => {
    async function editSpecialField(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole('button', { name: '開表單' }));
      const dialog = screen.getByRole('dialog', { name: kind });
      if (kind === '補帳戶') {
        const field = within(dialog).getByLabelText('帳戶');
        await within(dialog).findByRole('option', { name: '銀行' });
        await user.selectOptions(field, 'acc-bank');
        return { dialog, field, value: 'acc-bank' };
      }
      const field = within(dialog).getByLabelText('金額');
      await user.clear(field);
      await user.type(field, '725');
      return { dialog, field, value: '725' };
    }

    it('自己的寫入尚未完成時，不能切換或收起', async () => {
      const user = userEvent.setup();
      const pending = deferredResponse();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      try {
        renderSpecialPanel(kind, () => pending.promise);
        const { dialog, field, value } = await editSpecialField(user);
        const submit = within(dialog).getByRole('button', { name: '儲存' });
        await waitFor(() => expect(submit).toBeEnabled());
        await user.click(submit);
        await waitFor(() => expect(field).toBeDisabled());
        await user.click(screen.getByRole('button', { name: '換表單' }));
        expect(screen.getByRole('dialog', { name: kind })).toBe(dialog);
        await user.click(within(dialog).getByRole('button', { name: '關閉' }));
        expect(dialog.closest('[inert]')).toBeNull();
        expect(field).toHaveValue(value);
        expect(confirm).not.toHaveBeenCalled();
      } finally {
        await resolveResponse(pending, {});
        confirm.mockRestore();
      }
    });

    it('其他列標註期間仍可操作，存檔失敗保留內容與焦點', async () => {
      const user = userEvent.setup();
      const pendingMark = deferredResponse();
      const pendingSave = deferredResponse();
      markWrite = () => pendingMark.promise;
      renderSpecialPanel(kind, () =>
        pendingSave.promise.then(() => {
          throw new Error('測試寫入失敗');
        }),
      );
      const { dialog, field, value } = await editSpecialField(user);
      try {
        await user.click(screen.getByRole('button', { name: '標註另一列' }));
        await waitFor(() =>
          expect(requestApi).toHaveBeenCalledWith(
            expect.stringMatching(/\/mark$/),
            expect.objectContaining({ method: 'PUT' }),
          ),
        );
        expect(field).toBeEnabled();
      } finally {
        await resolveResponse(pendingMark, undefined);
      }
      const submit = within(dialog).getByRole('button', { name: '儲存' });
      await user.click(submit);
      try {
        await waitFor(() => expect(field).toBeDisabled());
        document.body.tabIndex = -1;
        document.body.focus();
        expect(document.body).toHaveFocus();
      } finally {
        document.body.removeAttribute('tabindex');
        await resolveResponse(pendingSave, undefined);
      }
      await within(dialog).findByRole('alert');
      await waitFor(() => expect(submit).toBeEnabled());
      await waitFor(() => expect(submit).toHaveFocus());
      expect(field).toHaveValue(value);
    });
  });

  describe('修正 4｜同步送出鎖與連動初值', () => {
    const cases = [
      {
        name: '補帳戶',
        endpoint: '/transactions/txn-lunch/account',
        method: 'PUT',
        dialog: '補帳戶',
      },
      { name: '結清', endpoint: '/settlements/settlement-id', method: 'PATCH', dialog: '結清' },
      { name: '一般新增', endpoint: '/transactions', method: 'POST', dialog: null },
      {
        name: '一般編輯',
        endpoint: '/transactions/txn-lunch',
        method: 'PATCH',
        dialog: '編輯交易',
      },
      { name: '借還新增', endpoint: '/debt-entries', method: 'POST', dialog: null },
      {
        name: '借還編輯',
        endpoint: '/debt-entries/entry-test',
        method: 'PATCH',
        dialog: '編輯交易',
      },
    ] as const;

    async function prepareForm(
      user: ReturnType<typeof userEvent.setup>,
      testCase: (typeof cases)[number],
    ) {
      let target: PanelTarget;
      switch (testCase.name) {
        case '補帳戶':
        case '結清':
          target = specialPanelTarget(testCase.name);
          break;
        case '一般編輯':
          target = {
            kind: 'transaction',
            transaction: fullTransaction({
              category: { id: 'cat-travel', name: '交通', icon: null },
            }),
          };
          break;
        case '借還編輯':
          target = {
            kind: 'debtTransaction',
            transaction: fullTransaction({
              type: 'LEND',
              category: null,
              debt: {
                entryId: 'entry-test',
                kind: 'LEND',
                counterpartyId: 'counterparty-test',
                counterpartyName: '測試對象',
                paired: false,
                note: null,
              },
            }),
          };
          break;
        default:
          target = { kind: 'new' };
      }
      renderPanelTestBed(target);
      await user.click(screen.getByRole('button', { name: '開表單' }));
      if (testCase.name === '借還新增') {
        await user.click(newForm().getByRole('button', { name: '借還' }));
        await user.type(newForm().getByRole('combobox', { name: '對象' }), '測試對象');
      }
      const panel = testCase.dialog
        ? await screen.findByRole('dialog', { name: testCase.dialog })
        : screen.getByRole('group', { name: '新增一筆交易' });
      const fields = within(panel);
      if (testCase.name === '補帳戶') {
        await fields.findByRole('option', { name: '銀行' });
        await user.selectOptions(fields.getByLabelText('帳戶'), 'acc-bank');
      } else {
        const amount = await fields.findByLabelText('金額');
        await user.clear(amount);
        await user.type(amount, '725');
        if (testCase.name === '一般新增') await selectCategory(user, '交通');
      }
      const submit = fields.getByRole('button', { name: testCase.dialog ? '儲存' : '新增' });
      await waitFor(() => expect(submit).toBeEnabled());
      const form = submit.closest('form');
      if (!form) throw new Error('找不到表單');
      return { panel, submit, form, close: testCase.dialog ? null : newFormClose() };
    }

    describe.each(cases)('$name', (testCase) => {
      function delayWrites() {
        const pending = deferredResponse();
        const base = requestApi.getMockImplementation()!;
        const writes = vi.fn(async () => {
          await pending.promise;
          throw new Error('測試寫入失敗');
        });
        requestApi.mockImplementation((path, options) =>
          path.endsWith(testCase.endpoint) && options?.method === testCase.method
            ? writes()
            : base(path, options),
        );
        return { pending, writes };
      }

      it('送出後立即按 Escape 或收起，失敗前仍保持開啟', async () => {
        const user = userEvent.setup();
        const { pending, writes } = delayWrites();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        try {
          const { panel, submit, form, close } = await prepareForm(user, testCase);
          // 同一個 act 內派送事件，刻意不讓 React 在兩個事件間提交畫面。
          act(() => {
            fireEvent.submit(form);
            if (close) fireEvent.click(close);
            else fireEvent.keyDown(submit, { key: 'Escape' });
          });
          await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
          expect(confirm).not.toHaveBeenCalled();
          expect(panel.closest('[inert]')).toBeNull();
          await resolveResponse(pending, undefined);
          await waitFor(() => expect(submit).toBeEnabled());
          fireEvent.submit(form);
          await waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
        } finally {
          confirm.mockRestore();
          await resolveResponse(pending, undefined);
        }
      });

      it('同一輪兩個送出事件只發一次，失敗後可重試', async () => {
        const user = userEvent.setup();
        const { pending, writes } = delayWrites();
        try {
          const { form, submit } = await prepareForm(user, testCase);
          act(() => {
            fireEvent.submit(form);
            fireEvent.submit(form);
          });
          await waitFor(() => expect(submit).toBeDisabled());
          await resolveResponse(pending, undefined);
          await waitFor(() => expect(submit).toBeEnabled());
          expect(writes).toHaveBeenCalledTimes(1);
          fireEvent.submit(form);
          await waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
        } finally {
          await resolveResponse(pending, undefined);
        }
      });

      it('修正 5｜仍在同一張表單時，成功後照常收起或清空', async () => {
        const user = userEvent.setup();
        const pending = deferredResponse();
        const writes = vi.fn(() => pending.promise);
        const base = requestApi.getMockImplementation()!;
        requestApi.mockImplementation((path, options) =>
          path.endsWith(testCase.endpoint) && options?.method === testCase.method
            ? writes()
            : base(path, options),
        );
        const response = {
          id: 'saved-record',
          counterparty: { id: 'counterparty-test', balance: 72500 },
        };
        try {
          const { panel, submit } = await prepareForm(user, testCase);
          await user.click(submit);
          await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
          if (testCase.dialog) {
            expect(panel.closest('[inert]')).toBeNull();
            await resolveResponse(pending, response);
            await waitFor(() => expect(panel.closest('[inert]')).not.toBeNull());
          } else {
            const amount = within(panel).getByLabelText('金額');
            expect(amount).toHaveValue('725');
            await resolveResponse(pending, response);
            await waitFor(() => expect(amount).toHaveValue(''));
            expect(panel.closest('[inert]')).toBeNull();
          }
        } finally {
          await resolveResponse(pending, response);
        }
      });
    });

    it('刪除確認連按兩次只送一筆，第一輪不能切換面板', async () => {
      const user = userEvent.setup();
      const pending = deferredResponse();
      const write = vi.fn(() => pending.promise);
      const base = requestApi.getMockImplementation()!;
      requestApi.mockImplementation((path, options) =>
        path.endsWith('/transactions/txn-lunch') && options?.method === 'DELETE'
          ? write()
          : base(path, options),
      );
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      try {
        renderPanelTestBed({
          kind: 'transaction',
          transaction: fullTransaction({
            category: { id: 'cat-travel', name: '交通', icon: null },
          }),
        });
        await user.click(screen.getByRole('button', { name: '開表單' }));
        const editor = screen.getByRole('dialog', { name: '編輯交易' });
        await user.click(within(editor).getByRole('button', { name: '刪除' }));
        const dialog = await screen.findByRole('dialog', { name: '刪除交易' });
        const remove = within(dialog).getByRole('button', { name: '刪除' });
        const switchForm = screen.getByRole('button', { name: '換表單', hidden: true });
        act(() => {
          fireEvent.click(remove);
          fireEvent.click(remove);
          fireEvent.click(switchForm);
        });
        await waitFor(() => expect(write).toHaveBeenCalled());
        expect(write).toHaveBeenCalledTimes(1);
        expect(editor).toBeInTheDocument();
        expect(confirm).not.toHaveBeenCalled();
      } finally {
        confirm.mockRestore();
        await resolveResponse(pending, undefined);
      }
    });

    it('建立付款人與建立交易共用同一次鎖', async () => {
      const user = userEvent.setup();
      const pendingPerson = deferredResponse();
      const pendingTransaction = deferredResponse();
      const newPerson = { id: 'new-person', name: '新人', userId: null, status: 'GUEST' };
      const createPerson = vi.fn(() => pendingPerson.promise);
      const base = requestApi.getMockImplementation()!;
      requestApi.mockImplementation((path, options) =>
        path.endsWith('/people') && options?.method === 'POST'
          ? createPerson()
          : base(path, options),
      );
      transactionResponses.push(pendingTransaction.promise);
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      try {
        renderPanelTestBed({ kind: 'new' });
        await user.click(screen.getByRole('button', { name: '開表單' }));
        await selectCategory(user, '交通');
        await user.type(newForm().getByLabelText('金額'), '725');
        await user.click(newForm().getByRole('button', { name: '改為選付款人' }));
        await user.type(newForm().getByRole('combobox', { name: '付款人' }), newPerson.name);
        const submit = newForm().getByRole('button', { name: '新增' });
        await waitFor(() => expect(submit).toBeEnabled());
        const form = submit.closest('form')!;
        const close = newFormClose();
        act(() => {
          fireEvent.submit(form);
          fireEvent.click(close);
        });
        await waitFor(() => expect(createPerson).toHaveBeenCalledTimes(1));
        expect(transactionRequests).toHaveLength(0);
        expect(form.closest('[inert]')).toBeNull();
        expect(confirm).not.toHaveBeenCalled();
        await resolveResponse(pendingPerson, newPerson);
        await waitFor(() => expect(transactionRequests).toHaveLength(1));
        fireEvent.click(close);
        expect(form.closest('[inert]')).toBeNull();
        expect(confirm).not.toHaveBeenCalled();
      } finally {
        confirm.mockRestore();
        await resolveResponse(pendingPerson, newPerson);
        await resolveResponse(pendingTransaction, { id: 'saved-transaction' });
      }
    });

    it.each([
      {
        initial: 'acc-other',
        changes: ['acc-cash', 'acc-other', 'acc-other', 'acc-bank'],
        prompts: 1,
      },
      {
        initial: 'acc-cash',
        changes: ['acc-bank', 'acc-other', 'acc-cash', 'acc-bank'],
        prompts: 0,
      },
    ])(
      '轉帳從 $initial 開始，切換四次後詢問 $prompts 次',
      async ({ initial, changes, prompts }) => {
        const user = userEvent.setup();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
        try {
          const base = requestApi.getMockImplementation()!;
          requestApi.mockImplementation((path, options) =>
            path === '/accounts'
              ? Promise.resolve([...accounts, { ...accounts[0], id: 'acc-other', name: '其他' }])
              : base(path, options),
          );
          recentAccountId = initial;
          listedTransactions = [lunch];
          render(<App />);
          await openNew(user);
          await user.click(newForm().getByRole('button', { name: '轉帳' }));
          const fromAccount = newForm().getByLabelText('轉出帳戶');
          const toAccount = newForm().getByLabelText('轉入帳戶');
          await waitFor(() => expect(fromAccount).toHaveValue(initial));
          expect(toAccount).toHaveValue(initial === 'acc-other' ? 'acc-cash' : 'acc-bank');
          for (const [index, choice] of changes.entries()) {
            await user.selectOptions(index % 2 === 0 ? fromAccount : toAccount, choice);
          }
          await user.click(await screen.findByText('午餐'));
          expect(confirm).toHaveBeenCalledTimes(prompts);
          if (prompts) {
            expect(fromAccount).toHaveValue('acc-other');
            expect(toAccount).toHaveValue('acc-bank');
          }
        } finally {
          confirm.mockRestore();
        }
      },
    );

    it.each([
      { name: '原有對象', prompts: 0 },
      { name: '另一個對象', prompts: 1 },
    ])('借出成功後重打 $name，收起時詢問 $prompts 次', async ({ name, prompts }) => {
      const user = userEvent.setup();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      try {
        const person = {
          id: 'counterparty-test',
          name: '原有對象',
          displayName: '原有對象',
          balance: 0,
          link: null,
        };
        debtCounterparties = [person];
        debtWrite = () => Promise.resolve({ counterparty: { ...person, balance: 12000 } });
        render(<App />);
        await openNew(user);
        await user.click(newForm().getByRole('button', { name: '借還' }));
        const counterparty = newForm().getByRole('combobox', { name: '對象' });
        await user.click(counterparty);
        await user.click(await newForm().findByRole('option', { name: person.name }));
        const amount = newForm().getByLabelText('金額');
        await user.type(amount, '120');
        await user.click(newForm().getByRole('button', { name: '新增' }));
        await waitFor(() => expect(amount).toHaveValue(''));
        await user.clear(counterparty);
        await user.type(counterparty, name);
        await user.click(newFormClose());
        expect(confirm).toHaveBeenCalledTimes(prompts);
      } finally {
        confirm.mockRestore();
      }
    });
  });

  it.each([
    { name: '新對象', prompts: 0 },
    { name: '另一個對象', prompts: 1 },
  ])('修正 5｜新借出存好後延遲重取，重打 $name 時詢問 $prompts 次', async ({ name, prompts }) => {
    const user = userEvent.setup();
    const pending = deferredResponse();
    const person = {
      id: 'new-person',
      name: '新對象',
      displayName: '新對象',
      balance: 12000,
      link: null,
    };
    const list = { items: [person], total: 1, page: 1, limit: 100 };
    let submitted = false;
    debtWrite = () => {
      submitted = true;
      return Promise.resolve({ counterparty: person });
    };
    const refresh = vi.fn(() => pending.promise);
    const base = requestApi.getMockImplementation()!;
    requestApi.mockImplementation((path, options) =>
      submitted && path === '/counterparties?limit=100' ? refresh() : base(path, options),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const client = renderPanelTestBed({ kind: 'new' });
      await user.click(screen.getByRole('button', { name: '開表單' }));
      await user.click(newForm().getByRole('button', { name: '借還' }));
      const counterparty = newForm().getByRole('combobox', { name: '對象' });
      const amount = newForm().getByLabelText('金額');
      await user.type(counterparty, person.name);
      await user.type(amount, '120');
      const submit = newForm().getByRole('button', { name: '新增' });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      await waitFor(() => expect(amount).toHaveValue(''));
      expect(refresh).toHaveBeenCalled();
      const write = requestApi.mock.calls.find(
        ([path, options]) => path === '/debt-entries' && options?.method === 'POST',
      );
      expect(parseBody(write?.[1]).counterparty).toEqual({ name: person.name });

      await user.clear(counterparty);
      await user.type(counterparty, name);
      expect(client.getQueryData([...COUNTERPARTIES_KEY, 'list', { limit: 100 }])).toMatchObject({
        items: [],
      });
      await resolveResponse(pending, list);
      await waitFor(() =>
        expect(client.getQueryData([...COUNTERPARTIES_KEY, 'list', { limit: 100 }])).toEqual(list),
      );
      if (!prompts)
        await waitFor(() => expect(newForm().getByRole('button', { name: '還款' })).toBeEnabled());
      await user.click(newFormClose());
      expect(confirm).toHaveBeenCalledTimes(prompts);
    } finally {
      confirm.mockRestore();
      await resolveResponse(pending, list);
    }
  });

  it('修正 5｜改選顯示名稱相同的另一個對象仍詢問捨棄', async () => {
    const user = userEvent.setup();
    const first = {
      id: 'first-person',
      name: null,
      displayName: '同名對象',
      balance: 0,
      link: null,
    };
    const second = { ...first, id: 'second-person', name: '同名對象' };
    debtCounterparties = [first, second];
    debtWrite = () => Promise.resolve({ counterparty: first });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      render(<App />);
      await openNew(user);
      await user.click(newForm().getByRole('button', { name: '借還' }));
      const counterparty = newForm().getByRole('combobox', { name: '對象' });
      await user.click(counterparty);
      await user.click((await newForm().findAllByRole('option', { name: '同名對象' }))[0]!);
      const amount = newForm().getByLabelText('金額');
      await user.type(amount, '120');
      const submit = newForm().getByRole('button', { name: '新增' });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      await waitFor(() => expect(amount).toHaveValue(''));
      await user.click(counterparty);
      await user.click((await newForm().findAllByRole('option', { name: '同名對象' }))[1]!);
      expect(counterparty).toHaveValue('同名對象');
      await user.click(newFormClose());
      expect(confirm).toHaveBeenCalledTimes(1);
      await user.type(amount, '121');
      await user.click(submit);
      await waitFor(() => {
        const writes = requestApi.mock.calls.filter(
          ([path, options]) => path === '/debt-entries' && options?.method === 'POST',
        );
        expect(writes.map(([, options]) => parseBody(options).counterparty)).toEqual([
          { id: first.id },
          { id: second.id },
        ]);
      });
    } finally {
      confirm.mockRestore();
    }
  });

  it('修正 2 R1 手機入帳時鎖住助手，失敗後保留草稿修改', async () => {
    const user = userEvent.setup();
    render(<App />);
    const assistant = await parseDrafts(user, [makeDraft()]);
    await user.click(assistant.getByRole('button', { name: '修改草稿：早餐' }));
    const amount = assistant.getByLabelText('金額');
    await user.clear(amount);
    await user.type(amount, '75');
    await user.click(assistant.getByRole('button', { name: '更新草稿' }));
    const pending = deferredResponse();
    transactionResponses.push(
      pending.promise.then(() => {
        throw new Error('寫入失敗');
      }),
    );
    await user.click(assistant.getByRole('button', { name: '確認入帳：早餐' }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1));
    try {
      expect(assistant.getByRole('button', { name: '收起對話' })).toBeDisabled();
      expect(assistant.getByRole('button', { name: '切換類型' })).toBeDisabled();
      expect(assistant.getByRole('button', { name: '修改草稿：早餐' })).toBeDisabled();
    } finally {
      await act(async () => {
        pending.resolve(undefined);
        await pending.promise;
      });
    }
    await user.click(await assistant.findByRole('button', { name: '修改草稿：早餐' }, WAIT));
    expect(assistant.getByLabelText('金額')).toHaveValue('75');
  }, 15000);

  /** 模擬已送出的確認晚於上一頁或換帳號返回。 */
  describe('修正 7｜離開手機助手後才收到成功回應', () => {
    async function submitDraft(user: ReturnType<typeof userEvent.setup>, draft: TransactionDraft) {
      const pending = deferredResponse();
      transactionResponses.push(pending.promise);
      const dialog = screen.getByRole('dialog', { name: 'AI 記帳助手' });
      const submit = within(dialog).getByRole('button', { name: `確認入帳：${draft.title}` });
      await waitFor(() => expect(submit).toBeEnabled(), WAIT);
      await user.click(submit);
      await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
      return { pending, dialog };
    }

    it.each([
      { page: '明細', origin: '/transactions', previous: '/', destination: '總覽' },
      { page: '首頁', origin: '/', previous: '/transactions', destination: '交易' },
    ])(
      '$page 送出後上一頁，成功只移除已入帳的草稿',
      async ({ origin, previous, destination }) => {
        const user = userEvent.setup();
        window.history.replaceState({ idx: 0 }, '', previous);
        window.history.pushState({ idx: 1 }, '', origin);
        const draft = makeDraft();
        const remaining = makeDraft({ title: '晚餐', amount: 21000 });
        render(<App />);
        await parseDrafts(user, [draft, remaining]);
        const { pending, dialog } = await submitDraft(user, draft);
        try {
          window.history.back();
          await screen.findByRole('heading', { name: destination }, WAIT);
          expect(dialog).not.toBeInTheDocument();
          await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
          expect(screen.queryByRole('dialog', { name: 'AI 記帳助手' })).not.toBeInTheDocument();
          await resolveResponse(pending, { ...lunch, title: draft.title });
          const assistant = await openMobileAssistant(user);
          expect(
            assistant.queryByRole('button', { name: '修改草稿：早餐' }),
          ).not.toBeInTheDocument();
          expect(assistant.getByRole('button', { name: '修改草稿：晚餐' })).toBeEnabled();
          expect(transactionRequests).toHaveLength(1);
          expect(transactionRequests[0]?.path).toBe('/ledgers/ledger-1/transactions');
          expect(transactionRequests[0]?.body).toMatchObject({ title: '早餐', amount: 6000 });
        } finally {
          await resolveResponse(pending, lunch);
        }
      },
      15000,
    );

    it('上一頁後換帳號，晚到回應保留新使用者的同名草稿和編輯表單', async () => {
      const user = userEvent.setup();
      window.history.replaceState({ idx: 0 }, '', '/transactions');
      window.history.pushState({ idx: 1 }, '', '/');
      const draft = makeDraft();
      render(<App />);
      await parseDrafts(user, [draft]);
      const { pending, dialog } = await submitDraft(user, draft);
      try {
        window.history.back();
        await screen.findByRole('heading', { name: '交易' }, WAIT);
        expect(dialog).not.toBeInTheDocument();

        currentUserResponse = () => Promise.resolve({ id: 'user-2', name: '小明' });
        listedTransactions = [lunch];
        act(() => {
          localStorage.setItem('ledger.accessToken', 'jwt-other');
          window.dispatchEvent(
            new StorageEvent('storage', {
              key: 'ledger.accessToken',
              storageArea: localStorage,
            }),
          );
        });
        await waitFor(
          () =>
            expect(
              screen.queryByRole('button', { name: '修改草稿：早餐' }),
            ).not.toBeInTheDocument(),
          WAIT,
        );
        const assistant = await parseDrafts(user, [makeDraft({ amount: 21000 })]);
        await user.click(assistant.getByRole('button', { name: '收起對話' }));
        await user.click(await screen.findByText('午餐', undefined, WAIT));
        const newAmount = editForm().getByLabelText('金額');
        await user.clear(newAmount);
        await user.type(newAmount, '725');

        // 等舊回應觸發列表重取後再檢查，避免提早判定表單保留。
        listedTransactions = [lunch, { ...lunch, id: 'txn-supper', title: '晚餐' }];
        await resolveResponse(pending, lunch);
        await screen.findByText('晚餐', undefined, WAIT);
        expect(editForm().getByLabelText('金額')).toBe(newAmount);
        expect(newAmount).toHaveValue('725');
        expect(newAmount.closest('[inert]')).toBeNull();
        const launcher = screen.getByRole('button', { name: 'AI 記帳' });
        expect(launcher.closest('[inert]')).not.toBeNull();
        fireEvent.click(launcher);
        expect(screen.queryByRole('dialog', { name: 'AI 記帳助手' })).not.toBeInTheDocument();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        try {
          const back = screen.queryByRole('button', { name: '返回' });
          await user.click(back ?? editForm().getByRole('button', { name: '關閉' }));
          expect(confirm).toHaveBeenCalledTimes(1);
        } finally {
          confirm.mockRestore();
        }
        expect(
          (await openMobileAssistant(user)).getByRole('button', { name: '修改草稿：早餐' }),
        ).toBeEnabled();
        expect(transactionRequests).toHaveLength(1);
      } finally {
        await resolveResponse(pending, lunch);
      }
    }, 15000);
  });

  it('修正 2 R3a 編輯只改類型也需詢問，拒絕保留原表單', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      listedTransactions = [lunch];
      render(<App />);
      await user.click(await screen.findByText('午餐'));
      await user.click(editForm().getByRole('button', { name: '收入' }));
      await openNew(user);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(editForm().getByRole('button', { name: '收入' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    } finally {
      confirm.mockRestore();
    }
  });

  it('修正 2 R3b 點同一列並同意放棄後重建，下一次關閉不再詢問', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      listedTransactions = [lunch];
      render(<App />);
      const row = await screen.findByText('午餐');
      await user.click(row);
      fireEvent.change(editForm().getByLabelText('金額'), { target: { value: '999' } });
      await user.click(row);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(editForm().getByLabelText('金額')).toHaveValue('120');
      await user.click(editForm().getByRole('button', { name: '關閉' }));
      expect(confirm).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
    }
  });

  it('修正 2 R3c 同意側欄交易導覽後，重新新增無舊金額', async () => {
    vi.unstubAllGlobals();
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      render(<App />);
      await openNew(user);
      fireEvent.change(newForm().getByLabelText('金額'), { target: { value: '725' } });
      await user.click(
        within(screen.getByRole('navigation', { name: '主要導覽' })).getByRole('link', {
          name: '交易',
        }),
      );
      expect(confirm).toHaveBeenCalledTimes(1);
      await openNew(user);
      expect(newForm().getByLabelText('金額')).toHaveValue('');
      await user.click(newFormClose());
      expect(confirm).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
    }
  });

  function newFormClose() {
    return screen.getByRole('button', { name: '收起新增面板' });
  }

  it('修正 2 R3d 共享帳本的空白新增只切換類型，關閉不詢問', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      localStorage.setItem('ledger.activeLedgerId', sharedLedger.id);
      render(<App />);
      await openNew(user);
      await waitFor(() => expect(newForm().getByRole('checkbox', { name: '分帳' })).toBeChecked());
      await user.click(newForm().getByRole('button', { name: '轉帳' }));
      await user.click(newForm().getByRole('button', { name: '收入' }));
      expect(newForm().getByRole('checkbox', { name: '分帳' })).toBeChecked();
      expect(newForm().getByLabelText('金額')).toHaveValue('');
      await user.click(newFormClose());
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it.each(['還原金額', '離開借還', '新增只改類型'])(
    '修正 2 R3d %s後關閉空表單不詢問',
    async (action) => {
      const user = userEvent.setup();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      try {
        render(<App />);
        await openNew(user);
        if (action === '還原金額') {
          fireEvent.change(newForm().getByLabelText('金額'), { target: { value: '725' } });
          fireEvent.change(newForm().getByLabelText('金額'), { target: { value: '' } });
        } else if (action === '離開借還') {
          await user.click(newForm().getByRole('button', { name: '借還' }));
          fireEvent.change(newForm().getByLabelText('金額'), { target: { value: '725' } });
          await user.click(newForm().getByRole('button', { name: '支出' }));
        } else {
          await user.click(newForm().getByRole('button', { name: '收入' }));
        }
        expect(newForm().getByLabelText('金額')).toHaveValue('');
        await user.click(newFormClose());
        expect(confirm).toHaveBeenCalledTimes(action === '離開借還' ? 1 : 0);
      } finally {
        confirm.mockRestore();
      }
    },
  );

  it('修正 2 R11 借出成功清空金額，關閉時不詢問', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      debtWrite = () => Promise.resolve({ counterparty: { id: 'person-debt', balance: 12000 } });
      render(<App />);
      await openNew(user);
      await user.click(newForm().getByRole('button', { name: '借還' }));
      fireEvent.change(newForm().getByRole('combobox', { name: /對象/ }), {
        target: { value: '測試對象' },
      });
      fireEvent.change(newForm().getByLabelText('金額'), { target: { value: '120' } });
      const submit = newForm().getByRole('button', { name: '新增' });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      await waitFor(() => expect(newForm().getByLabelText('金額')).toHaveValue(''));
      await user.click(newFormClose());
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it.each([
    { label: '借入', kind: 'BORROW', settle: false, balance: -12000 },
    { label: '還款', kind: 'REPAYMENT', settle: false, balance: 8000 },
    { label: '還款並結清', kind: 'REPAYMENT', settle: true, balance: 0 },
  ])(
    '修正 2 R11 $label 鎖住借還表單，存好可直接開啟另一列',
    async ({ label, kind, settle, balance }) => {
      const user = userEvent.setup();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const pending = deferredResponse();
      try {
        listedTransactions = [lunch];
        const person = {
          id: 'person-debt',
          name: '測試對象',
          displayName: '測試對象',
          balance: 20000,
          link: null,
        };
        debtCounterparties = [person];
        debtWrite = () => pending.promise;
        render(<App />);
        await openNew(user);
        await user.click(newForm().getByRole('button', { name: '借還' }));
        await user.type(newForm().getByRole('combobox', { name: '對象' }), person.name);
        await user.click(await screen.findByRole('option', { name: person.name }));
        await user.click(newForm().getByRole('button', { name: settle ? '還款' : label }));
        if (settle) await user.click(newForm().getByRole('checkbox', { name: '以此結清' }));
        fireEvent.change(newForm().getByLabelText('金額'), { target: { value: '120' } });
        const submit = newForm().getByRole('button', { name: '新增' });
        await waitFor(() => expect(submit).toBeEnabled());
        await user.click(submit);
        await waitFor(() => expect(newForm().getByRole('button', { name: '支出' })).toBeDisabled());
        expect(newForm().getByRole('button', { name: '借出' })).toBeDisabled();
        expect(newForm().getByLabelText('金額')).toBeDisabled();
        const write = requestApi.mock.calls.find(
          ([path, options]) => path === '/debt-entries' && options?.method === 'POST',
        );
        expect(parseBody(write?.[1])).toMatchObject({ kind, amount: 12000 });
        expect(parseBody(write?.[1]).settle).toBe(settle ? true : undefined);
        await act(async () => {
          pending.resolve({ counterparty: { ...person, balance } });
          await pending.promise;
        });
        await waitFor(() => expect(newForm().getByLabelText('金額')).toHaveValue(''));
        await user.click(screen.getByText('午餐'));
        expect(confirm).not.toHaveBeenCalled();
        expect(editForm().getByLabelText('金額')).toHaveValue('120');
      } finally {
        pending.resolve({ counterparty: { id: 'person-debt', balance } });
        confirm.mockRestore();
      }
    },
    15000,
  );

  const matrixActions = [
    { action: '同一列', origin: 'edit', destination: 'edit', value: '120' },
    { action: '另一列', origin: 'edit', destination: 'edit', value: '240' },
    { action: '新增', origin: 'edit', destination: 'new', value: '' },
    { action: '複製', origin: 'edit', destination: 'new', value: '240' },
    { action: '刪除', origin: 'edit', destination: 'edit', value: '240' },
    { action: '側欄連結', origin: 'new', destination: 'new', value: '' },
    { action: '收起', origin: 'new', destination: 'new', value: '' },
    { action: 'Escape', origin: 'edit', destination: 'edit', value: '120' },
    { action: '離開借還', origin: 'debt', destination: 'new', value: '' },
    { action: '換複製帳本', origin: 'copy', destination: 'new', value: '240' },
    { action: '開助手草稿', origin: 'new', destination: 'draft', value: '60' },
  ] as const;
  const matrixStates = ['未改', '改了', '改了又還原', '只改類型', '剛儲存成功'] as const;
  const replacementMatrix = matrixActions.flatMap((route) =>
    matrixStates.flatMap((state) =>
      [true, false].map((answer) => ({
        ...route,
        state,
        answer,
        prompted:
          state === '改了' ||
          (state === '只改類型' && (route.origin === 'edit' || route.origin === 'copy')),
      })),
    ),
  );

  it.each(replacementMatrix)(
    '捨棄矩陣 $action｜$state｜同意 $answer',
    async (testCase) => {
      const user = userEvent.setup();
      const { action, origin, destination, state, answer, prompted } = testCase;
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(answer);
      const secondRow = { ...lunch, id: 'txn-dinner', title: '晚餐', amount: 24000 };
      listedTransactions = [lunch, secondRow];
      debtWrite = () => Promise.resolve({ counterparty: { id: 'person-debt', balance: 12000 } });
      if (action === '開助手草稿' || action === '側欄連結') vi.unstubAllGlobals();

      const chooseRow = (name: string) => screen.findByText(name, { selector: 'span' }, WAIT);
      const clickRow = async (name: string) => user.click(await chooseRow(name));
      async function rowMenu(name: string, option: '複製' | '刪除') {
        const row = (await chooseRow(name)).closest('li');
        if (!row) throw new Error('找不到交易列');
        await user.click(within(row).getByRole('button', { name: /更多交易動作/ }));
        await user.click(screen.getByRole('menuitem', { name: option }));
      }
      const sourceForm = () => (origin === 'edit' ? editForm() : newForm());
      const amountField = () => sourceForm().getByLabelText('金額');
      const setAmount = (value: string) => fireEvent.change(amountField(), { target: { value } });
      const initialValue = origin === 'edit' ? '120' : origin === 'copy' ? '240' : '';

      async function openSource() {
        if (origin === 'edit') await clickRow('午餐');
        else if (origin === 'copy') await rowMenu('晚餐', '複製');
        else await openNew(user);
        if (origin === 'debt') {
          await user.click(newForm().getByRole('button', { name: '借還' }));
        }
      }

      async function saveSource() {
        if (origin === 'debt') {
          fireEvent.change(sourceForm().getByRole('combobox', { name: /對象/ }), {
            target: { value: '測試對象' },
          });
        } else if (origin === 'new') {
          await user.click(sourceForm().getByRole('combobox', { name: '分類' }));
          await user.click(screen.getByRole('option', { name: '早餐' }));
        } else if (origin === 'edit') {
          fireEvent.change(sourceForm().getByLabelText('備註'), { target: { value: '已存備註' } });
        }
        if (origin !== 'edit' && origin !== 'copy') setAmount('120');
        const submit = sourceForm().getByRole('button', {
          name: origin === 'edit' ? '儲存' : '新增',
        });
        await waitFor(() => expect(submit).toBeEnabled());
        await user.click(submit);
        if (origin === 'edit') {
          await waitFor(() =>
            expect(
              screen.getByRole('dialog', { name: '編輯交易' }).closest('[inert]'),
            ).not.toBeNull(),
          );
          await openSource();
          expect(sourceForm().getByLabelText('備註')).toHaveValue('已存備註');
        } else {
          await waitFor(() => expect(amountField()).toHaveValue(''));
        }
      }

      try {
        render(<App />);
        await openSource();
        if (state === '改了' || state === '改了又還原') {
          setAmount('725');
          if (state === '改了又還原') setAmount(initialValue);
        } else if (state === '只改類型') {
          await user.click(
            sourceForm().getByRole('button', { name: origin === 'debt' ? '借入' : '收入' }),
          );
        } else if (state === '剛儲存成功') {
          await saveSource();
        }
        expect(confirm).not.toHaveBeenCalled();
        const sourceAmount = amountField();

        switch (action) {
          case '同一列':
            await clickRow('午餐');
            break;
          case '另一列':
            await clickRow('晚餐');
            break;
          case '新增':
            await openNew(user);
            break;
          case '複製':
          case '刪除':
            await rowMenu('晚餐', action);
            break;
          case '側欄連結':
            await user.click(
              within(screen.getByRole('navigation', { name: '主要導覽' })).getByRole('link', {
                name: '交易',
              }),
            );
            break;
          case '收起':
            await user.click(newFormClose());
            break;
          case 'Escape':
            fireEvent.keyDown(amountField(), { key: 'Escape' });
            break;
          case '離開借還':
            await user.click(newForm().getByRole('button', { name: '支出' }));
            break;
          case '換複製帳本':
            await user.selectOptions(newForm().getByLabelText('帳本'), sharedLedger.id);
            break;
          case '開助手草稿': {
            parseResponses.push({ drafts: [makeDraft()] });
            await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
            const assistant = within(screen.getByRole('region', { name: 'AI 記帳助手' }));
            await user.type(assistant.getByRole('textbox'), '早餐 60');
            await user.click(assistant.getByRole('button', { name: '送出' }));
            await user.click(
              await assistant.findByRole('button', { name: '修改草稿：早餐' }, WAIT),
            );
            break;
          }
        }

        expect(confirm).toHaveBeenCalledTimes(prompted ? 1 : 0);
        const cancelled = prompted && !answer;
        if (cancelled) {
          if (action === '開助手草稿')
            await user.click(screen.getByRole('button', { name: '回到編輯' }));
          expect(amountField()).toHaveValue(state === '改了' ? '725' : initialValue);
          expect(amountField()).toBe(sourceAmount);
          if (state === '只改類型') {
            expect(sourceForm().getByRole('button', { name: '收入' })).toHaveAttribute(
              'aria-pressed',
              'true',
            );
          }
          if (action === '換複製帳本')
            expect(newForm().getByLabelText('帳本')).toHaveValue(personalLedger.id);
        } else {
          if (action === 'Escape' || action === '側欄連結' || action === '收起') await openSource();
          if (action === '刪除') {
            const dialog = within(await screen.findByRole('dialog', { name: '刪除交易' }));
            await user.click(dialog.getByRole('button', { name: '取消' }));
          }
          const targetForm =
            destination === 'edit'
              ? editForm()
              : destination === 'draft'
                ? within(screen.getByRole('region', { name: '修改支出草稿' }))
                : newForm();
          expect(targetForm.getByLabelText('金額')).toHaveValue(testCase.value);
          if (action === '換複製帳本')
            await waitFor(() =>
              expect(newForm().getByLabelText('帳本')).toHaveValue(sharedLedger.id),
            );
          if (action === '離開借還')
            expect(newForm().getByRole('button', { name: '支出' })).toHaveAttribute(
              'aria-pressed',
              'true',
            );
        }

        confirm.mockClear().mockReturnValue(false);
        const closeTarget = cancelled ? origin : destination;
        if (closeTarget === 'edit')
          await user.click(editForm().getByRole('button', { name: '關閉' }));
        else if (closeTarget === 'draft')
          await user.click(screen.getByRole('button', { name: '回到助手' }));
        else await user.click(newFormClose());
        expect(confirm).toHaveBeenCalledTimes(cancelled ? 1 : 0);
      } finally {
        confirm.mockRestore();
      }
    },
    15000,
  );

  async function openDesktopDrafts(drafts: TransactionDraft[]) {
    const user = userEvent.setup();
    parseResponses.push({ drafts });
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /^AI 記帳/ }, WAIT));
    const assistant = screen.getByRole('region', { name: 'AI 記帳助手' });
    await user.type(
      within(assistant).getByRole('textbox', { name: '記帳或查詢' }),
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
        await user.click(within(assistant).getByRole('button', { name: '匯入紀錄' }));
        expect(await within(assistant).findByRole('region', { name: '匯入紀錄' })).toBeVisible();
        expect(amount).not.toBeVisible();
        expect(window.location.pathname).toBe('/transactions');
      } else {
        await user.type(within(assistant).getByRole('textbox'), '早餐 60 現金{Enter}');
        await user.click(
          await within(assistant).findByRole('button', { name: '修改草稿：早餐' }, WAIT),
        );
      }
      expect(confirm).toHaveBeenCalledTimes(route === 'views' ? 1 : 0);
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

  it.each([['', 'imports'].join('/'), '/transactions/removed-detail'])(
    'AP-13 舊匯入或交易明細網址 %s 回首頁',
    async (path) => {
      window.history.replaceState(null, '', path);
      render(<App />);
      await waitFor(() => expect(window.location.pathname).toBe('/'));
    },
  );

  it('AP-13 從交易來源開啟單批紀錄，原表單的未存金額仍在', async () => {
    vi.unstubAllGlobals();
    importProbe = () => Promise.resolve({ items: [], page: 1, limit: 1, total: 0 });
    listedTransactions = [lunch];
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByText('午餐', {}, WAIT));
      const amount = editForm().getByLabelText('金額');
      await user.clear(amount);
      await user.type(amount, '725');
      await user.click(await screen.findByText('匯入來源', { selector: 'summary' }, WAIT));
      await user.click(screen.getByRole('button', { name: '回查匯入紀錄' }));
      expect(await screen.findByRole('button', { name: '預覽撤銷' }, WAIT)).toBeVisible();
      expect(window.location.pathname).toBe('/transactions');
      expect(amount).not.toBeVisible();
      expect(confirm).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: '回到編輯' }));
      expect(amount).toBeVisible();
      expect(amount).toHaveValue('725');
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
    await within(assistant).findByText('目前無法在這本帳本匯入。', {}, WAIT);
    expect(
      within(assistant).queryByRole('button', { name: '匯入尚未開放' }),
    ).not.toBeInTheDocument();
    importProbe = () => Promise.reject(new ApiError(403, 'IMPORT_NOT_OPEN', 'fixture'));
    await user.click(within(assistant).getByRole('button', { name: '關閉助手' }));
    await user.click(screen.getByRole('button', { name: /^AI 記帳/ }));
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
    const launcher = screen.getByRole('button', { name: 'AI 記帳' });
    expect(launcher.closest('[inert]')).not.toBeNull();
    fireEvent.click(launcher);
    expect(screen.queryByRole('dialog', { name: 'AI 記帳助手' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '回到助手' }));
    const mobile = await openMobileAssistant(user);
    await user.click(mobile.getByRole('button', { name: '修改草稿：早餐' }));
    expect(mobile.getByLabelText('備註')).toHaveValue('跨寬度保留');
    await user.click(mobile.getByRole('button', { name: '更新草稿' }));
    expect(transactionRequests).toHaveLength(0);
    await user.click(mobile.getByRole('button', { name: '確認入帳：早餐' }));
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
    const input = within(assistant).getByRole('textbox', { name: '記帳或查詢' });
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
    // 回傳筆數不符時，沿用本機整理。
    parseResponses.push({ drafts: [transferDraft({ title: '不要採用' })] });
    await user.click(within(assistant).getByRole('button', { name: '重新檢整' }));
    const oldCard = await within(assistant).findByRole('region', { name: '原草稿已取代' }, WAIT);
    expect(within(oldCard).queryByRole('button', { name: /確認入帳/ })).not.toBeInTheDocument();
    const replacement = within(assistant).getByRole('region', { name: '已重新檢整' });
    expect(within(replacement).getByText('待補')).toBeVisible();
    expect(within(assistant).queryByRole('button', { name: '自行補齊' })).toBeNull();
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
    expect(
      requestApi.mock.calls.filter(
        ([path]) => path === '/ai/parse-transaction' || path === '/ai/assistant-turns',
      ),
    ).toHaveLength(2);
  });

  function transferDraft(overrides: Partial<TransactionDraft> = {}) {
    return makeDraft({
      type: 'TRANSFER',
      categoryId: null,
      title: 'AI 轉帳',
      toAccountId: 'acc-bank',
      ...overrides,
    });
  }

  async function retype(
    assistant: HTMLElement,
    user: ReturnType<typeof userEvent.setup>,
    title = '早餐',
    type = /^轉帳/,
  ) {
    const card = within(assistant)
      .getByRole('button', { name: `確認入帳：${title}` })
      .closest('section')!;
    await user.click(within(card).getByRole('button', { name: '切換類型' }));
    await user.click(within(assistant).getByRole('radio', { name: type }));
    await user.click(within(assistant).getByRole('button', { name: '重新檢整' }));
  }

  it('T17a 只送 1 次原句、原帳本與原日期，並採用單筆 AI 結果', async () => {
    vi.unstubAllGlobals();
    const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
    const fakeApi = requestApi.getMockImplementation()!;
    const pending = deferredResponse();
    const fetchParse = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: 'DRAFTS',
            drafts: [makeDraft({ ledgerId: sharedLedger.id })],
            hasOtherRequest: false,
            skippedReadOnlyCount: 0,
          }),
        ),
      )
      .mockImplementationOnce(async () => {
        const response = await pending.promise;
        return new Response(JSON.stringify(response));
      });
    vi.stubGlobal('fetch', fetchParse);
    requestApi.mockImplementation((path, options) =>
      path === '/ai/parse-transaction' || path === '/ai/assistant-turns'
        ? actual.apiRequest(path, options)
        : fakeApi(path, options),
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 9, 23, 23, 59));
      const { assistant, user } = await openDesktopDrafts([]);
      vi.setSystemTime(new Date(2026, 9, 24, 0, 1));
      await retype(assistant, user);

      const original = within(assistant).getByRole('region', { name: '請核對交易草稿' });
      expect(within(original).getByRole('status')).toHaveTextContent('處理中');
      expect(within(original).getByRole('button', { name: '確認入帳：早餐' })).toBeDisabled();
      const switchType = within(original).getByRole('button', { name: '切換類型' });
      expect(switchType).toBeDisabled();
      await user.click(switchType);
      expect(fetchParse).toHaveBeenCalledTimes(2);
      const initial = { text: '早餐 60 現金', ledgerId: personalLedger.id, today: '2026-10-23' };
      expect(fetchParse).toHaveBeenNthCalledWith(
        1,
        expect.stringMatching(/\/ai\/assistant-turns$/),
        expect.objectContaining({ method: 'POST', body: JSON.stringify(initial) }),
      );
      expect(fetchParse).toHaveBeenNthCalledWith(
        2,
        expect.stringMatching(/\/ai\/parse-transaction$/),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ ...initial, requestedType: 'TRANSFER' }),
        }),
      );

      await resolveResponse(pending, {
        drafts: [transferDraft({ ledgerId: sharedLedger.id, amount: 8200 })],
      });
      const replacement = await within(assistant).findByRole(
        'region',
        { name: '已重新檢整' },
        WAIT,
      );
      expect(within(replacement).getByText('AI 轉帳')).toBeVisible();
      expect(within(replacement).getByRole('button', { name: '確認入帳：AI 轉帳' })).toBeDisabled();
      expect(transactionRequests).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { amount: 12000, expectedTitle: 'AI 午餐', missing: null },
    { amount: null, expectedTitle: 'AI 午餐', missing: '金額' },
    { amount: 6000, expectedTitle: '午餐', missing: '轉入帳戶' },
  ])(
    'T17a 多筆回傳的第 2 筆金額為 $amount 時顯示 $expectedTitle',
    async ({ amount, expectedTitle, missing }) => {
      vi.unstubAllGlobals();
      const { assistant, user } = await openDesktopDrafts([
        makeDraft(),
        makeDraft({ title: '午餐', amount: 12000 }),
      ]);
      // 移除第一筆也不改變原本筆數與第二筆的位置。
      await user.click(within(assistant).getByRole('button', { name: '移除草稿：早餐' }));
      parseResponses.push({
        drafts: [transferDraft({ title: 'AI 早餐' }), transferDraft({ title: 'AI 午餐', amount })],
      });
      await retype(assistant, user, '午餐');

      const replacement = await within(assistant).findByRole(
        'region',
        { name: '已重新檢整' },
        WAIT,
      );
      expect(within(replacement).getByText(expectedTitle)).toBeVisible();
      if (missing)
        expect(
          within(replacement).getByText(missing, { exact: false, selector: 'p' }),
        ).toBeVisible();
      expect(within(assistant).queryByRole('button', { name: '自行補齊' })).toBeNull();
      expect(
        requestApi.mock.calls.filter(
          ([path]) => path === '/ai/parse-transaction' || path === '/ai/assistant-turns',
        ),
      ).toHaveLength(2);
    },
  );

  it('T17a 用原 AI 金額配對並保留已更新的金額、名稱、日期、帳戶與備註', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([
      makeDraft(),
      makeDraft({ title: '午餐' }),
    ]);
    await user.click(within(assistant).getByRole('button', { name: '修改草稿：早餐' }));
    const editor = within(screen.getByRole('region', { name: '修改支出草稿' }));
    await user.clear(editor.getByLabelText('金額'));
    await user.type(editor.getByLabelText('金額'), '99');
    await user.clear(editor.getByLabelText('名稱'));
    await user.type(editor.getByLabelText('名稱'), '人工名稱');
    fireEvent.change(editor.getByLabelText('日期'), { target: { value: '2026-10-25' } });
    await user.selectOptions(editor.getByLabelText('帳戶'), 'acc-bank');
    await user.type(editor.getByLabelText('備註'), '人工備註');
    await user.click(editor.getByRole('button', { name: '更新草稿' }));
    parseResponses.push({
      drafts: [
        makeDraft({
          type: 'INCOME',
          title: 'AI 收入',
          date: '2026-10-28',
          categoryId: 'cat-salary',
        }),
        makeDraft({ type: 'INCOME', categoryId: null }),
      ],
    });
    await retype(assistant, user, '人工名稱', /^收入/);

    const replacement = await within(assistant).findByRole('region', { name: '已重新檢整' }, WAIT);
    expect(within(replacement).getByRole('button', { name: '確認入帳：人工名稱' })).toBeDisabled();
    await user.click(within(replacement).getByRole('button', { name: '修改草稿：人工名稱' }));
    const review = within(screen.getByRole('region', { name: '修改收入草稿' }));
    expect(review.getByLabelText('金額')).toHaveValue('99');
    expect(review.getByLabelText('日期')).toHaveValue('2026-10-25');
    expect(review.getByLabelText('分類')).toHaveValue('cat-salary');
    expect(review.getByLabelText('帳戶')).toHaveValue('acc-bank');
    expect(review.getByLabelText('備註')).toHaveValue('人工備註');
  });

  it('T17a 切換類型後保留相容的未儲存修改', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    await user.click(within(assistant).getByRole('button', { name: '修改草稿：早餐' }));
    const editor = within(screen.getByRole('region', { name: '修改支出草稿' }));
    await user.clear(editor.getByLabelText('名稱'));
    await user.type(editor.getByLabelText('名稱'), '尚未更新');
    await user.type(editor.getByLabelText('備註'), '人工備註');
    await user.click(editor.getByRole('button', { name: '回到助手' }));

    parseResponses.push({ drafts: [transferDraft()] });
    await retype(assistant, user);
    const replacement = await within(assistant).findByRole('region', { name: '已重新檢整' }, WAIT);
    await user.click(within(replacement).getByRole('button', { name: '修改草稿：尚未更新' }));
    const review = within(screen.getByRole('region', { name: '修改轉帳草稿' }));
    expect(review.getByLabelText('名稱')).toHaveValue('尚未更新');
    expect(review.getByLabelText('備註')).toHaveValue('人工備註');
    expect(review.queryByLabelText('分類')).toBeNull();
  });

  it('T17d 未更新卡片顯示表單分類，原卡保留切換當時的金額', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([
      makeDraft({ categoryId: null, newCategoryName: '舊分類' }),
    ]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    await user.selectOptions(editor.getByLabelText('分類'), 'cat-food');
    await user.clear(editor.getByLabelText('金額'));
    await user.type(editor.getByLabelText('金額'), '99');
    await user.click(editor.getByRole('button', { name: '回到助手' }));
    const before = within(assistant).getByRole('region', { name: '請核對交易草稿' });
    expect(within(before).getByText('分類').nextElementSibling).toHaveTextContent('早餐');
    expect(within(before).queryByText('＋舊分類')).toBeNull();
    parseResponses.push({ drafts: [transferDraft()] });
    await retype(assistant, user);
    const original = await within(assistant).findByRole('region', { name: '原草稿已取代' }, WAIT);
    expect(within(original).getByText('$99')).toBeVisible();
    expect(within(original).queryByText('$60')).toBeNull();
    expect(transactionRequests).toHaveLength(0);
  });

  async function openRetypeEditor(
    assistant: HTMLElement,
    user: ReturnType<typeof userEvent.setup>,
    transactionType: '支出' | '轉帳' | '收入',
    title: string,
  ) {
    const card = within(assistant)
      .getByRole('button', { name: `確認入帳：${title}` })
      .closest('section')!;
    await user.click(within(card).getByRole('button', { name: /^(修改|補欄位)草稿/ }));
    return within(screen.getByRole('region', { name: `修改${transactionType}草稿` }));
  }

  it('W243 將書籍改名為烹飪，更新後才用新名稱入帳', async () => {
    vi.unstubAllGlobals();
    const title = '餅乾食譜';
    const { assistant, user } = await openDesktopDrafts([
      makeDraft({ title, categoryId: null, newCategoryName: '書籍' }),
    ]);
    expect(within(assistant).getByText('＋書籍')).toBeVisible();

    const editor = await openRetypeEditor(assistant, user, '支出', title);
    const category = editor.getByLabelText('分類');
    expect(
      editor
        .getAllByRole('option')
        .slice(0, 2)
        .map((option) => option.textContent),
    ).toEqual(['請選擇', '＋新增分類']);
    expect(category).toHaveDisplayValue('＋新增分類');
    expect(editor.queryByRole('option', { name: '＋書籍' })).toBeNull();
    const name = editor.getByLabelText('新分類名稱');
    expect(name).toBeRequired();
    expect(name).toHaveAttribute('maxlength', '50');
    expect(name).toHaveValue('書籍');
    await user.clear(name);
    await user.type(name, ' 烹飪 ');
    await user.click(editor.getByRole('button', { name: '回到助手' }));

    const confirm = within(assistant).getByRole('button', { name: `確認入帳：${title}` });
    expect(confirm).toBeDisabled();
    const reopened = await openRetypeEditor(assistant, user, '支出', title);
    expect(reopened.getByLabelText('新分類名稱')).toHaveValue(' 烹飪 ');
    await user.click(reopened.getByRole('button', { name: '更新草稿' }));
    expect(within(assistant).getByText('＋烹飪')).toBeVisible();
    expect(transactionRequests).toHaveLength(0);
    await user.click(within(assistant).getByRole('button', { name: `確認入帳：${title}` }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    expect(transactionRequests[0]?.body).toHaveProperty('newCategoryName', '烹飪');
    expect(transactionRequests[0]?.body).not.toHaveProperty('categoryId');
  });

  it('W243 無提議的收入可新增分類，空白名稱不能更新，同名則用現有分類', async () => {
    vi.unstubAllGlobals();
    const title = '工作收入';
    const { assistant, user } = await openDesktopDrafts([
      makeDraft({ title, type: 'INCOME', categoryId: null }),
    ]);
    const editor = await openRetypeEditor(assistant, user, '收入', title);
    const category = editor.getByLabelText('分類');
    expect(category).toHaveDisplayValue('請選擇');
    expect(editor.queryByLabelText('新分類名稱')).toBeNull();
    await user.selectOptions(category, editor.getByRole('option', { name: '＋新增分類' }));
    const name = editor.getByLabelText('新分類名稱');
    expect(name).toHaveValue('');
    await user.type(name, '  ');
    expect(editor.getByRole('button', { name: '更新草稿' })).toBeDisabled();
    expect(editor.getByText('待補').parentElement).toHaveTextContent('待補 分類');
    await user.type(name, '薪資 ');
    await editor.findByRole('option', { name: '薪資' }, WAIT);
    expect(requestApi).toHaveBeenCalledWith('/ledgers/ledger-1/categories?type=INCOME');
    await user.click(editor.getByRole('button', { name: '更新草稿' }));
    expect(within(assistant).getByText('薪資')).toBeVisible();
    expect(within(assistant).queryByText('＋薪資')).toBeNull();
    await user.click(within(assistant).getByRole('button', { name: `確認入帳：${title}` }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    expect(transactionRequests[0]?.body).toHaveProperty('categoryId', 'cat-salary');
    expect(transactionRequests[0]?.body).not.toHaveProperty('newCategoryName');
  });

  it.each([null, '書籍'])('W243 恢復原本的分類或新名稱可直接入帳，原提議=%s', async (proposal) => {
    vi.unstubAllGlobals();
    const title = '餅乾食譜';
    const { assistant, user } = await openDesktopDrafts([
      makeDraft({ title, categoryId: proposal ? null : 'cat-food', newCategoryName: proposal }),
    ]);
    const editor = await openRetypeEditor(assistant, user, '支出', title);
    const category = editor.getByLabelText('分類');
    if (!proposal) {
      await user.selectOptions(category, editor.getByRole('option', { name: '＋新增分類' }));
      expect(editor.getByLabelText('新分類名稱')).toHaveValue('');
    }
    const name = editor.getByLabelText('新分類名稱');
    await user.clear(name);
    await user.type(name, '烹飪');
    if (proposal) {
      await user.clear(name);
      await user.type(name, proposal);
    } else {
      await user.selectOptions(category, 'cat-food');
      expect(editor.queryByLabelText('新分類名稱')).toBeNull();
    }
    await user.click(editor.getByRole('button', { name: '回到助手' }));
    expect(within(assistant).getByRole('button', { name: `確認入帳：${title}` })).toBeEnabled();
  });

  it('W243 切成轉帳時不帶入修改中的分類名稱，也不顯示分類欄位', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([
      makeDraft({ categoryId: null, newCategoryName: '書籍' }),
    ]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    const name = editor.getByLabelText('新分類名稱');
    await user.clear(name);
    await user.type(name, '烹飪');
    await user.click(editor.getByRole('button', { name: '回到助手' }));
    parseResponses.push({ drafts: [transferDraft()] });
    await retype(assistant, user);

    await within(assistant).findByRole('region', { name: '原草稿已取代' }, WAIT);
    const transfer = await openRetypeEditor(assistant, user, '轉帳', 'AI 轉帳');
    expect(transfer.queryByLabelText('分類')).toBeNull();
    expect(transfer.queryByLabelText('新分類名稱')).toBeNull();
    await user.click(transfer.getByRole('button', { name: '更新草稿' }));
    await user.click(within(assistant).getByRole('button', { name: '確認入帳：AI 轉帳' }));
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    expect(transactionRequests[0]?.body).toHaveProperty('type', 'TRANSFER');
    expect(transactionRequests[0]?.body).not.toHaveProperty('newCategoryName');
    expect(transactionRequests[0]?.body).not.toHaveProperty('categoryId');
  });

  it('T17a 複查：人工值與 AI 相同也保留紀錄，更新後再次切換仍保留 5 個欄位', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    await user.clear(editor.getByLabelText('金額'));
    await user.type(editor.getByLabelText('金額'), '99');
    fireEvent.change(editor.getByLabelText('日期'), { target: { value: '2026-10-25' } });
    await user.clear(editor.getByLabelText('名稱'));
    await user.type(editor.getByLabelText('名稱'), '人工名稱');
    await user.selectOptions(editor.getByLabelText('帳戶'), 'acc-bank');
    await user.type(editor.getByLabelText('備註'), '人工備註');
    await user.click(editor.getByRole('button', { name: '回到助手' }));

    parseResponses.push({
      drafts: [
        transferDraft({
          amount: 9900,
          date: '2026-10-25',
          title: '人工名稱',
          accountId: 'acc-bank',
          toAccountId: 'acc-cash',
        }),
      ],
    });
    await retype(assistant, user);
    const transfer = await openRetypeEditor(assistant, user, '轉帳', '人工名稱');
    expect(transfer.getByLabelText('金額')).toHaveValue('99');
    expect(transfer.getByLabelText('日期')).toHaveValue('2026-10-25');
    expect(transfer.getByLabelText('轉出帳戶')).toHaveValue('acc-bank');
    expect(transfer.getByLabelText('備註')).toHaveValue('人工備註');
    await user.click(transfer.getByRole('button', { name: '更新草稿' }));

    parseResponses.push({
      drafts: [
        makeDraft({
          type: 'INCOME',
          title: 'AI 收入',
          amount: 12300,
          date: '2026-11-09',
          categoryId: 'cat-salary',
        }),
      ],
    });
    await retype(assistant, user, '人工名稱', /^收入/);
    const income = within(
      (await within(assistant).findAllByRole('region', { name: '已重新檢整' }, WAIT)).at(-1)!,
    );
    await user.click(income.getByRole('button', { name: /^(修改|補欄位)草稿/ }));
    const review = within(screen.getByRole('region', { name: '修改收入草稿' }));
    expect(review.getByLabelText('金額')).toHaveValue('99');
    expect(review.getByLabelText('日期')).toHaveValue('2026-10-25');
    expect(review.getByLabelText('名稱')).toHaveValue('人工名稱');
    expect(review.getByLabelText('帳戶')).toHaveValue('acc-bank');
    expect(review.getByLabelText('備註')).toHaveValue('人工備註');
    expect(review.getByLabelText('分類')).toHaveValue('cat-salary');
    expect(transactionRequests).toHaveLength(0);
  });

  it('T17a 複查：清空金額和日期後，連續切換 2 次仍保留空白', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    await user.clear(editor.getByLabelText('金額'));
    fireEvent.change(editor.getByLabelText('日期'), { target: { value: '' } });
    await user.click(editor.getByRole('button', { name: '回到助手' }));

    parseResponses.push({ drafts: [transferDraft({ amount: null, date: null })] });
    await retype(assistant, user);
    const transfer = await openRetypeEditor(assistant, user, '轉帳', 'AI 轉帳');
    expect(transfer.getByLabelText('金額')).toHaveValue('');
    expect(transfer.getByLabelText('日期')).toHaveValue('');
    await user.click(transfer.getByRole('button', { name: '回到助手' }));

    parseResponses.push({
      drafts: [
        makeDraft({
          type: 'INCOME',
          title: 'AI 收入',
          amount: 12300,
          date: '2026-11-09',
          categoryId: 'cat-salary',
        }),
      ],
    });
    await retype(assistant, user, 'AI 轉帳', /^收入/);
    const income = await openRetypeEditor(assistant, user, '收入', 'AI 收入');
    expect(income.getByLabelText('金額')).toHaveValue('');
    expect(income.getByLabelText('日期')).toHaveValue('');
  });

  it('T17a 複查：原本金額空白，填過再清空後不讓 AI 補回', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft({ amount: null })]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    await user.type(editor.getByLabelText('金額'), '99');
    await user.clear(editor.getByLabelText('金額'));
    await user.click(editor.getByRole('button', { name: '回到助手' }));

    parseResponses.push({ drafts: [transferDraft({ amount: 12300 })] });
    await retype(assistant, user);
    const transfer = await openRetypeEditor(assistant, user, '轉帳', 'AI 轉帳');
    expect(transfer.getByLabelText('金額')).toHaveValue('');
    expect(transfer.getByRole('button', { name: '更新草稿' })).toBeDisabled();
  });

  it.each([
    { saved: 'acc-bank', latest: 'acc-cash', expected: 'acc-bank' },
    { saved: 'acc-cash', latest: 'acc-bank', expected: '' },
  ])(
    'T17a 複查：依最後選的轉出帳戶 $latest 判斷是否保留轉入帳戶',
    async ({ saved, latest, expected }) => {
      vi.unstubAllGlobals();
      const { assistant, user } = await openDesktopDrafts([makeDraft({ accountId: latest })]);
      const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
      await user.selectOptions(editor.getByLabelText('帳戶'), saved);
      await user.click(editor.getByRole('button', { name: '更新草稿' }));
      const reopened = await openRetypeEditor(assistant, user, '支出', '早餐');
      await user.selectOptions(reopened.getByLabelText('帳戶'), latest);
      await user.click(reopened.getByRole('button', { name: '回到助手' }));

      parseResponses.push({ drafts: [transferDraft()] });
      await retype(assistant, user);
      const replacement = within(
        await within(assistant).findByRole('region', { name: '已重新檢整' }, WAIT),
      );
      if (expected) expect(replacement.queryByText('待補')).toBeNull();
      else expect(replacement.getByText('待補')).toBeVisible();
      const review = await openRetypeEditor(assistant, user, '轉帳', 'AI 轉帳');
      expect(review.getByLabelText('轉出帳戶')).toHaveValue(latest);
      expect(review.getByLabelText('轉入帳戶')).toHaveValue(expected);
    },
  );

  it('T17a 複查：只開過表單的欄位仍採用 AI 新值', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    await user.click(editor.getByRole('button', { name: '回到助手' }));
    parseResponses.push({
      drafts: [
        transferDraft({
          amount: 12300,
          date: '2026-11-09',
          accountId: 'acc-bank',
          toAccountId: 'acc-cash',
        }),
      ],
    });
    await retype(assistant, user);
    const review = await openRetypeEditor(assistant, user, '轉帳', 'AI 轉帳');
    expect(review.getByLabelText('金額')).toHaveValue('123');
    expect(review.getByLabelText('日期')).toHaveValue('2026-11-09');
    expect(review.getByLabelText('名稱')).toHaveValue('AI 轉帳');
    expect(review.getByLabelText('轉出帳戶')).toHaveValue('acc-bank');
    expect(review.getByLabelText('轉入帳戶')).toHaveValue('acc-cash');
  });

  it('T17a 複查：欄位改回原值後移除草稿，不會詢問放棄修改', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    const editor = await openRetypeEditor(assistant, user, '支出', '早餐');
    await user.type(editor.getByLabelText('備註'), '測試');
    await user.clear(editor.getByLabelText('備註'));
    await user.click(editor.getByRole('button', { name: '回到助手' }));

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await user.click(within(assistant).getByRole('button', { name: '移除草稿：早餐' }));
      expect(confirm).not.toHaveBeenCalled();
      expect(within(assistant).queryByRole('button', { name: '確認入帳：早餐' })).toBeNull();
    } finally {
      confirm.mockRestore();
    }
  });

  it.each([
    { amount: 6000, action: '不動欄位', repeat: false },
    { amount: 7000, action: '不動欄位', repeat: false },
    { amount: 6000, action: '備註填過再清空', repeat: false },
    { amount: 7000, action: '備註填過再清空', repeat: false },
    { amount: 6000, action: '還原金額', repeat: false },
    { amount: 7000, action: '還原金額', repeat: false },
    { amount: 7000, action: '備註填過再清空', repeat: true },
  ])(
    'T17a 移除保護：AI 回 $amount，$action，連續切換=$repeat',
    async ({ amount, action, repeat }) => {
      vi.unstubAllGlobals();
      const { assistant, user } = await openDesktopDrafts([makeDraft()]);
      const original = await openRetypeEditor(assistant, user, '支出', '早餐');
      await user.clear(original.getByLabelText('金額'));
      await user.type(original.getByLabelText('金額'), '99');
      await user.click(original.getByRole('button', { name: '回到助手' }));

      parseResponses.push({ drafts: [transferDraft({ amount })] });
      await retype(assistant, user);
      if (repeat) {
        parseResponses.push({
          drafts: [
            makeDraft({ type: 'INCOME', title: 'AI 收入', categoryId: 'cat-salary', amount: 7500 }),
          ],
        });
        await retype(assistant, user, 'AI 轉帳', /^收入/);
      }

      const title = repeat ? 'AI 收入' : 'AI 轉帳';
      const type = repeat ? '收入' : '轉帳';
      const review = await openRetypeEditor(assistant, user, type, title);
      expect(review.getByLabelText('金額')).toHaveValue('99');
      if (action === '備註填過再清空') {
        await user.type(review.getByLabelText('備註'), '測試');
        await user.clear(review.getByLabelText('備註'));
      }
      if (action === '還原金額') {
        await user.clear(review.getByLabelText('金額'));
        await user.type(review.getByLabelText('金額'), '60');
      }
      await user.click(review.getByRole('button', { name: '回到助手' }));

      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      try {
        const remove = within(assistant).getByRole('button', { name: `移除草稿：${title}` });
        await user.click(remove);
        if (action === '還原金額') {
          expect(confirm).not.toHaveBeenCalled();
          expect(remove).not.toBeInTheDocument();
        } else {
          expect(confirm).toHaveBeenCalledExactlyOnceWith('這筆草稿有未儲存的內容。要放棄修改嗎？');
          expect(remove).toBeVisible();
          const reopened = await openRetypeEditor(assistant, user, type, title);
          expect(reopened.getByLabelText('金額')).toHaveValue('99');
        }
        expect(transactionRequests).toHaveLength(0);
      } finally {
        confirm.mockRestore();
      }
    },
  );

  it.each([1, 2])('T17a 複查：原句有 %i 筆時，AI 回不同帳本也使用本機整理', async (count) => {
    vi.unstubAllGlobals();
    const original = makeDraft({ ledgerId: sharedLedger.id });
    const other = makeDraft({ title: '午餐', amount: 12000 });
    const { assistant, user } = await openDesktopDrafts(
      count === 1 ? [original] : [original, other],
    );
    parseResponses.push({
      drafts: count === 1 ? [transferDraft()] : [transferDraft(), transferDraft({ amount: 12000 })],
    });
    await retype(assistant, user);
    const replacement = within(
      await within(assistant).findByRole('region', { name: '已重新檢整' }, WAIT),
    );
    expect(replacement.getByText(sharedLedger.name)).toBeVisible();
    expect(replacement.getByText('待補')).toBeVisible();
    expect(replacement.queryByRole('button', { name: '自行補齊' })).toBeNull();
    const review = await openRetypeEditor(assistant, user, '轉帳', '早餐');
    expect(review.getByText(sharedLedger.name)).toBeVisible();
    expect(review.getByLabelText('轉入帳戶')).toHaveValue('');
    expect(transactionRequests).toHaveLength(0);
  });

  it.each([
    ['額度', new ApiError(429, 'AI_DAILY_LIMIT', 'private'), '今天的 AI 次數用完了'],
    ['忙碌', new ApiError(429, 'TOO_MANY_REQUESTS', 'private'), '太頻繁了，等一分鐘再試。'],
    ['逾時', new ApiError(503, 'AI_UNAVAILABLE', 'private'), 'AI 暫時沒有回應，請稍後再試。'],
    ['斷線', new TypeError('private'), 'AI 暫時沒有回應，請稍後再試。'],
    ['未設定', new ApiError(503, 'AI_NOT_CONFIGURED', 'private'), 'AI 記帳還沒啟用。'],
  ])('T17a %s時原草稿仍可確認', async (_name, error, message) => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    parseResponses.push(error);
    await retype(assistant, user);

    expect(await within(assistant).findByText(message, undefined, WAIT)).toBeVisible();
    expect(within(assistant).getAllByRole('button', { name: '自行補齊' })).toHaveLength(1);
    const confirm = within(assistant).getByRole('button', { name: '確認入帳：早餐' });
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(transactionRequests).toHaveLength(1), WAIT);
    expect(transactionRequests[0]?.body).toMatchObject({ type: 'EXPENSE', amount: 6000 });
    expect(
      requestApi.mock.calls.filter(
        ([path]) => path === '/ai/parse-transaction' || path === '/ai/assistant-turns',
      ),
    ).toHaveLength(2);
  });

  it('T17a 失敗時可自行補齊，過程不再送出請求', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    parseResponses.push(new TypeError('offline'));
    await retype(assistant, user);
    await user.click(await within(assistant).findByRole('button', { name: '自行補齊' }, WAIT));
    const replacement = within(assistant).getByRole('region', { name: '已重新檢整' });
    expect(within(replacement).getByText('待補')).toBeVisible();
    expect(within(replacement).getByRole('button', { name: '確認入帳：早餐' })).toBeDisabled();
    expect(
      requestApi.mock.calls.filter(
        ([path]) => path === '/ai/parse-transaction' || path === '/ai/assistant-turns',
      ),
    ).toHaveLength(2);
  });

  it.each(['取消', '取消後確認', '移除', '換帳號', '登出'])(
    'T17a %s後丟棄晚到的草稿',
    async (action) => {
      vi.unstubAllGlobals();
      const { assistant, user } = await openDesktopDrafts([makeDraft()]);
      const pending = deferredResponse();
      parseResponses.push(pending.promise);
      await retype(assistant, user);
      const card = within(assistant).getByRole('region', { name: '請核對交易草稿' });
      expect(within(card).getByRole('status')).toHaveTextContent('處理中');

      if (action === '取消' || action === '取消後確認') {
        await user.click(within(card).getByRole('button', { name: '取消' }));
        const original = within(card).getByRole('button', { name: '確認入帳：早餐' });
        expect(original).toBeEnabled();
        if (action === '取消後確認') {
          await user.click(original);
          expect(
            await within(assistant).findByRole('region', { name: '已確認入帳' }, WAIT),
          ).toBeVisible();
        }
      } else if (action === '移除') {
        await user.click(within(card).getByRole('button', { name: '移除草稿：早餐' }));
        expect(card).not.toBeInTheDocument();
      } else if (action === '換帳號') {
        currentUserResponse = () => Promise.resolve({ id: 'user-2', name: '小明' });
        act(() => {
          localStorage.setItem('ledger.accessToken', 'jwt-other');
          window.dispatchEvent(
            new StorageEvent('storage', { key: 'ledger.accessToken', storageArea: localStorage }),
          );
        });
        await waitFor(() => expect(card).not.toBeInTheDocument(), WAIT);
      } else {
        await user.click(screen.getByRole('button', { name: 'Alice的選單' }));
        await user.click(screen.getByRole('button', { name: '登出' }));
        await waitFor(() => expect(card).not.toBeInTheDocument(), WAIT);
      }

      const call = requestApi.mock.calls
        .filter(([path]) => path === '/ai/parse-transaction')
        .at(-1);
      expect(call?.[1]?.signal?.aborted).toBe(true);
      await resolveResponse(pending, { drafts: [transferDraft()] });
      expect(screen.queryByText('AI 轉帳')).not.toBeInTheDocument();
      expect(screen.queryByText('原草稿已取代')).not.toBeInTheDocument();
      if (action === '取消') {
        expect(within(card).getByRole('button', { name: '確認入帳：早餐' })).toBeEnabled();
      }
    },
  );

  it('T17a 取消後再次送出，舊結果不會取代新請求', async () => {
    vi.unstubAllGlobals();
    const { assistant, user } = await openDesktopDrafts([makeDraft()]);
    const cancelled = deferredResponse();
    const current = deferredResponse();
    parseResponses.push(cancelled.promise, current.promise);
    await retype(assistant, user);
    const card = within(assistant).getByRole('region', { name: '請核對交易草稿' });
    await user.click(within(card).getByRole('button', { name: '取消' }));
    await retype(assistant, user);

    await resolveResponse(cancelled, { drafts: [transferDraft({ title: '晚到結果' })] });
    const pendingCard = within(assistant).getByRole('region', { name: '請核對交易草稿' });
    expect(within(pendingCard).getByRole('status')).toHaveTextContent('處理中');
    await resolveResponse(current, { drafts: [transferDraft()] });
    const replacement = await within(assistant).findByRole('region', { name: '已重新檢整' }, WAIT);
    expect(within(replacement).getByText('AI 轉帳')).toBeVisible();
    expect(within(assistant).queryByText('晚到結果')).toBeNull();
    expect(
      requestApi.mock.calls.filter(
        ([path]) => path === '/ai/parse-transaction' || path === '/ai/assistant-turns',
      ),
    ).toHaveLength(3);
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
        within(assistant).getByRole('textbox', { name: '記帳或查詢' }),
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

  async function openMobileAssistant(user: ReturnType<typeof userEvent.setup>) {
    const nav = await screen.findByRole('navigation', { name: '手機導覽' }, WAIT);
    const toggle = within(nav).getByRole('button', { name: 'AI 記帳' });
    if (toggle.getAttribute('aria-expanded') !== 'true') await user.click(toggle);
    return within(await screen.findByRole('dialog', { name: 'AI 記帳助手' }, WAIT));
  }

  async function parseDrafts(user: ReturnType<typeof userEvent.setup>, drafts: TransactionDraft[]) {
    parseResponses.push({ drafts });
    const assistant = await openMobileAssistant(user);
    await user.type(
      await assistant.findByRole('textbox', { name: '記帳或查詢' }, WAIT),
      '早餐 60 現金',
    );
    await user.click(assistant.getByRole('button', { name: '送出' }));
    await waitFor(
      () =>
        expect(assistant.getAllByRole('button', { name: /^確認入帳：/ })).toHaveLength(
          drafts.length,
        ),
      WAIT,
    );
    return assistant;
  }

  it('MC3 從底部圓鈕開啟對話，明確送出後才收到草稿', async () => {
    const user = userEvent.setup();
    parseResponses.push({ drafts: [makeDraft()] });
    render(<App />);

    const assistant = await openMobileAssistant(user);
    const input = await assistant.findByRole('textbox', { name: '記帳或查詢' }, WAIT);
    await user.type(input, '早餐 60 現金');
    expect(requestApi.mock.calls.filter(([path]) => path.startsWith('/ai/'))).toHaveLength(0);
    await user.click(assistant.getByRole('button', { name: '送出' }));

    expect(
      await assistant.findByRole('button', { name: '確認入帳：早餐' }, WAIT),
    ).toBeInTheDocument();
    const parseCall = requestApi.mock.calls.find(([path]) => path === '/ai/assistant-turns');
    expect(parseCall?.[1]?.body).toMatchObject({
      ledgerId: personalLedger.id,
      text: '早餐 60 現金',
    });
  });

  it('W210 confirms one complete draft, removes it only on success, and discards without writing', async () => {
    const user = userEvent.setup();
    render(<App />);
    const assistant = await parseDrafts(user, [
      makeDraft(),
      makeDraft({ title: '午餐', amount: 12000 }),
    ]);

    await user.click(assistant.getByRole('button', { name: '移除草稿：午餐' }));
    expect(assistant.queryByRole('button', { name: '修改草稿：午餐' })).not.toBeInTheDocument();
    expect(transactionRequests).toHaveLength(0);

    await user.click(assistant.getByRole('button', { name: '確認入帳：早餐' }));
    await waitFor(
      () =>
        expect(assistant.queryByRole('button', { name: '修改草稿：早餐' })).not.toBeInTheDocument(),
      WAIT,
    );
    expect(transactionRequests).toHaveLength(1);
    expect(transactionRequests[0]?.path).toBe('/ledgers/ledger-1/transactions');
    expect(screen.getByRole('dialog', { name: 'AI 記帳助手' })).toBeVisible();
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
      await user.click(screen.getByRole('button', { name: `確認入帳：${title}` }));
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

    await user.click(screen.getByRole('button', { name: '確認入帳：早餐' }));

    const draftCard = screen.getByRole('region', { name: '請核對交易草稿' });
    expect(await within(draftCard).findByText('寫入失敗，請稍後再試。')).toBeVisible();
    expect(screen.getByRole('button', { name: '修改草稿：早餐' })).toBeInTheDocument();
    expect(screen.queryByText('private error detail')).not.toBeInTheDocument();
  });

  it.each([
    {
      first: '單筆',
      retry: '單筆',
      overrides: {},
    },
    {
      first: '整批',
      retry: '單筆',
      overrides: { title: '衛生紙', categoryId: null, newCategoryName: '日用品' },
    },
    {
      first: '單筆',
      retry: '整批',
      overrides: { title: '轉帳', type: 'TRANSFER', categoryId: null, toAccountId: 'acc-bank' },
    },
    {
      first: '整批',
      retry: '整批',
      overrides: { title: '午餐', amount: 12345 },
    },
  ] satisfies Array<{ first: string; retry: string; overrides: Partial<TransactionDraft> }>)(
    'W290 手機入帳逾時，從 $first 改用 $retry 仍沿用原防重鍵',
    async ({ first, retry, overrides }) => {
      const user = userEvent.setup();
      const draft = makeDraft(overrides);
      render(<App />);
      let assistant = await parseDrafts(user, [draft, makeDraft({ title: '備用草稿' })]);
      transactionResponses.push(new TypeError('connection lost'));

      async function submitDraft(entry: string) {
        await user.click(
          assistant.getByRole('button', {
            name: entry === '整批' ? '全部確認' : `確認入帳：${draft.title}`,
          }),
        );
      }

      await submitDraft(first);
      expect(await assistant.findByText('尚未確認，請重試')).toBeVisible();
      await user.click(assistant.getByRole('button', { name: '收起對話' }));
      assistant = await openMobileAssistant(user);
      await submitDraft(retry);
      await waitFor(
        () =>
          expect(
            assistant.queryByRole('button', { name: `確認入帳：${draft.title}` }),
          ).not.toBeInTheDocument(),
        WAIT,
      );

      const writes = requestApi.mock.calls
        .filter(([path, options]) => path.endsWith('/transactions') && options?.method === 'POST')
        .map(([path, options]) => ({
          path,
          key: options?.idempotencyKey,
          // JSON 會省略值為 undefined 的欄位，這裡比對實際傳送的內容。
          body: JSON.parse(JSON.stringify(options?.body)) as Record<string, unknown>,
        }))
        .filter(({ body }) => body.title === draft.title);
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
    const assistant = await parseDrafts(user, [
      makeDraft({ title: 'A' }),
      makeDraft({ title: 'B', categoryId: null }),
      makeDraft({ title: 'C' }),
      makeDraft({ title: 'D' }),
    ]);
    transactionResponses = [{ id: 'txn-A' }, new ApiError(400, 'VALIDATION_ERROR', 'safe failure')];

    await user.click(assistant.getByRole('button', { name: '全部確認' }));
    const failedDraft = assistant.getByRole('button', { name: '修改草稿：C' }).closest('section');
    expect(await within(failedDraft!).findByText('寫入失敗，請稍後再試。')).toBeVisible();
    expect(assistant.queryByRole('button', { name: '修改草稿：A' })).not.toBeInTheDocument();
    for (const title of ['B', 'C', 'D']) {
      expect(assistant.getByRole('button', { name: `確認入帳：${title}` })).toBeInTheDocument();
    }
    expect(transactionRequests.map((request) => request.body.title)).toEqual(['A', 'C']);

    await user.click(assistant.getByRole('button', { name: '全部確認' }));
    await waitFor(() => {
      expect(assistant.getByRole('button', { name: '確認入帳：B' })).toBeDisabled();
      expect(assistant.queryByRole('button', { name: '修改草稿：C' })).not.toBeInTheDocument();
      expect(assistant.queryByRole('button', { name: '修改草稿：D' })).not.toBeInTheDocument();
    }, WAIT);
    expect(transactionRequests.map((request) => request.body.title)).toEqual(['A', 'C', 'C', 'D']);
    expect(
      transactionRequests.every(
        ({ body }) => !('payerPersonId' in body) && !('ledgerSplit' in body),
      ),
    ).toBe(true);
  }, 15000);

  it('W212 手機保留空白與轉帳欄位，確認共享帳本草稿時不加入分帳', async () => {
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
    const assistant = await parseDrafts(user, [emptyDraft, sharedDraft, transferDraft]);

    await user.click(assistant.getByRole('button', { name: '補欄位草稿：名稱未提供' }));
    expect(assistant.getByLabelText('金額')).toHaveValue('');
    expect(assistant.getByLabelText('日期')).toHaveValue('');
    expect(assistant.getByLabelText('帳戶')).toHaveValue('');
    expect(assistant.getByLabelText('名稱')).toHaveValue('');
    expect(assistant.getByRole('combobox', { name: '分類' })).toHaveValue('');
    await user.click(assistant.getByRole('button', { name: '回到助手' }));
    expect(assistant.getByRole('button', { name: '確認入帳：名稱未提供' })).toBeDisabled();
    expect(assistant.getByRole('button', { name: '全部確認' })).toBeEnabled();

    await user.click(assistant.getByRole('button', { name: '修改草稿：轉帳' }));
    await expect(assistant.findByRole('region', { name: '修改轉帳草稿' })).resolves.toBeVisible();
    expect(assistant.getByLabelText('金額')).toHaveValue('100');
    expect(assistant.getByLabelText('日期')).toHaveValue('2026-10-21');
    await waitFor(() => expect(assistant.getByLabelText('轉出帳戶')).toHaveValue('acc-cash'));
    expect(assistant.getByLabelText('轉入帳戶')).toHaveValue('acc-bank');
    await user.click(assistant.getByRole('button', { name: '回到助手' }));

    await user.click(assistant.getByRole('button', { name: '修改草稿：計程車' }));
    expect(assistant.getByLabelText('日期')).toHaveValue('2026-10-22');
    expect(assistant.getByLabelText('金額')).toHaveValue('250');
    expect(assistant.getByLabelText('帳戶')).toHaveValue('acc-bank');
    expect(assistant.getByLabelText('名稱')).toHaveValue('計程車');
    await waitFor(() =>
      expect(assistant.getByRole('combobox', { name: '分類' })).toHaveValue('cat-travel'),
    );
    expect(assistant.queryByRole('checkbox', { name: '分帳' })).not.toBeInTheDocument();

    await user.click(assistant.getByRole('button', { name: '回到助手' }));
    expect(transactionRequests).toHaveLength(0);
    await user.click(assistant.getByRole('button', { name: '確認入帳：計程車' }));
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
    expect(assistant.queryByRole('button', { name: '修改草稿：計程車' })).not.toBeInTheDocument();
  });

  it('W212 收起保留草稿的未更新欄位，更新草稿仍不入帳', async () => {
    const user = userEvent.setup();
    render(<App />);
    let assistant = await parseDrafts(user, [makeDraft({ amount: 8000 })]);

    await user.click(assistant.getByRole('button', { name: '修改草稿：早餐' }));
    await user.clear(assistant.getByLabelText('金額'));
    await user.type(assistant.getByLabelText('金額'), '99');
    await user.click(assistant.getByRole('button', { name: '回到助手' }));
    expect(assistant.getByRole('button', { name: '確認入帳：早餐' })).toBeDisabled();
    await user.click(assistant.getByRole('button', { name: '收起對話' }));

    assistant = await openMobileAssistant(user);
    await user.click(assistant.getByRole('button', { name: '修改草稿：早餐' }));
    expect(assistant.getByLabelText('金額')).toHaveValue('99');
    await user.click(assistant.getByRole('button', { name: '更新草稿' }));
    expect(transactionRequests).toHaveLength(0);
    transactionResponses.push(new ApiError(400, 'VALIDATION_ERROR', '安全錯誤'));
    await user.click(assistant.getByRole('button', { name: '確認入帳：早餐' }));
    expect(await assistant.findByText('寫入失敗，請稍後再試。', undefined, WAIT)).toBeVisible();
    expect(assistant.getByRole('button', { name: '修改草稿：早餐' })).toBeInTheDocument();
  });

  it('W250 keeps a response and its draft across route changes, but a fresh page lifetime starts empty', async () => {
    const user = userEvent.setup();
    let resolveParse: ((value: ParseTransactionResponse) => void) | undefined;
    requestApi.mockImplementation((path: string, options?: { method?: string; body?: unknown }) => {
      if (path === '/ai/assistant-turns') {
        return new Promise<ParseTransactionResponse>((resolve) => {
          resolveParse = resolve;
        }).then(({ drafts }) => ({
          kind: 'DRAFTS',
          drafts,
          hasOtherRequest: false,
          skippedReadOnlyCount: 0,
        }));
      }
      return configureFallback(path, options);
    });
    const { unmount } = render(<App />);
    let assistant = await openMobileAssistant(user);
    const input = await assistant.findByRole('textbox', { name: '記帳或查詢' }, WAIT);
    await user.type(input, '晚餐 180 現金');
    await user.click(assistant.getByRole('button', { name: '送出' }));
    await user.click(assistant.getByRole('button', { name: '收起對話' }));
    await user.click(
      within(screen.getByRole('navigation', { name: '手機導覽' })).getByRole('button', {
        name: '其他',
      }),
    );
    await user.click(
      within(screen.getByRole('dialog', { name: '其他' })).getByRole('link', { name: '帳戶' }),
    );
    resolveParse?.({ drafts: [makeDraft({ title: '晚餐' })] });
    assistant = await openMobileAssistant(user);
    await waitFor(
      () => expect(assistant.getByRole('button', { name: '修改草稿：晚餐' })).toBeVisible(),
      WAIT,
    );

    unmount();
    render(<App />);
    assistant = await openMobileAssistant(user);
    expect(assistant.queryByRole('button', { name: '修改草稿：晚餐' })).not.toBeInTheDocument();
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

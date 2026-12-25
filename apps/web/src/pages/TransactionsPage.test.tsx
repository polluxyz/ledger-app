import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Split } from '@ledger/shared';
import App from '../App';
import * as importReviewContext from '../features/import-review/import-review-context';

/**
 * 交易頁（spec 2i SC-34.2）：2h 首頁的交易表格整組搬過來。
 *
 * 這一檔只驗「搬過來之後這一頁該有什麼」——頁首、收起的篩選、列表、分頁、編輯面板刪除，
 * 以及整列可點會在右側欄開啟編輯。篩選與分頁各自的行為仍由
 * `features/transactions/transaction-filters.test.tsx` 負責，這裡不重複。
 *
 * 借還檢視（spec 4.2）這裡只驗頁面層的兩件事：`?view=debts` 進來直接顯示借還檢視、
 * 點「明細」回到交易列表。淨額卡片、狀態分頁與列表本身的行為在
 * `features/debts/` 各自的測試檔裡。
 *
 * 帳本切換器一律用 `within(<main>)` 限定範圍，它住在「明細／借還」那一排（開發者
 * 2026-10-07），在 `<main>` 之內，這個範圍同時涵蓋那一排與內容。
 */
describe('Transactions page', () => {
  const fetchMock = vi.fn();

  const ledger = {
    id: 'ledger-1',
    name: '我的帳本',
    currency: 'TWD',
    kind: 'PERSONAL',
    archivedAt: null,
    role: 'OWNER',
  };
  const expenseCategory = { id: 'cat-1', name: '餐飲', type: 'EXPENSE', icon: null };
  const account = {
    id: 'acc-1',
    name: '現金',
    initialBalance: 0,
    balance: 88000,
    isTemporary: false,
    hasTransactions: true,
  };
  const counterparty = {
    id: 'counterparty-1',
    name: '小明',
    displayName: '小明',
    askMerge: false,
    link: null,
    balance: 500000,
    ledgerParts: [],
    totalBalance: 500000,
    createdAt: '2026-09-01T04:00:00.000Z',
    updatedAt: '2026-09-01T04:00:00.000Z',
  };
  const debtEntry = {
    id: 'entry-1',
    counterpartyId: 'counterparty-1',
    kind: 'LEND',
    delta: 500000,
    date: '2026-09-01T04:00:00.000Z',
    note: null,
    transactionId: 'txn-debt',
    recorded: {
      ledgerId: 'ledger-1',
      accountId: 'acc-1',
      title: null,
      categoryId: null,
    },
    balanceAfter: 500000,
    createdAt: '2026-09-01T04:00:00.000Z',
    updatedAt: '2026-09-01T04:00:00.000Z',
    paired: false,
  };
  const lunch = {
    id: 'txn-1',
    type: 'EXPENSE',
    amount: 12000,
    date: '2026-08-12T04:00:00.000Z',
    title: '午餐',
    note: null,
    category: expenseCategory,
    account: { id: account.id, name: account.name },
    toAccount: null,
    creator: { id: 'u1', name: 'Alice' },
    debt: null,
    createdAt: '2026-08-12T04:00:00.000Z',
  };

  let transactionDeleted = false;

  beforeEach(() => {
    transactionDeleted = false;
    localStorage.clear();
    localStorage.setItem('ledger.accessToken', 'jwt-abc');
    window.history.pushState({}, '', '/transactions');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();

    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.includes('/transactions') && init?.method === 'DELETE') {
        transactionDeleted = true;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.includes('/transactions')) {
        // `total` 刻意大於 `limit`：只有不只一頁時分頁列才會出現。
        return json({
          items: transactionDeleted ? [] : [lunch],
          page: 1,
          limit: 20,
          total: transactionDeleted ? 0 : 42,
        });
      }
      if (url.includes('/categories')) {
        return json([expenseCategory]);
      }
      if (url.includes('/users/me/record-defaults')) {
        return json({ ledgerId: 'ledger-1', accountId: account.id });
      }
      if (url.includes('/accounts')) {
        return json([account]);
      }
      if (url.includes('/counterparties/counterparty-1/entries')) {
        return json({ items: [debtEntry], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/counterparties/counterparty-1')) {
        return json(counterparty);
      }
      if (url.includes('/counterparties')) {
        return json({ items: [counterparty], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/ledger-groups')) {
        return json([]);
      }
      return json([ledger]);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const WAIT = { timeout: 5000 };

  it.each([
    '免除確認',
    '刪除確認',
    '刪除送出中',
    '修改往來後直接返回',
    '修改往來後重試',
    '免除送出後失敗',
    '免除送出後成功',
  ] as const)('第 8 次複查：返回同帳本時暫停並保留 %s', async (action) => {
    const user = userEvent.setup();
    const forgive = action.startsWith('免除');
    const edit = action.startsWith('修改往來');
    const saving = action.includes('送出');
    const debt = forgive || edit;
    const amountDraft = action === '免除確認';
    const direct = action === '修改往來後直接返回';
    const path = debt ? '/transactions?view=debts&tab=personal' : '/transactions';
    const earlier = `${path}${debt ? '&' : '?'}ledger=missing`;
    window.history.pushState({ usr: null, key: 'missing-ledger', idx: 1 }, '', earlier);
    window.history.pushState({ usr: null, key: 'current-ledger', idx: 2 }, '', '/transactions');
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    let finishUpdate!: (response: Response) => void;
    let finishWrite!: (response: Response) => void;
    const update = new Promise<Response>((resolve) => {
      finishUpdate = resolve;
    });
    const write = new Promise<Response>((resolve) => {
      finishWrite = resolve;
    });
    const newRequest = vi.fn<(method: string, path: string) => Promise<Response>>(() => write);
    const listRequest = vi.fn(() => update);
    let refreshing = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const endpoint = new URL(url, window.location.origin);
      if (endpoint.pathname.endsWith('/ledgers') && !endpoint.search && refreshing)
        return listRequest();
      if (init?.method && !['GET', 'HEAD'].includes(init.method))
        return newRequest(init.method, endpoint.pathname);
      if (edit && endpoint.pathname.endsWith('/counterparties/counterparty-1/entries'))
        return Promise.resolve(
          Response.json({
            items: [{ ...debtEntry, settlesEntryId: null, splitId: null }],
            page: 1,
            limit: 20,
            total: 1,
          }),
        );
      return base(url, init);
    });
    try {
      render(<App />);
      let amount: HTMLElement | undefined;
      if (amountDraft) {
        await user.click(await screen.findByRole('button', { name: '新增交易' }));
        amount = within(screen.getByRole('group', { name: '新增一筆交易' })).getByLabelText('金額');
        await user.type(amount, '1234');
      }
      if (debt) {
        act(() => {
          window.history.replaceState(window.history.state, '', path);
          window.dispatchEvent(new PopStateEvent('popstate'));
        });
        await user.click(await screen.findByRole('button', { name: /小明/ }));
        if (edit) {
          await user.click(await screen.findByRole('button', { name: '更多操作' }));
          await user.click(await screen.findByRole('menuitem', { name: '修改' }));
        } else {
          await user.click(await screen.findByRole('button', { name: '免除剩餘' }));
        }
      } else {
        await user.click(await screen.findByText('午餐'));
        const editor = await screen.findByRole('dialog', { name: '編輯交易' });
        await user.click(within(editor).getByRole('button', { name: '刪除' }));
      }
      const title = edit ? '修改往來紀錄' : forgive ? '免除剩餘' : '刪除交易';
      const modal = await screen.findByRole('dialog', { name: title });
      if (edit) {
        const field = within(modal).getByLabelText('金額');
        expect(field).toHaveValue('5000');
        await user.clear(field);
        await user.type(field, '1234');
      }
      if (saving)
        await user.click(within(modal).getByRole('button', { name: forgive ? '免除' : '刪除' }));
      if (amount) expect(amount).toHaveValue('1234');

      if (!direct) {
        refreshing = true;
        act(() => {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        });
        await waitFor(() => expect(listRequest).toHaveBeenCalledTimes(1));
      }
      window.history.back();
      if (!direct) {
        await waitFor(() => expect(window.location.search).toContain('ledger=missing'));
        refreshing = false;
        await act(async () => {
          finishUpdate(Response.json({ errorCode: 'NOT_FOUND' }, { status: 404 }));
          await update;
        });
        const retry = await screen.findByRole('button', { name: '重試帳本清單' });
        expect(modal).not.toHaveAttribute('open');
        retry.focus();
        expect(retry).toHaveFocus();
        expect(newRequest).toHaveBeenCalledTimes(saving ? 1 : 0);
        await user.click(retry);
      }
      await waitFor(() => expect(window.location.search).toContain(`ledger=${ledger.id}`));
      expect(modal).toBeInTheDocument();
      if (!debt) {
        expect(modal).not.toHaveAttribute('open');
        expect(modal.closest('[inert]')).toBeInTheDocument();
      } else {
        expect(modal).toHaveAttribute('open');
        if (edit) expect(within(modal).getByLabelText('金額')).toHaveValue('1234');
      }
      if (saving) {
        await act(async () => {
          finishWrite(
            action === '免除送出後成功'
              ? Response.json(debtEntry, { status: 201 })
              : Response.json({ errorCode: 'NOT_FOUND' }, { status: 404 }),
          );
          await write;
        });
        if (action === '免除送出後成功') {
          expect(modal).not.toBeInTheDocument();
        } else if (forgive) {
          expect(await within(modal).findByRole('alert')).toBeVisible();
          expect(within(modal).getByRole('button', { name: '免除' })).toBeEnabled();
        } else {
          expect(modal).not.toHaveAttribute('open');
        }
        if (forgive) {
          expect(newRequest).toHaveBeenCalledExactlyOnceWith(
            'POST',
            expect.stringMatching(/\/forgive$/),
          );
        }
      }
      expect(newRequest).toHaveBeenCalledTimes(saving ? 1 : 0);
      if (amount) {
        await user.click(within(modal).getByRole('button', { name: '取消' }));
        await user.click(screen.getByRole('button', { name: '明細' }));
        await user.click(screen.getByRole('button', { name: '新增交易' }));
        expect(amount).toBeVisible();
        expect(amount).toHaveValue('1234');
      }
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it.each(['不存在', '更新中', '失敗後重試', '取消切換'] as const)(
    '第 6 次複查：瀏覽器返回遇到 %s 時保留未存交易',
    async (state) => {
      const user = userEvent.setup();
      const second = { ...ledger, id: 'ledger-2', name: '第二本帳本' };
      const redirect = `/transactions?ledger=${second.id}`;
      window.history.pushState({ usr: null, key: 'prior-ledger', idx: 1 }, '', redirect);
      window.history.pushState({ usr: null, key: 'draft-ledger', idx: 2 }, '', '/transactions');

      const cancel = vi.fn(() => false);
      const guard =
        state === '取消切換'
          ? vi.spyOn(importReviewContext, 'useConfirmImportDiscard').mockReturnValue(cancel)
          : undefined;
      const base = fetchMock.getMockImplementation() as (
        url: string,
        init?: RequestInit,
      ) => Promise<Response>;
      let resumeUpdate!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        resumeUpdate = resolve;
      });
      const write = vi.fn(() => Promise.resolve(Response.json(lunch, { status: 201 })));
      const update = vi.fn(() => pending);
      let updating = false;
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const path = new URL(url, window.location.origin).pathname;
        if (path.endsWith('/transactions') && init?.method === 'POST') return write();
        if (path.endsWith('/ledgers') && state === '取消切換')
          return Promise.resolve(Response.json([ledger, second]));
        if (path.endsWith('/ledgers') && updating) return update();
        return base(url, init);
      });

      try {
        render(<App />);
        const open = () => user.click(screen.getByRole('button', { name: '新增交易' }));
        await screen.findByRole('button', { name: '新增交易' });
        await open();
        const amount = within(screen.getByRole('group', { name: '新增一筆交易' })).getByLabelText(
          '金額',
        );
        await user.type(amount, '1234');
        const form = amount.closest('form');
        if (!form) throw new Error('金額欄應屬於新增交易表單');

        if (state === '更新中' || state === '失敗後重試') {
          updating = true;
          act(() => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
          });
          await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
        }
        window.history.back();
        if (updating) {
          await waitFor(() => {
            expect(window.location.search).toBe(`?ledger=${second.id}`);
            expect(screen.queryByRole('button', { name: '新增交易' })).toBeNull();
            expect(amount).toBeInTheDocument();
            expect(amount.closest('[inert]')).toBeInTheDocument();
            expect(amount).toBeDisabled();
          });
          await user.keyboard('{Enter}');
          fireEvent.submit(form);
          expect(write).not.toHaveBeenCalled();
          updating = false;
          await act(async () => {
            resumeUpdate(
              state === '失敗後重試'
                ? Response.json({ errorCode: 'NOT_FOUND' }, { status: 404 })
                : Response.json([ledger]),
            );
            await pending;
          });
          if (state === '失敗後重試') {
            const retry = await waitFor(() => {
              expect(window.location.search).toBe(`?ledger=${second.id}`);
              expect(screen.queryByRole('button', { name: '新增交易' })).toBeNull();
              expect(amount).toBeDisabled();
              return screen.getByRole('button', { name: '重試帳本清單' });
            });
            await user.click(retry);
          }
        }
        await waitFor(() => {
          expect(window.location.search).toBe(`?ledger=${ledger.id}`);
          expect(screen.getByRole('button', { name: '新增交易' })).toBeEnabled();
        });
        await open();
        const reopened = within(screen.getByRole('group', { name: '新增一筆交易' })).getByLabelText(
          '金額',
        );
        expect(reopened).toHaveValue('1234');
        expect(reopened).toBe(amount);
        expect(cancel).toHaveBeenCalledTimes(state === '取消切換' ? 1 : 0);
        expect(write).not.toHaveBeenCalled();
      } finally {
        guard?.mockRestore();
        focusManager.setFocused(undefined);
      }
    },
  );

  function parseRequestBody(options: RequestInit): unknown {
    if (typeof options.body !== 'string') {
      throw new Error('往來修改請求缺少 JSON body');
    }
    return JSON.parse(options.body) as unknown;
  }

  /** 分頁那一排與內容都在 `<main>` 裡，側欄不在。 */
  const page = () => within(screen.getByRole('main'));

  it('lists the ledger transactions with the filters and the pager', async () => {
    render(<App />);

    const item = await screen.findByRole('listitem', undefined, WAIT);
    expect(within(item).getByText('午餐')).toBeInTheDocument();
    // API 回傳分，畫面仍顯示原本的人看單位。
    expect(within(item).getByText('-$120')).toBeInTheDocument();

    const filterToggle = screen.getByRole('button', { name: '篩選' });
    expect(filterToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: '篩選交易' })).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '分頁' })).toBeInTheDocument();
  });

  it('puts the ledger switcher and the add button on the view-switch row', async () => {
    render(<App />);

    // 標題在帳本載入前就有了，所以等的是只有載完才出現的「＋ 新增交易」。
    const addButton = await page().findByRole('button', { name: '新增交易' }, WAIT);
    const viewSwitch = page().getByRole('group', { name: '檢視' });

    /*
     * 開發者 2026-10-07：最上排橫條清空留給 AI 功能，帳本切換、「＋ 新增交易」
     * 移進「明細／借還」那一排。判準刻意不看 CSS 類名：「同一排的右邊」就是在
     * 檢視切換之後（DOM 順序）。
     */
    expect(
      viewSwitch.compareDocumentPosition(addButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    // 只有一本帳本，切換器是純文字而不是下拉（SC-33.2）。
    const switcher = page().getByText('我的帳本');
    expect(
      viewSwitch.compareDocumentPosition(switcher) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(page().queryByLabelText('作用中帳本')).not.toBeInTheDocument();

    // 標題仍是頁首裡的第一個東西——每一頁的標題高度才會一致。
    const heading = screen.getByRole('heading', { name: '交易' });
    expect(heading.closest('header')?.firstElementChild).toBe(heading);
  });

  it('opens the editor in the right panel when a row is clicked', async () => {
    // 整列可點就是編輯（2h · D17），面板在右側欄，不蓋住列表。
    const user = userEvent.setup();
    render(<App />);

    const item = await screen.findByRole('listitem', undefined, WAIT);
    await user.click(within(item).getByText('午餐'));

    const panel = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
    expect(within(panel).getByLabelText('金額')).toHaveValue('120');
  });

  describe.each(['一般編輯', '合併編輯', '分帳編輯', '分帳刪除'] as const)(
    '延遲寫入｜%s',
    (operation) => {
      it.each([
        { scenario: '換帳本後舊回應保留新表單', switchLedger: true },
        { scenario: '留在原表單時成功後照常關閉', switchLedger: false },
      ])(
        '$scenario',
        async ({ switchLedger }) => {
          const user = userEvent.setup();
          const firstLedger = { ...ledger, kind: 'SHARED', name: '共享帳本 A' };
          const secondLedger = { ...ledger, id: 'ledger-2', name: '帳本 B' };
          const me = { id: 'person-me', name: 'Alice', userId: 'u1', status: 'MEMBER' };
          const second = { ...lunch, id: 'txn-2', title: '帳本 B 午餐', amount: 21000 };
          const isSplit = operation === '分帳編輯' || operation === '分帳刪除';
          const isDelete = operation === '分帳刪除';
          const split: Split = {
            id: 'split-1',
            type: 'EXPENSE',
            ledgerId: firstLedger.id,
            category: expenseCategory,
            total: 12000,
            date: lunch.date,
            title: lunch.title,
            note: null,
            payer: null,
            payerEntryId: null,
            account: lunch.account,
            method: 'EQUAL',
            precision: 'CENT',
            participants: [
              {
                counterpartyId: null,
                name: null,
                share: 12000,
                ratio: null,
                entryId: null,
                sync: null,
              },
            ],
            createdAt: lunch.createdAt,
            updatedAt: lunch.createdAt,
          };
          const first = {
            ...lunch,
            merge: operation === '合併編輯' ? { sourceLedgerName: '旅行帳本', share: 12000 } : null,
            split: isSplit
              ? {
                  id: split.id,
                  type: split.type,
                  total: split.total,
                  myShare: split.total,
                  payer: null,
                  counterparts: [],
                }
              : null,
          };
          const writePath = isSplit
            ? `/splits/${split.id}`
            : `/ledgers/${firstLedger.id}/transactions/${first.id}`;
          const result = isDelete
            ? new Response(null, { status: 204 })
            : Response.json(isSplit ? { split } : first);
          let finishWrite!: (response: Response) => void;
          const pending = new Promise<Response>((resolve) => {
            finishWrite = resolve;
          });
          const write = vi.fn(() => pending);
          let firstLedgerAvailable = true;
          let writeCompleted = false;
          const base = fetchMock.getMockImplementation() as (
            url: string,
            init?: RequestInit,
          ) => Promise<Response>;
          const json = (body: unknown) => Promise.resolve(Response.json(body));
          fetchMock.mockImplementation((url: string, init?: RequestInit) => {
            const { pathname } = new URL(url, 'http://localhost');
            if (pathname.endsWith(writePath) && init?.method === (isDelete ? 'DELETE' : 'PATCH'))
              return write();
            if (pathname.endsWith('/ledgers'))
              return json(firstLedgerAvailable ? [firstLedger, secondLedger] : [secondLedger]);
            if (pathname.endsWith('/users/me')) return json({ id: me.userId, name: me.name });
            if (pathname.endsWith('/people')) return json([me]);
            if (pathname.endsWith(`/splits/${split.id}`)) return json(split);
            if (pathname.endsWith('/transactions')) {
              const row = pathname.includes(`/ledgers/${secondLedger.id}/`) ? second : first;
              const items =
                writeCompleted && row === first && isDelete
                  ? []
                  : [writeCompleted && row === first ? { ...row, title: '更新後午餐' } : row];
              return json({ items, page: 1, limit: 20, total: items.length });
            }
            return base(url, init);
          });

          try {
            render(
              <StrictMode>
                <App />
              </StrictMode>,
            );
            await user.click(await page().findByText(first.title, undefined, WAIT));
            const originalPanel = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
            const workbench = originalPanel.closest('[data-registered]');
            expect(workbench).toHaveAttribute('data-open');
            const editor = within(originalPanel);
            if (isDelete) {
              await user.click(await editor.findByRole('button', { name: '刪除分帳' }, WAIT));
              const confirm = await screen.findByRole('dialog', { name: '刪除分帳' });
              await user.click(within(confirm).getByRole('button', { name: '刪除' }));
            } else {
              const name = await editor.findByLabelText('名稱', undefined, WAIT);
              await user.clear(name);
              await user.type(name, '更新後午餐');
              const save = editor.getByRole('button', { name: '儲存' });
              await waitFor(() => expect(save).toBeEnabled());
              await user.click(save);
            }
            await waitFor(() => expect(write).toHaveBeenCalledTimes(1));

            let secondAmount: HTMLElement | undefined;
            if (switchLedger) {
              firstLedgerAvailable = false;
              // 模擬回到瀏覽器分頁，讓帳本清單自己重取並切到 B。
              window.dispatchEvent(new Event('visibilitychange'));
              await user.click(await page().findByText(second.title, undefined, WAIT));
              expect(originalPanel).not.toBeInTheDocument();
              const secondPanel = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
              secondAmount = within(secondPanel).getByLabelText('金額');
              expect(secondAmount).toHaveValue('210');
              await user.clear(secondAmount);
              await user.type(secondAmount, '725');
            }

            // 等待寫入觸發的列表重取，避免在舊回呼尚未執行時就檢查表單。
            const refreshedLedger = switchLedger ? secondLedger : firstLedger;
            const readCount = () =>
              fetchMock.mock.calls.filter(
                ([url]: unknown[]) =>
                  typeof url === 'string' &&
                  url.includes(`/ledgers/${refreshedLedger.id}/transactions?`),
              ).length;
            const before = readCount();
            expect(before).toBeGreaterThan(0);
            writeCompleted = true;
            await act(async () => {
              finishWrite(result);
              await pending;
            });
            await waitFor(() => expect(readCount()).toBeGreaterThan(before));

            if (switchLedger) {
              expect(workbench).toHaveAttribute('data-open');
              const secondPanel = screen.getByRole('dialog', { name: '編輯交易' });
              expect(within(secondPanel).getByLabelText('金額')).toBe(secondAmount);
              expect(secondAmount).toHaveValue('725');
            } else {
              await waitFor(() => expect(workbench).not.toHaveAttribute('data-open'));
              if (isDelete) {
                await waitFor(() =>
                  expect(page().queryByText(first.title)).not.toBeInTheDocument(),
                );
              } else {
                expect(await page().findByText('更新後午餐')).toBeInTheDocument();
              }
            }
          } finally {
            finishWrite(result);
          }
        },
        15000,
      );
    },
  );

  it('reopens a cancelled edit with the stored amount', async () => {
    const user = userEvent.setup();
    render(<App />);
    const row = await screen.findByText('午餐', undefined, WAIT);
    await user.click(row);
    const editor = within(await screen.findByRole('dialog', { name: '編輯交易' }));
    await user.clear(editor.getByLabelText('金額'));
    await user.type(editor.getByLabelText('金額'), '999');
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    try {
      await user.click(editor.getByRole('button', { name: '取消' }));
      expect(editor.getByLabelText('金額')).toHaveValue('999');
      await user.click(editor.getByRole('button', { name: '取消' }));
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      confirm.mockRestore();
    }
    await user.click(row);
    expect(
      within(screen.getByRole('dialog', { name: '編輯交易' })).getByLabelText('金額'),
    ).toHaveValue('120');
  });

  it('returns to the previous page after deleting the last row on the final page', async () => {
    const user = userEvent.setup();
    const defaultFetch = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const request = new URL(url);
      if (request.pathname.endsWith('/transactions') && request.searchParams.has('page')) {
        const requestedPage = Number(request.searchParams.get('page'));
        const items =
          requestedPage === 1 ? [{ ...lunch, title: '早餐' }] : transactionDeleted ? [] : [lunch];
        return Promise.resolve(
          Response.json({
            items,
            page: requestedPage,
            limit: 20,
            total: transactionDeleted ? 20 : 21,
          }),
        );
      }
      return defaultFetch(url, init);
    });
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '下一頁' }, WAIT));
    await user.click(await screen.findByText('午餐'));
    const editor = within(screen.getByRole('dialog', { name: '編輯交易' }));
    await user.click(editor.getByRole('button', { name: '刪除' }));
    const confirm = within(screen.getByRole('dialog', { name: '刪除交易' }));
    await user.click(confirm.getByRole('button', { name: '刪除' }));

    expect(transactionDeleted).toBe(true);
    expect(await screen.findByText('早餐', undefined, { timeout: 1000 })).toBeInTheDocument();
    expect(screen.queryByText(/還沒有任何交易/)).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '分頁' })).not.toBeInTheDocument();
  });

  it('shows an error when marking a transaction fails', async () => {
    const user = userEvent.setup();
    const defaultFetch = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/mark') && init?.method === 'PUT'
        ? Promise.resolve(Response.json({ message: '無法標註交易' }, { status: 500 }))
        : defaultFetch(url, init),
    );
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /更多交易動作/ }, WAIT));
    await user.click(screen.getByRole('menuitem', { name: '標註' }));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/mark$/),
      expect.objectContaining({ method: 'PUT' }),
    );
    expect(await screen.findByRole('alert', undefined, { timeout: 1000 })).toHaveTextContent(
      '無法標註交易',
    );
  });

  it('deletes from the editor, confirms, refreshes the list, and closes the panel', async () => {
    const user = userEvent.setup();
    render(<App />);

    const item = await screen.findByRole('listitem', undefined, WAIT);
    expect(within(item).queryByRole('button', { name: /^刪除/ })).not.toBeInTheDocument();
    await user.click(within(item).getByText('午餐'));
    const editor = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
    await user.click(within(editor).getByRole('button', { name: '刪除' }));

    const confirm = await screen.findByRole('dialog', { name: '刪除交易' }, WAIT);
    expect(within(confirm).getByText(/刪除後無法復原/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: '刪除' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '刪除交易' })).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(document.querySelector('[data-registered]')).not.toHaveAttribute('data-open'),
    );
    expect(await screen.findByText(/還沒有任何交易/)).toBeInTheDocument();
  });

  it('says there is no ledger instead of showing an empty table', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    render(<App />);

    expect(await screen.findByText('找不到任何帳本。', undefined, WAIT)).toBeInTheDocument();
    // 沒有帳本就沒有地方可以記帳，右側欄不該登記，新增表單也不該出現。
    expect(screen.queryByRole('group', { name: '新增一筆交易' })).not.toBeInTheDocument();
  });

  it('shows the debts view directly when the URL has ?view=debts', async () => {
    // 檢視在網址上（SC-W9）：重整後停在同一個檢視，這裡直接帶著參數進來。
    window.history.pushState({}, '', '/transactions?view=debts');
    render(<App />);

    expect(await screen.findByRole('group', { name: '借還' }, WAIT)).toBeInTheDocument();
    expect(await screen.findByText('小明欠你 $5,000', undefined, WAIT)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /小明/ }, WAIT)).toBeInTheDocument();
    expect(page().getByRole('button', { name: '借還' })).toHaveAttribute('aria-pressed', 'true');

    // 明細那套（篩選列與交易列表）不該同時出現。
    expect(screen.queryByRole('button', { name: '篩選' })).not.toBeInTheDocument();
    expect(screen.queryByText('午餐')).not.toBeInTheDocument();

    // 借還不分帳本：帳本切換與「＋ 新增交易」不跟進這個檢視（它們只屬於明細）。
    expect(screen.queryByRole('button', { name: '新增交易' })).not.toBeInTheDocument();
    expect(screen.queryByText('我的帳本')).not.toBeInTheDocument();
  });

  it('returns to the transaction list when 明細 is clicked', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/transactions?view=debts');
    render(<App />);

    await screen.findByRole('button', { name: /小明/ }, WAIT);

    await user.click(page().getByRole('button', { name: '明細' }));

    // 回到明細：交易列表回來了，借還那套不再出現。
    const item = await screen.findByRole('listitem', undefined, WAIT);
    expect(within(item).getByText('午餐')).toBeInTheDocument();
    expect(screen.queryByText('借還紀錄不分帳本')).not.toBeInTheDocument();
    // 網址上的參數被清掉——再重整一次還是明細。
    expect(window.location.search).toBe('');
  });

  it('imports valid filters from a statistics URL after selecting its ledger', async () => {
    const user = userEvent.setup();
    const sharedLedger = { ...ledger, id: 'ledger-2', name: '家用', kind: 'SHARED' };
    localStorage.setItem('ledger.activeLedgerId', ledger.id);
    fetchMock.mockImplementation((url: string) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.includes('/transactions')) {
        return json({ items: [lunch], page: 1, limit: 20, total: 42 });
      }
      if (url.includes('/categories')) return json([expenseCategory]);
      if (url.endsWith('/ledgers')) return json([ledger, sharedLedger]);
      if (url.includes('/accounts')) return json([account]);
      if (url.includes('/users/me/record-defaults'))
        return json({ ledgerId: 'ledger-2', accountId: account.id });
      if (url.includes('/counterparties')) return json({ items: [], page: 1, limit: 20, total: 0 });
      if (url.includes('/ledger-groups')) return json([]);
      return json([sharedLedger]);
    });
    window.history.pushState(
      {},
      '',
      '/transactions?ledger=ledger-2&type=EXPENSE&categoryId=cat-1&from=2026-10-05&to=2026-10-20',
    );

    render(<App />);

    const filters = await screen.findByRole('region', { name: '篩選交易' }, WAIT);
    expect(within(filters).getByLabelText('型別')).toHaveValue('EXPENSE');
    expect(within(filters).getByLabelText('分類')).toHaveValue('cat-1');
    expect(within(filters).getByLabelText('起日')).toHaveValue('2026-10-05');
    expect(within(filters).getByLabelText('迄日')).toHaveValue('2026-10-20');
    await waitFor(() => expect(localStorage.getItem('ledger.activeLedgerId')).toBe('ledger-2'));
    await waitFor(() => {
      const request = fetchMock.mock.calls
        .map(([url]) => String(url))
        .find((url) => url.includes('/ledgers/ledger-2/transactions?'));
      expect(request).toBeDefined();
      const query = new URL(request ?? '', 'http://localhost').searchParams;
      expect(query.get('page')).toBe('1');
      expect(query.get('type')).toBe('EXPENSE');
      expect(query.get('categoryId')).toBe('cat-1');
      expect(query.get('from')).toBe(new Date('2026-10-05T00:00:00').toISOString());
      expect(query.get('to')).toBe(new Date('2026-10-20T23:59:59.999').toISOString());
    });
    expect(screen.getByRole('navigation', { name: '分頁' })).toHaveTextContent('第 1 / 3 頁');

    const switcher = within(screen.getByRole('group', { name: '作用中帳本' }));
    await user.click(switcher.getByRole('button', { name: /家用/ }));
    await user.click(switcher.getByRole('option', { name: /我的帳本/ }));
    expect(screen.getByRole('button', { name: /我的帳本/ })).toBeInTheDocument();
    expect(localStorage.getItem('ledger.activeLedgerId')).toBe(ledger.id);

    act(() => {
      window.history.pushState({ key: 'no-ledger' }, '', '/transactions');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    window.history.back();
    expect(await screen.findByRole('button', { name: /家用/ })).toBeInTheDocument();
  });

  it('reapplies a new location key, resets the page, and leaves manual filter edits alone', async () => {
    const originalFetch = fetchMock.getMockImplementation() as unknown as
      ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const transactionUrl = String(url);
      if (transactionUrl.includes('/transactions?')) {
        const pageNumber = Number(new URL(transactionUrl).searchParams.get('page') ?? 1);
        return Promise.resolve(
          new Response(JSON.stringify({ items: [lunch], page: pageNumber, limit: 20, total: 42 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return originalFetch?.(url, init) ?? Promise.resolve(new Response('[]', { status: 200 }));
    });
    window.history.pushState(
      { usr: null, key: 'stats-import-a', idx: 0 },
      '',
      '/transactions?ledger=ledger-1&type=EXPENSE&categoryId=cat-1&from=2026-10-05&to=2026-10-20',
    );
    const user = userEvent.setup();
    render(<App />);

    const filters = await screen.findByRole('region', { name: '篩選交易' }, WAIT);
    const typeSelect = within(filters).getByLabelText('型別');
    await user.selectOptions(typeSelect, 'INCOME');
    expect(typeSelect).toHaveValue('INCOME');
    await user.click(screen.getByRole('button', { name: '下一頁' }));
    await waitFor(() =>
      expect(screen.getByRole('navigation', { name: '分頁' })).toHaveTextContent('第 2 / 3 頁'),
    );
    expect(
      within(screen.getByRole('region', { name: '篩選交易' })).getByLabelText('型別'),
    ).toHaveValue('INCOME');

    window.history.pushState(
      { usr: null, key: 'stats-import-b', idx: 1 },
      '',
      '/transactions?ledger=ledger-1&type=EXPENSE&categoryId=cat-1&from=2026-11-01&to=2026-11-10',
    );
    window.dispatchEvent(new PopStateEvent('popstate'));

    await waitFor(() => {
      expect(
        within(screen.getByRole('region', { name: '篩選交易' })).getByLabelText('型別'),
      ).toHaveValue('EXPENSE');
      expect(
        within(screen.getByRole('region', { name: '篩選交易' })).getByLabelText('起日'),
      ).toHaveValue('2026-11-01');
      expect(screen.getByRole('navigation', { name: '分頁' })).toHaveTextContent('第 1 / 3 頁');
    });

    const importedRequests = fetchMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes('/ledgers/ledger-1/transactions?'));
    expect(importedRequests.some((url) => new URL(url).searchParams.get('page') === '2')).toBe(
      true,
    );
    expect(
      importedRequests.some(
        (url) =>
          new URL(url).searchParams.get('from') === new Date('2026-11-01T00:00:00').toISOString(),
      ),
    ).toBe(true);
  });

  it('reapplies the earlier imported filters and page one when browser back returns to URL A', async () => {
    localStorage.setItem('ledger.activeLedgerId', ledger.id);
    const originalFetch = fetchMock.getMockImplementation() as unknown as
      ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const transactionUrl = String(url);
      if (transactionUrl.includes('/transactions?')) {
        const pageNumber = Number(new URL(transactionUrl).searchParams.get('page') ?? 1);
        return Promise.resolve(
          new Response(JSON.stringify({ items: [lunch], page: pageNumber, limit: 20, total: 42 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return originalFetch?.(url, init) ?? Promise.resolve(new Response('[]', { status: 200 }));
    });

    window.history.pushState(
      { usr: null, key: 'stats-import-a', idx: 0 },
      '',
      '/transactions?ledger=ledger-1&type=EXPENSE&categoryId=cat-1&from=2026-10-05&to=2026-10-20',
    );
    const user = userEvent.setup();
    render(<App />);

    let filters = await screen.findByRole('region', { name: '篩選交易' }, WAIT);
    expect(within(filters).getByLabelText('起日')).toHaveValue('2026-10-05');
    expect(within(filters).getByLabelText('迄日')).toHaveValue('2026-10-20');

    window.history.pushState(
      { usr: null, key: 'stats-import-b', idx: 1 },
      '',
      '/transactions?ledger=ledger-1&type=EXPENSE&categoryId=cat-1&from=2026-11-01&to=2026-11-10',
    );
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() => {
      filters = screen.getByRole('region', { name: '篩選交易' });
      expect(within(filters).getByLabelText('起日')).toHaveValue('2026-11-01');
      expect(within(filters).getByLabelText('迄日')).toHaveValue('2026-11-10');
      expect(screen.getByRole('navigation', { name: '分頁' })).toHaveTextContent('第 1 / 3 頁');
    });

    await user.click(screen.getByRole('button', { name: '下一頁' }));
    await waitFor(() =>
      expect(screen.getByRole('navigation', { name: '分頁' })).toHaveTextContent('第 2 / 3 頁'),
    );

    window.history.back();
    await waitFor(() => {
      filters = screen.getByRole('region', { name: '篩選交易' });
      expect(within(filters).getByLabelText('起日')).toHaveValue('2026-10-05');
      expect(within(filters).getByLabelText('迄日')).toHaveValue('2026-10-20');
      expect(screen.getByRole('navigation', { name: '分頁' })).toHaveTextContent('第 1 / 3 頁');
    });
  });

  it('ignores invalid dates and categories independently and does not switch to an unknown ledger', async () => {
    localStorage.setItem('ledger.activeLedgerId', ledger.id);
    window.history.pushState(
      {},
      '',
      '/transactions?ledger=not-mine&type=EXPENSE&categoryId=not-in-ledger&from=2026-02-30&to=2026-10-20',
    );

    render(<App />);

    const filters = await screen.findByRole('region', { name: '篩選交易' }, WAIT);
    expect(within(filters).getByLabelText('型別')).toHaveValue('EXPENSE');
    expect(within(filters).getByLabelText('分類')).toHaveValue('');
    expect(within(filters).getByLabelText('起日')).toHaveValue('');
    expect(within(filters).getByLabelText('迄日')).toHaveValue('2026-10-20');
    expect(localStorage.getItem('ledger.activeLedgerId')).toBe(ledger.id);
    await waitFor(() => {
      const request = fetchMock.mock.calls
        .map(([url]) => String(url))
        .find((url) => url.includes('/ledgers/ledger-1/transactions?'));
      expect(request).toBeDefined();
      const query = new URL(request ?? '', 'http://localhost').searchParams;
      expect(query.get('page')).toBe('1');
      expect(query.get('type')).toBe('EXPENSE');
      expect(query.has('categoryId')).toBe(false);
      expect(query.has('from')).toBe(false);
      expect(query.get('to')).toBe(new Date('2026-10-20T23:59:59.999').toISOString());
    });
  });

  it('switches to debts and expands a requested counterparty from another page', async () => {
    // 其他頁用 location.state 指定對象；交易頁消耗指示後只切檢視並展開清單列。
    window.history.pushState(
      { usr: { openCounterpartyId: 'counterparty-1' }, key: 'from-home', idx: 0 },
      '',
      '/transactions?view=debts',
    );
    render(<App />);

    const row = await screen.findByRole('button', { name: /小明/ }, WAIT);
    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'true'), WAIT);
    expect(await screen.findByTitle('我借給小明 $5,000', undefined, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '往來紀錄' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '借還往來' })).not.toBeInTheDocument();
    await waitFor(() => {
      const state = window.history.state as { usr?: Record<string, unknown> };
      expect(state.usr ?? {}).not.toHaveProperty('openCounterpartyId');
    }, WAIT);
    expect(window.location.search).toBe('?view=debts&tab=overview');
  });

  it('opens the debt form in the personal tab without opening the right panel', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/transactions?view=debts&tab=personal');
    render(<App />);

    const debtButton = await screen.findByRole('button', { name: /小明/ }, WAIT);
    await user.click(debtButton);

    expect(debtButton).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('button', { name: '記一筆' }, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '往來紀錄' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '借還往來' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '記一筆' }));
    expect(await screen.findByLabelText('對象', undefined, WAIT)).toHaveValue('小明');
    expect(screen.queryByRole('dialog', { name: '借還往來' })).not.toBeInTheDocument();
  });

  it('edits a linked debt transaction directly and closes after sending only the changed amount', async () => {
    let updatedAmount = 500000;
    const lendTxn = {
      id: 'txn-lend',
      type: 'LEND',
      amount: 500000,
      date: '2026-09-01T04:00:00.000Z',
      note: null,
      category: null,
      account: { id: account.id, name: account.name },
      toAccount: null,
      creator: { id: 'u1', name: 'Alice' },
      debt: {
        entryId: 'entry-1',
        counterpartyId: 'counterparty-1',
        counterpartyName: '小明',
        paired: false,
        note: '借出款項',
      },
      createdAt: '2026-09-01T04:00:00.000Z',
    };
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.includes('/debt-entries/entry-1') && options?.method === 'PATCH') {
        if (typeof options.body !== 'string') {
          throw new Error('往來修改請求缺少 JSON body');
        }
        const input = JSON.parse(options.body) as { amount?: unknown };
        if (typeof input.amount !== 'number') {
          throw new Error('往來修改請求沒有數字金額');
        }
        updatedAmount = input.amount;
        return json({ ...debtEntry, delta: updatedAmount });
      }
      if (url.includes('/transactions')) {
        return json({
          items: [{ ...lendTxn, amount: updatedAmount }],
          page: 1,
          limit: 20,
          total: 1,
        });
      }
      if (url.includes('/categories')) {
        return json([expenseCategory]);
      }
      if (url.includes('/accounts')) {
        return json([account]);
      }
      if (url.includes('/counterparties/counterparty-1/entries')) {
        return json({ items: [debtEntry], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/counterparties/counterparty-1')) {
        return json(counterparty);
      }
      if (url.includes('/counterparties')) {
        return json({ items: [counterparty], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/ledger-groups')) {
        return json([]);
      }
      return json([ledger]);
    });

    const user = userEvent.setup();
    window.history.pushState({}, '', '/transactions');
    render(<App />);

    const item = await screen.findByRole('listitem', undefined, WAIT);
    await user.click(within(item).getByRole('button', { name: /^編輯/ }));

    const dialog = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
    expect(within(dialog).getByText('借出 · 小明')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('金額')).toHaveValue('5000');
    expect(within(dialog).getByLabelText('日期')).toHaveValue('2026-09-01');
    expect(within(dialog).getByLabelText('備註')).toHaveValue('借出款項');
    expect(within(dialog).queryByText('會送給小明確認')).not.toBeInTheDocument();

    const rightPanel = dialog.closest('[data-registered]');
    await user.clear(within(dialog).getByLabelText('金額'));
    await user.type(within(dialog).getByLabelText('金額'), '6000');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await user.click(within(dialog).getByRole('button', { name: '取消' }));
      expect(confirm).toHaveBeenCalledOnce();
      expect(within(dialog).getByLabelText('金額')).toHaveValue('6000');
    } finally {
      confirm.mockRestore();
    }
    await user.click(within(dialog).getByRole('button', { name: '儲存' }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, request]) =>
            String(url).includes('/debt-entries/entry-1') &&
            (request as RequestInit | undefined)?.method === 'PATCH',
        ),
      ).toBe(true);
    }, WAIT);
    const patchCall = fetchMock.mock.calls.find(
      ([url, request]) =>
        String(url).includes('/debt-entries/entry-1') &&
        (request as RequestInit | undefined)?.method === 'PATCH',
    );
    expect(patchCall).toBeDefined();
    expect(parseRequestBody(patchCall?.[1] as RequestInit)).toEqual({ amount: 600000 });

    await waitFor(() => expect(rightPanel).not.toHaveAttribute('data-open'), WAIT);
    // 收起時內容留著讓滑出動畫顯示同一個面板（W57）：它在 inert 裡，而且沒有換成新增表單。
    expect(screen.getByRole('dialog', { name: '編輯交易' }).closest('[inert]')).not.toBeNull();
    expect(screen.queryByRole('group', { name: '新增一筆交易' })).not.toBeInTheDocument();
    expect(await screen.findByText('-$6,000', undefined, WAIT)).toBeInTheDocument();
  });

  /*
   * 借還交易本身的 note 一律是 null，備註存在往來紀錄上（debt.note）。面板要帶入的是後者，
   * 否則使用者看到空白、填了字就會蓋掉原本的備註。
   */
  it('shows the paired line and prefills the note from the debt entry, not the transaction', async () => {
    const lendTxn = {
      id: 'txn-lend',
      type: 'LEND',
      amount: 500000,
      date: '2026-09-01T04:00:00.000Z',
      note: null,
      category: null,
      account: { id: account.id, name: account.name },
      toAccount: null,
      creator: { id: 'u1', name: 'Alice' },
      debt: {
        entryId: 'entry-1',
        counterpartyId: 'counterparty-1',
        counterpartyName: '小明',
        paired: true,
        note: '晚餐錢',
      },
      createdAt: '2026-09-01T04:00:00.000Z',
    };
    fetchMock.mockImplementation((url: string) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.includes('/transactions')) {
        return json({ items: [lendTxn], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/categories')) {
        return json([expenseCategory]);
      }
      if (url.includes('/accounts')) {
        return json([account]);
      }
      return json([ledger]);
    });

    const user = userEvent.setup();
    render(<App />);
    const item = await screen.findByRole('listitem', undefined, WAIT);
    await user.click(within(item).getByRole('button', { name: /^編輯/ }));

    const dialog = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
    expect(within(dialog).queryByText('會送給小明確認')).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('備註')).toHaveValue('晚餐錢');
    await user.clear(within(dialog).getByLabelText('金額'));
    await user.type(within(dialog).getByLabelText('金額'), '5100');
    expect(within(dialog).getByText('會送給小明確認')).toBeInTheDocument();
  });

  /*
   * 3h 修訂 1：有分支的還款，交易金額是還清的欠款（93），分支是少收（3）。
   * 修改表單的金額是實際收到的 90——送出的 `amount` 也是實收，帶錯會把差額算錯。
   */
  it('prefills the actual amount when editing a repayment with a branch', async () => {
    const collectTxn = {
      id: 'txn-collect',
      type: 'COLLECT',
      amount: 9300,
      date: '2026-09-01T04:00:00.000Z',
      note: null,
      category: null,
      account: { id: account.id, name: account.name },
      toAccount: null,
      creator: { id: 'u1', name: 'Alice' },
      debt: {
        entryId: 'entry-1',
        counterpartyId: 'counterparty-1',
        counterpartyName: '房東',
        kind: 'COLLECT',
        paired: false,
        note: null,
      },
      difference: { id: 'difference-1', type: 'EXPENSE', amount: 300 },
      createdAt: '2026-09-01T04:00:00.000Z',
    };
    fetchMock.mockImplementation((url: string) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.includes('/transactions')) {
        return json({ items: [collectTxn], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/categories')) {
        return json([expenseCategory]);
      }
      if (url.includes('/accounts')) {
        return json([account]);
      }
      return json([ledger]);
    });

    const user = userEvent.setup();
    render(<App />);
    const item = (await screen.findAllByRole('listitem', undefined, WAIT))[0]!;
    await user.click(within(item).getByRole('button', { name: /^編輯/ }));

    const dialog = await screen.findByRole('dialog', { name: '編輯交易' }, WAIT);
    expect(within(dialog).getByLabelText('金額')).toHaveValue('90');
  });

  it('keeps an open add panel open while switching between details and debts', async () => {
    const user = userEvent.setup();
    render(<App />);

    const addButton = await page().findByRole('button', { name: '新增交易' }, WAIT);
    await user.click(addButton);
    const addForm = await screen.findByRole('group', { name: '新增一筆交易' }, WAIT);
    const panel = addForm.closest('[data-open]');
    expect(panel).toHaveAttribute('data-open');

    await user.click(page().getByRole('button', { name: '借還' }));

    expect(panel).toHaveAttribute('data-open');
    expect(await screen.findByRole('group', { name: '借還' }, WAIT)).toBeInTheDocument();
  });

  it('has two main tabs, defaults to overview, and writes debt subtabs to the URL', async () => {
    const user = userEvent.setup();
    render(<App />);

    const mainTabs = await page().findByRole('group', { name: '檢視' }, WAIT);
    expect(within(mainTabs).getAllByRole('button')).toHaveLength(2);
    expect(within(mainTabs).queryByRole('button', { name: '結清' })).not.toBeInTheDocument();
    await user.click(within(mainTabs).getByRole('button', { name: '借還' }));

    const debtsTabs = await page().findByRole('group', { name: '借還' }, WAIT);
    expect(within(debtsTabs).getByRole('button', { name: '總覽' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(window.location.search).toBe('?view=debts&tab=overview');

    await user.click(within(debtsTabs).getByRole('button', { name: '個人' }));
    expect(window.location.search).toBe('?view=debts&tab=personal');
    expect(page().queryByRole('button', { name: '＋ 新增' })).not.toBeInTheDocument();

    await user.click(within(debtsTabs).getByRole('button', { name: '共享' }));
    expect(window.location.search).toBe('?view=debts&tab=shared');
    expect(await screen.findByText('目前沒有共享帳本。', undefined, WAIT)).toBeInTheDocument();

    await user.click(within(debtsTabs).getByRole('button', { name: '歷史' }));
    expect(window.location.search).toBe('?view=debts&tab=history');
  });

  it('shows every shared ledger, expands its settlement form inline on transfer row click', async () => {
    const sharedLedger = {
      ...ledger,
      id: 'ledger-2',
      name: '旅行帳本',
      kind: 'SHARED',
      role: 'EDITOR',
    };
    const archivedLedger = {
      ...sharedLedger,
      id: 'ledger-archived',
      name: '封存帳本',
      archivedAt: '2026-09-01T00:00:00.000Z',
    };
    const me = { id: 'person-me', name: 'Alice', userId: 'user-1', status: 'MEMBER' };
    const min = { id: 'person-min', name: '小明', userId: 'user-2', status: 'MEMBER' };
    const settlementHistory = {
      ...lunch,
      id: 'settlement-tx',
      type: 'TRANSFER',
      amount: 205000,
      title: null,
      settlement: { id: 'settlement-1', from: min, to: me },
    };
    const ordinaryTransfer = {
      ...settlementHistory,
      id: 'ordinary-transfer',
      settlement: null,
      title: '普通轉帳',
    };
    let createCalled = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.endsWith('/users/me')) return json({ id: 'user-1', name: 'Alice' });
      if (url.endsWith('/ledgers/ledger-2/people')) return json([me, min]);
      if (url.endsWith('/ledgers/ledger-archived/people')) return json([me, min]);
      if (url.endsWith('/ledgers/ledger-2/settlement-summary')) {
        return json({
          people: [
            { person: me, net: 205000 },
            { person: min, net: -205000 },
          ],
          suggestions: [{ fromPersonId: min.id, toPersonId: me.id, amount: 205000 }],
        });
      }
      if (url.endsWith('/ledgers/ledger-archived/settlement-summary')) {
        return json({ people: [], suggestions: [] });
      }
      if (url.endsWith('/ledgers/ledger-2/settlements') && init?.method === 'POST') {
        createCalled = true;
        return Promise.resolve(
          new Response(JSON.stringify({}), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/users/me/record-defaults')) {
        return json({ ledgerId: sharedLedger.id, accountId: account.id });
      }
      if (url.includes('/transactions')) {
        return json({
          items: [settlementHistory, ordinaryTransfer],
          page: 1,
          limit: 100,
          total: 2,
        });
      }
      if (url.includes('/categories')) return json([expenseCategory]);
      if (url.includes('/accounts')) return json([account]);
      if (url.includes('/ledger-groups')) return json([]);
      if (url.includes('/ledgers?includeArchived=true'))
        return json([sharedLedger, archivedLedger]);
      if (url.endsWith('/ledgers')) return json([ledger]);
      return json([sharedLedger]);
    });

    const user = userEvent.setup();
    render(<App />);

    await user.click(await page().findByRole('button', { name: '借還' }, WAIT));
    await user.click(await page().findByRole('button', { name: '共享' }, WAIT));
    const group = await screen.findByRole('region', { name: '旅行帳本' }, WAIT);
    const archivedGroup = screen.getByRole('region', { name: '封存帳本' });
    expect(within(group).queryByRole('heading', { name: '淨額' })).not.toBeInTheDocument();
    expect(within(group).queryByRole('button', { name: '新增結清' })).not.toBeInTheDocument();
    expect(within(group).queryByRole('button', { name: '歷史' })).not.toBeInTheDocument();
    expect(
      within(archivedGroup).queryByRole('button', { name: '新增結清' }),
    ).not.toBeInTheDocument();

    const transferRow = within(group).getByRole('button', { name: '小明欠我 $2,050' });
    await user.click(transferRow);
    const form = within(group).getByLabelText('付錢的人').closest('form');
    expect(form).not.toBeNull();
    expect(screen.queryByRole('dialog', { name: '結清' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(within(form as HTMLFormElement).getByLabelText('付錢的人')).toHaveValue(min.id);
      expect(within(form as HTMLFormElement).getByLabelText('收錢的人')).toHaveValue(me.id);
      expect(within(form as HTMLFormElement).getByLabelText('金額')).toHaveValue('2050');
    }, WAIT);
    await user.click(within(form as HTMLFormElement).getByRole('button', { name: '新增' }));
    await waitFor(() => expect(createCalled).toBe(true), WAIT);
    await waitFor(
      () => expect(within(group).queryByLabelText('金額')).not.toBeInTheDocument(),
      WAIT,
    );
  });

  it('opens an old settle URL in shared and prefills without changing the active ledger', async () => {
    const sharedLedger = {
      ...ledger,
      id: 'ledger-2',
      name: '旅行帳本',
      kind: 'SHARED',
      role: 'EDITOR',
    };
    const me = { id: 'person-me', name: 'Alice', userId: 'user-1', status: 'MEMBER' };
    const other = { id: 'person-other', name: '小明', userId: 'user-2', status: 'MEMBER' };
    window.history.pushState(
      {
        usr: { settleIntent: { ledgerId: sharedLedger.id, personId: other.id, amount: -51200 } },
        key: 'from-debts',
        idx: 0,
      },
      '',
      '/transactions?view=settle',
    );
    fetchMock.mockImplementation((url: string) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.endsWith('/users/me')) return json({ id: 'user-1', name: 'Alice' });
      if (url.endsWith('/ledgers/ledger-2/people')) return json([me, other]);
      if (url.endsWith('/ledgers/ledger-2/settlement-summary'))
        return json({
          people: [me, other],
          suggestions: [{ fromPersonId: me.id, toPersonId: other.id, amount: 51200 }],
        });
      if (url.includes('/transactions'))
        return json({ items: [lunch], page: 1, limit: 20, total: 1 });
      if (url.endsWith('/accounts')) return json([account]);
      if (url.endsWith('/categories')) return json([expenseCategory]);
      if (url.endsWith('/ledgers?includeArchived=true')) return json([ledger, sharedLedger]);
      if (url.endsWith('/ledgers')) return json([ledger]);
      return json([ledger]);
    });

    render(<App />);

    const group = await screen.findByRole('region', { name: '旅行帳本' }, WAIT);
    await waitFor(() => {
      expect(within(group).getByLabelText('付錢的人')).toHaveValue(me.id);
      expect(within(group).getByLabelText('收錢的人')).toHaveValue(other.id);
      expect(within(group).getByLabelText('金額')).toHaveValue('512');
    }, WAIT);
    await waitFor(() => {
      expect(window.location.search).toBe('?view=debts&tab=shared');
      expect(localStorage.getItem('ledger.activeLedgerId')).toBe(ledger.id);
      expect((window.history.state as { usr?: Record<string, unknown> }).usr).toBeNull();
    }, WAIT);
  });

  it.each([
    { tab: '共享', method: 'POST', writePath: '/ledgers/ledger-2/settlements' },
    { tab: '歷史', method: 'PATCH', writePath: '/ledgers/ledger-2/settlements/settlement-1' },
  ])(
    '修正 5｜借還的 $tab 切到第 2 筆結清後，第 1 筆成功不關閉新表單',
    async ({ tab, method, writePath }) => {
      const user = userEvent.setup();
      const sharedLedger = {
        ...ledger,
        id: 'ledger-2',
        name: '旅行帳本',
        kind: 'SHARED',
        role: 'EDITOR',
      };
      const me = { id: 'person-me', name: 'Alice', userId: 'user-1', status: 'MEMBER' };
      const min = { id: 'person-min', name: '小明', userId: 'user-2', status: 'MEMBER' };
      const hua = { id: 'person-hua', name: '小華', userId: 'user-3', status: 'MEMBER' };
      const first = {
        ...lunch,
        id: 'settlement-tx-1',
        type: 'TRANSFER',
        title: null,
        category: null,
        account: null,
        toAccount: { id: account.id, name: account.name },
        settlement: { id: 'settlement-1', from: min, to: me },
      };
      const second = {
        ...first,
        id: 'settlement-tx-2',
        amount: 21000,
        settlement: { id: 'settlement-2', from: hua, to: me },
      };
      const suggestions = [
        { fromPersonId: min.id, toPersonId: me.id, amount: 12000 },
        { fromPersonId: hua.id, toPersonId: me.id, amount: 21000 },
      ];
      let resolveFirst!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        resolveFirst = resolve;
      });
      const write = vi.fn(() => pending);
      let firstSaved = false;
      const base = fetchMock.getMockImplementation() as (
        url: string,
        init?: RequestInit,
      ) => Promise<Response>;
      const json = (body: unknown) => Promise.resolve(Response.json(body));
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const { pathname } = new URL(url, 'http://localhost');
        if (pathname.endsWith(writePath) && init?.method === method) return write();
        if (pathname.endsWith('/users/me')) return json({ id: 'user-1', name: 'Alice' });
        if (pathname.endsWith('/ledgers/ledger-2/people')) return json([me, min, hua]);
        if (pathname.endsWith('/ledgers/ledger-2/settlement-summary')) {
          return json({
            people: [
              { person: me, net: 33000 },
              { person: min, net: -12000 },
              { person: hua, net: -21000 },
            ],
            suggestions: firstSaved ? suggestions.slice(1) : suggestions,
          });
        }
        if (pathname.endsWith('/ledgers/ledger-2/settlements')) {
          return json({
            items: [firstSaved ? { ...first, amount: 12500 } : first, second],
            page: 1,
            limit: 20,
            total: 2,
          });
        }
        if (pathname.endsWith('/ledger-groups'))
          return json([{ ledger: sharedLedger, people: [], settlementCount: 2 }]);
        if (url.includes('/ledgers?includeArchived=true')) return json([ledger, sharedLedger]);
        return base(url, init);
      });

      async function editSettlementRow(amount: string) {
        const row = (await screen.findByText(amount, undefined, WAIT)).closest('li');
        if (!row) throw new Error('找不到結清歷史列');
        await user.click(within(row).getByRole('button', { name: '更多操作' }));
        await user.click(screen.getByRole('menuitem', { name: '修改' }));
      }

      try {
        render(<App />);
        await user.click(await page().findByRole('button', { name: '借還' }, WAIT));
        await user.click(await page().findByRole('button', { name: tab }, WAIT));
        if (tab === '共享') {
          await user.click(await screen.findByRole('button', { name: '小明欠我 $120' }, WAIT));
        } else {
          await user.click(await screen.findByRole('button', { name: '旅行帳本' }, WAIT));
          await editSettlementRow('$120');
        }
        const firstAmount = await page().findByLabelText('金額', undefined, WAIT);
        expect(firstAmount).toHaveValue('120');
        if (tab === '歷史') {
          await user.clear(firstAmount);
          await user.type(firstAmount, '125');
        }
        const submit = page().getByRole('button', { name: tab === '共享' ? '新增' : '儲存' });
        await waitFor(() => expect(submit).toBeEnabled());
        await user.click(submit);
        await waitFor(() => expect(write).toHaveBeenCalledTimes(1));

        if (tab === '共享') {
          await user.click(screen.getByRole('button', { name: '小華欠我 $210' }));
        } else {
          await editSettlementRow('$210');
        }
        const secondAmount = page().getByLabelText('金額');
        expect(firstAmount).not.toBeInTheDocument();
        expect(secondAmount).toHaveValue('210');
        await user.clear(secondAmount);
        await user.type(secondAmount, '725');

        firstSaved = true;
        await act(async () => {
          resolveFirst(Response.json({}));
          await pending;
        });
        if (tab === '共享') {
          await waitFor(() =>
            expect(screen.queryByRole('button', { name: '小明欠我 $120' })).not.toBeInTheDocument(),
          );
          expect(screen.getByRole('button', { name: '小華欠我 $210' })).toHaveAttribute(
            'aria-expanded',
            'true',
          );
        } else {
          await screen.findByText('$125', undefined, WAIT);
        }
        expect(page().getByLabelText('金額')).toBe(secondAmount);
        expect(secondAmount).toHaveValue('725');
      } finally {
        resolveFirst(Response.json({}));
      }
    },
    15000,
  );

  it('keeps shared summary visible for viewers while hiding write buttons', async () => {
    const viewerLedger = { ...ledger, kind: 'SHARED', role: 'VIEWER' };
    const me = { id: 'person-me', name: 'Alice', userId: 'user-1', status: 'MEMBER' };
    const min = { id: 'person-min', name: '小明', userId: 'user-2', status: 'MEMBER' };
    fetchMock.mockImplementation((url: string) => {
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      if (url.endsWith('/users/me')) return json({ id: 'user-1', name: 'Alice' });
      if (url.endsWith('/ledgers/ledger-1/settlement-summary')) {
        return json({
          people: [
            { person: me, net: 1000 },
            { person: min, net: -1000 },
          ],
          suggestions: [{ fromPersonId: min.id, toPersonId: me.id, amount: 1000 }],
        });
      }
      if (url.includes('/transactions')) {
        return json({ items: [lunch], page: 1, limit: 20, total: 1 });
      }
      if (url.includes('/categories')) return json([expenseCategory]);
      if (url.includes('/accounts')) return json([account]);
      if (url.includes('/ledgers?includeArchived=true')) return json([viewerLedger]);
      if (url.endsWith('/ledgers')) return json([viewerLedger]);
      return json([viewerLedger]);
    });
    window.history.pushState({}, '', '/transactions?view=debts&tab=shared');
    render(<App />);

    expect(await screen.findByText('小明欠我 $10', undefined, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '淨額' })).not.toBeInTheDocument();
    expect(page().queryByRole('button', { name: '新增結清' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '小明欠我 $10' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '結清' })).not.toBeInTheDocument();
  });
});

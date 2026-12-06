import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';

vi.mock('./institution-logos/institution-logo-assets', () => ({
  institutionLogoAssets: {
    taishin: { url: '/fake.svg', tile: false },
    cathay: { url: '/fake-cathay.svg', tile: true },
  },
}));

/**
 * 帳戶頁的流程測試（SC-14）：從真實的 App 出發，只把 fetch 換成 mock。
 *
 * 重點放在「失敗之後畫面變成什麼樣」——成功路徑很難寫錯，錯誤路徑才是使用者
 * 真的會卡住的地方：名稱重複、帳戶已被交易引用、帳戶被刪光。
 */
describe('Accounts page', () => {
  const fetchMock = vi.fn();

  const cash = {
    id: 'acc-1',
    name: '現金',
    initialBalance: 0,
    balance: 380000,
    isTemporary: false,
    type: 'CASH',
    institutionId: null,
    institutionName: null,
    bankAccountLastDigits: null,
    creditCard: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    hasTransactions: true,
  };
  const card = {
    id: 'acc-2',
    name: '信用卡',
    initialBalance: -1200000,
    balance: -1200000,
    isTemporary: false,
    type: 'CREDIT_CARD',
    institutionId: 'other',
    institutionName: '其他',
    bankAccountLastDigits: null,
    creditCard: { statementDay: null, paymentDueDay: null },
    createdAt: '2026-10-02T00:00:00.000Z',
    hasTransactions: true,
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ledger.accessToken', 'jwt-abc');
    window.history.pushState({}, '', '/accounts');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /** 依路徑與方法回應；`write` 可覆寫 POST / PATCH / DELETE 的結果。 */
  function routeFetch(options: { accounts?: unknown[]; write?: () => Response } = {}) {
    const accounts = options.accounts ?? [cash, card];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/accounts/balance-trend')) {
        return Promise.resolve(jsonResponse(200, { months: [] }));
      }
      if (url.includes('/transactions/marked')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 10, total: 0 }));
      }
      if (url.includes('/counterparties?')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 100, total: 0 }));
      }
      if (url.includes('/ledger-groups?unpointed=true')) {
        return Promise.resolve(jsonResponse(200, []));
      }
      if (url.includes('/friend-requests?') || url.includes('/debt-proposals?')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 20, total: 0 }));
      }
      if (url.endsWith('/statistics') || url.includes('/statistics?')) {
        const ledgerId = url.split('/ledgers/')[1]?.split('/')[0] ?? 'ledger-1';
        return Promise.resolve(
          jsonResponse(200, {
            ledgerId,
            from: '2026-10-01',
            to: '2026-10-31',
            ledger: { income: 0, expense: 0, net: 0 },
            mine: { income: 0, expense: 0, net: 0 },
            expenseGroups: [],
            incomeGroups: [],
          }),
        );
      }
      if (url.includes('/accounts') && method !== 'GET') {
        return Promise.resolve(options.write?.() ?? jsonResponse(201, cash));
      }
      if (url.includes('/accounts')) {
        return Promise.resolve(jsonResponse(200, accounts));
      }
      return Promise.resolve(jsonResponse(200, []));
    });
  }

  const dialog = () => within(screen.getByRole('dialog'));
  const writeBody = (method: string) => {
    const call = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === method,
    );
    return call ? (JSON.parse((call[1] as RequestInit).body as string) as unknown) : undefined;
  };
  const bank = {
    ...cash,
    id: 'bank-a',
    name: '台新 A',
    type: 'BANK',
    institutionId: 'taishin',
    institutionName: '台新銀行',
    bankAccountLastDigits: '012345',
    createdAt: '2026-10-03T00:00:00.000Z',
  };

  it.each(['BANK', 'CREDIT_CARD'] as const)(
    'SC-AC10 requires an institution for %s',
    async (type) => {
      routeFetch();
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
      await user.type(dialog().getByLabelText('名稱'), '測試帳戶');
      await user.selectOptions(dialog().getByLabelText('種類'), type);
      const institution = dialog().getByRole('combobox', { name: '機構' });
      expect(institution).toBeRequired();
      expect(institution).toHaveAttribute('aria-required', 'true');
      expect(institution).toHaveAttribute('placeholder', '請選擇');
      expect(dialog().getByRole('button', { name: '新增' })).toBeDisabled();
      await user.click(institution);
      expect(within(dialog().getByRole('listbox')).getAllByRole('option').at(-1)).toHaveTextContent(
        '其他',
      );
      await user.click(dialog().getByRole('option', { name: '其他' }));
      expect(dialog().getByRole('button', { name: '新增' })).toBeEnabled();
    },
  );

  it('SC-AC10 leaves stored value institution optional and excludes other', async () => {
    routeFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '票證');
    await user.selectOptions(dialog().getByLabelText('種類'), 'STORED_VALUE');
    const institution = dialog().getByRole('combobox', { name: '機構' });
    expect(institution).not.toBeRequired();
    expect(dialog().getByRole('button', { name: '新增' })).toBeEnabled();
    await user.click(institution);
    expect(dialog().queryByRole('option', { name: '其他' })).not.toBeInTheDocument();
  });

  it('SC-AC10 lists other bank accounts individually without institution badges', async () => {
    routeFetch({
      accounts: [
        { ...bank, institutionId: 'other', institutionName: '其他', name: '銀行甲' },
        { ...bank, id: 'bank-b', institutionId: 'other', institutionName: '其他', name: '銀行乙' },
      ],
    });
    render(<App />);
    const banks = await screen.findByRole('region', { name: '銀行' });
    expect(within(banks).queryByRole('heading', { level: 4 })).not.toBeInTheDocument();
    expect(within(banks).queryByText('其他')).not.toBeInTheDocument();
    expect(within(banks).getAllByRole('list')).toHaveLength(2);
    expect(within(banks).getByText('銀行甲')).toBeInTheDocument();
    expect(within(banks).getByText('銀行乙')).toBeInTheDocument();
  });

  it('SC-IP10 combines the same id, shows API names, and falls back for missing logos', async () => {
    routeFetch({
      accounts: [
        bank,
        { ...bank, id: 'bank-b', name: '另一帳戶', createdAt: '2026-10-04T00:00:00.000Z' },
        {
          ...bank,
          id: 'post',
          name: '郵局存簿',
          institutionId: 'post',
          institutionName: '中華郵政',
          createdAt: '2026-10-05T00:00:00.000Z',
        },
        { ...bank, id: 'bank-c', name: '未分組', institutionId: 'other', institutionName: '其他' },
        cash,
        { ...cash, id: 'temp', type: null, isTemporary: true },
      ],
    });
    render(<App />);
    const banks = await screen.findByRole('region', { name: '銀行' });
    const headings = within(banks).getAllByRole('heading', { level: 4 });
    expect(headings).toHaveLength(2);
    expect(headings[0]).toHaveAccessibleName('台新銀行');
    expect(headings[1]).toHaveAccessibleName('中華郵政');
    expect(within(headings[0]!).getByAltText('')).toHaveAttribute('src', '/fake.svg');
    expect(within(headings[0]!.parentElement!).getAllByRole('listitem')).toHaveLength(2);
    expect(within(headings[1]!).getByText('中')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 4 })).toEqual(headings);
    expect(screen.getAllByAltText('')).toHaveLength(1);
    expect(screen.getByText('臨時帳戶')).toBeInTheDocument();
    expect(within(banks).queryByText(/812|700/)).not.toBeInTheDocument();
  });

  it('SC-IP10 displays 上海商銀 fallback with no logo', async () => {
    routeFetch({ accounts: [{ ...bank, institutionId: 'scsb', institutionName: '上海商銀' }] });
    render(<App />);
    const heading = await screen.findByRole('heading', { name: '上海商銀' });
    expect(within(heading).getByText('上')).toBeInTheDocument();
    expect(within(heading).queryByAltText('')).not.toBeInTheDocument();
  });

  it('SC-IP9 selects 812 with Enter and sends only the institution id', async () => {
    routeFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '薪轉戶');
    await user.selectOptions(dialog().getByLabelText('種類'), 'BANK');
    const input = dialog().getByRole('combobox', { name: '機構' });
    await user.type(input, '812');
    const list = dialog().getByRole('listbox');
    expect(within(list).getAllByRole('option')[0]).toHaveTextContent('812 台新銀行');
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('812 台新銀行');
    expect(dialog().queryByRole('listbox')).not.toBeInTheDocument();
    expect(writeBody('POST')).toBeUndefined();
    await user.click(dialog().getByRole('button', { name: '新增' }));
    expect(writeBody('POST')).toMatchObject({ institutionId: 'taishin' });
    expect(writeBody('POST')).not.toHaveProperty('institution');
    expect(writeBody('POST')).not.toHaveProperty('institutionName');
  });

  it('SC-IP9 restores the chosen value after an unmatched search and blur', async () => {
    routeFetch({ accounts: [bank] });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '編輯台新 A' }));
    const input = dialog().getByRole('combobox', { name: '機構' });
    await user.clear(input);
    await user.type(input, '我的銀行');
    expect(dialog().getByText('沒有符合的機構')).toBeInTheDocument();
    expect(dialog().queryByRole('option', { name: '沒有符合的機構' })).not.toBeInTheDocument();
    await user.tab();
    expect(input).toHaveValue('812 台新銀行');
    await user.click(dialog().getByRole('button', { name: '儲存' }));
    expect(writeBody('PATCH')).toMatchObject({ institutionId: 'taishin' });
    expect(JSON.stringify(writeBody('PATCH'))).not.toContain('我的銀行');
  });

  it.each([
    ['post', '700 中華郵政', ''],
    ['taishin', '812 台新銀行', '812 台新銀行'],
  ] as const)(
    'SC-IP9 filters credit card options and requires a compatible institution when switching %s',
    async (id, value, expected) => {
      routeFetch();
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
      await user.type(dialog().getByLabelText('名稱'), '新帳戶');
      await user.selectOptions(dialog().getByLabelText('種類'), 'BANK');
      await user.type(
        dialog().getByRole('combobox', { name: '機構' }),
        id === 'post' ? '700' : '812',
      );
      await user.click(dialog().getByRole('option', { name: value }));
      await user.selectOptions(dialog().getByLabelText('種類'), 'CREDIT_CARD');
      const input = dialog().getByRole('combobox', { name: '機構' });
      expect(input).toHaveValue(expected);
      await user.click(input);
      expect(dialog().queryByRole('option', { name: '700 中華郵政' })).not.toBeInTheDocument();
      expect(dialog().getByRole('option', { name: '美國運通' })).toBeInTheDocument();
      const submit = dialog().getByRole('button', { name: '新增' });
      if (id === 'post') {
        expect(submit).toBeDisabled();
        await user.click(submit);
        expect(writeBody('POST')).toBeUndefined();
      } else {
        await user.click(submit);
        expect(writeBody('POST')).toMatchObject({ institutionId: id });
      }
    },
  );

  it('SC-IP9 closes the options on the first Escape and the panel on the second', async () => {
    routeFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.selectOptions(dialog().getByLabelText('種類'), 'BANK');
    await user.type(dialog().getByRole('combobox', { name: '機構' }), '81');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: '新增帳戶' })).toBeInTheDocument();
    expect(dialog().queryByRole('listbox')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '新增帳戶' })).not.toBeInTheDocument();
  });

  it('SC-AT10 requires a type, exposes only the applicable fields, and submits card days including month end', async () => {
    routeFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '新卡');
    expect(dialog().getByLabelText('種類')).toHaveValue('');
    expect(dialog().getByLabelText('種類')).toBeRequired();
    expect(
      dialog()
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['請選擇', '現金', '銀行', '信用卡', '電子錢包／票證']);
    expect(dialog().getByRole('button', { name: '新增' })).toBeDisabled();
    expect(dialog().queryByLabelText('機構')).not.toBeInTheDocument();
    expect(dialog().queryByLabelText('結帳日')).not.toBeInTheDocument();
    expect(dialog().queryByLabelText('帳號末碼')).not.toBeInTheDocument();
    await user.selectOptions(dialog().getByLabelText('種類'), 'CREDIT_CARD');
    expect(dialog().getByLabelText('結帳日')).toHaveValue('');
    expect(dialog().getByLabelText('繳款日')).toHaveValue('');
    expect(dialog().getByLabelText('機構')).toBeInTheDocument();
    expect(dialog().queryByLabelText('帳號末碼')).not.toBeInTheDocument();
    await user.selectOptions(dialog().getByLabelText('結帳日'), '31');
    expect(dialog().getByLabelText('結帳日')).toHaveDisplayValue('月底');
    await user.selectOptions(dialog().getByLabelText('繳款日'), '15');
    await user.type(dialog().getByRole('combobox', { name: '機構' }), '812');
    await user.click(dialog().getByRole('option', { name: '812 台新銀行' }));
    await user.click(dialog().getByRole('button', { name: '新增' }));
    expect(writeBody('POST')).toEqual({
      name: '新卡',
      type: 'CREDIT_CARD',
      initialBalance: 0,
      institutionId: 'taishin',
      bankAccountLastDigits: null,
      creditCard: { statementDay: 31, paymentDueDay: 15 },
    });
  });

  it('SC-AT10 changes a card into a bank and clears hidden dates in PATCH', async () => {
    routeFetch({
      accounts: [
        {
          ...card,
          institutionId: 'taishin',
          institutionName: '台新銀行',
          creditCard: { statementDay: 31, paymentDueDay: 15 },
        },
      ],
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '編輯信用卡' }));
    expect(dialog().getByLabelText('結帳日')).toHaveValue('31');
    await user.selectOptions(dialog().getByLabelText('種類'), 'BANK');
    expect(dialog().queryByLabelText('結帳日')).not.toBeInTheDocument();
    expect(dialog().queryByLabelText('繳款日')).not.toBeInTheDocument();
    expect(dialog().getByLabelText('帳號末碼')).toBeInTheDocument();
    expect(dialog().getByLabelText('機構')).toHaveValue('812 台新銀行');
    await user.click(dialog().getByRole('button', { name: '儲存' }));
    expect(writeBody('PATCH')).toEqual({
      name: '信用卡',
      type: 'BANK',
      creditCard: null,
      institutionId: 'taishin',
      bankAccountLastDigits: null,
    });
  });

  it('SC-IP9 SC-IP10 preserves first-created group order and blocks clearing a bank institution', async () => {
    routeFetch({
      accounts: [
        { ...bank, id: 'bank-c', name: '台新 C', createdAt: '2026-10-05T00:00:00.000Z' },
        {
          ...bank,
          id: 'bank-b',
          name: '國泰 B',
          institutionId: 'cathay',
          institutionName: '國泰世華',
          bankAccountLastDigits: null,
          createdAt: '2026-10-04T00:00:00.000Z',
        },
        { ...card, name: '台新卡', institutionId: 'taishin', institutionName: '台新銀行' },
        bank,
        {
          ...bank,
          id: 'none',
          name: '未分組',
          institutionId: 'other',
          institutionName: '其他',
          bankAccountLastDigits: null,
          createdAt: '2026-10-06T00:00:00.000Z',
        },
      ],
    });
    const user = userEvent.setup();
    render(<App />);
    const banks = await screen.findByRole('region', { name: '銀行' });
    expect(
      within(banks)
        .getAllByRole('heading', { level: 4 })
        .map((node) => node.textContent),
    ).toEqual(['台新銀行', '國泰世華']);
    expect(
      within(banks)
        .getAllByRole('listitem')
        .map((node) => node.querySelector('[aria-label]')?.getAttribute('aria-label')),
    ).toEqual(['台新 A餘額', '台新 C餘額', '國泰 B餘額', '未分組餘額']);
    expect(
      within(screen.getByRole('region', { name: '信用卡' })).getByRole('heading', {
        name: '台新銀行',
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '現金' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '電子錢包／票證' })).not.toBeInTheDocument();
    expect(screen.queryByText(/小計/)).not.toBeInTheDocument();
    await user.click(within(banks).getByRole('button', { name: '編輯台新 A' }));
    expect(dialog().getByLabelText('機構')).toHaveValue('812 台新銀行');
    await user.click(dialog().getByRole('combobox', { name: '機構' }));
    await user.clear(dialog().getByRole('combobox', { name: '機構' }));
    await user.type(dialog().getByRole('combobox', { name: '機構' }), '國泰');
    await user.click(dialog().getByRole('option', { name: '013 國泰世華' }));
    expect(dialog().getByLabelText('機構')).toHaveValue('013 國泰世華');
    await user.click(dialog().getByRole('button', { name: '清除機構' }));
    expect(dialog().getByRole('button', { name: '儲存' })).toBeDisabled();
    await user.click(dialog().getByRole('button', { name: '儲存' }));
    expect(writeBody('PATCH')).toBeUndefined();
  });

  it('SC-AT18 preserves a pasted overlong value, blocks submission, and sends null on clear', async () => {
    routeFetch({ accounts: [bank, card] });
    const user = userEvent.setup();
    render(<App />);
    const editBank = await screen.findByRole('button', { name: '編輯台新 A' });
    const bankRow = within(editBank.closest('li')!);
    expect(bankRow.queryByText(/末碼/)).not.toBeInTheDocument();
    expect(bankRow.queryByText(/012345/)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: '信用卡' })).queryByText(/末碼/),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '編輯台新 A' }));
    const input = dialog().getByLabelText('帳號末碼');
    expect(input).not.toHaveAttribute('maxLength');
    expect(input).toHaveAttribute('inputmode', 'numeric');
    expect(input).toHaveValue('012345');
    await user.clear(input);
    await user.paste('01234567890123');
    expect(input).toHaveValue('01234567890123');
    expect(dialog().getByText('請輸入 5～6 碼半形數字。')).toBeInTheDocument();
    expect(dialog().getByRole('button', { name: '儲存' })).toBeDisabled();
    await user.click(dialog().getByRole('button', { name: '儲存' }));
    expect(writeBody('PATCH')).toBeUndefined();
    await user.clear(input);
    await user.click(dialog().getByRole('button', { name: '儲存' }));
    expect(writeBody('PATCH')).toMatchObject({ bankAccountLastDigits: null });
  });

  it('clears bank-only fields when editing to cash, and omits card details on non-card POST', async () => {
    routeFetch({ accounts: [bank] });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: '編輯台新 A' }));
    await user.selectOptions(dialog().getByLabelText('種類'), 'CASH');
    expect(dialog().queryByLabelText('機構')).not.toBeInTheDocument();
    expect(dialog().queryByLabelText('帳號末碼')).not.toBeInTheDocument();
    await user.click(dialog().getByRole('button', { name: '儲存' }));
    expect(writeBody('PATCH')).toEqual({
      name: '台新 A',
      type: 'CASH',
      institutionId: null,
      bankAccountLastDigits: null,
      creditCard: null,
    });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '電子票證');
    await user.selectOptions(dialog().getByLabelText('種類'), 'STORED_VALUE');
    expect(dialog().getByLabelText('機構')).toBeInTheDocument();
    expect(dialog().queryByLabelText('帳號末碼')).not.toBeInTheDocument();
    expect(dialog().queryByLabelText('結帳日')).not.toBeInTheDocument();
    await user.click(dialog().getByRole('button', { name: '新增' }));
    expect(writeBody('POST')).toEqual({
      name: '電子票證',
      type: 'STORED_VALUE',
      initialBalance: 0,
      institutionId: null,
      bankAccountLastDigits: null,
    });
  });

  it('hides card dates on the accounts page even when both are set', async () => {
    routeFetch({
      accounts: [{ ...card, creditCard: { statementDay: 2, paymentDueDay: 15 } }],
    });
    render(<App />);
    const editButton = await screen.findByRole('button', { name: `編輯${card.name}` });
    expect(within(editButton.closest('li')!).queryByText(/結帳日|繳款日/)).not.toBeInTheDocument();
  });

  it('lists accounts with their balances, negatives marked', async () => {
    routeFetch();

    render(<App />);

    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('現金')).toBeInTheDocument();
    expect(within(items[0]!).getByText('$3,800')).toBeInTheDocument();
    // 信用卡欠款是負的，且要一眼看得出來。
    const balance = within(items[1]!).getByLabelText('信用卡餘額');
    expect(balance).toHaveTextContent('-$12,000');
    expect(balance.className).toMatch(/negative/);
  });

  it('shows a used temporary account by its fixed name without edit or delete actions', async () => {
    const temporary = {
      id: 'acc-temp',
      name: '臨時帳戶 2',
      initialBalance: 0,
      balance: 5000,
      isTemporary: true,
      type: null,
      institutionId: null,
      institutionName: null,
      bankAccountLastDigits: null,
      creditCard: null,
      createdAt: '2026-10-03T00:00:00.000Z',
      hasTransactions: true,
    };
    const emptyTemporary = {
      ...temporary,
      id: 'acc-temp-empty',
      hasTransactions: false,
    };
    routeFetch({ accounts: [cash, card, temporary, emptyTemporary] });

    render(<App />);

    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(within(items[0]!).getByText('現金')).toBeInTheDocument();
    expect(within(items[1]!).getByText('信用卡')).toBeInTheDocument();
    expect(within(items[2]!).getByText('臨時帳戶')).toBeInTheDocument();
    expect(within(items[2]!).getByLabelText('臨時帳戶餘額')).toHaveTextContent('$50');
    expect(within(items[2]!).queryByRole('button', { name: /編輯|刪除/ })).not.toBeInTheDocument();
    expect(screen.queryByText('臨時帳戶 2')).not.toBeInTheDocument();
  });

  it('tells the user to keep an account when the list is empty', async () => {
    routeFetch({ accounts: [] });

    render(<App />);

    expect(await screen.findByText(/至少保留一個帳戶才能記帳/)).toBeInTheDocument();
  });

  it('creates an account and closes the dialog', async () => {
    const user = userEvent.setup();
    routeFetch();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '國泰世華');
    await user.selectOptions(dialog().getByLabelText('種類'), 'BANK');
    await user.type(dialog().getByRole('combobox', { name: '機構' }), '其他');
    await user.click(dialog().getByRole('option', { name: '其他' }));
    await user.click(dialog().getByRole('button', { name: '新增' }));

    // 成功就關閉；列表由 react-query 自動重取。
    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    const posted = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    const body = JSON.parse((posted?.[1] as RequestInit).body as string) as Record<string, unknown>;
    expect(body.name).toBe('國泰世華');
  });

  it('parses a negative decimal opening balance into cents', async () => {
    const user = userEvent.setup();
    routeFetch();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '信用卡');
    await user.selectOptions(dialog().getByLabelText('種類'), 'CREDIT_CARD');
    await user.type(dialog().getByRole('combobox', { name: '機構' }), '其他');
    await user.click(dialog().getByRole('option', { name: '其他' }));
    const openingBalance = dialog().getByLabelText('初始餘額');
    await user.clear(openingBalance);
    await user.paste('-1,234.56');
    await user.click(dialog().getByRole('button', { name: '新增' }));

    const posted = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    const body = JSON.parse((posted?.[1] as RequestInit).body as string) as Record<string, unknown>;
    expect(body.initialBalance).toBe(-123456);
  });

  it('renames without offering the initial balance', async () => {
    const user = userEvent.setup();
    routeFetch({ write: () => jsonResponse(200, { ...cash, name: '零錢包' }) });

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '編輯現金' }));

    // 初始餘額是建立當下的歷史事實，編輯時不該出現——顯示它等於暗示可以改。
    expect(dialog().queryByLabelText('初始餘額')).not.toBeInTheDocument();

    await user.clear(dialog().getByLabelText('名稱'));
    await user.type(dialog().getByLabelText('名稱'), '零錢包');
    await user.click(dialog().getByRole('button', { name: '儲存' }));

    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    const patched = fetchMock.mock.calls.find(
      (call) => (call[1] as RequestInit | undefined)?.method === 'PATCH',
    );
    const body = JSON.parse((patched?.[1] as RequestInit).body as string) as Record<
      string,
      unknown
    >;
    // 初始餘額不送；空的選填資料以 null 明確清除。
    expect(body).toEqual({
      name: '零錢包',
      type: 'CASH',
      institutionId: null,
      bankAccountLastDigits: null,
      creditCard: null,
    });
  });

  it('never shows the initial balance in the list', async () => {
    routeFetch();

    render(<App />);

    // 初始餘額是建立當下的歷史資料，兩者都不該出現在列表上。
    const items = await screen.findAllByRole('listitem');
    expect(within(items[0]!).queryByText(/初始/)).not.toBeInTheDocument();
    expect(within(items[1]!).queryByText(/初始/)).not.toBeInTheDocument();
  });

  it('keeps the dialog open and shows why when the name is taken', async () => {
    const user = userEvent.setup();
    routeFetch({
      write: () =>
        jsonResponse(409, {
          statusCode: 409,
          errorCode: 'ACCOUNT_NAME_TAKEN',
          message: 'An account with this name already exists.',
        }),
    });

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '新增帳戶' }));
    await user.type(dialog().getByLabelText('名稱'), '現金');
    await user.selectOptions(dialog().getByLabelText('種類'), 'CASH');
    await user.click(dialog().getByRole('button', { name: '新增' }));

    // 彈窗留著、輸入留著——關掉的話使用者剛打的字就沒了，也多半沒看到錯誤。
    // 訊息是 errorCode 對照出來的中文，不是後端原文。
    expect(await dialog().findByRole('alert')).toHaveTextContent('已經有帳戶在用');
    expect(dialog().getByLabelText('名稱')).toHaveValue('現金');
  });

  it('sends nothing when the delete is cancelled', async () => {
    const user = userEvent.setup();
    routeFetch();

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '刪除現金' }));
    await user.click(dialog().getByRole('button', { name: '取消' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const wrote = fetchMock.mock.calls.some(
      (call) => (call[1] as RequestInit | undefined)?.method === 'DELETE',
    );
    expect(wrote).toBe(false);
  });

  it('explains a rejected delete and leaves the account in place', async () => {
    const user = userEvent.setup();
    routeFetch({
      write: () =>
        jsonResponse(409, {
          statusCode: 409,
          errorCode: 'ACCOUNT_IN_USE',
          message: 'Cannot delete an account that transactions reference.',
        }),
    });

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '刪除現金' }));
    await user.click(dialog().getByRole('button', { name: '刪除' }));

    // 409 是按下確認之後才發生的，所以訊息必須留在彈窗裡。
    expect(await dialog().findByRole('alert')).toHaveTextContent('已經有交易在用');
    expect(screen.getByRole('button', { name: '編輯現金' })).toBeInTheDocument();
  });

  it('toggles the create form open and closed from the same button', async () => {
    const user = userEvent.setup();
    routeFetch();

    render(<App />);

    // 新增改成往下展開（phase-2h §4.7、SC-30）：按鈕與表單是同一個開關，
    // 所以 aria-expanded 必須跟著變——少了它，鍵盤與螢幕閱讀器使用者按下去
    // 只會聽到「按鈕」，不知道下面已經多出一張表單。
    const toggle = await screen.findByRole('button', { name: '新增帳戶' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(toggle);

    expect(screen.getByRole('dialog', { name: '新增帳戶' })).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await user.click(toggle);

    expect(screen.queryByRole('dialog', { name: '新增帳戶' })).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes the right panel and returns focus after a successful create', async () => {
    const user = userEvent.setup();
    routeFetch();

    render(<App />);

    // SC-42.4：建立成功要收起右側欄，並把焦點送回「新增帳戶」。焦點掉回
    // document.body 的話，鍵盤使用者接不下去。
    const toggle = await screen.findByRole('button', { name: '新增帳戶' });
    await user.click(toggle);
    await user.type(dialog().getByLabelText('名稱'), '國泰世華');
    await user.selectOptions(dialog().getByLabelText('種類'), 'BANK');
    await user.type(dialog().getByRole('combobox', { name: '機構' }), '其他');
    await user.click(dialog().getByRole('option', { name: '其他' }));
    await user.click(dialog().getByRole('button', { name: '新增' }));

    await vi.waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '新增帳戶' })).not.toBeInTheDocument();
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
  });

  it('edits an existing account in a modal, not the panel', async () => {
    const user = userEvent.setup();
    routeFetch();
    // jsdom 的 showModal 替身由 src/test/setup.ts 安裝；這裡包一層 spy 只為了數次數。
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');

    render(<App />);

    await user.click(await screen.findByRole('button', { name: '編輯現金' }));

    // 編輯針對某一列，維持小視窗（§4.7）。`showModal` 被呼叫就代表走的是 modal
    // 那條路——往下展開的面板用的是 `show()`。
    expect(screen.getByRole('dialog', { name: '編輯帳戶' })).toBeInTheDocument();
    expect(showModal).toHaveBeenCalled();
  });
});

/**
 * 任務 4.4：帳戶被刪光時，記帳表單不能是一個「送出必定 400」的空下拉。
 */
describe('Transaction form without any account', () => {
  const fetchMock = vi.fn();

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

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('points the user at the accounts page instead of an empty select', async () => {
    const ledger = {
      id: 'ledger-1',
      name: '我的帳本',
      currency: 'TWD',
      archivedAt: null,
      role: 'OWNER',
    };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/accounts/balance-trend')) {
        return Promise.resolve(jsonResponse(200, { months: [] }));
      }
      if (url.includes('/transactions/marked')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 10, total: 0 }));
      }
      if (url.includes('/counterparties?')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 100, total: 0 }));
      }
      if (url.includes('/ledger-groups?unpointed=true')) {
        return Promise.resolve(jsonResponse(200, []));
      }
      if (url.includes('/friend-requests?') || url.includes('/debt-proposals?')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 20, total: 0 }));
      }
      if (url.includes('/statistics?')) {
        return Promise.resolve(
          jsonResponse(200, {
            ledgerId: ledger.id,
            from: '2026-10-01',
            to: '2026-10-31',
            ledger: { income: 0, expense: 0, net: 0 },
            mine: { income: 0, expense: 0, net: 0 },
            expenseGroups: [],
            incomeGroups: [],
          }),
        );
      }
      if (url.includes('/accounts')) {
        return Promise.resolve(jsonResponse(200, []));
      }
      if (url.includes('/transactions')) {
        return Promise.resolve(jsonResponse(200, { items: [], page: 1, limit: 20, total: 0 }));
      }
      if (url.includes('/categories')) {
        return Promise.resolve(jsonResponse(200, []));
      }
      return Promise.resolve(jsonResponse(200, [ledger]));
    });

    render(<App />);

    expect(await screen.findByText(/記帳前要先有一個帳戶/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '前往新增帳戶' })).toHaveAttribute('href', '/accounts');
    // 沒有帳戶下拉，也就沒有「選不到東西還能按送出」的狀態。
    expect(screen.queryByRole('combobox', { name: '帳戶' })).not.toBeInTheDocument();
  });
});

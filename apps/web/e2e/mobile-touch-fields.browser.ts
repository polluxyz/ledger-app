import { fileURLToPath } from 'node:url';
import type {
  Account,
  AssistantTurnRequest,
  AssistantTurnResponse,
  DebtEntry,
  StatisticsEntries,
  StatisticsEntry,
  Transaction,
  TransactionDraft,
} from '@ledger/shared';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  fictionalDraft,
  fictionalLedger,
  fictionalLedgerRead,
} from '../src/test/mobile-assistant-fixtures';
import {
  exerciseDesktopAssistantChat,
  exerciseDesktopDraftRetype,
  TWO_MEALS_TEXT,
} from './desktop-assistant-scenarios';
import {
  closeInstitutionFormWithEscape,
  expectDeleteConfirmationLayers,
  expectInstitutionHighlight,
  expectInstitutionSelection,
} from './mobile-touch-expectations';

const origin = 'http://ledger-offline.test';
const cors = { 'Access-Control-Allow-Origin': origin };
const dist = new URL('../dist/', import.meta.url);
const cash: Account = {
  id: 'fictional-cash',
  name: '現金',
  type: 'CASH',
  initialBalance: 0,
  balance: 0,
  isTemporary: false,
  hasTransactions: false,
  institutionId: null,
  institutionName: null,
  bankAccountLastDigits: null,
  creditCard: null,
  createdAt: fictionalLedger.createdAt,
};
const accounts = [cash, { ...cash, id: 'fictional-other-cash', name: '備用現金' }];
const categories = Array.from({ length: 16 }, (_, index) => ({
  id: `category-${index}`,
  name: `測試分類 ${index + 1}`,
  type: 'EXPENSE',
  icon: null,
  sortOrder: index,
}));
const counterparty = {
  id: 'fictional-party',
  name: '測試對象',
  displayName: '測試對象',
  balance: 2500,
  totalBalance: 2500,
  ledgerParts: [],
  askMerge: false,
  link: null,
  createdAt: fictionalLedger.createdAt,
  updatedAt: fictionalLedger.createdAt,
};
const transaction: Transaction = {
  id: 'fictional-transaction',
  type: 'EXPENSE',
  amount: 2500,
  date: fictionalLedger.createdAt,
  title: '測試支出',
  note: null,
  account: { id: 'fictional-cash', name: '現金' },
  category: categories[0]!,
  toAccount: null,
  creator: { id: 'fictional-user', name: '我' },
  debt: null,
  split: null,
  payer: null,
  ledgerSplit: null,
  settlement: null,
  accountPending: false,
  differenceOfId: null,
  difference: null,
  merge: null,
  marked: false,
  createdAt: fictionalLedger.createdAt,
};
const debtEntry: DebtEntry = {
  id: 'fictional-debt',
  counterpartyId: counterparty.id,
  kind: 'LEND',
  delta: 2500,
  date: fictionalLedger.createdAt,
  note: null,
  transactionId: 'fictional-debt-transaction',
  recorded: {
    ledgerId: fictionalLedger.id,
    accountId: 'fictional-cash',
    title: '測試借出',
    categoryId: null,
    categoryIcon: null,
  },
  splitId: null,
  settlesEntryId: null,
  difference: null,
  merge: null,
  balanceAfter: 2500,
  sync: 'NONE',
  paired: false,
  createdAt: fictionalLedger.createdAt,
  updatedAt: fictionalLedger.createdAt,
};
const ledgerPeople = [
  { id: 'person-me', name: '我', userId: 'fictional-user', status: 'MEMBER' },
  { id: 'person-one', name: '共用成員', userId: null, status: 'GUEST' },
  { id: 'person-two', name: '共用訪客', userId: null, status: 'GUEST' },
];

/** 從本機建置產物載入網頁，所有寫入只回傳虛構結果。 */
async function mockLedger(page: Page, theme: 'light' | 'dark' = 'light', shared = false) {
  const writes: unknown[] = [];
  let failNext = false;
  await page.addInitScript((theme) => {
    localStorage.setItem('ledger.accessToken', 'fictional-token');
    localStorage.setItem('ledger.theme', theme);
  }, theme);
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) {
      const path = url.pathname.slice('/api'.length);
      const headers = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': '*',
      };
      const method = route.request().method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (method === 'POST' && path.endsWith('/transactions')) {
        writes.push(route.request().postDataJSON());
        if (failNext) {
          failNext = false;
          return route.fulfill({ status: 400, json: { message: '測試寫入失敗' }, headers });
        }
        return route.fulfill({ status: 201, json: { id: 'fictional-written' }, headers });
      }
      if (method === 'DELETE' && /^\/ledgers\/[^/]+\/transactions\/[^/]+$/.test(path)) {
        writes.push({ method, path });
        return route.fulfill({ status: 204, headers });
      }
      if (method === 'POST' && path === '/debt-entries') {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ status: 201, json: { counterparty }, headers });
      }
      if (method === 'POST' && path === '/accounts') {
        const body: unknown = route.request().postDataJSON();
        writes.push(body);
        return route.fulfill({
          status: 201,
          json: {
            ...cash,
            ...(body && typeof body === 'object' ? body : {}),
            id: 'fictional-new-account',
          },
          headers,
        });
      }
      if (path === '/accounts') return route.fulfill({ json: accounts, headers });
      if (path === '/counterparties') {
        const search = url.searchParams.get('q');
        const items = !search || counterparty.displayName.includes(search) ? [counterparty] : [];
        return route.fulfill({ json: { items, total: items.length, page: 1, limit: 50 }, headers });
      }
      if (path === `/counterparties/${counterparty.id}`)
        return route.fulfill({ json: counterparty, headers });
      if (path === `/counterparties/${counterparty.id}/entries`) {
        return route.fulfill({
          json: { items: [debtEntry], total: 1, page: 1, limit: 20 },
          headers,
        });
      }
      if (path.endsWith('/transactions')) {
        return route.fulfill({
          json: { items: [transaction], total: 1, page: 1, limit: 20 },
          headers,
        });
      }
      const json =
        path === '/ledgers'
          ? [{ ...fictionalLedger, kind: shared ? 'SHARED' : 'PERSONAL' }]
          : path.endsWith('/categories')
            ? categories
            : path.endsWith('/people')
              ? ledgerPeople
              : path.endsWith('/record-defaults')
                ? { accountId: 'fictional-cash', ledgerId: fictionalLedger.id }
                : fictionalLedgerRead(path);
      return route.fulfill({ json, headers });
    }
    if (url.origin !== origin) return route.abort();
    const asset = url.pathname.startsWith('/assets/') || url.pathname === '/theme-init.js';
    return route.fulfill({
      path: fileURLToPath(new URL(asset ? url.pathname.slice(1) : 'index.html', dist)),
    });
  });
  return { writes, failNextWrite: () => (failNext = true) };
}

async function expectFits(panel: Locator, width: number, height: number) {
  await expect(panel).toBeVisible();
  expect(await panel.boundingBox()).toMatchObject({ x: 0, y: 0, width, height });
  expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  const actions = panel.locator('[data-touch-actions]').first();
  const dock = await actions.boundingBox();
  expect(dock!.y + dock!.height).toBeLessThanOrEqual(height);
  expect((await actions.locator('button').first().boundingBox())!.height).toBeGreaterThanOrEqual(
    44,
  );
}

async function openDesktopAssistant(page: Page, path = '/transactions') {
  await page.setViewportSize({ width: 1280, height: 760 });
  await mockLedger(page);
  await page.goto(`${origin}${path}`);
  const toggle = page.getByRole('button', { name: /^AI 記帳/ });
  const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
  return { toggle, assistant, field: assistant.getByRole('textbox', { name: '記帳或查詢' }) };
}

test('桌機側欄展開首幀即可輸入，游標停在首字後', async ({ page }) => {
  const { toggle, field } = await openDesktopAssistant(page);
  const column = page.locator('[data-registered]');
  await column.evaluate((panel) => {
    const observer = new MutationObserver(() => {
      if (!panel.hasAttribute('data-open')) return;
      const transition = panel
        .getAnimations()
        .find(
          (entry): entry is CSSTransition =>
            entry instanceof CSSTransition && entry.transitionProperty === 'width',
        );
      if (!transition) throw new Error('沒有右側欄寬度動畫');
      transition.pause();
      transition.currentTime = 0;
      observer.disconnect();
    });
    observer.observe(panel, { attributes: true, attributeFilter: ['data-open'] });
  });
  await toggle.press('Enter');
  await expect(field).toBeFocused();
  const frame = await column.evaluate((panel) => {
    const transition = panel
      .getAnimations()
      .find((entry) => entry instanceof CSSTransition && entry.transitionProperty === 'width');
    return {
      width: panel.getBoundingClientRect().width,
      time: transition?.currentTime,
      duration: transition?.effect?.getTiming().duration,
    };
  });
  expect(frame.time).toBe(0);
  expect(frame.duration).toBe(240);
  expect(frame.width).toBeGreaterThanOrEqual(1);
  await page.keyboard.insertText('早');
  await expect(field).toHaveValue('早');
  expect(await field.evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(1);
  await page.keyboard.insertText('餐');
  await expect(field).toHaveValue('早餐');
});

for (const composing of [false, true]) {
  test(`桌機匯入 403 保留輸入、游標及焦點（組字=${composing}）`, async ({ page }) => {
    const { toggle, field } = await openDesktopAssistant(page);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/import-batches?**', async (route) => {
      await pending;
      await route.fulfill({
        status: 403,
        json: { errorCode: 'IMPORT_NOT_OPEN' },
        headers: cors,
      });
    });
    const requested = page.waitForRequest((request) => request.url().includes('/import-batches?'));
    await toggle.press('Enter');
    await requested;
    const original = await field.elementHandle();
    const ime = composing ? await page.context().newCDPSession(page) : null;
    try {
      if (ime) {
        await ime.send('Input.imeSetComposition', {
          text: '早',
          selectionStart: 1,
          selectionEnd: 1,
        });
      } else {
        await page.keyboard.insertText('早');
      }
      await expect(field).toHaveValue('早');
    } finally {
      release();
    }
    await expect(page.getByRole('status').filter({ hasText: '匯入尚未開放' })).toBeVisible();
    await expect(field).toBeFocused();
    expect(await field.evaluate((element, previous) => element === previous, original)).toBe(true);
    expect(await field.evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(1);
    if (ime) await ime.send('Input.insertText', { text: '早' });
    await page.keyboard.insertText(TWO_MEALS_TEXT.slice(1));
    await expect(field).toHaveValue(TWO_MEALS_TEXT);
  });
}

test('桌機首頁助手聚焦輸入，收起再開保留原句和錯誤', async ({ page }) => {
  const { toggle, assistant, field } = await openDesktopAssistant(page, '/');
  await page.route('**/ai/assistant-turns', (route) =>
    route.fulfill({
      status: 503,
      json: { errorCode: 'AI_UNAVAILABLE' },
      headers: cors,
    }),
  );
  const toolbarHeight = () =>
    toggle.evaluate((element) => {
      let ancestor = element.parentElement;
      while (ancestor && getComputedStyle(ancestor).position !== 'sticky') {
        ancestor = ancestor.parentElement;
      }
      if (!ancestor) throw new Error('找不到固定在頁面上方的工具列');
      return ancestor.getBoundingClientRect().height;
    });
  const height = await toolbarHeight();
  await toggle.click();
  await expect(field).toBeFocused();
  expect(await toolbarHeight()).toBe(height);
  await page.keyboard.insertText('早餐 60 現金');
  await page.keyboard.press('Enter');
  const error = assistant.getByText('AI 暫時沒有回應，請稍後再試。');
  const announcement = page
    .getByRole('status')
    .filter({ hasText: 'AI 暫時沒有回應，請稍後再試。' });
  await expect(error).toBeVisible();
  expect(await toolbarHeight()).toBe(height);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(announcement).toHaveAttribute('aria-live', 'polite');
  await expect(toggle).toHaveAttribute('data-error', 'true');
  await toggle.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('早餐 60 現金');
  await expect(error).toBeVisible();
  expect(await toolbarHeight()).toBe(height);
});

test('桌機交易頁以鍵盤切換草稿類型、核對及確認入帳', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await mockLedger(page);
  const drafts: TransactionDraft[] = [
    { ...fictionalDraft, title: '早餐', amount: 6000, categoryId: categories[0]!.id },
    { ...fictionalDraft, title: '午餐', amount: 12000, categoryId: categories[0]!.id },
  ];
  const writes: unknown[] = [];
  const saved: Transaction[] = [];
  await page.route('**/ledgers/*/transactions*', async (route) => {
    const method = route.request().method();
    if (method === 'POST') {
      const body = route.request().postDataJSON() as Pick<Transaction, 'title' | 'amount'>;
      writes.push(body);
      const written = { ...transaction, ...body, id: 'fictional-written' };
      saved.push(written);
      return route.fulfill({ status: 201, json: written, headers: cors });
    }
    if (method !== 'GET') return route.fallback();
    return route.fulfill({
      json: { items: saved, total: saved.length, page: 1, limit: 20 },
      headers: cors,
    });
  });
  await page.route('**/ai/assistant-turns', async (route) => {
    await route.fulfill({
      json: {
        kind: 'DRAFTS',
        drafts,
        hasOtherRequest: false,
        skippedReadOnlyCount: 0,
      } satisfies AssistantTurnResponse,
      headers: cors,
    });
  });
  await page.route('**/ai/parse-transaction', (route) =>
    route.fulfill({
      json: { drafts: [{ ...drafts[0], type: 'INCOME', categoryId: null }, drafts[1]] },
      headers: cors,
    }),
  );
  await page.goto(origin);
  await exerciseDesktopDraftRetype(page, fictionalLedger.id);
  expect(writes).toEqual([expect.objectContaining({ title: '午餐', amount: 12000 })]);
  expect(saved.filter((record) => record.title === '早餐')).toHaveLength(0);
});

test('桌機交易頁以鍵盤查詢、追問及查看明細，指令不寫入帳本', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  const { writes } = await mockLedger(page);
  const makeQuery = (month: string): AssistantTurnResponse => ({
    kind: 'QUERY',
    ledgerId: fictionalLedger.id,
    from: `${month}-01`,
    to: `${month}-30`,
    perspective: 'LEDGER',
    direction: 'EXPENSE',
    categoryIds: [categories[0]!.id],
    includeUncategorized: false,
  });
  const responses: Record<string, AssistantTurnResponse> = {
    這個月吃飯花多少: makeQuery('2026-12'),
    那上個月呢: makeQuery('2026-11'),
    怎麼撤銷上次匯入: { kind: 'HELP', code: 'IMPORT_HISTORY' },
    推薦一部電影: { kind: 'OUT_OF_SCOPE' },
    '午餐 120': {
      kind: 'DRAFTS',
      drafts: [{ ...fictionalDraft, amount: 12000, categoryId: categories[0]!.id }],
      hasOtherRequest: false,
      skippedReadOnlyCount: 0,
    },
    全部入帳: { kind: 'ENTRY_ACTION', action: 'CONFIRM' },
    撤銷上次匯入: { kind: 'ENTRY_ACTION', action: 'UNDO' },
    全部刪除: { kind: 'ENTRY_ACTION', action: 'DELETE' },
  };
  await page.route('**/ai/assistant-turns', (route) => {
    const { text } = route.request().postDataJSON() as AssistantTurnRequest;
    return route.fulfill({ json: responses[text] ?? { kind: 'UNCLEAR' }, headers: cors });
  });
  const entries: StatisticsEntry[] = Array.from({ length: 6 }, (_, index) => ({
    date: `2026-12-0${index + 1}`,
    title: `本月餐飲 ${index + 1}`,
    category: categories[0]!,
    groupKind: 'CATEGORY',
    direction: 'EXPENSE',
    amount: (index + 1) * 10000,
    transactionId: `fictional-meal-${index + 1}`,
  }));
  await page.route('**/statistics/entries?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const priorMonth = params.get('from') === '2026-11-01';
    const all = priorMonth ? [{ ...entries[0]!, title: '上月餐飲 1', amount: 25000 }] : entries;
    const offset = Number(params.get('offset') ?? 0);
    const limit = Number(params.get('limit') ?? 5);
    const expense = priorMonth ? 25000 : 210000;
    const totals = { expense, income: 0, net: -expense };
    return route.fulfill({
      json: {
        totals: { ledger: totals, mine: totals },
        count: all.length,
        entries: all.slice(offset, offset + limit),
        nextOffset: offset + limit < all.length ? offset + limit : null,
        version: '0'.repeat(64),
      } satisfies StatisticsEntries,
      headers: cors,
    });
  });
  await page.route('**/transactions/fictional-meal-6', (route) =>
    route.fulfill({
      json: { ...transaction, id: 'fictional-meal-6', title: '本月餐飲 6', amount: 60000 },
      headers: cors,
    }),
  );
  await page.goto(origin);
  await exerciseDesktopAssistantChat(page);
  expect(writes).toHaveLength(0);
});

async function openNewTransaction(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '新增交易', exact: true }).click();
  const panel = page.locator('dialog[data-touch-panel]:modal');
  await expect(panel).toBeVisible();
  return panel;
}

test('短畫面的分類清單浮動、可捲到末項，Esc 優先收清單', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 420 });
  await mockLedger(page);
  const panel = await openNewTransaction(page);
  const field = panel.getByRole('combobox', { name: '分類', exact: true });
  const list = panel.getByRole('listbox', { name: '分類', exact: true });
  const beneath = panel.getByLabel('帳戶', { exact: true });
  await field.scrollIntoViewIfNeeded();
  const before = await beneath.boundingBox();
  await field.click();
  await expect(list).toBeVisible();
  await expect(list).toHaveAttribute('data-side', 'above');
  await expect(list).toHaveCSS('position', 'fixed');
  await expect(list).toHaveCSS('border-radius', '12px');
  expect(await beneath.boundingBox()).toEqual(before);
  expect(
    await list.evaluate((element) => element.scrollHeight - element.clientHeight),
  ).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(panel).toBeVisible();
  await expect(field).toBeFocused();
  await field.click();
  await list.getByRole('option', { name: '測試分類 16', exact: true }).click();
  await expect(field).toHaveText('測試分類 16');
  await field.click();
  const selected = list.getByRole('option', { name: '測試分類 16', exact: true });
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(() => selected.evaluate((element) => getComputedStyle(element, '::after').width))
    .toBe('6px');
  await panel.locator('[data-touch-header] h2').click();
  await expect(list).toBeHidden();
});

test('寫入錯誤保留欄位，重試成功後才顯示提示', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 540 });
  const { writes, failNextWrite } = await mockLedger(page);
  const panel = await openNewTransaction(page);
  const amount = panel.getByLabel('金額', { exact: true });
  await amount.fill('123');
  await panel.getByRole('combobox', { name: '分類' }).click();
  await panel.getByRole('option', { name: '測試分類 1', exact: true }).click();
  await panel.getByLabel('帳戶', { exact: true }).selectOption('fictional-cash');
  const submit = panel.locator('[data-touch-actions] button[type=submit]');
  failNextWrite();
  await submit.evaluate((button: HTMLButtonElement) => {
    button.form?.requestSubmit(button);
    button.form?.requestSubmit(button);
  });
  const error = panel.getByRole('alert').filter({ hasText: '測試寫入失敗' });
  await expect(error).toBeFocused();
  await expect(amount).toHaveValue('123');
  await expect(panel.getByText('已新增，可繼續記帳')).toHaveCount(0);
  await submit.click();
  await expect(panel.getByText('已新增，可繼續記帳')).toBeVisible();
  await expect(amount).toHaveValue('');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
});

for (const width of [320, 390, 430, 900]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`${width}px ${theme} 滿版表單及下拉尺寸`, async ({ page }) => {
      await page.setViewportSize({ width, height: 690 });
      await mockLedger(page, theme);
      const panel = await openNewTransaction(page);
      await expectFits(panel, width, 690);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const date = panel.getByLabel('日期', { exact: true });
      const category = panel.getByRole('combobox', { name: '分類', exact: true });
      await expect(date).toHaveAttribute('type', 'date');
      expect(
        Math.abs((await date.boundingBox())!.y - (await category.boundingBox())!.y),
      ).toBeLessThan(3);
      await category.click();
      const list = panel.getByRole('listbox', { name: '分類' });
      const [anchor, popup] = [await category.boundingBox(), await list.boundingBox()];
      expect(popup!.x).toBeCloseTo(anchor!.x);
      expect(popup!.width).toBeCloseTo(anchor!.width);
      const option = list.getByRole('option').first();
      await expect(option).toHaveCSS('font-size', '16px');
      await expect(option).toHaveCSS('min-height', '44px');
    });
  }
}

test('跨寬度保留交易內容，未存確認可取消或離開', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  const { writes } = await mockLedger(page);
  await page.goto(origin);
  const add = page.getByRole('button', { name: '新增交易', exact: true });
  await add.click();
  const amount = page.getByLabel('金額', { exact: true });
  await amount.fill('88');
  await page.getByLabel('名稱', { exact: true }).fill('測試名稱');
  const panel = page.locator('dialog[data-touch-panel]:modal');
  await expect(panel).toHaveCount(0);
  await page.setViewportSize({ width: 900, height: 620 });
  await expectFits(panel, 900, 620);
  await expect(amount).toHaveValue('88');
  await expect(panel.getByLabel('名稱', { exact: true })).toHaveValue('測試名稱');
  await page.setViewportSize({ width: 901, height: 620 });
  await expect(panel).toHaveCount(0);
  await expect(amount).toHaveValue('88');
  await page.setViewportSize({ width: 390, height: 620 });
  await expect(panel).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await panel.getByRole('button', { name: '收起新增面板' }).click();
  await expect(amount).toHaveValue('88');
  page.once('dialog', (dialog) => dialog.accept());
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(add).toBeFocused();
  expect(writes).toHaveLength(0);
});

test('共同付款人以鍵盤選定，分帳子頁返回原按鈕', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await mockLedger(page, 'dark', true);
  const panel = await openNewTransaction(page);
  await panel.getByLabel('金額', { exact: true }).fill('123');
  await panel.getByRole('button', { name: '改為選付款人' }).click();
  const payer = panel.getByRole('combobox', { name: '付款人' });
  await payer.fill('共用');
  const list = panel.getByRole('listbox', { name: '付款人選項' });
  await expect(list).toHaveCSS('position', 'fixed');
  await pressActiveOption(payer);
  await expect(list.getByRole('option', { name: '共用成員' })).toHaveAttribute(
    'aria-selected',
    'false',
  );
  await payer.press('Enter');
  await expect(payer).toHaveValue('共用成員');
  await payer.click();
  await expect(list.getByRole('option', { name: '共用成員' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await payer.press('Escape');
  await expect(list).toBeHidden();
  const split = panel.getByRole('button', { name: '分帳選項' });
  await split.click();
  const options = panel.getByRole('region', { name: '分帳選項' });
  await expect(options.getByRole('button', { name: '返回' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(options).toBeHidden();
  await expect(split).toBeFocused();
});

async function pressActiveOption(field: Locator) {
  await field.press('ArrowDown');
  await expect(field).toHaveAttribute('aria-activedescendant', /.+/);
}

test('借還對象搜尋保留輸入焦點，連續記帳使用虛構回應', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 500 });
  const { writes } = await mockLedger(page);
  const panel = await openNewTransaction(page);
  await panel.getByRole('button', { name: '借還', exact: true }).click();
  const form = panel.locator('[data-touch-form="debt"]');
  const person = form.getByRole('combobox', { name: '對象' });
  await form.getByLabel('金額', { exact: true }).fill('36');
  await person.fill('測試');
  const list = form.getByRole('listbox', { name: '對象選項' });
  await expect(list.getByRole('option', { name: '測試對象', exact: true })).toBeVisible();
  await expect(list).toHaveCSS('position', 'fixed');
  await pressActiveOption(person);
  await expect(person).toBeFocused();
  await person.press('Enter');
  await expect(person).toHaveValue('測試對象');
  await expect(list).toBeHidden();
  await form.getByRole('button', { name: '新增', exact: true }).click();
  await expect(form.getByText('已新增，可繼續記帳')).toBeVisible();
  expect(writes).toEqual([
    expect.objectContaining({ amount: 3600, kind: 'LEND', counterparty: { id: counterparty.id } }),
  ]);
});

test('帳戶新增與編輯滿版，機構搜尋與原生種類選單可操作', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 540 });
  const { writes } = await mockLedger(page);
  await page.goto(`${origin}/accounts`);
  await page.getByRole('button', { name: '新增帳戶' }).click();
  const create = page.getByRole('dialog', { name: '新增帳戶' });
  await expectFits(create, 320, 540);
  const type = create.getByLabel('種類');
  await type.click();
  await expect.poll(() => type.evaluate((element) => element.matches(':open'))).toBe(true);
  await expect
    .poll(() =>
      type.evaluate((element) => getComputedStyle(element, '::picker(select)').borderRadius),
    )
    .toBe('12px');
  await page.keyboard.press('Escape');
  await expect(create).toBeVisible();
  await type.selectOption('BANK');
  const institution = create.getByRole('combobox', { name: '機構' });
  await institution.fill('004');
  const result = create.getByRole('option', { name: /^004/ }).first();
  await expect(result).toBeVisible();
  await expect(result).toHaveAttribute('aria-selected', 'false');
  await institution.press('Escape');
  await expect(institution).toBeFocused();
  await expect(result).toBeHidden();
  await institution.fill('004');
  await result.click();
  await expect(institution).toHaveValue(/^004/);
  await create.getByLabel('名稱', { exact: true }).fill('虛構帳戶');
  await create.locator('[data-touch-actions] button[type=submit]').click();
  await expect(create).toBeHidden();
  await page.getByRole('button', { name: '編輯現金' }).click();
  const edit = page.getByRole('dialog', { name: '編輯帳戶' });
  await expectFits(edit, 320, 540);
  const name = edit.getByLabel('名稱', { exact: true });
  await name.fill('已修改');
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.keyboard.press('Escape');
  await expect(name).toHaveValue('已修改');
  page.once('dialog', (dialog) => dialog.accept());
  await edit.getByRole('button', { name: '關閉' }).click();
  await expect(edit).toBeHidden();
  expect(writes).toHaveLength(1);
});

for (const [width, theme] of [
  [1280, 'light'],
  [1280, 'dark'],
  [390, 'light'],
  [390, 'dark'],
] as const) {
  test(`${width}px ${theme} 機構清單高亮末項並可用鍵盤選定`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { writes } = await mockLedger(page, theme);
    await page.goto(`${origin}/accounts`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.getByRole('button', { name: '新增帳戶' }).click();
    const form = page.getByRole('dialog', { name: '新增帳戶' });
    await form.getByLabel('名稱').fill('虛構銀行帳戶');
    await form.getByLabel('種類').selectOption('BANK');
    const combo = form.getByRole('combobox', { name: '機構' });
    const list = form.getByRole('listbox', { name: '機構選項' });
    await combo.click({ trial: true });
    const nextField = form.getByLabel('帳號末碼');
    const previous = {
      document: await page.evaluate(() => window.scrollY),
      field: (await nextField.boundingBox())!.y,
    };
    await combo.click();
    await expect(list.getByRole('option')).toHaveCount(41);
    if (width === 390) {
      await list.evaluate((element) => {
        const animation = element
          .getAnimations()
          .find(
            (entry): entry is CSSAnimation =>
              entry instanceof CSSAnimation && entry.animationName === 'unified-picker-in',
          );
        if (!animation) throw new Error('沒有機構清單展開動畫');
        animation.pause();
        animation.currentTime = 0;
      });
    }
    await combo.press('ArrowUp');
    const last = list.getByRole('option', { name: '其他', exact: true });
    await expectInstitutionHighlight(combo, last, width === 390);
    if (width === 390) {
      // 首幀縮放會讓瀏覽器回傳略低於 1 的交集比例。直接驗證未縮放的捲動範圍。
      const edges = await last.evaluate((option: HTMLElement) => {
        const menu = option.parentElement!;
        return {
          top: option.offsetTop - menu.scrollTop,
          bottom: menu.scrollTop + menu.clientHeight - option.offsetTop - option.offsetHeight,
        };
      });
      expect(edges.top).toBeGreaterThanOrEqual(0);
      expect(edges.bottom).toBeGreaterThanOrEqual(0);
      await list.evaluate((element) => {
        for (const animation of element.getAnimations()) animation.play();
      });
    }
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(previous.document);
    await combo.fill('81');
    await expect(list.getByRole('option')).toHaveText([
      '810 星展銀行',
      '812 台新銀行',
      '816 安泰銀行',
    ]);
    const popup = (await list.boundingBox())!;
    const bounds = (await form.boundingBox())!;
    expect(popup.x).toBeGreaterThanOrEqual(bounds.x);
    expect(popup.x + popup.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
    expect(popup.y).toBeGreaterThanOrEqual(0);
    expect(popup.y + popup.height).toBeLessThanOrEqual(900);
    expect(await page.evaluate(() => window.scrollY)).toBe(previous.document);
    expect((await nextField.boundingBox())!.y).toBeCloseTo(previous.field, 0);
    await combo.press('Escape');
    await expect(list).toBeHidden();
    await expect(combo).toBeFocused();
    await expect(combo).toHaveValue('');
    await expect(form).toBeVisible();
    await combo.press('ArrowUp');
    await combo.press('Enter');
    await expect(combo).toHaveValue('其他');
    await expect(list).toBeHidden();
    await combo.click();
    await expectInstitutionSelection(last, width === 390);
    await combo.press('Escape');
    await expect(list).toBeHidden();
    await closeInstitutionFormWithEscape(page, width === 390);
    await expect(form).toHaveCount(0);
    expect(writes).toHaveLength(0);
  });
}

test('不支援 base-select 時可用原生單選欄位', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (property: string, value?: string) => {
      if (property === 'appearance' && value === 'base-select') return false;
      return value === undefined ? supports(property) : supports(property, value);
    };
  });
  await mockLedger(page);
  await page.route(`${origin}/test-native-fallback.css`, (route) =>
    route.fulfill({
      contentType: 'text/css',
      body: 'select, select::picker(select) { appearance: auto !important; }',
    }),
  );
  await page.goto(`${origin}/accounts`);
  // Chromium 仍支援這個 CSS 條件。另模擬樣式條件不成立時的原生外觀。
  await page.addStyleTag({ url: `${origin}/test-native-fallback.css` });
  await page.getByRole('button', { name: '新增帳戶' }).click();
  const dialog = page.getByRole('dialog', { name: '新增帳戶' });
  const field = dialog.getByLabel('種類');
  await field.focus();
  await expect(field).toHaveCSS('appearance', 'auto');
  await field.selectOption('CASH');
  await expect(field).toHaveValue('CASH');
  expect(
    await field.evaluate((element) => element.style.getPropertyValue('--dropdown-height')),
  ).toBe('');
});

test('交易及借還動作選單沿用手機尺寸，可開啟各自的編輯表單', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await mockLedger(page);
  await page.goto(`${origin}/transactions`);
  const actions = page.getByRole('button', { name: /更多交易動作.*測試支出/ });
  await actions.click();
  const menu = page.getByRole('menu', { name: '交易動作' });
  await expect(menu).toHaveCSS('border-radius', '12px');
  await expect(menu).toHaveCSS('position', 'fixed');
  const action = menu.getByRole('menuitem', { name: /編輯|修改/ });
  await expect(action).toHaveCSS('min-height', '44px');
  await action.click();
  const transactionForm = page.locator('dialog[data-touch-panel]:modal');
  await expectFits(transactionForm, 390, 620);
  await transactionForm.getByRole('button', { name: '返回' }).click();
  await page.getByRole('button', { name: '借還', exact: true }).click();
  await page.getByRole('button', { name: '個人', exact: true }).click();
  await page.getByRole('button', { name: /測試對象/ }).click();
  const addDebt = page.getByRole('button', { name: '記一筆' });
  await addDebt.click();
  const createDebt = page.getByRole('dialog', { name: '新增借還' });
  await expectFits(createDebt, 390, 620);
  await createDebt.getByRole('button', { name: '關閉' }).click();
  const historyActions = page.getByRole('button', { name: '更多操作' }).first();
  await historyActions.click();
  const editDebtAction = page.getByRole('menu').getByRole('menuitem', { name: '修改' });
  await expect(editDebtAction).toHaveCSS('min-height', '44px');
  await editDebtAction.click();
  await expectFits(page.getByRole('dialog', { name: '修改往來紀錄' }), 390, 620);
});

test('交易篩選和轉帳兩端保留原生單選操作', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await mockLedger(page);
  await page.goto(`${origin}/transactions`);
  await page.getByRole('button', { name: '篩選' }).click();
  const filters = page.getByRole('region', { name: '篩選交易' });
  const type = filters.getByLabel('型別');
  await type.click();
  await expect.poll(() => type.evaluate((field) => field.matches(':open'))).toBe(true);
  await page.getByRole('option', { name: '轉帳', exact: true }).click();
  await expect(filters.getByLabel('分類')).toBeDisabled();
  await page.getByRole('button', { name: '新增交易', exact: true }).click();
  const panel = page.locator('dialog[data-touch-panel]:modal');
  await panel.getByRole('button', { name: '轉帳', exact: true }).click();
  const accounts = panel.getByRole('combobox');
  await expect(accounts).toHaveCount(2);
  for (const field of await accounts.all()) {
    await field.click();
    await expect.poll(() => field.evaluate((element) => element.matches(':open'))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(panel).toBeVisible();
  }
});

test('跨寬度保留覆蓋編輯表單的確認視窗', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  const { writes } = await mockLedger(page);
  await page.goto(`${origin}/transactions`);
  await page.getByRole('button', { name: /更多交易動作.*測試支出/ }).click();
  await page.getByRole('menuitem', { name: /編輯|修改/ }).click();
  const form = page.locator('dialog[data-touch-panel]:modal');
  await form.getByRole('button', { name: '刪除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '刪除交易' });
  await expect(confirm).toBeVisible();
  await page.setViewportSize({ width: 901, height: 620 });
  await expect(form).toHaveCount(0);
  await expect(confirm).toBeVisible();
  await expect.poll(() => confirm.evaluate((element) => element.matches(':modal'))).toBe(true);
  await page.setViewportSize({ width: 390, height: 620 });
  await expect(form).toBeVisible();
  await expect.poll(() => confirm.evaluate((element) => element.matches(':modal'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(form).toBeVisible();
  await expect(form.getByLabel('名稱', { exact: true })).toHaveValue('測試支出');
  expect(writes).toHaveLength(0);
});

for (const width of [1280, 820]) {
  test(`${width}px 瀏覽器返回後釋放交易表單及刪除確認`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const { writes } = await mockLedger(page);
    await page.goto(`${origin}/transactions`);
    await page.getByText(transaction.title!, { exact: true }).click();
    const editor = page.getByRole('dialog', { name: '編輯交易', exact: true });
    await editor.getByRole('button', { name: '刪除', exact: true }).click();
    await expectDeleteConfirmationLayers(page, width === 820);
    await page.evaluate(() => {
      const { idx, key, usr } = history.state as { idx: number; key: string; usr?: unknown };
      history.replaceState({ idx, key: 'previous-page', usr }, '', '/transactions');
      history.pushState({ idx: idx + 1, key, usr }, '', '/transactions');
    });
    await page.goBack();
    await expect(page.locator('[data-registered]')).not.toHaveAttribute('data-open');
    await expect(page.locator('dialog:modal')).toHaveCount(0);
    await page.getByRole('button', { name: '新增交易', exact: true }).click();
    await expect(page.getByRole('group', { name: '新增一筆交易' })).toBeVisible();
    expect(writes).toHaveLength(0);
  });
}

test('整合入口從其他導覽開啟帳戶滿版表單', { tag: '@touch-shell' }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await mockLedger(page);
  await page.goto(origin);
  const nav = page.getByRole('navigation', { name: '手機導覽' });
  await nav.getByRole('button', { name: '其他', exact: true }).click();
  await page.getByRole('link', { name: '帳戶', exact: true }).click();
  await page.getByRole('button', { name: '新增帳戶' }).click();
  await expectFits(page.getByRole('dialog', { name: '新增帳戶' }), 390, 620);
});

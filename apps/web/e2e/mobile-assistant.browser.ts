import { fileURLToPath } from 'node:url';
import type { Account, LedgerSummary, Transaction, TransactionDraft } from '@ledger/shared';
import { expect, test, type Page } from '@playwright/test';
import {
  fictionalDraft,
  fictionalLedger,
  fictionalLedgerRead,
} from '../src/test/mobile-assistant-fixtures';
import {
  expectActivityRowGeometry,
  expectTouchActivityRowGeometry,
  measureHomeActivityRow,
} from './home-activity-layout';

const origin = 'http://ledger-offline.test';
const dist = new URL('../dist/', import.meta.url);

/** 攔截所有瀏覽器請求，從本機提供前端檔案及虛構帳務。 */
async function useFictionalLedger(
  page: Page,
  theme: 'light' | 'dark' = 'light',
  drafts: readonly TransactionDraft[] = [fictionalDraft],
  ledgers: readonly LedgerSummary[] = [fictionalLedger],
  signedIn = true,
  read = fictionalLedgerRead,
) {
  const requests: { path: string; method: string; body: unknown }[] = [];
  await page.addInitScript(
    ({ theme, signedIn }) => {
      if (signedIn) localStorage.setItem('ledger.accessToken', 'fictional-token');
      localStorage.setItem('ledger.theme', theme);
    },
    { theme, signedIn },
  );
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const path = url.pathname.slice('/api'.length);
      const method = request.method();
      requests.push({ path, method, body: request.postDataJSON() });
      const headers = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': '*',
      };
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (path === '/ledgers') return route.fulfill({ json: ledgers, headers });
      if (path.startsWith('/ledgers/') && path.split('/').length === 3) {
        return route.fulfill({
          json: ledgers.find(({ id }) => id === path.split('/')[2]) ?? null,
          headers,
        });
      }
      if (path === '/accounts/balance-trend') {
        return route.fulfill({
          json: { months: [{ month: url.searchParams.get('endMonth'), total: 160000 }] },
          headers,
        });
      }
      if (path === '/ai/assistant-turns') {
        return route.fulfill({
          json: {
            kind: 'DRAFTS',
            drafts,
            hasOtherRequest: false,
            skippedReadOnlyCount: 0,
          },
          headers,
        });
      }
      if (method === 'POST' && path.endsWith('/transactions')) {
        return route.fulfill({ json: { id: 'fictional-posted' }, headers, status: 201 });
      }
      return route.fulfill({ json: read(path), headers });
    }
    if (url.origin === origin) {
      const asset = url.pathname.startsWith('/assets/') || url.pathname === '/theme-init.js';
      return route.fulfill({
        path: fileURLToPath(new URL(asset ? url.pathname.slice(1) : 'index.html', dist)),
      });
    }
    return route.abort();
  });
  return requests;
}

const pages = [
  ['/', '總覽', '首頁'],
  ['/transactions', '交易', '交易'],
  ['/stats', '統計', '統計'],
  ['/accounts', '帳戶', null],
  ['/transactions?view=debts&tab=overview', '交易', '交易'],
  ['/ledgers', '帳本', null],
  ['/categories', '分類', null],
  ['/counterparties', '對象', null],
] as const;

const longAccountName = '長帳戶名稱'.repeat(10);
const longBankAccount: Account = {
  id: 'fictional-bank',
  type: 'BANK',
  name: longAccountName,
  institutionId: 'standardchartered',
  institutionName: '渣打銀行',
  initialBalance: 1_234_567_800,
  balance: 1_234_567_800,
  isTemporary: false,
  hasTransactions: true,
  bankAccountLastDigits: null,
  creditCard: null,
  createdAt: fictionalLedger.createdAt,
};

const largeBalanceAccount: Account = {
  ...longBankAccount,
  id: 'fictional-large-balance',
  name: '長期累積餘額帳戶'.repeat(6),
  balance: -123_456_789_012,
};

const activityRow: Transaction = {
  id: 'fictional-expense',
  type: 'EXPENSE',
  amount: 1_234_567_800,
  date: '2026-12-22T04:00:00.000Z',
  title: '日常用品',
  note: null,
  category: { id: 'fictional-food', name: '這是用來檢查版面的很長分類名稱', icon: null },
  account: { id: longBankAccount.id, name: longAccountName },
  toAccount: null,
  creator: { id: 'fictional-user', name: '測試使用者' },
  debt: null,
  split: null,
  payer: null,
  ledgerSplit: null,
  settlement: null,
  accountPending: false,
  differenceOfId: null,
  difference: null,
  merge: null,
  marked: true,
  createdAt: '2026-12-22T04:00:00.000Z',
};

const activityPayer = {
  id: 'fictional-payer',
  name: '測試使用者',
  userId: 'fictional-user',
  status: 'MEMBER',
} as const;
const activityLedger = { ...fictionalLedger, name: '活動資料測試帳本' };
const longActivityTitle = '這是用來檢查手機換行的交易名稱'.repeat(3);
const activityRows: Transaction[] = [
  activityRow,
  {
    ...activityRow,
    id: 'fictional-borrow',
    type: 'BORROW',
    title: '短借',
    category: null,
    amount: 6000,
  },
  {
    ...activityRow,
    id: 'fictional-repayment',
    type: 'REPAY',
    title: '差額',
    category: null,
    amount: 6000,
    difference: { id: 'fictional-difference', type: 'EXPENSE', amount: 500 },
  },
  {
    ...activityRow,
    id: 'fictional-split',
    title: '細項',
    payer: activityPayer,
    accountPending: true,
    ledgerSplit: {
      method: 'EQUAL',
      precision: 'CENT',
      shares: [
        { person: activityPayer, share: 617_283_900, ratio: null },
        {
          person: { id: 'fictional-guest', name: '測試友人', userId: null, status: 'GUEST' },
          share: 617_283_900,
          ratio: null,
        },
      ],
    },
  },
  {
    ...activityRow,
    id: 'fictional-unmarked',
    title: '未標註',
    amount: 9000,
    marked: false,
  },
  {
    ...activityRow,
    id: 'fictional-long-name',
    title: longActivityTitle,
  },
];

function readActivityRows(path: string): unknown {
  if (path === '/accounts') return [longBankAccount, largeBalanceAccount];
  if (path === '/transactions/marked' || path.endsWith('/transactions')) {
    const items =
      path === '/transactions/marked'
        ? activityRows
            .filter(({ marked }) => marked)
            .map((row) => ({ ...row, ledger: activityLedger }))
        : activityRows;
    return { items, total: items.length, page: 1, limit: 20 };
  }
  return fictionalLedgerRead(path);
}

test('SC-N3：首頁普通交易保留列高並在手機並排金額與操作', async ({ page }, testInfo) => {
  const ledger: LedgerSummary = { ...activityLedger, kind: 'SHARED' };
  const plain: Transaction = {
    ...activityRow,
    title: null,
    marked: false,
    category: { id: 'fictional-food', name: '餐飲', icon: null },
    payer: activityPayer,
  };
  const named: Transaction = { ...plain, id: 'fictional-dinner', title: '晚餐', amount: 4_500 };
  await useFictionalLedger(page, 'light', [], [ledger], true, (path) => {
    if (path.endsWith('/transactions')) {
      return { items: [plain, named], total: 2, page: 1, limit: 5 };
    }
    return fictionalLedgerRead(path);
  });
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(origin);
  await expect(
    page.locator('[data-home-layout="tree"] [data-home-card-id="activity"]'),
  ).toBeVisible();
  const sidebarToggle = page.getByRole('button', { name: '展開側欄', exact: true });
  if (await sidebarToggle.isVisible()) await sidebarToggle.click();

  const measurements = [];
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const layout = page.locator(`[data-home-layout="${width <= 900 ? 'narrow' : 'tree'}"]`);
    const recent = layout.locator('[data-home-card-id="activity"]').getByRole('tabpanel');
    await expect(recent.getByRole('listitem')).toHaveCount(2);
    for (const { amount, maxHeight } of [
      { amount: '-$12,345,678', maxHeight: 76.59375 },
      { amount: '-$45', maxHeight: 97 },
    ]) {
      const row = recent.getByRole('listitem').filter({ hasText: amount });
      await expect(row).toBeVisible();
      const geometry = await row.evaluate((element) => {
        const part = (name: string) =>
          element.querySelector<HTMLElement>(`[data-home-activity-part="${name}"]`)!;
        const icon = part('icon').getBoundingClientRect();
        const category = part('category').getBoundingClientRect();
        const name = part('name')?.getBoundingClientRect();
        const amount = part('amount');
        const amountBox = amount.getBoundingClientRect();
        const action = part('actions').querySelector('button')!.getBoundingClientRect();
        return {
          height: element.getBoundingClientRect().height,
          iconInset: icon.left - element.getBoundingClientRect().left,
          iconCenterY: icon.y + icon.height / 2,
          amountCenterY: amountBox.y + amountBox.height / 2,
          actionCenterY: action.y + action.height / 2,
          amountRight: amountBox.right,
          actionLeft: action.left,
          actionRight: action.right,
          rowRight: element.getBoundingClientRect().right,
          actionWidth: action.width,
          actionHeight: action.height,
          amountOverflow: amount.scrollWidth - amount.clientWidth,
          nameFirst: name ? name.bottom <= category.top : null,
        };
      });
      const label = `${width}px ${amount}`;
      if (width !== 320) {
        expect.soft(geometry.height, `${label} 列高`).toBeLessThanOrEqual(maxHeight);
      }
      expect(geometry.iconInset, label).toBeGreaterThanOrEqual(7);
      expect(geometry.amountOverflow, label).toBeLessThanOrEqual(1);
      expect(geometry.amountRight, label).toBeLessThanOrEqual(geometry.actionLeft);
      expect(Math.abs(geometry.amountCenterY - geometry.actionCenterY), label).toBeLessThanOrEqual(
        1,
      );
      if (width <= 900) {
        expect(geometry.actionWidth, label).toBeGreaterThanOrEqual(44);
        expect(geometry.actionHeight, label).toBeGreaterThanOrEqual(44);
        if (geometry.nameFirst !== null) expect(geometry.nameFirst, label).toBe(true);
      }
      if (width === 390) {
        expect
          .soft(Math.abs(geometry.iconCenterY - geometry.actionCenterY), `${label} 圖示與操作同列`)
          .toBeLessThanOrEqual(1);
        expect(
          Math.abs(geometry.actionRight - geometry.rowRight),
          `${label} 操作靠右`,
        ).toBeLessThanOrEqual(1);
      }
      measurements.push({ width, amount, ...geometry });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await testInfo.attach('SC-N3 列量測', {
    body: JSON.stringify(measurements),
    contentType: 'application/json',
  });
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(`${origin}/transactions`);
  const desktopRow = page.getByRole('listitem').filter({ hasText: '-$12,345,678' });
  await expect(desktopRow).toHaveCSS('height', '52px');
});

for (const width of [320, 390, 430, 900, 901, 1280]) {
  test(`MT3/MT6：${width}px 的長銀行帳戶列在新增前後沒有溢出`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await useFictionalLedger(page, 'light', [], [fictionalLedger], true, readActivityRows);
    await page.goto(`${origin}/accounts`);
    await expect(page.getByRole('heading', { name: '渣打銀行' })).toBeVisible();
    const name = page.getByText(longAccountName, { exact: true });
    await expect(name).toBeVisible();
    const row = name.locator('xpath=ancestor::li[1]');
    await expect(row.getByText('$12,345,678', { exact: true })).toBeVisible();
    const accumulatedBalance = page.getByText('-$1,234,567,890.12', { exact: true });
    await expect(accumulatedBalance).toBeVisible();
    const balanceLines = () =>
      accumulatedBalance.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      });
    const measure = () =>
      row.evaluate((element) => ({
        page: document.documentElement.scrollWidth,
        overflow: [element, ...element.querySelectorAll('div, span')]
          .filter((part) => part.scrollWidth > part.clientWidth + 1)
          .map((part) => ({
            text: part.textContent?.slice(0, 16),
            width: part.clientWidth,
            scroll: part.scrollWidth,
          })),
        controls: [...element.querySelectorAll('button')].map((button) => {
          const box = button.getBoundingClientRect();
          return Math.min(box.width, box.height);
        }),
      }));
    const before = await measure();
    expect.soft(before.overflow, '開啟前帳戶列不得溢出').toEqual([]);
    expect.soft(before.page).toBeLessThanOrEqual(width);
    expect.soft(await balanceLines(), '開啟前完整金額應留在同一行').toBe(1);
    expect(before.controls).toHaveLength(2);
    if (width <= 900) expect(Math.min(...before.controls)).toBeGreaterThanOrEqual(44);

    await page.getByRole('button', { name: '新增帳戶' }).click();
    const dialog = page.getByRole('dialog', { name: '新增帳戶' });
    await expect(dialog).toBeVisible();
    if (width <= 900) {
      await expect(page.locator('dialog:modal')).toHaveCount(1);
      await expect(page.getByRole('listitem').filter({ hasText: longAccountName })).toHaveCount(0);
    }
    // 滿版對話框開啟時，背景退出無障礙樹。直接量同一個帳戶列的 DOM。
    const during = await measure();
    expect.soft(during.overflow, '開啟後帳戶列不得溢出').toEqual([]);
    expect.soft(during.page).toBeLessThanOrEqual(width);
    expect.soft(await balanceLines(), '開啟後完整金額應留在同一行').toBe(1);
    expect(during.controls).toEqual(before.controls);
    await dialog.getByRole('button', { name: '關閉', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(name).toBeVisible();
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`MT3/MT6：${width}px ${theme} 的首頁交易列保留名稱、色條、金額和操作`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await useFictionalLedger(page, theme, [], [activityLedger], true, readActivityRows);
      await page.goto(origin);
      const card = page.locator('[data-home-card-id="activity"]');
      await expect(card).toBeVisible();
      if (width === 1280) {
        const sidebarToggle = page.getByRole('button', { name: '展開側欄', exact: true });
        if (await sidebarToggle.isVisible()) await sidebarToggle.click();
      }
      const tabCases = [
        { tab: '最近', rows: activityRows.slice(0, 5) },
        { tab: '標註 5', rows: activityRows.filter(({ marked }) => marked) },
      ];
      for (const { tab, rows } of tabCases) {
        await card.getByRole('tab', { name: tab, exact: true }).click();
        const panel = card.getByRole('tabpanel');
        await expect(panel.locator('[data-home-activity-part="name"]')).toHaveCount(rows.length);
        for (const entry of rows) {
          await test.step(`${tab} ${entry.title}`, async () => {
            const name = panel.getByText(entry.title!, { exact: true });
            await expect(name).toBeVisible();
            const row = name.locator('xpath=ancestor::li[1]');
            if (entry.amount === activityRow.amount) {
              await expect(row.locator('[data-home-activity-part="amount"]')).toHaveText(
                '-$12,345,678',
              );
            }
            if (entry.ledgerSplit) {
              await expect(row.getByText('分帳', { exact: true })).toBeVisible();
              await expect(row.getByRole('button', { name: '臨時帳戶' })).toBeVisible();
              await row.getByRole('button', { name: '展開分帳明細' }).click();
              await expect(row.locator('[data-home-activity-part="details"]')).toBeVisible();
            }
            if (entry.difference)
              await expect(row.getByText('還清', { exact: true })).toBeVisible();
            const geometry = await measureHomeActivityRow(row);
            expect(
              geometry.icon.x - geometry.row.x,
              '色條和圖示至少相隔 4px',
            ).toBeGreaterThanOrEqual(7);
            if (entry.marked) expect(geometry.shadow).toContain('3px 0px 0px 0px inset');
            else expect(geometry.shadow).toBe('none');
            if (width <= 900 || entry.title !== longActivityTitle) {
              expect(geometry.name.scrollWidth).toBeLessThanOrEqual(geometry.name.clientWidth);
            }
            const cardBox = await card.boundingBox();
            expectActivityRowGeometry(geometry, cardBox!);
            if (width <= 900) {
              expectTouchActivityRowGeometry(geometry);
            } else {
              expect(geometry.category.bottom).toBeLessThanOrEqual(geometry.name.box.y);
            }
          });
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    });
  }
}

for (const width of [320, 390, 430, 900, 901, 1280]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`${width}px ${theme} 的助手分界與橫向尺寸`, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 });
      const requests = await useFictionalLedger(page, theme);
      const mobile = width <= 900;
      for (const [path, heading, label] of mobile ? pages : pages.slice(0, 2)) {
        await page.goto(`${origin}${path}`);
        await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const nav = page.getByRole('navigation', { name: '手機導覽' });
        const entry = page.getByRole('button', { name: 'AI 記帳' });
        await expect(entry).toHaveCount(1);
        if (mobile) {
          if (label) {
            await expect(nav.getByRole('link', { name: label })).toHaveAttribute(
              'aria-current',
              'page',
            );
          }
          await expect(nav.getByRole('button', { name: '其他', exact: true })).toBeVisible();
          const topbar = page.locator('[data-touch-topbar]');
          await expect(topbar.getByText(fictionalLedger.name, { exact: true })).toBeVisible();
          await expect(topbar.locator('[data-bar-ledger] button')).toHaveCount(0);
          const ledger = await topbar.locator('[data-bar-ledger]').boundingBox();
          const avatar = await topbar.locator('[data-avatar]').boundingBox();
          expect(ledger!.x + ledger!.width).toBeLessThanOrEqual(avatar!.x);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          const circle = await nav.locator('[data-assistant-circle]').boundingBox();
          expect(circle).toMatchObject({ width: 56, height: 56 });
          const centers = await nav.evaluate((element) => {
            const frame = element.getBoundingClientRect();
            const button = element
              .querySelector('[data-assistant-circle]')!
              .getBoundingClientRect();
            return Math.abs(button.left + button.width / 2 - frame.left - frame.width / 2);
          });
          expect(centers).toBeLessThan(1);
          const sizes = await nav.locator(':scope > *').evaluateAll((items) =>
            items.map((item) => {
              const box = item.getBoundingClientRect();
              return Math.min(box.height, box.width);
            }),
          );
          expect(sizes).toHaveLength(5);
          expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44);
        } else {
          await expect(nav).toHaveCount(0);
        }
        await entry.click();
        const assistant = page.getByRole(mobile ? 'dialog' : 'region', { name: 'AI 記帳助手' });
        await expect(assistant).toBeVisible();
        await expect(assistant.getByRole('textbox', { name: '記帳或查詢' })).toBeVisible();
        if (mobile)
          await expect(assistant.getByRole('button', { name: /附件|匯入|續辦/ })).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await expect
          .poll(() => assistant.evaluate((element) => element.scrollWidth - element.clientWidth))
          .toBe(0);
        await assistant.getByRole('button', { name: mobile ? '收起對話' : '關閉助手' }).click();
        await expect(assistant).toBeHidden();
        await expect(entry).toBeFocused();
      }
      expect(requests.filter(({ path }) => path.startsWith('/ai/'))).toHaveLength(0);
      if (mobile) expect(requests.filter(({ path }) => path.includes('/import'))).toHaveLength(0);
    });
  }
}

test('遮罩由圓心到四角，快速收起與動畫中斷皆解除背景鎖定', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 500 });
  await useFictionalLedger(page);
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '總覽' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(0);
  const entry = page.getByRole('button', { name: 'AI 記帳' });
  const geometry = await entry.evaluate((button: HTMLButtonElement) => {
    const circle = button.querySelector('[data-assistant-circle]')!.getBoundingClientRect();
    button.click();
    const dialog = document.querySelector<HTMLDialogElement>('dialog[data-mobile-assistant]')!;
    const animation = dialog
      .getAnimations()
      .find(({ effect }) => effect instanceof KeyframeEffect)!;
    const frames = (animation.effect as KeyframeEffect).getKeyframes();
    const bounds = dialog.getBoundingClientRect();
    const x = circle.left + circle.width / 2 - bounds.left;
    const y = circle.top + circle.height / 2 - bounds.top;
    const farthest = Math.max(
      ...[0, bounds.width].flatMap((left) =>
        [0, bounds.height].map((top) => Math.hypot(x - left, y - top)),
      ),
    );
    return { duration: animation.effect?.getTiming().duration, frames, x, y, farthest };
  });
  expect(geometry.duration).toBe(460);
  for (const [index, radius] of [28, Math.ceil(geometry.farthest)].entries()) {
    const clip = String(geometry.frames[index]?.['clipPath']);
    const values = clip.match(/^circle\(([\d.]+)px at ([\d.]+)px ([\d.]+)px\)$/);
    expect(Number(values?.[1])).toBe(radius);
    expect(Number(values?.[2])).toBeCloseTo(geometry.x, 2);
    expect(Number(values?.[3])).toBeCloseTo(geometry.y, 2);
  }

  const dialog = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await expect(dialog).toBeVisible();
  expect(
    await page.locator('[data-avatar]').evaluate((menu: HTMLButtonElement) => {
      menu.focus();
      return menu === document.activeElement;
    }),
  ).toBe(false);
  const reverse = await dialog.evaluate((element) => {
    element.querySelector<HTMLButtonElement>('[data-mobile-collapse]')!.click();
    const animation = element
      .getAnimations()
      .find(({ effect }) => effect instanceof KeyframeEffect);
    return animation?.effect?.getTiming().duration;
  });
  expect(reverse).toBe(320);
  await page.evaluate(() =>
    document
      .querySelector('dialog[data-mobile-assistant]')
      ?.getAnimations()
      .forEach((animation) => animation.cancel()),
  );
  await expect(dialog).toHaveCount(0);
  await expect(entry).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
  await page.evaluate(() => {
    document.documentElement.dataset.motion = 'off';
  });
  await entry.click();
  expect(await dialog.evaluate((element) => element.getAnimations())).toHaveLength(0);
  await dialog.getByRole('textbox').fill('尚未送出');
  await page.setViewportSize({ width: 390, height: 280 });
  await expect
    .poll(() => dialog.evaluate((element) => element.getBoundingClientRect().height))
    .toBe(280);
  await expect(dialog.getByRole('textbox')).toBeFocused();
  const lastButton = await dialog.getByRole('button', { name: '送出' }).boundingBox();
  expect(lastButton!.y + lastButton!.height).toBeLessThanOrEqual(280);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('縮放切換入口但保留交易篩選、表單與未送出的文字', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await useFictionalLedger(page);
  await page.goto(`${origin}/transactions?type=EXPENSE`);
  await page.getByRole('button', { name: '新增交易' }).click();
  const amount = page.getByRole('group', { name: '新增一筆交易' }).getByLabel('金額');
  await amount.fill('725');
  await page.getByRole('button', { name: 'AI 記帳' }).click();
  await page.getByRole('textbox', { name: '記帳或查詢' }).fill('還未送出');

  await page.setViewportSize({ width: 390, height: 760 });
  await expect(page.locator('[data-touch-form-open]')).toBeAttached();
  await expect(page.locator('[data-mobile-navigation]')).toHaveAttribute('inert', '');
  await expect(page.locator('[data-touch-topbar]')).toHaveAttribute('inert', '');
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  await expect(amount).toHaveValue('725');
  await expect(page.getByRole('dialog', { name: 'AI 記帳助手' })).toHaveCount(0);
  await page.setViewportSize({ width: 901, height: 760 });
  await page.getByRole('button', { name: '回到編輯' }).click();
  await expect(amount).toHaveValue('725');
  // 只有確認關閉原表單後，手機背景才可開啟助手。
  const acceptDiscard = (dialog: import('@playwright/test').Dialog) => dialog.accept();
  page.on('dialog', acceptDiscard);
  await page.getByRole('button', { name: '收起新增面板' }).click();
  page.off('dialog', acceptDiscard);
  await page.setViewportSize({ width: 390, height: 760 });
  const nav = page.getByRole('navigation', { name: '手機導覽' });
  await nav.getByRole('button', { name: 'AI 記帳' }).click();
  const assistant = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await expect(assistant.getByRole('textbox', { name: '記帳或查詢' })).toHaveValue('還未送出');
  await page.setViewportSize({ width: 901, height: 760 });
  await expect(assistant).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'AI 記帳' })).toHaveCount(1);
  await expect(page).toHaveURL(/type=EXPENSE/);
});

test('T17g 跨寬度保留未更新的金額，放棄後清除兩種版面的草稿', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = await useFictionalLedger(page, 'light', [
    { ...fictionalDraft, title: '早餐', amount: 6000 },
    fictionalDraft,
  ]);
  await page.goto(`${origin}/transactions`);
  const launcher = page.getByRole('button', { name: /^AI 記帳/ });
  const desktop = page.getByRole('region', { name: 'AI 記帳助手' });
  const mobile = page.getByRole('dialog', { name: 'AI 記帳助手' });
  const nav = page.getByRole('navigation', { name: '手機導覽' });
  const desktopForm = page.getByRole('region', { name: '修改支出草稿', includeHidden: true });
  const breakfast = { name: '修改草稿：早餐' };
  const lunch = { name: '修改草稿：午餐' };

  await launcher.click();
  await desktop.getByRole('textbox').fill('早餐 60 現金、午餐 145 現金');
  await desktop.getByRole('button', { name: '送出' }).click();
  await expect(desktop.getByRole('button', breakfast)).toBeVisible();

  await page.setViewportSize({ width: 820, height: 900 });
  await nav.getByRole('button', { name: 'AI 記帳', exact: true }).click();
  await mobile.getByRole('button', breakfast).click();
  const mobileAmount = mobile.getByRole('region', { name: '修改支出草稿' }).getByLabel('金額');
  await expect(mobileAmount).toHaveValue('60');
  await mobileAmount.fill('75');

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(mobile).toHaveCount(0);
  await expect(launcher).toBeVisible();
  if ((await launcher.getAttribute('aria-expanded')) !== 'true') await launcher.click();
  await desktop.getByRole('button', breakfast).click();
  await expect(desktopForm.getByLabel('金額')).toHaveValue('75');
  await launcher.click();

  await expect(desktop.getByRole('button', { name: '回到編輯' })).toBeVisible();
  await desktop.getByRole('button', { name: '新對話' }).click();
  await page.getByRole('button', { name: '放棄', exact: true }).click();
  await expect(desktop.getByRole('button', { name: '回到編輯' })).toHaveCount(0);
  await expect(desktopForm).toHaveCount(0);
  await expect(desktop.getByRole('button', breakfast)).toHaveCount(0);
  await expect(desktop.getByRole('button', lunch)).toHaveCount(0);

  await page.setViewportSize({ width: 820, height: 900 });
  await nav.getByRole('button', { name: 'AI 記帳', exact: true }).click();
  await expect(mobile.getByRole('heading', { name: '你好，今天想記下什麼？' })).toBeVisible();
  await expect(mobile.getByRole('button', breakfast)).toHaveCount(0);
  await expect(mobile.getByRole('button', lunch)).toHaveCount(0);
  await expect(mobileAmount).toHaveCount(0);
  expect(
    requests.filter(({ method, path }) => method === 'POST' && path.startsWith('/ai/')),
  ).toHaveLength(1);
  expect(
    requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/transactions')),
  ).toHaveLength(0);
});

test('帳戶頁修改單筆草稿，連按只入帳一次並到交易明細', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const requests = await useFictionalLedger(page);
  await page.goto(`${origin}/accounts`);
  await page.getByRole('button', { name: 'AI 記帳' }).click();
  const assistant = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await assistant.getByRole('button', { name: '午餐 145 元' }).click();
  expect(requests.filter(({ method }) => method === 'POST')).toHaveLength(0);
  await assistant.getByRole('button', { name: '送出' }).click();
  await assistant.getByRole('button', { name: '修改草稿：午餐' }).click();
  await assistant.getByLabel('金額').fill('150');
  await assistant.getByRole('button', { name: '更新草稿' }).click();
  const writes = () =>
    requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/transactions'));
  expect(writes()).toHaveLength(0);
  await assistant.getByRole('button', { name: '收起對話' }).click();
  await expect(assistant).toBeHidden();
  await page.getByRole('button', { name: 'AI 記帳' }).click();
  await assistant.getByRole('button', { name: '確認入帳：午餐' }).dblclick();
  await expect(page).toHaveURL(`${origin}/transactions`);
  expect(writes()).toHaveLength(1);
  expect(writes()[0]?.body).toMatchObject({ amount: 15000 });
});

test('借還頁首次開助手，須核對後才入帳並回到交易明細', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const requests = await useFictionalLedger(page);
  await page.goto(`${origin}/transactions?view=debts&tab=overview`);
  await page.getByRole('button', { name: 'AI 記帳' }).click();
  const assistant = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await assistant.getByRole('button', { name: '午餐 145 元' }).click();
  await assistant.getByRole('button', { name: '送出' }).click();
  const writes = () =>
    requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/transactions'));
  expect(writes()).toHaveLength(0);
  await assistant.getByRole('button', { name: '確認入帳：午餐' }).click();
  await expect(page).toHaveURL(`${origin}/transactions`);
  expect(writes()).toHaveLength(1);
});

test('MT1：統計、分類與借還共用作用中帳本，分類保留原指定帳本', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 420 });
  const other = {
    ...fictionalLedger,
    id: 'fictional-travel',
    name: '旅行帳本',
    kind: 'SHARED',
  } as const;
  const requests = await useFictionalLedger(
    page,
    'light',
    [fictionalDraft],
    [fictionalLedger, other],
  );
  await page.goto(`${origin}/stats?ledger=${other.id}&tab=cat&month=2026-11`);
  const topbar = page.locator('[data-touch-topbar]');
  const switcher = topbar.getByRole('group', { name: '作用中帳本' });
  const trigger = switcher.getByRole('button', { name: /旅行帳本/ });
  await trigger.click();
  expect(await switcher.getByRole('option', { name: /旅行帳本/ }).textContent()).not.toContain('✓');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(switcher.getByRole('button', { name: /日常帳本/ })).toBeFocused();
  await expect(page).toHaveURL(/ledger=fictional-ledger/);
  await expect(page).toHaveURL(/month=2026-11/);
  await expect
    .poll(() => requests.some(({ path }) => path === `/ledgers/${fictionalLedger.id}/statistics`))
    .toBe(true);

  await page.goto(`${origin}/categories?ledgerId=${other.id}`);
  await expect(
    page.getByText(
      `你正在管理「${other.name}」的分類。記帳目前使用的是「${fictionalLedger.name}」。`,
    ),
  ).toBeVisible();
  await expect(page.getByRole('combobox', { name: '管理哪一本帳本的分類' })).toHaveCount(0);
  const launcher = page.getByRole('button', { name: 'AI 記帳' });
  await launcher.click();
  const assistant = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await assistant.getByRole('textbox').fill('尚未送出');
  await expect(assistant.getByText(fictionalLedger.name, { exact: true })).toBeVisible();
  await assistant.getByRole('button', { name: '收起對話' }).click();
  await expect(launcher).toBeFocused();
  await expect(page).toHaveURL(/categories\?ledgerId=fictional-travel/);
  await page.getByRole('link', { name: '交易', exact: true }).click();
  await page.getByRole('button', { name: '借還', exact: true }).click();
  await launcher.click();
  await expect(assistant.getByRole('textbox')).toHaveValue('尚未送出');
  await assistant.getByRole('button', { name: '收起對話' }).click();
  await expect(page).toHaveURL(/view=debts/);
  expect(requests.filter(({ method }) => method === 'POST')).toHaveLength(0);
});

test('MT2：其他依序升起，短畫面仍可選到底，收起保留捲動與焦點', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 420 });
  await useFictionalLedger(page);
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '總覽' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 170));
  const scrollY = await page.evaluate(() => window.scrollY);
  expect(scrollY).toBeGreaterThan(0);
  const launcher = page.getByRole('button', { name: '其他' });
  const menu = page.getByRole('dialog', { name: '其他' });
  await launcher.click();
  expect(await menu.getByRole('link').allTextContents()).toEqual(['帳戶', '帳本', '分類', '對象']);
  const timings = await menu.getByRole('link').evaluateAll((links) =>
    links.map((link) => {
      const timing = link.getAnimations()[0]?.effect?.getTiming();
      return [timing?.duration, timing?.delay];
    }),
  );
  expect(timings).toEqual([
    [245, 102],
    [245, 68],
    [245, 34],
    [245, 0],
  ]);
  const backgroundCanFocus = await page.locator('[data-avatar]').evaluate((button) => {
    button.focus();
    return document.activeElement === button;
  });
  expect(backgroundCanFocus).toBe(false);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(launcher).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
  await expect(page).toHaveURL(`${origin}/`);

  for (let index = 0; index < 3; index++) {
    await launcher.click();
    await menu.getByRole('button', { name: '關閉其他選單' }).click();
    await expect(menu).toBeHidden();
    await expect(launcher).toBeFocused();
  }
  await launcher.click();
  await page.mouse.click(20, 150);
  await expect(menu).toBeHidden();
  await expect(launcher).toBeFocused();

  const avatar = page.locator('[data-avatar]');
  await avatar.click();
  const profile = page.getByRole('dialog', { name: '帳號選單' });
  await profile.getByRole('button', { name: '設定' }).click();
  const settings = page.getByRole('dialog', { name: '設定' });
  await settings.getByRole('switch', { name: '動畫', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await expect(avatar).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'off');

  for (const [label, path] of [
    ['對象', '/counterparties'],
    ['分類', '/categories'],
    ['帳本', '/ledgers'],
    ['帳戶', '/accounts'],
  ]) {
    await launcher.click();
    expect(await menu.evaluate((element) => element.getAnimations({ subtree: true }).length)).toBe(
      0,
    );
    await menu.getByRole('link', { name: label, exact: true }).click();
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
    await expect(page).toHaveURL(`${origin}${path}`);
  }
  await expect(page.getByText('本月月底總資產')).toBeVisible();
  await avatar.click();
  await profile.getByRole('link', { name: '個人資料' }).click();
  await expect(page).toHaveURL(`${origin}/profile`);
  await avatar.click();
  await profile.getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('navigation', { name: '手機導覽' })).toHaveCount(0);
  await expect(avatar).toHaveCount(0);
});

test('MT3：兩頁的新增交易按鈕同位置，明細篩選緊鄰左側', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  await useFictionalLedger(page);
  await page.goto(origin);
  const add = page.getByRole('button', { name: '新增交易' });
  await expect(add).toBeVisible();
  const homeButton = await add.boundingBox();
  expect(homeButton!.height).toBeGreaterThanOrEqual(44);
  const summary = page.locator('[data-home-card-id="net"]');
  await expect(summary).toBeVisible();
  await summary.click();
  await expect(page).toHaveURL(/\/stats\?/);
  await page
    .getByRole('navigation', { name: '手機導覽' })
    .getByRole('link', { name: '交易' })
    .click();
  await expect(add).toBeVisible();
  expect(await add.boundingBox()).toEqual(homeButton);
  const filter = page.getByRole('button', { name: '篩選' });
  const filterButton = await filter.boundingBox();
  expect(filterButton!.x + filterButton!.width).toBeLessThan(homeButton!.x);
  await filter.click();
  await expect(page.getByRole('region', { name: '篩選交易' })).toBeVisible();
  await page.getByRole('button', { name: '借還', exact: true }).click();
  await expect(add).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'AI 記帳' })).toBeVisible();
});

test('訪客沒有手機導覽，也不請求帳務資料', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 420 });
  const requests = await useFictionalLedger(page, 'light', [], [], false);
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '記帳系統' })).toBeVisible();
  await expect(page.locator('[data-touch-topbar], [data-mobile-navigation]')).toHaveCount(0);
  expect(requests).toHaveLength(0);
});

import { fileURLToPath } from 'node:url';
import type { TransactionDraft } from '@ledger/shared';
import { expect, test, type Page } from '@playwright/test';
import {
  fictionalDraft,
  fictionalLedger,
  fictionalLedgerRead,
} from '../src/test/mobile-assistant-fixtures';

const origin = 'http://ledger-offline.test';
const dist = new URL('../dist/', import.meta.url);

/** 攔截所有瀏覽器請求，從本機提供前端檔案及虛構帳務。 */
async function useFictionalLedger(
  page: Page,
  theme: 'light' | 'dark' = 'light',
  drafts: readonly TransactionDraft[] = [fictionalDraft],
) {
  const requests: { path: string; method: string; body: unknown }[] = [];
  await page.addInitScript((theme) => {
    localStorage.setItem('ledger.accessToken', 'fictional-token');
    localStorage.setItem('ledger.theme', theme);
  }, theme);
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
      if (path === '/ledgers') return route.fulfill({ json: [fictionalLedger], headers });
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
      return route.fulfill({ json: fictionalLedgerRead(path), headers });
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
  ['/accounts', '帳戶', '帳戶'],
] as const;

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
          await expect(nav.getByRole('link', { name: label })).toHaveAttribute(
            'aria-current',
            'page',
          );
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
  expect(geometry.frames[0]?.['clipPath']).toBe(`circle(28px at ${geometry.x}px ${geometry.y}px)`);
  expect(geometry.frames[1]?.['clipPath']).toBe(
    `circle(${Math.ceil(geometry.farthest)}px at ${geometry.x}px ${geometry.y}px)`,
  );

  const dialog = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await expect(dialog).toBeVisible();
  expect(
    await page.getByRole('button', { name: '主選單' }).evaluate((menu: HTMLButtonElement) => {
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
  await expect(page.getByRole('button', { name: 'AI 記帳' })).toHaveCount(1);
  const nav = page.getByRole('navigation', { name: '手機導覽' });
  await nav
    .getByRole('button', { name: 'AI 記帳' })
    .evaluate((button: HTMLButtonElement) => button.click());
  const assistant = page.getByRole('dialog', { name: 'AI 記帳助手' });
  await expect(assistant.getByRole('textbox', { name: '記帳或查詢' })).toHaveValue('還未送出');
  await page.setViewportSize({ width: 901, height: 760 });
  await expect(assistant).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'AI 記帳' })).toHaveCount(1);
  if (await page.getByRole('button', { name: '回到編輯' }).isVisible()) {
    await page.getByRole('button', { name: '回到編輯' }).click();
  }
  await expect(amount).toHaveValue('725');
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

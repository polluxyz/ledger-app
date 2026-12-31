/** 瀏覽器返回時觸發帳本清單失敗，實測原生視窗有沒有攔住重試。 */
import { createCategory, createTransaction, listAccounts, personalLedger } from './api';
import { expect, test } from './fixtures';
import { expectDeleteConfirmationLayers } from './mobile-touch-expectations';
import type { APIRequestContext, Page } from '@playwright/test';

async function failLedgerReadOnBack(page: Page) {
  let finishRead!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  let reads = 0;
  const listUrl = (url: URL) => url.pathname.endsWith('/ledgers') && !url.search;
  await page.route(listUrl, async (route) => {
    if (++reads > 1) return route.fallback();
    await pending;
    await route.fulfill({ status: 404, json: { errorCode: 'NOT_FOUND' } });
  });
  const refreshing = page.waitForRequest((req) => listUrl(new URL(req.url())));
  await page.evaluate(() => {
    const { key, idx, usr } = history.state as { key?: string; idx: number; usr?: unknown };
    const current = location.pathname + location.search;
    const previous = new URL(location.href);
    previous.searchParams.set('ledger', 'missing');
    history.replaceState({ key: 'missing-ledger', idx, usr }, '', previous);
    history.pushState({ key, idx: idx + 1, usr }, '', current);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    window.dispatchEvent(new Event('visibilitychange'));
  });
  await refreshing;
  await page.goBack();
  await expect(page).toHaveURL(/ledger=missing/);
  finishRead();
}

async function retryLedgerRead(page: Page, ledgerId: string) {
  const retry = page.getByRole('button', { name: '重試帳本清單' });
  await expect(retry).toBeVisible();
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  await retry.focus();
  await expect(retry).toBeFocused();
  await retry.click();
  await expect(page).toHaveURL(new RegExp(`ledger=${ledgerId}`));
}

async function openDeleteConfirmation(
  page: Page,
  request: APIRequestContext,
  token: string,
  draftTitle?: string,
) {
  const ledger = await personalLedger(request, token);
  const category = await createCategory(request, token, ledger.id, {
    name: '虛構分類',
    type: 'EXPENSE',
  });
  const account = (await listAccounts(request, token)).find((item) => !item.isTemporary);
  if (!account) throw new Error('測試需要預設帳戶');
  const entry = await createTransaction(request, token, ledger.id, {
    type: 'EXPENSE',
    amount: 1234,
    date: new Date().toISOString().slice(0, 10),
    title: '虛構交易',
    categoryId: category.id,
    accountId: account.id,
  });
  await page.goto('/transactions');
  await page.getByText('虛構交易', { exact: true }).click();
  const editor = page.getByRole('dialog', { name: '編輯交易' });
  if (draftTitle) await editor.getByRole('textbox', { name: '名稱' }).fill(draftTitle);
  await editor.getByRole('button', { name: '刪除', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: '刪除交易' });
  await expect(confirmation).toBeVisible();
  return { ledger, entry, confirmation };
}

for (const saving of [false, true]) {
  test(`交易刪除確認在等待帳本時釋放重試按鈕${saving ? '（刪除進行中）' : ''}`, async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { ledger, entry, confirmation } = await openDeleteConfirmation(
      page,
      request,
      userA.token,
    );
    let deletes = 0;
    let finishDelete!: () => void;
    const pendingDelete = new Promise<void>((resolve) => {
      finishDelete = resolve;
    });
    await page.route(
      (url) => url.pathname.endsWith(`/transactions/${entry.id}`),
      async (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        deletes++;
        if (saving) {
          await pendingDelete;
          await route.fulfill({ status: 404, json: { errorCode: 'NOT_FOUND' } });
        } else {
          await route.abort();
        }
      },
    );
    const retained = page.locator('dialog[aria-label="刪除交易"]');
    if (saving) {
      const wrote = page.waitForRequest((req) => req.method() === 'DELETE');
      await confirmation.getByRole('button', { name: '刪除', exact: true }).click();
      await wrote;
    }

    await failLedgerReadOnBack(page);
    await retryLedgerRead(page, ledger.id);
    await expect(retained).toBeAttached();
    await expect(page.locator('dialog:modal')).toHaveCount(0);
    if (saving) {
      finishDelete();
      await expect(retained.getByRole('alert', { includeHidden: true })).toBeAttached();
      await expect(page.locator('dialog:modal')).toHaveCount(0);
    }
    expect(deletes).toBe(saving ? 1 : 0);
  });
}

for (const width of [1280, 820]) {
  test(`${width}px 下收起右側欄也釋放交易刪除確認`, async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await openDeleteConfirmation(page, request, userA.token);
    await expectDeleteConfirmationLayers(page, width === 820);
    await page.evaluate(() => {
      const { idx, key, usr } = history.state as { idx: number; key?: string; usr?: unknown };
      history.replaceState({ idx, key: 'previous-page', usr }, '', '/transactions');
      history.pushState({ idx: idx + 1, key, usr }, '', '/transactions');
    });
    await page.goBack();
    await expect(page.locator('[data-registered]')).not.toHaveAttribute('data-open');
    await expect(page.locator('dialog:modal')).toHaveCount(0);
    await page.getByRole('button', { name: '新增交易' }).click();
    await expect(page.getByRole('group', { name: '新增一筆交易' })).toBeVisible();
  });
}

for (const succeeds of [true, false]) {
  test(`返回後重開同一筆保留刪除請求（成功=${succeeds}）`, async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { ledger, entry, confirmation } = await openDeleteConfirmation(
      page,
      request,
      userA.token,
      '未儲存的名稱',
    );
    let deletes = 0;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await page.route(
      (url) => url.pathname.endsWith(`/transactions/${entry.id}`),
      async (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        deletes++;
        await pending;
        if (succeeds) await route.continue();
        else await route.fulfill({ status: 404, json: { errorCode: 'NOT_FOUND' } });
      },
    );
    const sent = page.waitForRequest((req) => req.method() === 'DELETE');
    await confirmation.getByRole('button', { name: '刪除', exact: true }).click();
    await sent;
    try {
      await failLedgerReadOnBack(page);
      await retryLedgerRead(page, ledger.id);
      await page.getByText('虛構交易', { exact: true }).click();
      await expect(confirmation.getByRole('button', { name: '刪除中…' })).toBeDisabled({
        timeout: 3_000,
      });
    } finally {
      finish();
    }
    if (succeeds) {
      await expect(confirmation).toBeHidden();
      await expect(page.getByText('虛構交易', { exact: true })).toHaveCount(0);
    } else {
      await expect(confirmation.getByRole('alert')).toContainText('找不到這筆資料');
      await confirmation.getByRole('button', { name: '取消' }).click();
      await expect(page.getByRole('textbox', { name: '名稱' })).toHaveValue('未儲存的名稱');
    }
    expect(deletes).toBe(1);
  });
}

test('統計篩選在等待帳本時也釋放重試按鈕', async ({ signedInPage: page, userA, request }) => {
  const ledger = await personalLedger(request, userA.token);
  await page.goto(`/stats?ledger=${ledger.id}`);
  await page.getByRole('button', { name: '篩選', exact: true }).click();
  await expect(page.locator('dialog:modal')).toHaveCount(1);

  await failLedgerReadOnBack(page);
  await retryLedgerRead(page, ledger.id);
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '統計', exact: true })).toBeVisible();
});

/** 瀏覽器返回時觸發帳本清單失敗，實測原生視窗有沒有攔住重試。 */
import { createCategory, createTransaction, listAccounts, personalLedger } from './api';
import { expect, test } from './fixtures';
import type { Page } from '@playwright/test';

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

for (const saving of [false, true]) {
  test(`交易刪除確認在等待帳本時釋放重試按鈕${saving ? '（刪除進行中）' : ''}`, async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const ledger = await personalLedger(request, userA.token);
    const category = await createCategory(request, userA.token, ledger.id, {
      name: '虛構分類',
      type: 'EXPENSE',
    });
    const account = (await listAccounts(request, userA.token)).find((item) => !item.isTemporary);
    if (!account) throw new Error('測試需要預設帳戶');
    const entry = await createTransaction(request, userA.token, ledger.id, {
      type: 'EXPENSE',
      amount: 1234,
      date: new Date().toISOString().slice(0, 10),
      title: '虛構交易',
      categoryId: category.id,
      accountId: account.id,
    });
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
    await page.goto('/transactions');
    await page.getByText('虛構交易', { exact: true }).click();
    const editor = page.getByRole('dialog', { name: '編輯交易' });
    await editor.getByRole('button', { name: '刪除', exact: true }).click();
    const confirmation = page.getByRole('dialog', { name: '刪除交易' });
    await expect(confirmation).toBeVisible();
    if (saving) {
      const wrote = page.waitForRequest((req) => req.method() === 'DELETE');
      await confirmation.getByRole('button', { name: '刪除', exact: true }).click();
      await wrote;
    }

    await failLedgerReadOnBack(page);
    await retryLedgerRead(page, ledger.id);
    if (saving) {
      finishDelete();
      await expect(confirmation.getByRole('alert')).toBeVisible();
      await expect(confirmation.getByRole('button', { name: '刪除', exact: true })).toBeDisabled();
    } else {
      await expect(page.locator('dialog:modal')).toHaveCount(0);
    }
    expect(deletes).toBe(saving ? 1 : 0);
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

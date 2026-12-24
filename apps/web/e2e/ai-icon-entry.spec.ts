import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CreateTransactionRequest } from '@ledger/shared';
import { formatMoney } from '../src/lib/format';
import {
  addMember,
  createAccount,
  createCategory,
  createLedger,
  createTransaction,
  listAccounts,
  listLedgerTransactions,
  personalLedger,
  putHomeLayout,
  updateMemberRole,
} from './api';
import { expect, test } from './fixtures';
import {
  expectCardOrder,
  movePointerToCardSide,
  wideCategoriesDefaultLayout,
  watchHomeLayoutRequests,
} from './home-layout-edit-helpers';
import {
  homeActivityRow,
  newTransactionForm,
  openDashboard,
  openNewTransaction,
  openTransactions,
  selectCategory,
  switchLedger,
} from './ui';

const TWO_MEALS_TEXT = '早餐 60 現金、午餐 120 刷卡';

/**
 * 新入口的瀏覽器驗收：真實 API 建立帳務資料，假 provider 負責回傳固定草稿。
 * 門檻情境用 Playwright route 延遲同一個真實請求，檢查跨頁共用與寫入鎖。
 */
test.describe('AI 記帳圖示入口', () => {
  test('AP-12、AP-15：開關停用仍能使用文字，窄版不顯示匯入', async ({ signedInPage: page }) => {
    await page.route('**/import-batches?*', (route) =>
      route.fulfill({
        status: 403,
        json: { statusCode: 403, errorCode: 'IMPORT_NOT_OPEN', message: '匯入尚未開放' },
      }),
    );
    await page.route('**/import-confirmations?*', (route) =>
      route.fulfill({
        json: {
          items: [
            {
              batchId: 'fictional-batch',
              confirmationId: 'fictional-record',
              createdAt: '2026-12-22T08:00:00Z',
              transactionCount: 1,
              groupCount: 1,
              undoneGroupCount: 0,
              sourceTypes: ['CSV'],
            },
          ],
          page: 1,
          limit: 20,
          total: 1,
        },
      }),
    );
    await page.setViewportSize({ width: 901, height: 900 });
    await openTransactions(page);
    await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
    await expect(page.getByRole('button', { name: '匯入尚未開放' })).toBeDisabled();
    await page.getByRole('button', { name: '匯入紀錄', exact: true }).click();
    const history = page.getByRole('region', { name: '匯入紀錄' });
    await expect(history).toContainText('1 筆關聯交易');
    await page.getByRole('button', { name: '返回', exact: true }).click();
    const input = page.getByRole('textbox', { name: '用一句話記帳' });
    await input.fill('早餐 60 現金');
    await expect(input).toBeEnabled();
    await expect(page.getByRole('button', { name: '送出', exact: true })).toBeEnabled();
    await page.setViewportSize({ width: 899, height: 900 });
    await expect(page.getByRole('button', { name: /匯入尚未開放|加入附件/ })).toHaveCount(0);
  });

  test('SC-IK14：全部確認第 2 筆回應遺失後改走表單重試只記一次', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash, breakfastCategory } = await createPersonalAiCatalog(
      request,
      userA.token,
    );
    const titles = ['防重一', '防重二', '防重三'];
    await page.route('**/ai/parse-transaction', (route) =>
      route.fulfill({
        json: {
          drafts: titles.map((title) => ({
            ledgerId: personal.id,
            type: 'EXPENSE',
            amount: 6000,
            date: '2026-10-23',
            title,
            categoryId: breakfastCategory.id,
            newCategoryName: null,
            accountId: cash.id,
            toAccountId: null,
            accountCandidateIds: [],
            toAccountCandidateIds: [],
          })),
        },
      }),
    );
    const writes: Array<{ key: string | null; body: CreateTransactionRequest }> = [];
    await page.route('**/ledgers/*/transactions', async (route) => {
      const sent = route.request();
      if (sent.method() !== 'POST') {
        await route.continue();
        return;
      }
      writes.push({
        key: await sent.headerValue('Idempotency-Key'),
        body: sent.postDataJSON() as CreateTransactionRequest,
      });
      if (writes.length === 2) {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
      } else await route.continue();
    });
    await page.reload();
    await openDashboard(page);
    await submitFromCurrentPage(page, '三筆早餐');
    await expect(page.getByRole('button', { name: /^確認入帳：/ })).toHaveCount(3);
    await page.getByRole('button', { name: '全部確認', exact: true }).click();
    await expect(page.getByText('尚未確認，請重試')).toBeVisible();
    await expect(page.getByRole('button', { name: /^確認入帳：/ })).toHaveCount(2);
    const editSecond = page.getByRole('button', { name: '修改草稿：防重二', exact: true });
    await expect(editSecond).toBeVisible();
    const savedBeforeRetry = await listLedgerTransactions(request, userA.token, personal.id);
    expect(savedBeforeRetry.total).toBe(2);
    const savedSecond = savedBeforeRetry.items.find((item) => item.title === '防重二');
    expect(savedSecond).toMatchObject({ amount: 6000, date: '2026-10-23T00:00:00.000Z' });

    await editSecond.click();
    const form = draftEditor(page);
    await expect(form.getByLabel('日期')).toHaveValue('2026-10-23');
    await form.getByLabel('金額').fill('65');
    const conflict = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/transactions') &&
        response.status() === 409,
    );
    await updateAndConfirm(page, '防重二');
    await conflict;
    await expect(page.getByText('已記錄過', { exact: true })).toBeVisible();
    await expect(editSecond).toBeVisible();

    await editSecond.click();
    await form.getByLabel('金額').fill('60');
    await updateAndConfirm(page, '防重二');
    await expect(editSecond).toHaveCount(0);
    await expect(page.getByRole('button', { name: '全部確認', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '確認入帳：防重三', exact: true }).click();
    await expect(page.getByRole('button', { name: /^確認入帳：/ })).toHaveCount(0);
    expect(writes).toHaveLength(5);
    expect(writes[1]?.key).toBeTruthy();
    expect(writes[1]?.body.date).toBe('2026-10-23T00:00:00.000Z');
    expect(writes[2]).toEqual({
      key: writes[1]?.key,
      body: { ...writes[1]?.body, amount: 6500 },
    });
    expect(writes[3]).toEqual(writes[1]);

    const { items: records, total } = await listLedgerTransactions(
      request,
      userA.token,
      personal.id,
    );
    expect(total).toBe(3);
    expect(records.find((item) => item.title === '防重二')?.id).toBe(savedSecond?.id);
    for (const title of titles)
      expect(records.filter((item) => item.title === title).map((item) => item.amount)).toEqual([
        6000,
      ]);
    expect(
      (await listAccounts(request, userA.token)).find((item) => item.id === cash.id)?.balance,
    ).toBe(cash.balance - 18000);
  });
  test('SC-IK14：手動交易回應遺失後重試只記一次', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash, breakfastCategory } = await createPersonalAiCatalog(
      request,
      userA.token,
    );
    let lost = false;
    await page.route('**/ledgers/*/transactions', async (route) => {
      if (route.request().method() === 'POST' && !lost) {
        lost = true;
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
      } else await route.continue();
    });
    await page.reload();
    await openNewTransaction(page);
    const form = newTransactionForm(page);
    await form.getByLabel('金額').fill('60');
    await form.getByLabel('名稱').fill('防重早餐');
    await selectCategory(form, breakfastCategory.name);
    await form.getByLabel('帳戶').selectOption(cash.id);
    await form.getByRole('button', { name: '新增', exact: true }).click();
    await expect(form.getByRole('alert')).toBeVisible();
    await form.getByRole('button', { name: '新增', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await listLedgerTransactions(request, userA.token, personal.id)).items.filter(
            (item) => item.title === '防重早餐',
          ).length,
      )
      .toBe(1);
    expect(
      (await listAccounts(request, userA.token)).find((item) => item.id === cash.id)?.balance,
    ).toBe(cash.balance - 6000);
  });

  test('SC-P28：沒有帳本時隱藏入口，也不送解析請求', async ({ signedInPage: page }) => {
    let parseRequests = 0;
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'GET' && url.pathname.endsWith('/ledgers')) {
        await route.fulfill({ json: [] });
        return;
      }
      if (route.request().method() === 'POST' && url.pathname.endsWith('/ai/parse-transaction')) {
        parseRequests += 1;
      }
      await route.continue();
    });

    await page.reload();
    await expect(page.getByRole('button', { name: /^AI 記帳/ })).toHaveCount(0);
    expect(parseRequests).toBe(0);
  });

  test('SC-P28：助手錯誤不改變橫條高度，收起後可重新展開查看原句與錯誤', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await createPersonalAiCatalog(request, userA.token);
    await page.route('**/ai/parse-transaction', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          statusCode: 503,
          errorCode: 'AI_UNAVAILABLE',
          message: 'provider detail must not reach the UI',
        }),
      }),
    );
    await page.reload();
    await openDashboard(page);

    const toggle = page.getByRole('button', { name: 'AI 記帳', exact: true });
    const collapsedHeight = await toolbarHeight(toggle);
    await toggle.click();
    const input = page.getByRole('textbox', { name: '用一句話記帳' });
    await expect(input).toBeFocused();
    const expandedHeight = await toolbarHeight(toggle);
    expect(expandedHeight).toBe(collapsedHeight);

    await input.fill('早餐 60 現金');
    await page.getByRole('button', { name: '送出', exact: true }).click();
    const error = page
      .getByRole('region', { name: 'AI 記帳助手' })
      .getByText('AI 暫時沒有回應，請稍後再試。');
    const announcement = page
      .getByRole('status')
      .filter({ hasText: 'AI 暫時沒有回應，請稍後再試。' });
    await expect(error).toBeVisible();
    expect(await toolbarHeight(toggle)).toBe(collapsedHeight);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(announcement).toHaveAttribute('aria-live', 'polite');
    await expect(toggle).toHaveAttribute('data-error', 'true');
    await toggle.click();
    await expect(input).toHaveValue('早餐 60 現金');
    await expect(error).toBeVisible();
    expect(await toolbarHeight(toggle)).toBe(collapsedHeight);
  });

  test('SC-P28：檢視者可聚焦看到提示，借還與其他頁不顯示入口', async ({
    signedInPage: page,
    userA,
    userB,
    request,
  }) => {
    const shared = await createLedger(request, userB.token, {
      name: '唯讀帳本',
      kind: 'SHARED',
    });
    await addMember(request, userB.token, shared.id, {
      email: userA.email,
      role: 'VIEWER',
    });
    let parseRequests = 0;
    await page.route('**/ai/parse-transaction', async (route) => {
      parseRequests += 1;
      await route.continue();
    });
    await page.reload();
    await switchLedger(page, shared.name);

    const viewerEntry = page.getByRole('button', { name: 'AI 記帳：只能檢視', exact: true });
    await expect(viewerEntry).toHaveAttribute('aria-disabled', 'true');
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    for (let index = 0; index < 40; index += 1) {
      await page.keyboard.press('Tab');
      if (await viewerEntry.evaluate((element) => document.activeElement === element)) break;
    }
    await expect(viewerEntry).toBeFocused();
    await expect(page.getByRole('tooltip', { name: '只能檢視' })).toBeVisible();
    await viewerEntry.evaluate((element) => (element as HTMLButtonElement).click());
    await expect(page.getByRole('textbox', { name: '用一句話記帳' })).toHaveCount(0);
    expect(parseRequests).toBe(0);

    await page
      .getByRole('navigation', { name: '主要導覽' })
      .getByRole('link', { name: '帳戶' })
      .click();
    await expect(page.getByRole('button', { name: /^AI 記帳/ })).toHaveCount(0);
    await openDebtsView(page);
    await expect(page.getByRole('button', { name: /^AI 記帳/ })).toHaveCount(0);
    expect(parseRequests).toBe(0);
  });

  test('SC-P29：首頁完成第 1～4 步，儲存後最近交易與帳戶餘額即時更新', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash, credit, breakfastCategory } = await createPersonalAiCatalog(
      request,
      userA.token,
    );
    await createTransaction(request, userA.token, personal.id, {
      type: 'EXPENSE',
      amount: 100,
      date: new Date().toISOString().slice(0, 10),
      title: '首頁 AI 預設帳戶前置',
      categoryId: breakfastCategory.id,
      accountId: cash.id,
    });
    await page.reload();
    await openDashboard(page);

    await submitFromCurrentPage(page, TWO_MEALS_TEXT);
    const breakfastConfirm = page.getByRole('button', { name: '確認入帳：早餐', exact: true });
    await expect(breakfastConfirm).toBeVisible();
    await expect(page.getByRole('button', { name: '修改草稿：午餐', exact: true })).toBeVisible();
    await breakfastConfirm.click();
    await expect(homeActivityRow(page, '-$60')).toContainText('早餐');

    const accountsAfterBreakfast = await listAccounts(request, userA.token);
    const cashAfterBreakfast = accountsAfterBreakfast.find((account) => account.id === cash.id);
    if (!cashAfterBreakfast) throw new Error('找不到首頁現金帳戶。');
    await expect(page.getByLabel(`${cash.name}餘額`)).toHaveText(
      formatMoney(cashAfterBreakfast.balance),
    );

    await page.getByRole('button', { name: '修改草稿：午餐', exact: true }).click();
    const form = draftEditor(page);
    await form.getByLabel('金額').fill('125');
    await updateAndConfirm(page, '午餐');
    await expect(homeActivityRow(page, '-$125')).toContainText('午餐');
    await expect(page.getByRole('button', { name: '修改草稿：午餐', exact: true })).toHaveCount(0);

    const accountsAfterLunch = await listAccounts(request, userA.token);
    const creditAfterLunch = accountsAfterLunch.find((account) => account.id === credit.id);
    if (!creditAfterLunch) throw new Error('找不到首頁信用卡帳戶。');
    await expect(page.getByLabel(`${credit.name}餘額`)).toHaveText(
      formatMoney(creditAfterLunch.balance),
    );
  });

  test('SC-P29：版面編輯模式仍可送出 AI 並確認或移除草稿', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await createPersonalAiCatalog(request, userA.token);
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.reload();
    await openDashboard(page);
    await enterHomeLayoutEditor(page);

    await submitFromCurrentPage(page, TWO_MEALS_TEXT);
    const breakfastConfirm = page.getByRole('button', {
      name: '確認入帳：早餐',
      exact: true,
    });
    const lunchEdit = page.getByRole('button', { name: '修改草稿：午餐', exact: true });
    await expect(breakfastConfirm).toBeVisible();
    await expect(lunchEdit).toBeVisible();

    await breakfastConfirm.click();
    await expect(breakfastConfirm).toHaveCount(0);
    await expect(lunchEdit).toBeVisible();
    await page.getByRole('button', { name: '移除草稿：午餐', exact: true }).click();
    await expect(lunchEdit).toHaveCount(0);
    await expect(page.getByRole('button', { name: '完成', exact: true })).toBeVisible();
  });

  test('SC-P29：版面編輯模式透過表單新增後移除草稿', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await createPersonalAiCatalog(request, userA.token);
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.reload();
    await openDashboard(page);
    await enterHomeLayoutEditor(page);

    await submitFromCurrentPage(page, TWO_MEALS_TEXT);
    const lunchEdit = page.getByRole('button', { name: '修改草稿：午餐', exact: true });
    await lunchEdit.click();
    const form = draftEditor(page);
    await expect(form).toBeVisible();
    await form.getByLabel('金額').fill('125');
    await updateAndConfirm(page, '午餐');

    await expect(lunchEdit).toHaveCount(0);
    await expect(page.getByRole('button', { name: '完成', exact: true })).toBeVisible();
  });

  test('SC-P29：編輯模式中切帳本及往返交易頁後草稿仍在', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal } = await createPersonalAiCatalog(request, userA.token);
    const otherLedger = await createLedger(request, userA.token, { name: '草稿跨帳本測試' });
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.reload();
    await openDashboard(page);
    await enterHomeLayoutEditor(page);

    await submitFromCurrentPage(page, TWO_MEALS_TEXT);
    const breakfastEdit = page.getByRole('button', { name: '修改草稿：早餐', exact: true });
    await expect(breakfastEdit).toBeVisible();
    await switchLedger(page, otherLedger.name);
    await expect(page.getByTestId('home-layout-edit-viewport')).toBeVisible();
    const breakfastRow = page
      .getByRole('region', { name: '請核對交易草稿' })
      .filter({ has: breakfastEdit });
    await expect(breakfastRow).toContainText(personal.name);

    await openTransactions(page);
    await openDashboard(page);
    await openAssistant(page);
    await expect(page.getByTestId('home-layout-edit-viewport')).toBeVisible();
    await expect(breakfastEdit).toBeVisible();
    await expect(page.getByRole('button', { name: '完成', exact: true })).toBeVisible();
  });

  test('SC-P29、2l §3.4：AI 回應在面板出現，首頁依放開當下位置拖放', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await createPersonalAiCatalog(request, userA.token);
    await page.setViewportSize({ width: 2800, height: 2200 });
    await putHomeLayout(request, userA.token, {
      schemaVersion: 1,
      expectedRevision: 0,
      layout: wideCategoriesDefaultLayout(),
    });
    await page.reload();
    await openDashboard(page);
    const network = await watchHomeLayoutRequests(page);
    await enterHomeLayoutEditor(page);

    let releaseParse: (() => void) | undefined;
    const parseGate = new Promise<void>((resolve) => {
      releaseParse = resolve;
    });
    let parseRequests = 0;
    await page.route('**/ai/parse-transaction', async (route) => {
      parseRequests += 1;
      await parseGate;
      await route.continue();
    });

    try {
      await submitFromCurrentPage(page, TWO_MEALS_TEXT);
      await expect.poll(() => parseRequests).toBe(1);

      const categories = page.locator('[data-home-card-id="categories"]');
      const targetBefore = await categories.boundingBox();
      if (!targetBefore) throw new Error('找不到首頁支出分類卡。');
      await movePointerToCardSide(page, 'accounts', 'categories', 'bottom');
      await expect(
        page.locator('[aria-hidden="true"]').filter({ hasText: '帳戶' }).last(),
      ).toBeVisible();

      releaseParse?.();
      releaseParse = undefined;
      await expect(page.getByRole('button', { name: '確認入帳：早餐', exact: true })).toBeVisible();
      await expect.poll(async () => (await categories.boundingBox())?.y ?? -1).toBe(targetBefore.y);

      const targetAfter = await categories.boundingBox();
      if (!targetAfter) throw new Error('AI 草稿出現後找不到首頁支出分類卡。');
      await page.mouse.move(
        targetAfter.x + targetAfter.width / 2,
        targetAfter.y + targetAfter.height * 0.85,
        { steps: 14 },
      );
      await expect(
        page.locator('[data-home-card-id="categories"] > [aria-hidden="true"]'),
      ).toBeVisible();
      await page.mouse.up();

      await expectCardOrder(page, [
        'expense',
        'income',
        'net',
        'trend',
        'categories',
        'accounts',
        'activity',
        'debts',
      ]);
      await page.getByRole('button', { name: '完成', exact: true }).click();
      await expect(page.getByRole('button', { name: '編輯', exact: true })).toBeVisible();
      expect(network.puts).toHaveLength(1);
    } finally {
      releaseParse?.();
      await page.mouse.up();
    }
  });

  test('AP-09：解析中切走再切回帳本，舊回應不得出現', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal } = await createPersonalAiCatalog(request, userA.token);
    const otherLedger = await createLedger(request, userA.token, { name: '解析中切換帳本' });
    let releaseParse: (() => void) | undefined;
    const parseGate = new Promise<void>((resolve) => {
      releaseParse = resolve;
    });
    let parseRequests = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/ai/parse-transaction')) parseRequests += 1;
    });
    await page.route(
      '**/ai/parse-transaction',
      async (route) => {
        await parseGate;
        // 只有漏掉取消時才會送出先前停住的請求。
        if (!route.request().failure()) await route.continue();
      },
      { times: 1 },
    );

    try {
      await page.reload();
      await openTransactions(page);
      await submitFromCurrentPage(page, TWO_MEALS_TEXT);
      await expect.poll(() => parseRequests).toBe(1);
      await expect(page.getByRole('textbox', { name: '用一句話記帳' })).toBeDisabled();
      const aborted = page.waitForEvent('requestfailed', {
        predicate: (request) => request.url().endsWith('/ai/parse-transaction'),
      });

      await switchLedger(page, otherLedger.name);
      const cancelled = await aborted;
      expect(cancelled.failure()?.errorText).toMatch(/aborted|cancelled/i);
      await switchLedger(page, personal.name);
      await openDashboard(page);
      await openAssistant(page);
      const input = page.getByRole('textbox', { name: '用一句話記帳' });
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue('');

      releaseParse?.();
      await expect(page.getByRole('button', { name: '修改草稿：早餐', exact: true })).toHaveCount(
        0,
      );
      await expect(page.getByRole('button', { name: 'AI 記帳', exact: true })).toBeVisible();
      expect(parseRequests).toBe(1);
      await submitFromCurrentPage(page, TWO_MEALS_TEXT);
      const breakfast = page.getByRole('button', { name: '確認入帳：早餐', exact: true });
      await expect(breakfast).toBeVisible();
      await switchLedger(page, otherLedger.name);
      await openAssistant(page);
      await expect(
        page.getByRole('region', { name: '請核對交易草稿' }).filter({ has: breakfast }),
      ).toContainText(personal.name);
      expect(parseRequests).toBe(2);
    } finally {
      releaseParse?.();
    }
  });

  test('SC-P29：登出並登入另一位使用者後丟掉舊解析回應', async ({
    signedInPage: page,
    userA,
    userB,
    request,
  }) => {
    await createPersonalAiCatalog(request, userA.token);
    let releaseParse: (() => void) | undefined;
    const parseGate = new Promise<void>((resolve) => {
      releaseParse = resolve;
    });
    let parseRequests = 0;
    await page.route('**/ai/parse-transaction', async (route) => {
      parseRequests += 1;
      await parseGate;
      if (!route.request().failure()) await route.continue();
    });

    try {
      await page.reload();
      await openDashboard(page);
      await submitFromCurrentPage(page, TWO_MEALS_TEXT);
      const parseAbort = page.waitForEvent('requestfailed', {
        predicate: (request) => request.url().endsWith('/ai/parse-transaction'),
      });
      await expect.poll(() => parseRequests).toBe(1);

      await page.getByRole('button', { name: /的選單$|^帳號選單$/ }).click();
      await page.getByRole('button', { name: '登出', exact: true }).click();
      expect((await parseAbort).failure()?.errorText).toMatch(/aborted|cancelled/i);
      await page.getByRole('button', { name: '登入', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Email').fill(userB.email);
      await dialog.getByLabel('密碼').fill('sup3rsecret');
      await dialog.getByRole('button', { name: '登入', exact: true }).click();
      await expect(page.getByRole('button', { name: 'AI 記帳', exact: true })).toBeVisible();

      releaseParse?.();
      await openAssistant(page);
      await expect(page.getByRole('button', { name: /^確認入帳：/ })).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(parseRequests).toBe(1);
    } finally {
      releaseParse?.();
    }
  });

  test('SC-P30：全部確認固定候選名單，新到草稿留在清單', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { breakfastCategory, personal, cash } = await createPersonalAiCatalog(
      request,
      userA.token,
    );
    await createTransaction(request, userA.token, personal.id, {
      type: 'EXPENSE',
      amount: 100,
      date: new Date().toISOString().slice(0, 10),
      title: '全部確認預設帳戶前置',
      categoryId: breakfastCategory.id,
      accountId: cash.id,
    });
    let releaseFirstWrite: (() => void) | undefined;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let transactionPosts = 0;
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (
        route.request().method() === 'POST' &&
        /\/ledgers\/[^/]+\/transactions$/.test(url.pathname)
      ) {
        transactionPosts += 1;
        if (transactionPosts === 1) await firstWriteGate;
      }
      await route.continue();
    });

    try {
      await page.reload();
      await openDashboard(page);
      await submitFromCurrentPage(page, TWO_MEALS_TEXT);
      await expect(page.getByRole('button', { name: '確認入帳：早餐', exact: true })).toBeVisible();
      await page.getByRole('button', { name: '全部確認', exact: true }).click();
      await expect.poll(() => transactionPosts).toBe(1);

      await submitFromCurrentPage(page, '衛生紙 189');
      await expect(page.getByRole('button', { name: /^確認入帳：/ })).toHaveCount(3);
      releaseFirstWrite?.();

      await expect.poll(() => transactionPosts).toBe(2);
      await expect(page.getByRole('button', { name: /^確認入帳：/ })).toHaveCount(1);
      await expect(
        page.getByRole('button', { name: '修改草稿：衛生紙', exact: true }),
      ).toBeVisible();
    } finally {
      releaseFirstWrite?.();
    }
  });

  test('SC-P30：登出後全部確認不再送出下一筆交易', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { breakfastCategory, personal, cash } = await createPersonalAiCatalog(
      request,
      userA.token,
    );
    await createTransaction(request, userA.token, personal.id, {
      type: 'EXPENSE',
      amount: 100,
      date: new Date().toISOString().slice(0, 10),
      title: '登出批次預設帳戶前置',
      categoryId: breakfastCategory.id,
      accountId: cash.id,
    });
    let releaseFirstWrite: (() => void) | undefined;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let transactionPosts = 0;
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (
        route.request().method() === 'POST' &&
        /\/ledgers\/[^/]+\/transactions$/.test(url.pathname)
      ) {
        transactionPosts += 1;
        if (transactionPosts === 1) await firstWriteGate;
      }
      await route.continue();
    });

    try {
      await page.reload();
      await openDashboard(page);
      await submitFromCurrentPage(page, TWO_MEALS_TEXT);
      await expect(page.getByRole('button', { name: '確認入帳：早餐', exact: true })).toBeVisible();
      const firstWrite = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          /\/ledgers\/[^/]+\/transactions$/.test(new URL(response.url()).pathname),
      );
      await page.getByRole('button', { name: '全部確認', exact: true }).click();
      await expect.poll(() => transactionPosts).toBe(1);

      await page.getByRole('button', { name: /的選單$|^帳號選單$/ }).click();
      await page.getByRole('button', { name: '登出', exact: true }).click();
      releaseFirstWrite?.();
      await (await firstWrite).finished();
      await page.waitForTimeout(100);
      expect(transactionPosts).toBe(1);
    } finally {
      releaseFirstWrite?.();
    }
  });

  test('SC-P31：成員降為檢視者後批次跳過其草稿，不改記到目前帳本', async ({
    signedInPage: page,
    userA,
    userB,
    request,
  }) => {
    const { personal } = await createPersonalAiCatalog(request, userA.token);
    const shared = await createLedger(request, userB.token, {
      name: '旅行基金',
      kind: 'SHARED',
    });
    await addMember(request, userB.token, shared.id, {
      email: userA.email,
      role: 'EDITOR',
    });
    await createCategory(request, userB.token, shared.id, {
      name: '機票',
      type: 'EXPENSE',
    });
    await page.reload();
    await openTransactions(page);
    await submitFromCurrentPage(page, '旅行基金 機票 8000 刷卡');
    await expect(page.getByRole('button', { name: '修改草稿：機票', exact: true })).toBeVisible();
    await submitFromCurrentPage(page, TWO_MEALS_TEXT);
    await expect(page.getByRole('button', { name: '修改草稿：早餐', exact: true })).toBeVisible();

    await updateMemberRole(request, userB.token, shared.id, userA.id, 'VIEWER');
    await openDashboard(page);
    await openTransactions(page);
    await openAssistant(page);

    const blockedConfirm = page.getByRole('button', { name: '確認入帳：機票', exact: true });
    await expect(blockedConfirm).toBeDisabled();
    const blockedRow = page
      .getByRole('region', { name: '請核對交易草稿' })
      .filter({ has: blockedConfirm });
    await expect(blockedRow).toContainText('只能檢視');
    await expect(
      blockedRow.getByRole('button', { name: '修改草稿：機票', exact: true }),
    ).toBeDisabled();
    await expect(page.getByRole('button', { name: '全部確認', exact: true })).toBeEnabled();

    await page.getByRole('button', { name: '全部確認', exact: true }).click();
    await expect(page.getByRole('button', { name: '修改草稿：機票', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '修改草稿：早餐', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '修改草稿：午餐', exact: true })).toHaveCount(0);

    const personalTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    expect(personalTransactions.items.some((transaction) => transaction.title === '早餐')).toBe(
      true,
    );
    expect(personalTransactions.items.some((transaction) => transaction.title === '午餐')).toBe(
      true,
    );
    expect(personalTransactions.items.some((transaction) => transaction.title === '機票')).toBe(
      false,
    );
    const sharedTransactions = await listLedgerTransactions(request, userB.token, shared.id);
    expect(sharedTransactions.items.some((transaction) => transaction.title === '機票')).toBe(
      false,
    );
  });
});

async function createPersonalAiCatalog(
  request: Parameters<typeof personalLedger>[0],
  token: string,
) {
  const personal = await personalLedger(request, token);
  const accounts = await listAccounts(request, token);
  const cash = accounts.find((account) => account.name === '現金' && !account.isTemporary);
  if (!cash) throw new Error('測試帳號缺少預設的「現金」帳戶。');
  const credit = await createAccount(request, token, { type: 'CASH', name: '信用卡' });
  const breakfastCategory = await createCategory(request, token, personal.id, {
    name: '早餐',
    type: 'EXPENSE',
  });
  await createCategory(request, token, personal.id, { name: '午餐', type: 'EXPENSE' });
  return { personal, cash, credit, breakfastCategory };
}

async function submitFromCurrentPage(page: import('@playwright/test').Page, text: string) {
  await openAssistant(page);
  await page.getByRole('textbox', { name: '用一句話記帳' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

async function openAssistant(page: import('@playwright/test').Page) {
  const toggle = page.getByRole('button', { name: /^AI 記帳/ });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
}

function draftEditor(page: import('@playwright/test').Page) {
  return page.getByRole('region', { name: /^修改(?:支出|收入|轉帳)草稿$/ });
}

async function updateAndConfirm(page: import('@playwright/test').Page, title: string) {
  await draftEditor(page).getByRole('button', { name: '更新草稿', exact: true }).click();
  await page.getByRole('button', { name: `確認入帳：${title}`, exact: true }).click();
}

async function enterHomeLayoutEditor(page: import('@playwright/test').Page): Promise<void> {
  await page.getByRole('button', { name: '編輯', exact: true }).click();
  await expect(page.getByTestId('home-layout-edit-viewport')).toBeVisible();
}

async function toolbarHeight(toggle: import('@playwright/test').Locator): Promise<number> {
  return toggle.evaluate((element) => {
    let ancestor: HTMLElement | null = element.parentElement;
    while (ancestor !== null) {
      if (getComputedStyle(ancestor).position === 'sticky') {
        return ancestor.getBoundingClientRect().height;
      }
      ancestor = ancestor.parentElement;
    }
    throw new Error('找不到固定在頁面上方的工具列。');
  });
}

async function openDebtsView(page: import('@playwright/test').Page) {
  await openTransactions(page);
  const details = page
    .getByRole('group', { name: '檢視', exact: true })
    .getByRole('button', { name: '借還', exact: true });
  await details.click();
  await expect(details).toHaveAttribute('aria-pressed', 'true');
}

/** SC-AC11：只在候選選定後確認交易；順便保存 SC-AC12 的候選畫面。 */
test('SC-AC11 選信用卡候選後確認交易', async ({ signedInPage: page, userA, request }) => {
  test.setTimeout(90_000);
  const personal = await personalLedger(request, userA.token);
  await createAccount(request, userA.token, {
    name: '台新卡',
    type: 'CREDIT_CARD',
    institutionId: 'taishin',
  });
  const card = await createAccount(request, userA.token, {
    name: '國泰 Cube',
    type: 'CREDIT_CARD',
    institutionId: 'cathay',
  });
  const screenshotDir = process.env.AI_ACCOUNT_CANDIDATES_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(resolve(screenshotDir), { recursive: true });
  await page.reload();
  await openTransactions(page);
  // 切換主題需重新載入，故各輪重新解析而不寫入。
  for (const theme of screenshotDir ? ['light', 'dark'] : ['light']) {
    for (const width of screenshotDir ? [1280, 390] : [1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => localStorage.setItem('ledger.theme', value), theme);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await submitFromCurrentPage(page, '刷卡 120 午餐');
      const choose = page.getByRole('button', { name: '選擇帳戶' });
      const confirm = page.getByRole('button', { name: '確認入帳：午餐' });
      await expect(choose).toBeVisible();
      await expect(confirm).toBeDisabled();
      if (screenshotDir)
        await page.screenshot({
          path: resolve(screenshotDir, `${theme}-${width}-candidate.png`),
          animations: 'disabled',
        });
      await choose.click();
      const dialog = page.getByRole('dialog', { name: '選擇帳戶' });
      await expect(dialog.getByRole('button', { name: '台新卡' })).toBeVisible();
      await expect(dialog.getByRole('button', { name: '國泰 Cube' })).toBeVisible();
      const rect = (await dialog.boundingBox())!;
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(width);
      if (screenshotDir)
        await page.screenshot({
          path: resolve(screenshotDir, `${theme}-${width}-dialog.png`),
          animations: 'disabled',
        });
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await choose.click();
      await dialog.getByRole('button', { name: '國泰 Cube' }).press('Enter');
      await expect(confirm).toBeEnabled();
      await expect(choose).toBeVisible();
      expect((await listLedgerTransactions(request, userA.token, personal.id)).items).toHaveLength(
        0,
      );
    }
  }
  await page.getByRole('button', { name: '確認入帳：午餐' }).click();
  await expect(page.getByRole('button', { name: '確認入帳：午餐' })).toHaveCount(0);
  const transactions = await listLedgerTransactions(request, userA.token, personal.id);
  expect(transactions.items).toHaveLength(1);
  expect(transactions.items[0]).toMatchObject({
    title: '午餐',
    account: { id: card.id },
    amount: 12000,
  });
});

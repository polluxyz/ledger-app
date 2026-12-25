import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { AssistantTurnRequest } from '@ledger/shared';
import {
  addMember,
  createCategory,
  createLedger,
  createTransaction,
  listAccounts,
  listCategories,
  personalLedger,
} from './api';
import { expect, test } from './fixtures';
import { openDashboard, openTransactions, switchLedger } from './ui';

const ARTIFACT_DIR = resolve(import.meta.dirname, '../../../docs/artifacts/s3');

function monthDate(offsetMonths: number, day: number): string {
  const now = new Date();
  const d = new Date(Date.UTC(now.getFullYear(), now.getMonth() + offsetMonths, day));
  return d.toISOString().slice(0, 10);
}

async function seedChatCatalog(request: Parameters<typeof personalLedger>[0], token: string) {
  const personal = await personalLedger(request, token);
  const accounts = await listAccounts(request, token);
  const cash = accounts.find((account) => account.name === '現金' && !account.isTemporary);
  if (!cash) throw new Error('測試帳號缺少預設現金帳戶');
  const existingCategories = await listCategories(request, token, personal.id);
  const dining =
    existingCategories.find((cat) => cat.name === '餐飲' && cat.type === 'EXPENSE') ??
    (await createCategory(request, token, personal.id, {
      name: '餐飲',
      type: 'EXPENSE',
    }));
  const traffic =
    existingCategories.find((cat) => cat.name === '交通' && cat.type === 'EXPENSE') ??
    (await createCategory(request, token, personal.id, {
      name: '交通',
      type: 'EXPENSE',
    }));
  for (let i = 1; i <= 6; i += 1) {
    await createTransaction(request, token, personal.id, {
      type: 'EXPENSE',
      amount: i * 10000,
      date: monthDate(0, i),
      title: `本月餐飲 ${i}`,
      categoryId: dining.id,
      accountId: cash.id,
    });
  }
  await createTransaction(request, token, personal.id, {
    type: 'EXPENSE',
    amount: 25000,
    date: monthDate(-1, 10),
    title: '上月餐飲 1',
    categoryId: dining.id,
    accountId: cash.id,
  });
  return { personal, cash, dining, traffic };
}

/** 對話式助手第 1 段 S3：真瀏覽器＋假 LLM provider 驗證查詢、接續、權限、鍵盤與截圖。 */
test.describe('對話式助手面板（4e S3）', () => {
  test('SC-P63、SC-P64、SC-P70、SC-P79：查詢、追問、改條件、顯示更多、明細返回與 0 次寫入', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await seedChatCatalog(request, userA.token);
    const turnBodies: AssistantTurnRequest[] = [];
    const forbiddenWrites: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (req.method() === 'POST' && url.pathname.endsWith('/ai/assistant-turns')) {
        turnBodies.push(req.postDataJSON() as AssistantTurnRequest);
      }
      if (
        ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method()) &&
        (/\/transactions(\/|$)/.test(url.pathname) ||
          /\/import-batches(\/|$)/.test(url.pathname) ||
          /\/import-confirmations(\/|$)/.test(url.pathname) ||
          /\/undos?(\/|$)/.test(url.pathname) ||
          /\/consents?(\/|$)/.test(url.pathname) ||
          /\/disclosures?(\/|$)/.test(url.pathname) ||
          /\/recognize(\/|$)/.test(url.pathname) ||
          /\/suggest-columns(\/|$)/.test(url.pathname) ||
          /\/uploads?(\/|$)/.test(url.pathname))
      ) {
        forbiddenWrites.push(`${req.method()} ${url.pathname}`);
      }
    });

    await page.reload();
    await openTransactions(page);
    const star = page.getByRole('button', { name: 'AI 記帳', exact: true });
    await star.press('Enter');

    const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
    const input = assistant.getByRole('textbox', { name: '記帳或查詢' });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute('placeholder', '記一筆，或問這個月花多少');

    // 1. 問本月餐飲（只用鍵盤送出）
    await input.pressSequentially('這個月吃飯花多少');
    await input.press('Enter');
    const firstCard = assistant.getByRole('region', { name: '查詢結果' }).first();
    await expect(firstCard.getByTestId('query-primary-expense')).toHaveText('$2,100');
    await expect(firstCard.getByRole('button', { name: /本月餐飲/ })).toHaveCount(5);

    // 2. 顯示更多
    const moreButton = firstCard.getByRole('button', { name: '顯示更多' });
    await moreButton.press('Enter');
    await expect(firstCard.getByRole('button', { name: /本月餐飲/ })).toHaveCount(6);

    // 3. 點開 1 筆並用鍵盤返回，確認焦點回到該列
    const targetRow = firstCard.getByRole('button', { name: /本月餐飲 6/ });
    await targetRow.press('Enter');
    const detail = assistant.getByRole('region', { name: '交易明細' });
    await expect(detail).toContainText('本月餐飲 6');
    await expect(detail).toContainText('$600');
    await assistant.getByRole('button', { name: '返回' }).press('Enter');
    await expect(targetRow).toBeFocused();

    // 4. 改條件（切到全部），不呼叫 AI
    await firstCard.getByRole('button', { name: '全部', exact: true }).press('Enter');
    expect(turnBodies).toHaveLength(1);

    // 5. 追問上個月，驗證 previousQuery 帶回修改後的條件（無 direction）
    await input.focus();
    await input.pressSequentially('那上個月呢');
    await input.press('Enter');
    await expect.poll(() => turnBodies.length).toBe(2);
    expect(turnBodies[1]?.previousQuery).toBeDefined();
    expect(turnBodies[1]?.previousQuery?.direction).toBeUndefined();
    const secondCard = assistant.getByRole('region', { name: '查詢結果' }).nth(1);
    await expect(secondCard.getByTestId('query-primary-expense')).toHaveText('$250');

    // 6. 說明與無關問題都不觸發寫入
    await input.focus();
    await input.pressSequentially('怎麼撤銷上次匯入');
    await input.press('Enter');
    await expect(assistant.getByText('查看匯入紀錄與撤銷')).toBeVisible();

    await input.focus();
    await input.pressSequentially('推薦一部電影');
    await input.press('Enter');
    await expect(assistant.getByText('我只能處理記帳相關的事')).toBeVisible();

    // 7. 記帳句子只列草稿，固定說法只聚焦對應按鈕，不觸發寫入
    await input.focus();
    await input.pressSequentially('午餐 120');
    await input.press('Enter');
    const confirmDraft = assistant.getByRole('button', { name: '確認入帳：午餐' });
    const removeDraft = assistant.getByRole('button', { name: '移除草稿：午餐' });
    await expect(confirmDraft).toBeVisible();

    await input.focus();
    await input.pressSequentially('全部入帳');
    await input.press('Enter');
    await expect(confirmDraft).toBeFocused();
    await expect(confirmDraft).toBeVisible();

    await input.focus();
    await input.pressSequentially('撤銷上次匯入');
    await input.press('Enter');
    await expect(assistant.getByRole('button', { name: '匯入紀錄', exact: true })).toBeFocused();
    await expect(confirmDraft).toBeVisible();

    await input.focus();
    await input.pressSequentially('全部刪除');
    await input.press('Enter');
    await expect(removeDraft).toBeFocused();
    await expect(confirmDraft).toBeVisible();

    expect(forbiddenWrites).toEqual([]);
  });

  test('409 版本衝突顯示資料已更新並從頭重載，明細失敗可單獨重試', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await seedChatCatalog(request, userA.token);
    let moreCount = 0;
    let turnCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/ai/assistant-turns')) {
        turnCount += 1;
      }
    });
    await page.route('**/statistics/entries?*', async (route) => {
      if (route.request().url().includes('offset=') && moreCount === 0) {
        moreCount += 1;
        await route.fulfill({
          status: 409,
          json: {
            statusCode: 409,
            errorCode: 'STATISTICS_ENTRIES_CHANGED',
            message: 'Entries changed',
          },
        });
        return;
      }
      await route.continue();
    });

    await page.reload();
    await openDashboard(page);
    await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
    const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
    const input = assistant.getByRole('textbox', { name: '記帳或查詢' });
    await input.fill('這個月吃飯花多少');
    await input.press('Enter');
    await expect(assistant.getByRole('button', { name: '顯示更多' })).toBeVisible();
    await assistant.getByRole('button', { name: '顯示更多' }).click();
    await expect(assistant.getByText('資料已更新')).toBeVisible();
    await expect(assistant.getByRole('button', { name: /本月餐飲/ })).toHaveCount(5);

    // 單獨重試測試
    let failInitial = true;
    await page.unroute('**/statistics/entries?*');
    await page.route('**/statistics/entries?*', async (route) => {
      if (failInitial) {
        await route.fulfill({
          status: 500,
          json: { statusCode: 500, errorCode: 'INTERNAL_ERROR', message: 'boom' },
        });
        return;
      }
      await route.continue();
    });
    await assistant.getByRole('button', { name: '新對話' }).click();
    await input.fill('這個月吃飯花多少');
    await input.press('Enter');
    const retry = assistant.getByRole('button', { name: '重試' });
    await expect(retry).toBeVisible();
    const beforeRetryTurns = turnCount;
    failInitial = false;
    await retry.click();
    await expect(assistant.getByTestId('query-primary-expense')).toHaveText('$2,100');
    expect(turnCount).toBe(beforeRetryTurns);
  });

  test('決策 567：檢視者可開啟面板查詢，不顯示附件與記帳操作', async ({
    signedInPage: page,
    userA,
    userB,
    request,
  }) => {
    const shared = await createLedger(request, userB.token, {
      name: '唯讀查詢帳本',
      kind: 'SHARED',
    });
    await addMember(request, userB.token, shared.id, { email: userA.email, role: 'VIEWER' });
    await page.reload();
    await switchLedger(page, shared.name);
    await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
    const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
    const input = assistant.getByRole('textbox', { name: '查詢帳本' });
    await expect(input).toHaveAttribute('placeholder', '問這個月花多少');
    await expect(
      assistant.getByRole('button', { name: /加入附件|匯入尚未開放|記一筆/ }),
    ).toHaveCount(0);
    await input.fill('這個月花多少');
    await input.press('Enter');
    await expect(assistant.getByText('這段期間沒有紀錄')).toBeVisible();
  });

  test('擷取 1024／1440 淺深色截圖（查詢卡、明細、說明清單、錯誤）', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const screenshotDir = process.env.ASSISTANT_CHAT_SCREENSHOT_DIR;
    test.skip(!screenshotDir, '需設定 ASSISTANT_CHAT_SCREENSHOT_DIR 才會執行截圖');
    const targetDir = screenshotDir ? resolve(screenshotDir) : ARTIFACT_DIR;
    await mkdir(targetDir, { recursive: true });
    await seedChatCatalog(request, userA.token);
    await page.reload();
    await openDashboard(page);
    await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
    const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
    const input = assistant.getByRole('textbox', { name: '記帳或查詢' });
    await input.fill('這個月吃飯花多少');
    await input.press('Enter');
    await expect(assistant.getByTestId('query-primary-expense')).toHaveText('$2,100');

    const setTheme = async (theme: 'light' | 'dark') => {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
    };

    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(theme);
        await page.screenshot({ path: resolve(targetDir, `${width}-${theme}-query.png`) });
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await assistant.getByRole('button', { name: /本月餐飲 6/ }).click();
    await expect(assistant.getByRole('region', { name: '交易明細' })).toBeVisible();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await page.screenshot({ path: resolve(targetDir, `1440-${theme}-detail.png`) });
    }
    await assistant.getByRole('button', { name: '返回' }).click();

    await assistant.getByRole('button', { name: '可以做什麼' }).click();
    await expect(assistant.getByRole('heading', { name: '可以做什麼' })).toBeVisible();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await page.screenshot({ path: resolve(targetDir, `1440-${theme}-help.png`) });
    }
    await assistant.getByRole('button', { name: '返回' }).click();

    await page.route('**/ai/assistant-turns', (route) =>
      route.fulfill({
        status: 503,
        json: { statusCode: 503, errorCode: 'AI_NOT_CONFIGURED', message: 'disabled' },
      }),
    );
    await input.fill('再試一次');
    await input.press('Enter');
    await expect(assistant.getByText('AI 記帳還沒啟用。')).toBeVisible();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await page.screenshot({ path: resolve(targetDir, `1440-${theme}-error.png`) });
    }
  });
});

import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAccount, listAccounts } from './api';
import { expect, test } from './fixtures';

/** SC-AT10：從帳戶頁建立信用卡、改成銀行，並以真實 API 核對清空結果。 */
test('SC-AT10 帳戶種類必選，信用卡日期儲存後改銀行清空', async ({
  signedInPage: page,
  request,
  userA,
}) => {
  test.setTimeout(60_000);
  await page.goto('/accounts');
  await page.getByRole('button', { name: '新增帳戶' }).click();
  const form = page.getByRole('dialog', { name: '新增帳戶' });
  await form.getByLabel('名稱').fill('測試信用卡');
  await expect(form.getByLabel('種類')).toHaveValue('');
  await expect(form.getByRole('button', { name: '新增', exact: true })).toBeDisabled();
  await expect(form.getByLabel('結帳日')).toHaveCount(0);
  await form.getByLabel('種類').selectOption('CREDIT_CARD');
  await form.getByRole('combobox', { name: '機構' }).fill('其他');
  await form.getByRole('option', { name: '其他' }).click();
  await form.getByLabel('結帳日').selectOption('31');
  await expect(form.getByLabel('結帳日').locator('option:checked')).toHaveText('月底');
  await form.getByLabel('繳款日').selectOption('15');
  await form.getByRole('button', { name: '新增', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('region', { name: '信用卡' }).getByText('測試信用卡')).toBeVisible();
  await expect(page.getByText(/結帳日|繳款日/)).toHaveCount(0);
  let account = (await listAccounts(request, userA.token)).find(
    (value) => value.name === '測試信用卡',
  );
  expect(account?.creditCard).toEqual({ statementDay: 31, paymentDueDay: 15 });
  await page.getByRole('button', { name: '編輯測試信用卡' }).click();
  const edit = page.getByRole('dialog', { name: '編輯帳戶' });
  await edit.getByLabel('種類').selectOption('BANK');
  await expect(edit.getByLabel('結帳日')).toHaveCount(0);
  await expect(edit.getByLabel('繳款日')).toHaveCount(0);
  await edit.getByRole('button', { name: '儲存' }).click();
  await expect(edit).toHaveCount(0);
  await expect(page.getByRole('region', { name: '銀行' }).getByText('測試信用卡')).toBeVisible();
  account = (await listAccounts(request, userA.token)).find((value) => value.name === '測試信用卡');
  expect(account?.type).toBe('BANK');
  expect(account?.creditCard).toBeNull();

  // 以正式 API 準備驗收畫面及長名稱、長金額的版面測試資料。
  await createAccount(request, userA.token, {
    type: 'BANK',
    name: '台新 Richart 主帳戶',
    institutionId: 'taishin',
    bankAccountLastDigits: '012345',
    initialBalance: 5_438_210,
  });
  await createAccount(request, userA.token, {
    type: 'BANK',
    name: '台新 街利存（街口）',
    institutionId: 'taishin',
    initialBalance: 173_500,
  });
  await createAccount(request, userA.token, {
    type: 'BANK',
    name: '國泰世華 儲蓄帳戶',
    institutionId: 'cathay',
    initialBalance: 9_210_000,
  });
  await createAccount(request, userA.token, {
    type: 'BANK',
    name: '備用帳戶',
    institutionId: 'other',
    initialBalance: 1_000_000,
  });
  await createAccount(request, userA.token, {
    type: 'CREDIT_CARD',
    name: '台新信用卡',
    institutionId: 'taishin',
    creditCard: { statementDay: 31, paymentDueDay: 15 },
    initialBalance: -1_234_500,
  });
  // 將流程測試用的帳戶移除，截圖只保留驗收所需資料。
  await page.getByRole('button', { name: '刪除測試信用卡' }).click();
  await page
    .getByRole('dialog', { name: '刪除帳戶' })
    .getByRole('button', { name: '刪除', exact: true })
    .click();
  await expect(page.getByRole('button', { name: '刪除測試信用卡' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('台新 街利存（街口）')).toBeVisible();

  await expect(
    page
      .getByRole('region', { name: '銀行' })
      .getByRole('heading', { name: '台新銀行' })
      .locator('[aria-hidden="true"]'),
  ).toHaveText('台');

  const screenshotDir = process.env.ACCOUNT_TYPES_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(resolve(screenshotDir), { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => localStorage.setItem('ledger.theme', value), theme);
      await page.reload();
      await expect(page.getByText('台新 街利存（街口）')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      if (screenshotDir)
        await page.screenshot({
          path: resolve(screenshotDir, `${theme}-${width}.png`),
          fullPage: true,
          animations: 'disabled',
        });
    }
  }

  const longName = '長帳戶名稱'.repeat(10);
  await createAccount(request, userA.token, {
    type: 'BANK',
    name: longName,
    institutionId: 'standardchartered',
    initialBalance: 1_234_567_800,
  });
  await page.reload();
  for (const width of [1280, 900, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('heading', { name: '渣打銀行' })).toBeVisible();
    const accountName = page.getByText(longName, { exact: true });
    await expect(accountName).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    // 滿版對話框會讓背景退出無障礙樹，但同一個帳戶列仍須留在頁面內。
    const longRow = accountName.locator('xpath=ancestor::li[1]');
    await expect(longRow.getByText('$12,345,678', { exact: true })).toBeVisible();
    if (width <= 900) {
      const actions = await longRow.getByRole('button').all();
      expect(actions).toHaveLength(2);
      for (const action of actions) {
        const bounds = await action.boundingBox();
        expect(bounds?.width).toBeGreaterThanOrEqual(44);
        expect(bounds?.height).toBeGreaterThanOrEqual(44);
      }
    }
    const hasRowOverflow = () =>
      longRow.evaluate((row) =>
        [row, ...row.querySelectorAll('div, span')].some(
          (element) => element.scrollWidth > element.clientWidth + 1,
        ),
      );
    await expect.poll(hasRowOverflow).toBe(false);
    await page.getByRole('button', { name: '新增帳戶' }).click();
    const dialog = page.getByRole('dialog', { name: '新增帳戶' });
    await expect(dialog).toBeVisible();
    if (width <= 900) await expect(page.locator('dialog:modal')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await expect.poll(hasRowOverflow).toBe(false);
    await dialog.getByRole('button', { name: '關閉', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(accountName).toBeVisible();
  }
});

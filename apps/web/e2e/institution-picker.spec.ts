import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAccount, listAccounts } from './api';
import { expect, test } from './fixtures';
import {
  closeInstitutionFormWithEscape,
  expectInstitutionHighlight,
  expectInstitutionSelection,
} from './mobile-touch-expectations';

/** SC-IP11：走真實帳戶表單與 API，並驗證原生 modal 的兩段 Escape。 */
test('SC-IP11 代碼選定儲存、兩段 Escape、切換種類清空機構', async ({
  signedInPage: page,
  request,
  userA,
}) => {
  await page.goto('/accounts');
  await page.getByRole('button', { name: '新增帳戶' }).click();
  const form = page.getByRole('dialog', { name: '新增帳戶' });
  await form.getByLabel('名稱').fill('薪轉戶');
  await form.getByLabel('種類').selectOption('BANK');
  const combo = form.getByRole('combobox', { name: '機構' });
  await combo.fill('812');
  await expect(form.getByRole('listbox').getByRole('option').first()).toHaveText('812 台新銀行');
  await combo.press('Enter');
  await expect(combo).toHaveValue('812 台新銀行');
  await expect(form.getByRole('listbox')).toHaveCount(0);
  await form.getByRole('button', { name: '新增', exact: true }).click();
  await expect(form).toHaveCount(0);
  const banks = page.getByRole('region', { name: '銀行' });
  await expect(banks.getByRole('heading', { name: '台新銀行' })).toBeVisible();
  await expect(banks.getByText('薪轉戶')).toBeVisible();
  let account = (await listAccounts(request, userA.token)).find((row) => row.name === '薪轉戶');
  expect(account).toMatchObject({ institutionId: 'taishin', institutionName: '台新銀行' });

  await page.setViewportSize({ width: 390, height: 900 });
  const editButton = page.getByRole('button', { name: '編輯薪轉戶' });
  await editButton.click();
  const edit = page.getByRole('dialog', { name: '編輯帳戶' });
  const editCombo = edit.getByRole('combobox', { name: '機構' });
  await editCombo.fill('81');
  const editList = edit.getByRole('listbox');
  await expect(editList.getByRole('option')).toHaveCount(3);
  await expect(editList).toBeVisible();
  const listRect = (await editList.boundingBox())!;
  const dialogRect = (await edit.boundingBox())!;
  expect(listRect.x).toBeGreaterThanOrEqual(dialogRect.x);
  expect(listRect.x + listRect.width).toBeLessThanOrEqual(dialogRect.x + dialogRect.width + 1);
  await editCombo.press('Escape');
  await expect(editList).toHaveCount(0);
  await expect(edit).toBeVisible();
  await expect(editCombo).toHaveValue('812 台新銀行');
  await editCombo.press('Escape');
  await expect(edit).toHaveCount(0);

  await editButton.click();
  await edit.getByLabel('種類').selectOption('STORED_VALUE');
  await expect(editCombo).toHaveValue('');
  await edit.getByRole('button', { name: '儲存' }).click();
  await expect(edit).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: '電子錢包／票證' }).getByText('薪轉戶'),
  ).toBeVisible();
  account = (await listAccounts(request, userA.token)).find((row) => row.name === '薪轉戶');
  expect(account).toMatchObject({
    type: 'STORED_VALUE',
    institutionId: null,
    institutionName: null,
  });
});

/** SC-IP12：真實畫面淺深色與兩種寬度；截圖只在指定本機資料夾時寫檔。 */
test('SC-IP12 機構分組與選單不裁切、可捲到最後一項', async ({
  signedInPage: page,
  request,
  userA,
}) => {
  test.setTimeout(90_000);
  await createAccount(request, userA.token, {
    name: 'Richart 活存',
    type: 'BANK',
    institutionId: 'taishin',
    initialBalance: 1_234_500,
  });
  await createAccount(request, userA.token, {
    name: '薪轉戶',
    type: 'BANK',
    institutionId: 'taishin',
    initialBalance: 800_000,
  });
  await createAccount(request, userA.token, {
    name: '郵局存簿',
    type: 'BANK',
    institutionId: 'post',
    initialBalance: 320_000,
  });
  await createAccount(request, userA.token, {
    name: '日常存款',
    type: 'BANK',
    institutionId: 'scsb',
    initialBalance: 210_000,
  });
  await createAccount(request, userA.token, {
    name: '備用帳戶',
    type: 'BANK',
    institutionId: 'other',
    initialBalance: 100_000,
  });
  await createAccount(request, userA.token, {
    name: '台新信用卡',
    type: 'CREDIT_CARD',
    institutionId: 'taishin',
    initialBalance: -35_000,
  });
  const screenshotDir = process.env.INSTITUTION_PICKER_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(resolve(screenshotDir), { recursive: true });
  await page.goto('/accounts');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => localStorage.setItem('ledger.theme', value), theme);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const banks = page.getByRole('region', { name: '銀行' });
      await expect(banks.getByText('Richart 活存')).toBeVisible();
      await expect(banks.getByRole('heading', { level: 4 })).toHaveCount(3);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      if (screenshotDir)
        await page.screenshot({
          path: resolve(screenshotDir, `${theme}-${width}-groups.png`),
          fullPage: true,
          animations: 'disabled',
        });

      // 每輪從固定的頁面位置開始，不將上一輪或重新載入的捲動還原算進選單行為。
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      await page.getByRole('button', { name: '新增帳戶' }).click();
      const form = page.getByRole('dialog', { name: '新增帳戶' });
      await form.getByLabel('名稱').fill('新銀行帳戶');
      await form.getByLabel('種類').selectOption('BANK');
      const combo = form.getByRole('combobox', { name: '機構' });
      const list = form.getByRole('listbox');
      // 側欄開啟期間仍有寬度／位置動畫。先讓 Playwright 等候穩定並完成自動捲動，
      // 但不要真的點擊欄位，避免把準備操作的捲動誤算成開啟選單造成的捲動（2s CI）。
      await combo.click({ trial: true });
      await expect(combo).toBeInViewport({ ratio: 1 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(list).toHaveCount(0);
      const initialScroll = await page.evaluate(() => window.scrollY);
      const nextField = form.getByLabel('帳號末碼');
      const nextFieldBefore = (await nextField.boundingBox())!.y;
      await combo.click();
      await expect(list.getByRole('option')).toHaveCount(41);
      await expect(list).toBeVisible();
      expect(await page.evaluate(() => window.scrollY)).toBe(initialScroll);
      expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
        true,
      );
      await combo.press('ArrowUp');
      const last = list.getByRole('option').last();
      await expect(last).toHaveText('其他');
      await expectInstitutionHighlight(combo, last, width === 390);
      await expect(last).toBeInViewport({ ratio: 1 });
      expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(initialScroll);
      await combo.fill('81');
      await expect(list.getByRole('option')).toHaveText([
        '810 星展銀行',
        '812 台新銀行',
        '816 安泰銀行',
      ]);
      const listRect = (await list.boundingBox())!;
      const formRect = (await form.boundingBox())!;
      expect(listRect.x).toBeGreaterThanOrEqual(formRect.x);
      expect(listRect.x + listRect.width).toBeLessThanOrEqual(formRect.x + formRect.width + 1);
      expect(listRect.y).toBeGreaterThanOrEqual(0);
      expect(listRect.y + listRect.height).toBeLessThanOrEqual(900);
      expect(await page.evaluate(() => window.scrollY)).toBe(initialScroll);
      expect((await nextField.boundingBox())!.y).toBeCloseTo(nextFieldBefore, 0);
      if (screenshotDir)
        await page.screenshot({
          path: resolve(screenshotDir, `${theme}-${width}-picker.png`),
          animations: 'disabled',
        });
      await combo.press('Escape');
      await expect(list).toHaveCount(0);
      await expect(combo).toBeFocused();
      await expect(combo).toHaveValue('');
      await expect(form).toBeVisible();
      await combo.press('ArrowUp');
      await combo.press('Enter');
      await expect(combo).toHaveValue('其他');
      await expect(list).toHaveCount(0);
      await combo.click();
      await expectInstitutionSelection(last, width === 390);
      await combo.press('Escape');
      await expect(list).toHaveCount(0);
      await closeInstitutionFormWithEscape(page, width === 390);
      await expect(form).toHaveCount(0);
    }
  }
});

/** SC-AC11：以真實表單驗銀行機構必填，並保存 SC-AC12 的機構欄畫面。 */
test('SC-AC11 銀行機構必填及選其他後新增', async ({ signedInPage: page, request, userA }) => {
  test.setTimeout(90_000);
  const screenshotDir = process.env.AI_ACCOUNT_CANDIDATES_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(resolve(screenshotDir), { recursive: true });
  await page.goto('/accounts');
  for (const theme of screenshotDir ? ['light', 'dark'] : ['light']) {
    for (const width of screenshotDir ? [1280, 390] : [1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => localStorage.setItem('ledger.theme', value), theme);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.getByRole('button', { name: '新增帳戶' }).click();
      const form = page.getByRole('dialog', { name: '新增帳戶' });
      await form.getByLabel('名稱').fill('測試銀行');
      await form.getByLabel('種類').selectOption('BANK');
      await expect(form.getByRole('combobox', { name: '機構' })).toHaveAttribute(
        'aria-required',
        'true',
      );
      await expect(form.getByRole('button', { name: '新增', exact: true })).toBeDisabled();
      if (screenshotDir)
        await page.screenshot({
          path: resolve(screenshotDir, `${theme}-${width}-bank.png`),
          animations: 'disabled',
        });
    }
  }
  const form = page.getByRole('dialog', { name: '新增帳戶' });
  await form.getByRole('combobox', { name: '機構' }).fill('其他');
  await form.getByRole('option', { name: '其他' }).click();
  await form.getByRole('button', { name: '新增', exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(
    (await listAccounts(request, userA.token)).find((account) => account.name === '測試銀行'),
  ).toMatchObject({ type: 'BANK', institutionId: 'other', institutionName: '其他' });
});

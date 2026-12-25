/** 用原生視窗驗證恢復順序、焦點及 Esc。 */
import { expect, test } from '@playwright/test';

test('同時恢復兩層視窗時，焦點與 Esc 都先在子層', async ({ page }) => {
  await page.goto('/e2e/dialog-pause-fixture.html');
  await page.getByRole('button', { name: '開啟子層' }).click();
  const child = page.getByRole('dialog', { name: '子層' });
  const field = child.getByRole('textbox', { name: '子層欄位' });
  await field.fill('保留輸入');
  await child.getByRole('button', { name: '暫停視窗' }).click();
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  await page.getByRole('button', { name: '恢復視窗' }).click();
  await expect(child.locator(':focus')).toHaveCount(1, { timeout: 3_000 });
  await expect(field).toHaveValue('保留輸入');
  await field.fill('可以繼續編輯');
  await page.keyboard.press('Escape');
  await expect(child).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '父層' })).toBeVisible();
});

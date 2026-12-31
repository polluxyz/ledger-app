/** 手機與桌機共用的機構選單及交易確認驗收。 */
import { expect, type Locator, type Page } from '@playwright/test';

export async function expectInstitutionHighlight(combo: Locator, option: Locator, mobile: boolean) {
  const id = await option.getAttribute('id');
  expect(id).toBeTruthy();
  await expect(combo).toHaveAttribute('aria-activedescendant', id!);
  await expect(combo).toBeFocused();
  await expect(option).toHaveAttribute('aria-selected', mobile ? 'false' : 'true');
  if (mobile) {
    await expect(option).toHaveAttribute('data-active', 'true');
    await expect(option).toHaveAttribute('data-committed', 'false');
    await expect(option).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    expect(await option.evaluate((element) => getComputedStyle(element, '::after').content)).toBe(
      'none',
    );
  }
}

export async function expectInstitutionSelection(option: Locator, mobile: boolean) {
  await expect(option).toHaveAttribute('aria-selected', 'true');
  await expect(option).toHaveAttribute('data-committed', 'true');
  if (mobile) {
    expect(await option.evaluate((element) => getComputedStyle(element, '::after').width)).toBe(
      '6px',
    );
  }
}

export async function closeInstitutionFormWithEscape(page: Page, mobile: boolean) {
  if (!mobile) {
    await page.keyboard.press('Escape');
    return;
  }
  const pending = page.waitForEvent('dialog');
  const escape = page.keyboard.press('Escape');
  const dialog = await pending;
  await dialog.accept();
  await escape;
  expect(dialog.message()).toContain('未儲存');
}

export async function expectDeleteConfirmationLayers(page: Page, mobile: boolean) {
  const modals = page.locator('dialog:modal');
  await expect(modals).toHaveCount(mobile ? 2 : 1);
  const confirmation = page.getByRole('dialog', { name: '刪除交易', exact: true });
  await expect(confirmation).toBeVisible();
  const editor = page.locator('dialog[open][aria-label="編輯交易"]');
  await expect(editor.locator('dialog:modal[aria-label="刪除交易"]')).toHaveCount(1);
  if (mobile) {
    await expect(page.locator('dialog:modal[aria-label="記帳表單"]').locator(editor)).toHaveCount(
      1,
    );
  }

  // 確認最上層阻擋底下的頁面及表單，兩者都不能取得焦點或接收點擊。
  const background = page.locator('main').getByRole('button', {
    name: '新增交易',
    exact: true,
    includeHidden: true,
  });
  const amount = editor.getByLabel('金額', { exact: true });
  for (const target of [background, amount]) {
    const attempt = await target.evaluate((element: HTMLElement) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      element.focus();
      return {
        receivesPointer: element.contains(hit),
        receivesFocus: document.activeElement === element,
      };
    });
    expect(attempt).toEqual({ receivesPointer: false, receivesFocus: false });
  }
  await expect(confirmation.locator(':focus')).toHaveCount(1);
}

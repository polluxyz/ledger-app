/** 以相同操作驗收桌機助手，供完整測試及離線測試共用。 */
import type { AssistantTurnRequest, ParseTransactionRequest } from '@ledger/shared';
import { expect, type Page } from '@playwright/test';
import { openTransactions, transactionRow } from './ui';

export const TWO_MEALS_TEXT = '早餐 60 現金、午餐 120 刷卡';

export async function exerciseDesktopDraftRetype(page: Page, ledgerId: string) {
  const parseRequests: ParseTransactionRequest[] = [];
  page.on('request', (sent) => {
    if (
      sent.method() === 'POST' &&
      (sent.url().endsWith('/ai/parse-transaction') || sent.url().endsWith('/ai/assistant-turns'))
    ) {
      parseRequests.push(sent.postDataJSON() as ParseTransactionRequest);
    }
  });
  await page.reload();
  await openTransactions(page);
  const star = page.getByRole('button', { name: /^AI 記帳/ });
  await star.press('Enter');
  const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
  const text = assistant.getByRole('textbox', { name: '記帳或查詢' });
  await expect(text).toBeFocused();
  await text.pressSequentially(TWO_MEALS_TEXT);
  await text.press('Enter');
  await assistant
    .getByRole('region', { name: '請核對交易草稿' })
    .filter({ hasText: '早餐' })
    .getByRole('button', { name: '切換類型' })
    .press('Enter');
  await assistant.getByRole('radio', { name: /^收入/ }).press('Space');
  await assistant.getByRole('button', { name: '重新檢整' }).press('Enter');
  await expect(assistant.getByRole('region', { name: '已重新檢整' })).toBeVisible();
  const original = assistant.getByRole('region', { name: '原草稿已取代' });
  await expect(original).toBeVisible();
  await expect(original.getByRole('button', { name: /確認入帳/ })).toHaveCount(0);
  await expect(assistant.getByRole('button', { name: '確認入帳：早餐' })).toBeDisabled();
  expect(parseRequests).toHaveLength(2);
  const [firstParse, retype] = parseRequests;
  expect(firstParse).toEqual({
    text: TWO_MEALS_TEXT,
    ledgerId,
    today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
  });
  expect(firstParse).not.toHaveProperty('requestedType');
  expect(retype).toEqual({ ...firstParse, requestedType: 'INCOME' });
  await assistant.getByRole('button', { name: '確認入帳：午餐' }).press('Enter');
  await expect(transactionRow(page, '-$120')).toContainText('午餐');
  await assistant.getByRole('button', { name: '關閉助手' }).press('Enter');
  await expect(star).toBeFocused();
}

export async function exerciseDesktopAssistantChat(page: Page) {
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
}

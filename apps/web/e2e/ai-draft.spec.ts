import type { ParseTransactionRequest } from '@ledger/shared';
import {
  createAccount,
  createCategory,
  createLedger,
  createTransaction,
  deleteCategory,
  listAccounts,
  listCategories,
  listLedgerTransactions,
  personalLedger,
} from './api';
import { expect, test } from './fixtures';
import {
  newTransactionForm,
  openNewTransaction,
  openTransactions,
  switchLedger,
  transactionRow,
} from './ui';

const TWO_MEALS_TEXT = '早餐 60 現金、午餐 120 刷卡';

/**
 * 真瀏覽器連到真實 API，以固定假 provider 驗證 AI 草稿確認、表單修改與跨帳本寫入。
 * 前置帳本、分類和帳戶經 API helper 建立；被測的送出、確認和表單操作都從畫面完成。
 */
test.describe('AI 文字記帳草稿', () => {
  test('AP-03：回到編輯保留欄位，替換未存表單前先詢問', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    await createAiDraftCatalog(request, userA.token);
    await page.reload();
    await openNewTransaction(page);
    const form = newTransactionForm(page);
    await form.getByLabel('金額').fill('725');
    await form.getByLabel('備註').fill('等核對後再儲存');
    await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
    const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
    await expect(form).toBeHidden();
    await assistant.getByRole('textbox').fill(TWO_MEALS_TEXT);
    await assistant.getByRole('textbox').press('Enter');
    const discard = page.waitForEvent('dialog').then((dialog) => {
      expect(dialog.message()).toContain('未儲存的內容');
      return dialog.dismiss();
    });
    await assistant.getByRole('button', { name: '修改草稿：早餐' }).click();
    await discard;
    await assistant.getByRole('button', { name: '回到編輯' }).click();
    await expect(form.getByLabel('金額')).toHaveValue('725');
    await expect(form.getByLabel('備註')).toHaveValue('等核對後再儲存');
    await expect(assistant).toBeHidden();
  });

  test('AP-04/AP-14：用鍵盤切換類型並核對，舊草稿沒有確認入口', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal } = await createAiDraftCatalog(request, userA.token);
    const parseRequests: ParseTransactionRequest[] = [];
    page.on('request', (sent) => {
      if (sent.method() === 'POST' && sent.url().endsWith('/ai/parse-transaction')) {
        parseRequests.push(sent.postDataJSON() as ParseTransactionRequest);
      }
    });
    await page.reload();
    await openTransactions(page);
    const star = page.getByRole('button', { name: /^AI 記帳/ });
    await star.press('Enter');
    const assistant = page.getByRole('region', { name: 'AI 記帳助手' });
    const text = assistant.getByRole('textbox', { name: '用一句話記帳' });
    await expect(text).toBeFocused();
    await text.pressSequentially('早餐 60 現金、午餐 120 刷卡');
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
      ledgerId: personal.id,
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(firstParse).not.toHaveProperty('requestedType');
    expect(retype).toEqual({ ...firstParse, requestedType: 'INCOME' });
    await assistant.getByRole('button', { name: '確認入帳：午餐' }).press('Enter');
    await expect(transactionRow(page, '-$120')).toContainText('午餐');
    await assistant.getByRole('button', { name: '關閉助手' }).press('Enter');
    await expect(star).toBeFocused();
    const records = await listLedgerTransactions(request, userA.token, personal.id);
    expect(records.items.filter((record) => record.title === '早餐')).toHaveLength(0);
  });

  test('確認單筆草稿後更新明細與帳戶餘額，並保留其他草稿', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash } = await createAiDraftCatalog(request, userA.token);
    await submitAiText(page, TWO_MEALS_TEXT);

    const confirmBreakfast = page.getByRole('button', { name: '確認入帳：早餐', exact: true });
    await expect(confirmBreakfast).toBeVisible();
    await expect(page.getByRole('button', { name: '修改草稿：午餐', exact: true })).toBeVisible();

    await confirmBreakfast.click();

    const breakfastRow = transactionRow(page, '-$60');
    await expect(breakfastRow).toContainText('早餐');
    await expect(page.getByRole('button', { name: '修改草稿：早餐', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '修改草稿：午餐', exact: true })).toBeVisible();

    const savedTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    expect(
      savedTransactions.items.some(
        (transaction) => transaction.amount === 6000 && transaction.account?.id === cash.id,
      ),
    ).toBe(true);

    const accounts = await listAccounts(request, userA.token);
    expect(accounts.find((account) => account.id === cash.id)?.balance).toBe(cash.balance - 6000);
  });

  test('關閉草稿表單仍保留草稿，改金額後新增使用新金額', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash } = await createAiDraftCatalog(request, userA.token);
    await submitAiText(page, TWO_MEALS_TEXT);

    const editBreakfast = page.getByRole('button', { name: '修改草稿：早餐', exact: true });
    const form = page.getByRole('region', { name: '修改支出草稿', exact: true });
    await expect(editBreakfast).toBeVisible();
    await editBreakfast.click();
    await expect(form).toBeVisible();

    await form.getByRole('button', { name: '回到助手', exact: true }).click();
    await expect(form).toBeHidden();
    await expect(editBreakfast).toBeVisible();

    await editBreakfast.click();
    await form.getByLabel('金額').fill('65');
    await updateAndConfirm(page, '早餐');

    await expect(transactionRow(page, '-$65')).toContainText('早餐');
    await expect(page.getByRole('button', { name: '修改草稿：早餐', exact: true })).toHaveCount(0);

    const savedTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    expect(
      savedTransactions.items.some(
        (transaction) => transaction.amount === 6500 && transaction.account?.id === cash.id,
      ),
    ).toBe(true);
  });

  test('改選別本帳本的既有分類後，交易只出現在所屬帳本', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, travel, flightCategory } = await createAiDraftCatalog(request, userA.token);
    // 移除旅行帳本預設的交通分類，讓固定劇本走「＋交通」提議路徑。
    const travelCategories = await listCategories(request, userA.token, travel.id);
    for (const category of travelCategories.filter(
      (row) => row.type === 'EXPENSE' && row.name === '交通',
    )) {
      await deleteCategory(request, userA.token, travel.id, category.id);
    }
    await submitAiText(page, '旅行基金 機票 8000 刷卡');

    const editFlight = page.getByRole('button', { name: '修改草稿：機票', exact: true });
    const flightRow = page
      .getByRole('region', { name: '請核對交易草稿' })
      .filter({ has: editFlight });
    await expect(flightRow).toContainText('旅行基金');
    await expect(flightRow).toContainText('＋交通');
    await expect(page.getByRole('button', { name: '確認入帳：機票', exact: true })).toBeEnabled();

    await editFlight.click();
    const form = page.getByRole('region', { name: '修改支出草稿', exact: true });
    await form.getByLabel('分類').selectOption({ label: flightCategory.name });
    await updateAndConfirm(page, '機票');

    await expect(page.getByRole('button', { name: '修改草稿：機票', exact: true })).toHaveCount(0);
    const personalTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    expect(personalTransactions.items.some((transaction) => transaction.amount === 800000)).toBe(
      false,
    );

    await switchLedger(page, travel.name);
    const travelFlightRow = transactionRow(page, '-$8,000');
    await expect(travelFlightRow).toContainText('機票');

    const travelTransactions = await listLedgerTransactions(request, userA.token, travel.id);
    expect(
      travelTransactions.items.some(
        (transaction) =>
          transaction.amount === 800000 && transaction.category?.id === flightCategory.id,
      ),
    ).toBe(true);
    expect(
      (await listCategories(request, userA.token, travel.id)).some(
        (category) => category.type === 'EXPENSE' && category.name === '交通',
      ),
    ).toBe(false);

    await switchLedger(page, personal.name);
    await expect(transactionRow(page, '-$8,000')).toHaveCount(0);
  });

  test('確認提議的新分類後，交易與分類頁都能看見結果', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash, breakfastCategory } = await createAiDraftCatalog(request, userA.token);
    // 先記一筆現金交易，讓現金成為 AI 草稿的預設帳戶。
    await createTransaction(request, userA.token, personal.id, {
      type: 'EXPENSE',
      amount: 100,
      date: new Date().toISOString().slice(0, 10),
      title: '預設帳戶測試前置',
      categoryId: breakfastCategory.id,
      accountId: cash.id,
    });
    await submitAiText(page, '衛生紙 189');

    const proposedCategory = page.getByRole('note', {
      name: '變更分類：日用品，確認時新增',
      exact: true,
    });
    await expect(proposedCategory).toHaveText('＋日用品');
    await expect(page.getByRole('button', { name: '確認入帳：衛生紙', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '確認入帳：衛生紙', exact: true }).click();

    const paperRow = transactionRow(page, '-$189');
    await expect(paperRow).toContainText('衛生紙');
    await expect(paperRow).toContainText('日用品');

    const categories = await listCategories(request, userA.token, personal.id);
    const dailyGoodsCategories = categories.filter(
      (category) => category.type === 'EXPENSE' && category.name === '日用品',
    );
    expect(dailyGoodsCategories).toHaveLength(1);
    const dailyGoodsCategory = dailyGoodsCategories[0]!;
    const expenseCategories = categories.filter((category) => category.type === 'EXPENSE');
    expect(dailyGoodsCategory.sortOrder).toBe(
      Math.max(...expenseCategories.map((category) => category.sortOrder)),
    );

    const savedTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    expect(
      savedTransactions.items.some(
        (transaction) =>
          transaction.title === '衛生紙' &&
          transaction.amount === 18900 &&
          transaction.category?.id === dailyGoodsCategory.id,
      ),
    ).toBe(true);

    await page.getByRole('link', { name: '分類', exact: true }).click();
    await expect(page.getByRole('heading', { name: '分類' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: '日用品' })).toBeVisible();
  });

  test('全部確認多筆同名提議分類時只建立一個分類', async ({
    signedInPage: page,
    userA,
    request,
  }) => {
    const { personal, cash, breakfastCategory } = await createAiDraftCatalog(request, userA.token);
    // 先記一筆現金交易，讓現金成為 AI 草稿的預設帳戶。
    await createTransaction(request, userA.token, personal.id, {
      type: 'EXPENSE',
      amount: 100,
      date: new Date().toISOString().slice(0, 10),
      title: '預設帳戶測試前置',
      categoryId: breakfastCategory.id,
      accountId: cash.id,
    });
    await submitAiText(page, '洗碗精 99、垃圾袋 60');

    await page.getByRole('button', { name: '全部確認', exact: true }).click();
    await expect(transactionRow(page, '-$99')).toContainText('洗碗精');
    await expect(transactionRow(page, '-$60')).toContainText('垃圾袋');

    const categories = await listCategories(request, userA.token, personal.id);
    const dailyGoodsCategories = categories.filter(
      (category) => category.type === 'EXPENSE' && category.name === '日用品',
    );
    expect(dailyGoodsCategories).toHaveLength(1);
    const dailyGoodsCategory = dailyGoodsCategories[0]!;

    const savedTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    const proposedCategoryTransactions = savedTransactions.items.filter(
      (transaction) =>
        (transaction.title === '洗碗精' || transaction.title === '垃圾袋') &&
        transaction.category?.id === dailyGoodsCategory.id,
    );
    expect(proposedCategoryTransactions).toHaveLength(2);
  });

  test('編輯提議分類草稿改選其他後不建立日用品', async ({ signedInPage: page, userA, request }) => {
    const { personal, cash, breakfastCategory } = await createAiDraftCatalog(request, userA.token);
    const categoriesBefore = await listCategories(request, userA.token, personal.id);
    const otherCategory =
      categoriesBefore.find(
        (category) => category.type === 'EXPENSE' && category.name === '其他',
      ) ??
      (await createCategory(request, userA.token, personal.id, {
        name: '其他',
        type: 'EXPENSE',
      }));

    // 先記一筆現金交易，讓現金成為 AI 草稿的預設帳戶。
    await createTransaction(request, userA.token, personal.id, {
      type: 'EXPENSE',
      amount: 100,
      date: new Date().toISOString().slice(0, 10),
      title: '預設帳戶測試前置',
      categoryId: breakfastCategory.id,
      accountId: cash.id,
    });
    await submitAiText(page, '衛生紙 189');
    await page.getByRole('button', { name: '修改草稿：衛生紙', exact: true }).click();

    const form = page.getByRole('region', { name: '修改支出草稿', exact: true });
    const categoryPicker = form.getByRole('combobox', { name: '分類' });
    await expect(categoryPicker.locator('option:checked')).toHaveText('＋日用品');
    await categoryPicker.selectOption({ label: '其他' });
    await updateAndConfirm(page, '衛生紙');

    await expect(transactionRow(page, '-$189')).toContainText('衛生紙');
    const categoriesAfter = await listCategories(request, userA.token, personal.id);
    expect(
      categoriesAfter.filter(
        (category) => category.type === 'EXPENSE' && category.name === '日用品',
      ),
    ).toHaveLength(0);
    expect(
      categoriesAfter.some(
        (category) => category.id === otherCategory.id && category.name === '其他',
      ),
    ).toBe(true);

    const savedTransactions = await listLedgerTransactions(request, userA.token, personal.id);
    const paperTransaction = savedTransactions.items.find(
      (transaction) => transaction.title === '衛生紙' && transaction.amount === 18900,
    );
    expect(paperTransaction?.category).toMatchObject({
      id: otherCategory.id,
      name: '其他',
    });
  });
});

/** 依假 provider 的名稱精確準備目錄，讓固定劇本以名稱找出測試資料代號。 */
async function createAiDraftCatalog(request: Parameters<typeof personalLedger>[0], token: string) {
  const personal = await personalLedger(request, token);
  const travel = await createLedger(request, token, { name: '旅行基金' });
  const cash = (await listAccounts(request, token)).find(
    (account) => account.name === '現金' && !account.isTemporary,
  );
  if (!cash) throw new Error('測試帳號缺少預設的「現金」帳戶。');

  await createAccount(request, token, { type: 'CASH', name: '信用卡' });
  const breakfastCategory = await createCategory(request, token, personal.id, {
    name: '早餐',
    type: 'EXPENSE',
  });
  await createCategory(request, token, personal.id, { name: '午餐', type: 'EXPENSE' });
  const flightCategory = await createCategory(request, token, travel.id, {
    name: '機票',
    type: 'EXPENSE',
  });

  return { personal, travel, cash, breakfastCategory, flightCategory };
}

async function submitAiText(page: import('@playwright/test').Page, text: string): Promise<void> {
  // 測試資料由 API 建好後重新載入，讓畫面重新讀到新帳本與分類清單。
  await page.reload();
  await openTransactions(page);
  await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
  await page.getByRole('textbox', { name: '用一句話記帳' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

async function updateAndConfirm(page: import('@playwright/test').Page, title: string) {
  await page.getByRole('button', { name: '更新草稿', exact: true }).click();
  await page.getByRole('button', { name: `確認入帳：${title}`, exact: true }).click();
}

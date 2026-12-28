/** 以真登入及真 HTTP 驗收桌機匯入、正式帳務和停用。 */
import { randomUUID } from 'node:crypto';
import { expect, test, type FileChooser, type Page, type Response } from '@playwright/test';
import type { AssistantTurnResponse } from '@ledger/shared';
import type {
  ImportSource,
  PostingApproval,
  PostingResult,
  PostingSummary,
  UndoPreview,
  UndoResult,
} from '../src/features/import-review/import-accounting';
import {
  book,
  login,
  observe,
  startProductionImport,
  waitForImportAction,
} from './import-production-harness.mjs';

async function assistant(page: Page) {
  if (new URL(page.url()).pathname !== '/transactions')
    await page.goto(new URL('/transactions', page.url()).href);
  if (!(await page.getByRole('region', { name: 'AI 記帳助手' }).isVisible()))
    await page.getByRole('button', { name: /^AI 記帳/ }).click();
}

function repeat(response: Response) {
  const request = response.request();
  return {
    headers: {
      Authorization: request.headers().authorization!,
      'Idempotency-Key': request.headers()['idempotency-key']!,
    },
    data: request.postDataJSON() as Record<string, unknown>,
  };
}

test('桌機上傳、重啟續辦、入帳、回查、撤銷及停用', async ({ page, context, request }) => {
  const choosers: FileChooser[] = [];
  // 在任何頁面切換前就監聽。鍵盤開啟的選檔視窗可能在 click 當下回報。
  const rememberChooser = (chooser: FileChooser) => choosers.push(chooser);
  page.on('filechooser', rememberChooser);
  const harness = await startProductionImport();
  const origin = harness.url;
  const outside: string[] = [];
  const restrict: Parameters<typeof context.route>[1] = (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    outside.push(url.origin);
    return route.abort();
  };
  await context.route('**/*', restrict);
  const base = `${origin}/api/ledgers/${harness.ledgerId}`;
  const batches = `${base}/import-batches`;
  try {
    const document = await request.get(`${harness.apiUrl}/docs-json`);
    expect(document.status()).toBe(200);
    expect(await document.json()).toMatchObject({
      paths: {
        '/api/ledgers/{ledgerId}/import-batches/{id}/documents/{documentId}/consents': {
          post: { requestBody: { required: true }, responses: { '200': {} } },
        },
        '/api/ledgers/{ledgerId}/import-batches/{id}/confirmation-previews': {
          post: { requestBody: { required: true }, responses: { '200': {} } },
        },
        '/api/ledgers/{ledgerId}/import-batches/{id}/confirmations': {
          post: {
            parameters: expect.arrayContaining([
              expect.objectContaining({
                name: 'Idempotency-Key',
                in: 'header',
                required: true,
                schema: { type: 'string', format: 'uuid' },
              }),
            ]),
          },
        },
        '/api/ledgers/{ledgerId}/transactions/{transactionId}/import-sources': {
          get: {
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: { items: { required: ['batchId', 'confirmationId', 'source'] } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const anonymous = await request.get(batches);
    expect(anonymous.status()).toBe(401);
    expect(anonymous.headers()['cache-control']).toContain('no-store');
    await page.goto(`${origin}/transactions`);
    await expect(page).toHaveURL(/login/);
    const credentials = await login(page, harness.actors[0]!);
    const other = await context.browser()!.newContext({ viewport: { width: 1440, height: 960 } });
    let otherCredentials: Awaited<ReturnType<typeof login>>;
    try {
      await other.route('**/*', restrict);
      const otherPage = await other.newPage();
      await otherPage.goto(origin);
      otherCredentials = await login(otherPage, harness.actors[1]!);
    } finally {
      await other.close();
    }
    const headers = credentials;
    const balance = async () => {
      const response = await request.get(`${origin}/api/accounts`, { headers });
      expect(response.status()).toBe(200);
      const values = (await response.json()) as { id: string; balance: number }[];
      return values.find(({ id }) => id === harness.accountId)?.balance;
    };
    expect(await balance()).toBe(10000);
    await book(page, /虛構共享帳本/);
    await assistant(page);
    const uploadWrites: string[] = [];
    page.on('request', (sent) => {
      if (sent.method() === 'POST' && sent.url().startsWith(batches)) uploadWrites.push(sent.url());
    });
    const add = page.getByRole('button', { name: '加入附件', exact: true });
    await expect(add).toBeEnabled();
    await add.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => choosers.length).toBe(1);
    page.off('filechooser', rememberChooser);
    await choosers[0]!.setFiles({
      name: '虛構收據.png',
      mimeType: 'image/png',
      buffer: Buffer.from(harness.receipt, 'base64'),
    });
    await expect(page.getByText('虛構收據.png', { exact: true })).toBeVisible();
    await expect(page.getByLabel('記帳或查詢')).toBeDisabled();
    expect(uploadWrites).toHaveLength(0);
    await page.getByRole('button', { name: '送出', exact: true }).focus();
    await page.keyboard.press('Enter');
    const previewButton = page.getByRole('button', { name: '檢查頁面', exact: true });
    await waitForImportAction(page, previewButton);
    const list = await request.get(batches, { headers });
    expect(list.status()).toBe(200);
    const { items } = (await list.json()) as { items: { id: string }[] };
    expect(items).toHaveLength(1);
    const batch = `${batches}/${items[0]!.id}`;
    expect((await request.get(`${batch}/reviews`, { headers: otherCredentials })).status()).toBe(
      404,
    );
    expect(
      (
        await request.get(
          `${batch.replace(harness.ledgerId, harness.actors[0]!.personalLedgerId)}/reviews`,
          { headers },
        )
      ).status(),
    ).toBe(404);
    expect(await harness.stagedFiles()).toContain('staging.sqlite');

    const disclosure = page.getByRole('button', { name: '送給 Claude 辨識' });
    await expect(disclosure).toHaveCount(0);
    await previewButton.focus();
    await page.keyboard.press('Enter');
    let dialog = page.getByRole('dialog');
    const checkedPage = dialog.getByLabel('已檢查這一頁');
    await checkedPage.focus();
    await page.keyboard.press('Space');
    await expect(checkedPage).toBeChecked();
    await dialog.getByRole('button', { name: '完成檢查' }).focus();
    await page.keyboard.press('Enter');
    await expect(previewButton).toBeFocused();
    await disclosure.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('region', { name: '送出前確認', exact: true })).toContainText(
      '這次送 1 頁',
    );
    expect(uploadWrites.filter((url) => url.endsWith('/consents'))).toHaveLength(0);
    const consent = observe(page, '/consents');
    await page.getByRole('button', { name: '同意並送出', exact: true }).focus();
    await page.keyboard.press('Enter');
    expect((await consent).status()).toBe(200);
    const consentRequest = (await consent).request();
    const consentBody = consentRequest.postDataJSON() as Record<string, unknown>;
    expect(consentBody).toMatchObject({
      purpose: 'PAGE_RECOGNITION',
      reviewedPages: [1],
      consent: true,
    });
    expect(
      (
        await request.post(consentRequest.url(), {
          headers,
          data: { ...consentBody, purpose: 'TABLE_COLUMNS' },
        })
      ).status(),
    ).toBe(400);
    await expect(dialog).toBeHidden();
    const reviewLink = page.getByRole('button', { name: '開始核對' });
    await expect(reviewLink).toBeVisible({ timeout: 9000 });
    await reviewLink.click();
    await expect(page.getByRole('button', { name: '集中配對' })).toBeEnabled();
    await page.getByRole('button', { name: '集中配對' }).click();
    await dialog
      .getByRole('combobox', { name: '帳戶', exact: true })
      .selectOption({ label: '虛構現金' });
    await dialog
      .getByRole('combobox', { name: '分類', exact: true })
      .selectOption({ label: '虛構支出' });
    await dialog.getByRole('button', { name: '套用至 2 筆' }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: '核對 虛構餐費', exact: true }).click();
    await page.getByRole('button', { name: '修正草稿' }).click();
    await dialog.getByLabel('帳單淨額 TWD').fill('-35');
    await dialog.getByLabel('帳單更正原因').fill('核對虛構總額');
    await dialog.getByRole('button', { name: '儲存修正' }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: '返回', exact: true }).click();
    await page.getByRole('button', { name: /^可入帳/ }).click();
    await page.getByRole('button', { name: '核對 虛構餐費', exact: true }).click();
    await page.getByRole('checkbox', { name: '選取 虛構餐費', exact: true }).click();
    await expect(page.getByRole('region', { name: '本次選取' })).toContainText('已選 1 筆');
    const previous = await request.get(`${batch}/reviews?filter=ready`, { headers });
    expect(previous.status()).toBe(200);
    const review = (await previous.json()) as { reviewVersion: Record<string, unknown> };
    expect(await harness.restart()).toMatchObject({ recognized: 1 });
    await page.reload();
    await assistant(page);
    await page.getByRole('button', { name: '續辦 1 批', exact: true }).click();
    await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
    await reviewLink.click();
    await expect(page.getByRole('region', { name: '本次選取' })).toContainText('已選 1 筆');
    expect(await balance()).toBe(10000);

    const previewed = observe(page, '/confirmation-previews');
    await page.getByRole('button', { name: '查看確認前摘要' }).click();
    dialog = page.getByRole('dialog', { name: '確認前摘要' });
    await expect(dialog).toContainText('預計入帳 1 筆');
    const { approval } = (await (await previewed).json()) as { approval: Record<string, unknown> };
    expect(
      (
        await request.post(`${batch}/confirmations`, {
          headers: { ...headers, 'Idempotency-Key': randomUUID() },
          data: { ...approval, confirmed: false },
        })
      ).status(),
    ).toBe(400);
    expect(await balance()).toBe(10000);
    const posted = observe(page, '/confirmations');
    await dialog.getByRole('button', { name: '確認入帳' }).click();
    expect((await posted).status()).toBe(201);
    const first = (await (await posted).json()) as {
      confirmationId: string;
      groups: { transactionIds: string[] }[];
    };
    expect(first.groups.flatMap(({ transactionIds }) => transactionIds)).toHaveLength(1);
    expect(await balance()).toBe(8800);
    const replay = await request.post(`${batch}/confirmations`, repeat(await posted));
    expect(replay.status()).toBe(201);
    expect(await replay.json()).toEqual(first);
    const changed = repeat(await posted);
    expect(
      (
        await request.post(`${batch}/confirmations`, {
          ...changed,
          data: { ...changed.data, previewId: '0'.repeat(64) },
        })
      ).status(),
    ).toBe(409);
    expect(await balance()).toBe(8800);
    expect(
      (
        await request.post(`${batch}/confirmation-previews`, {
          headers,
          data: review.reviewVersion,
        })
      ).status(),
    ).toBe(409);
    await page
      .getByRole('dialog', { name: '入帳結果' })
      .getByRole('button', { name: '返回審核' })
      .click();

    await page.getByRole('button', { name: '核對 虛構車資', exact: true }).click();
    await page.getByRole('checkbox', { name: '選取 虛構車資', exact: true }).click();
    await page.getByRole('button', { name: '查看確認前摘要' }).click();
    const secondPost = observe(page, '/confirmations');
    await page.getByRole('button', { name: '確認入帳' }).click();
    expect((await secondPost).status()).toBe(201);
    const second = (await (await secondPost).json()) as typeof first;
    expect(second.confirmationId).not.toBe(first.confirmationId);
    expect(await balance()).toBe(6500);
    const history = `${base}/import-confirmations`;
    for (const [pageNumber, id] of [
      [1, second.confirmationId],
      [2, first.confirmationId],
    ]) {
      const response = await request.get(`${history}?page=${pageNumber}&limit=1`, { headers });
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ total: 2, items: [{ confirmationId: id }] });
    }
    await page
      .getByRole('dialog', { name: '入帳結果' })
      .getByRole('button', { name: '返回審核' })
      .click();
    while (await page.getByRole('button', { name: '返回', exact: true }).isVisible())
      await page.getByRole('button', { name: '返回', exact: true }).click();
    const completed = page.getByRole('region', { name: '對話入帳結果' });
    await expect(completed).toContainText('已處理完成');
    const completedRecord = observe(page, `/confirmations/${second.confirmationId}`, 'GET');
    await completed.getByRole('button', { name: '查看紀錄' }).click();
    expect((await completedRecord).status()).toBe(200);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(completed).toBeVisible();
    await page.getByRole('button', { name: '關閉助手', exact: true }).click();
    await page.getByRole('button', { name: 'AI 記帳', exact: true }).click();
    await expect(completed).toHaveCount(0);
    expect(await balance()).toBe(6500);
    await page.getByRole('button', { name: '匯入紀錄', exact: true }).click();
    const historySection = page.getByRole('region', { name: '匯入紀錄' });
    await expect(historySection.getByRole('button', { name: '查看紀錄' })).toHaveCount(2);
    await historySection.getByRole('button', { name: '查看紀錄' }).last().click();
    const record = page.getByRole('region', { name: '匯入紀錄' });
    await record.getByRole('button', { name: /^查看交易/ }).click();
    await expect(page.getByRole('region', { name: '交易內容' })).toContainText('TWD $12');
    await expect(page.getByRole('region', { name: '交易內容' })).toContainText('虛構餐費');
    await page.getByText('匯入來源', { exact: true }).click();
    const backlink = page.getByRole('button', { name: '回查匯入紀錄' });
    const sourceRecord = observe(page, `/confirmations/${first.confirmationId}`, 'GET');
    const originalPage = page.url();
    await backlink.click();
    expect((await sourceRecord).status()).toBe(200);
    await expect(page).toHaveURL(originalPage);
    await expect(record).toBeVisible();
    await record.getByRole('button', { name: '預覽撤銷', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '撤銷前預覽' })).toContainText('可撤銷');
    expect(await balance()).toBe(6500);
    const undone = observe(page, '/undos');
    await page.getByRole('button', { name: '確認撤銷' }).click();
    expect((await undone).status()).toBe(201);
    await expect(page.getByRole('dialog', { name: '撤銷結果' })).toContainText('已撤銷 1 組');
    expect(await balance()).toBe(7700);
    const repeatUndo = await request.post(`${batch}/undos`, repeat(await undone));
    expect(repeatUndo.status()).toBe(201);
    expect(await repeatUndo.json()).toEqual(await (await undone).json());
    expect(await balance()).toBe(7700);
    await page
      .getByRole('dialog', { name: '撤銷結果' })
      .getByRole('button', { name: '返回紀錄' })
      .click();
    await expect(record).toContainText('已撤銷');
    const transactionId = first.groups[0]!.transactionIds[0]!;
    expect((await request.get(`${base}/transactions/${transactionId}`, { headers })).status()).toBe(
      404,
    );

    await book(page, /私人/);
    await expect(record).toHaveCount(0);
    await book(page, /虛構共享帳本/);
    await assistant(page);
    const historyButton = page.getByRole('button', { name: '匯入紀錄', exact: true });
    await historyButton.click();
    await expect(historySection).toBeVisible();
    await page.getByRole('button', { name: '返回', exact: true }).click();
    expect(await harness.downgrade()).toEqual({ status: 'VIEWER' });
    // 背景偵測也可能先收到失權。原生按鈕會在同一次操作檢查是否已停用。
    await historyButton.evaluate((button: HTMLButtonElement) => button.click());
    await expect(
      page.getByRole('status').filter({ hasText: '目前無法操作這本帳本的匯入' }),
    ).toBeVisible();
    await expect(historySection).toHaveCount(0);
    expect((await request.get(history, { headers })).status()).toBe(403);
    expect((await request.post(`${batch}/confirmations`, repeat(await posted))).status()).toBe(403);
    await page.getByRole('button', { name: /的選單$|^帳號選單$/ }).click();
    const logout = observe(page, '/auth/logout');
    await page.getByRole('button', { name: '登出', exact: true }).click();
    expect((await logout).status()).toBe(204);
    expect((await request.get(history, { headers })).status()).toBe(401);
    await login(page, harness.actors[1]!);
    await book(page, /虛構共享帳本/);
    await assistant(page);
    await expect(page.getByRole('button', { name: '加入附件' })).toBeEnabled();
    await expect(page.getByRole('button', { name: /^續辦/ })).toHaveCount(0);
    await page.getByRole('button', { name: '匯入紀錄', exact: true }).click();
    await expect(page.getByText('本頁沒有符合的匯入紀錄。')).toBeVisible();
    expect(await harness.expire()).toEqual({ status: 'expired' });
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await historyButton.click();
    await expect(page).toHaveURL(/login/);

    const disabled = await harness.disable();
    expect(disabled).toMatchObject({ routes: 0, added: [] });
    const active = await login(page, harness.actors[1]!);
    expect((await request.get(batches, { headers: active })).status()).toBe(404);
    await book(page, /私人/);
    await assistant(page);
    const historyLink = page.getByRole('button', { name: '匯入紀錄', exact: true });
    await expect(historyLink).toBeVisible();
    await expect(page.getByRole('button', { name: '加入附件' })).toBeDisabled();
    await expect(page.getByText('目前無法在這本帳本匯入。')).toBeVisible();
    expect(await harness.textState()).toEqual({ textParses: 0, transactions: 0 });
    const sentence = '刷卡 120 午餐';
    const personalLedgerId = harness.actors[1]!.personalLedgerId;
    await page.getByLabel('記帳或查詢').fill(sentence);
    const parsing = observe(page, '/api/ai/assistant-turns');
    await page.getByRole('button', { name: '送出', exact: true }).click();
    const parsed = await parsing;
    expect(parsed.status()).toBe(200);
    expect(parsed.request().postDataJSON()).toMatchObject({
      text: sentence,
      ledgerId: personalLedgerId,
    });
    const turn = (await parsed.json()) as AssistantTurnResponse;
    expect(turn.kind).toBe('DRAFTS');
    if (turn.kind !== 'DRAFTS') throw new Error(`Expected DRAFTS turn, got ${turn.kind}`);
    const { drafts } = turn;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      ledgerId: personalLedgerId,
      type: 'EXPENSE',
      title: '午餐',
      amount: 12000,
    });
    const confirm = page.getByRole('button', { name: '確認入帳：午餐' });
    const draft = page.getByRole('region', { name: '請核對交易草稿' }).filter({ has: confirm });
    await expect(draft).toContainText('$120');
    await expect(confirm).toBeEnabled();
    expect(await harness.textState()).toEqual({ textParses: 1, transactions: 0 });
    expect(
      (
        await request.get(history.replace(harness.ledgerId, personalLedgerId), { headers: active })
      ).status(),
    ).toBe(404);
    await expect(historyLink).toBeDisabled();
    await expect(page).toHaveURL(/\/transactions$/);
    await expect(page.getByText('目前無法在這本帳本匯入。')).toBeVisible();
    expect(outside).toEqual([]);
  } finally {
    await harness.close();
  }
});

for (const protect of [false, true]) {
  test(`真桌機逐項入帳及${protect ? '整組保護' : '整組撤銷'}`, async ({
    page,
    context,
    request,
  }) => {
    const harness = await startProductionImport();
    const origin = harness.url;
    const outside: string[] = [];
    try {
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        outside.push(url.origin);
        return route.abort();
      });
      await page.goto(origin);
      const headers = await login(page, harness.actors[0]!);
      await book(page, /虛構共享帳本/);
      const base = `${origin}/api/ledgers/${harness.ledgerId}`;
      const batches = `${base}/import-batches`;
      const balance = async () => {
        const response = await request.get(`${origin}/api/accounts`, { headers });
        expect(response.status()).toBe(200);
        const values = (await response.json()) as { id: string; balance: number }[];
        return values.find(({ id }) => id === harness.accountId)?.balance;
      };
      expect(await balance()).toBe(10000);
      await assistant(page);
      await expect(page.getByRole('button', { name: '加入附件' })).toBeEnabled();
      await page.locator('input[type="file"]').setInputFiles({
        name: 'receipt.png',
        mimeType: 'image/png',
        buffer: Buffer.from(harness.itemizedReceipt, 'base64'),
      });
      await page.getByRole('button', { name: '送出', exact: true }).click();
      await expect(page.getByRole('button', { name: '檢查頁面' })).toBeVisible();
      const list = await request.get(batches, { headers });
      expect(list.status()).toBe(200);
      const { items } = (await list.json()) as { items: { id: string }[] };
      expect(items).toHaveLength(1);
      const batch = `${batches}/${items[0]!.id}`;
      const previewButton = page.getByRole('button', { name: '檢查頁面' });
      await waitForImportAction(page, previewButton);
      await previewButton.click();
      const dialog = page.getByRole('dialog');
      const checkedPage = dialog.getByLabel('已檢查這一頁');
      const disclosure = page.getByRole('button', { name: '送給 Claude 辨識' });
      await expect(checkedPage).not.toBeChecked();
      await expect(disclosure).toHaveCount(0);
      await expect(page.getByRole('button', { name: '同意並送出', exact: true })).toHaveCount(0);
      await checkedPage.click();
      await expect(checkedPage).toBeChecked();
      await expect(disclosure).toBeDisabled();
      await dialog.getByRole('button', { name: '完成檢查' }).click();
      await expect(page.getByRole('button', { name: '同意並送出', exact: true })).toHaveCount(0);
      await disclosure.click();
      const consentButton = page.getByRole('button', { name: '同意並送出', exact: true });
      const consent = observe(page, '/consents');
      await consentButton.click();
      expect((await consent).status()).toBe(200);
      await expect(dialog).toBeHidden();
      await page.getByRole('button', { name: '開始核對' }).click({ timeout: 7000 });
      const matching = page.getByRole('button', { name: '集中配對' });
      await expect(matching).toBeEnabled();
      await matching.click();
      await dialog.getByRole('combobox', { name: '帳戶', exact: true }).selectOption({
        label: '虛構現金',
      });
      await dialog.getByRole('combobox', { name: '分類', exact: true }).selectOption({
        label: '虛構支出',
      });
      await dialog.getByRole('button', { name: '套用至 1 筆' }).click();
      await expect(dialog).toBeHidden();

      // 收據沒有店名，清單改以來源位置標示。Paid 是收據的付款列，草稿掛在這一列。
      const openReceipt = page.getByRole('button', { name: /^核對 第 1 頁/ }).last();
      if (await openReceipt.isVisible()) await openReceipt.click();
      const receipt = page.getByRole('region', { name: '收據核對' });
      await expect(receipt).toContainText('TWD 500.00');
      await expect(receipt).toContainText('折扣 · Discount on milk');
      await expect(receipt).toContainText('稅額 · Tax on milk');
      await expect(receipt.getByText('歸屬品項 Milk', { exact: true })).toHaveCount(2);

      async function save(action: () => Promise<unknown>) {
        const changed = observe(page, '/decisions');
        await action();
        const response = await changed;
        expect(response.status()).toBe(200);
        return response.request().postDataJSON() as Record<string, unknown>;
      }
      async function changeMode(name: string) {
        const button = receipt.getByRole('button', { name, exact: true });
        const data = await save(() => button.click());
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        return data;
      }
      async function category(item: string, label: string) {
        const field = receipt.getByLabel(`${item}分類`, { exact: true });
        await save(() => field.selectOption({ label }));
        await expect(field.locator('option:checked')).toHaveText(label);
      }
      const summarize = page.getByRole('button', { name: '查看確認前摘要' });
      const select = page.getByRole('button', { name: /^選取目前篩選的/ });
      const selection = page.getByRole('region', { name: '本次選取' });
      async function summary(amounts: number[]) {
        if (await select.isVisible()) await select.click();
        else if (await page.getByRole('button', { name: '明選可見整組' }).isVisible()) {
          const response = observe(page, '/selections');
          await page.getByRole('button', { name: '明選可見整組' }).click();
          expect((await response).status()).toBe(200);
          await expect(page.getByRole('button', { name: '取消整組選取' })).toBeEnabled();
        } else {
          const selected = page
            .getByRole('region', { name: '逐列核對' })
            .getByRole('checkbox', { name: /^選取/ });
          if (!(await selected.isChecked())) {
            const response = observe(page, '/selections');
            await selected.click();
            expect((await response).status()).toBe(200);
            await expect(selected).toBeChecked();
          }
        }
        await expect(selection).toContainText(`預計入帳 ${amounts.length} 筆`);
        const preview = observe(page, '/confirmation-previews');
        await summarize.click();
        const response = await preview;
        expect(response.status()).toBe(200);
        const { summary, approval } = (await response.json()) as {
          summary: PostingSummary;
          approval: PostingApproval;
        };
        expect(summary.counts.plannedEntries).toBe(amounts.length);
        expect(summary.totals).toEqual([
          { currency: 'TWD', incomeMinor: '0', expenseMinor: '50000', transferMinor: '0' },
        ]);
        expect(
          summary.entries.map(({ amountMinor }) => Number(amountMinor)).sort((a, b) => a - b),
        ).toEqual(amounts);
        await expect(dialog).toContainText(`預計入帳 ${amounts.length} 筆`);
        return { approval, entries: summary.entries };
      }

      const stale = await changeMode('總額');
      await category('Milk', '虛構支出');
      await category('Eggs', '虛構支出');
      await category('Tissues', '虛構日用品');
      await category('Detergent', '虛構日用品');
      await summary([50000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      await changeMode('逐項');
      await summary([8000, 10000, 12000, 20000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      await changeMode('分類');
      await summary([18000, 32000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      await category('Eggs', '虛構日用品');
      await summary([10000, 40000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      await category('Eggs', '虛構支出');
      await changeMode('總額');
      await summary([50000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      const itemizedDecision = await changeMode('逐項');
      expect((await request.post(`${batch}/decisions`, { headers, data: stale })).status()).toBe(
        409,
      );
      if (!protect) {
        const otherContext = await context.browser()!.newContext();
        try {
          await otherContext.route('**/*', (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
          );
          const otherPage = await otherContext.newPage();
          await otherPage.goto(origin);
          const otherHeaders = await login(otherPage, harness.actors[1]!);
          expect((await request.get(`${batch}/reviews`, { headers: otherHeaders })).status()).toBe(
            404,
          );
          expect(
            (
              await request.post(`${batch}/decisions`, {
                headers: otherHeaders,
                data: itemizedDecision,
              })
            ).status(),
          ).toBe(404);
        } finally {
          await otherContext.close();
        }
      }

      const beforeCorrection = await summary([8000, 10000, 12000, 20000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      async function correct(amount: string, reason: string) {
        await receipt.getByRole('button', { name: '更正 Milk 金額' }).click();
        await dialog.getByLabel('更正金額').fill(amount);
        const submit = dialog.getByRole('button', { name: '儲存更正' });
        await expect(submit).toBeDisabled();
        await dialog.getByLabel('更正理由').fill(reason);
        const data = await save(() => submit.click());
        expect(data).toMatchObject({ action: { kind: 'correctRow', amount, reason } });
        await expect(dialog).toBeHidden();
      }
      await correct('111.00', '核對時發現草稿金額誤差');
      await expect(receipt).toContainText('TWD 1.00');
      await expect(receipt).toContainText('品項含折扣與稅額的合計和實付不符');
      await expect(summarize).toBeDisabled();
      expect(
        (
          await request.post(`${batch}/confirmations`, {
            headers: { ...headers, 'Idempotency-Key': randomUUID() },
            data: { ...beforeCorrection.approval, confirmed: true },
          })
        ).status(),
      ).toBe(409);
      expect(await balance()).toBe(10000);
      await correct('110.00', '依原圖更正為 110 元');
      await expect(receipt).toContainText('TWD 0.00');
      await summary([8000, 10000, 12000, 20000]);
      await dialog.getByRole('button', { name: '返回審核' }).click();
      expect(await harness.restart()).toMatchObject({ recognized: 1 });
      await page.reload();
      await assistant(page);
      await page.getByRole('button', { name: /^續辦 \d+ 批/ }).click();
      await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
      await page.getByRole('button', { name: '開始核對' }).click();
      await expect(selection).toContainText('預計入帳 4 筆');
      if (await openReceipt.isVisible()) await openReceipt.click();
      await expect(receipt.getByRole('button', { name: '逐項' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(receipt.getByLabel('Tissues分類').locator('option:checked')).toHaveText(
        '虛構日用品',
      );
      const preview = observe(page, '/confirmation-previews');
      await summarize.click();
      const { summary: postedPlan } = (await (await preview).json()) as { summary: PostingSummary };
      await expect(dialog).toContainText('預計入帳 4 筆');
      expect(await balance()).toBe(10000);
      const posted = observe(page, '/confirmations');
      await dialog.getByRole('button', { name: '確認入帳' }).click();
      const postedResponse = await posted;
      expect(postedResponse.status()).toBe(201);
      const outcome = (await postedResponse.json()) as PostingResult;
      expect(outcome.groups).toHaveLength(1);
      const group = outcome.groups[0]!;
      if (group.status !== 'POSTED') throw new Error('收據入帳失敗');
      expect(group.transactionIds).toHaveLength(4);
      expect(await balance()).toBe(-40000);
      const replay = await request.post(`${batch}/confirmations`, repeat(postedResponse));
      expect(replay.status()).toBe(201);
      expect(await replay.json()).toEqual(outcome);
      expect(await balance()).toBe(-40000);
      await dialog.getByRole('button', { name: '查看匯入紀錄' }).click();

      const record = page.getByRole('region', { name: '匯入紀錄' });
      const expectedSources = new Map([
        [100, [2, 6, 7]],
        [80, [3]],
        [120, [4]],
        [200, [5]],
      ]);
      const amounts: number[] = [];
      for (const id of group.transactionIds) {
        const path = `${base}/transactions/${id}`;
        const transaction = await request.get(path, { headers });
        expect(transaction.status()).toBe(200);
        const { amount, category } = (await transaction.json()) as {
          amount: number;
          category: { name: string };
        };
        expect(category.name).toBe(amount < 12000 ? '虛構支出' : '虛構日用品');
        const whole = amount / 100;
        amounts.push(whole);
        const ordinals = expectedSources.get(whole)!;
        const planned = postedPlan.entries.find(
          ({ amountMinor }) => amountMinor === String(amount),
        );
        expect(planned?.sources.map(({ ordinal }) => ordinal)).toEqual(ordinals);
        // 實付列是同張收據共用的來源。正式紀錄也要能由實付列查到每筆交易。
        const confirmedOrdinals = [...ordinals, 8];
        const link = record.getByRole('button', { name: `查看交易 ${id.slice(0, 8)}` });
        await expect(link).toHaveCount(confirmedOrdinals.length);
        await link.first().click();
        await expect(page.getByRole('region', { name: '交易內容' })).toContainText(`TWD $${whole}`);
        await page.getByText('匯入來源', { exact: true }).click();
        const sourcesResponse = await request.get(`${path}/import-sources`, { headers });
        expect(sourcesResponse.status()).toBe(200);
        const sources = (await sourcesResponse.json()) as ImportSource[];
        expect(sources.map(({ source }) => source.ordinal)).toEqual(confirmedOrdinals);
        const backlinks = page.getByRole('button', { name: '回查匯入紀錄' });
        await expect(backlinks).toHaveCount(confirmedOrdinals.length);
        for (const [sourceIndex, { source, confirmationId, batchId }] of sources.entries()) {
          expect(confirmationId).toBe(outcome.confirmationId);
          expect(batchId).toBe(items[0]!.id);
          const region = source.positions[0]?.region;
          expect(region).toBeDefined();
          await expect(backlinks.nth(sourceIndex).locator('..')).toContainText(
            `第 1 頁 · 區域（${region!.x}, ${region!.y}，${region!.width} × ${region!.height}）`,
          );
        }
        await backlinks.first().click();
        await expect(record).toBeVisible();
      }
      expect(amounts.sort((a, b) => a - b)).toEqual([80, 100, 120, 200]);
      if (protect) {
        const edit = await request.patch(`${base}/transactions/${group.transactionIds[0]}`, {
          headers,
          data: { title: '匯入後改過標題' },
        });
        expect(edit.status()).toBe(200);
      }
      const undoPreview = observe(page, '/undo-previews');
      await record.getByRole('button', { name: '預覽撤銷', exact: true }).click();
      const undoResponse = await undoPreview;
      expect(undoResponse.status()).toBe(200);
      const undo = (await undoResponse.json()) as UndoPreview;
      expect(undo.groups).toHaveLength(1);
      expect(undo.groups[0]).toMatchObject({ eligible: !protect, expectedTransactionCount: 4 });
      const undoButton = dialog.getByRole('button', { name: '確認撤銷' });
      if (protect) {
        await expect(undoButton).toBeDisabled();
        const counts = undo.groups[0]!.members.map(({ reason }) => reason).sort();
        expect(counts).toEqual(['EDITED', 'GROUP_PROTECTED', 'GROUP_PROTECTED', 'GROUP_PROTECTED']);
        const attempted = await request.post(`${batch}/undos`, {
          headers: { ...headers, 'Idempotency-Key': randomUUID() },
          data: { ...undo.approval, confirmed: true },
        });
        expect(attempted.status()).toBe(201);
        expect(await attempted.json()).toEqual({ groups: [] });
        expect(await balance()).toBe(-40000);
      } else {
        expect(await balance()).toBe(-40000);
        const undone = observe(page, '/undos');
        await undoButton.click();
        const response = await undone;
        expect(response.status()).toBe(201);
        const result = (await response.json()) as UndoResult;
        expect(result.groups).toHaveLength(1);
        expect(result.groups[0]!.transactionIds.sort()).toEqual([...group.transactionIds].sort());
        await expect(dialog).toContainText('4 筆交易');
        expect(await balance()).toBe(10000);
        const resend = await request.post(`${batch}/undos`, repeat(response));
        expect(resend.status()).toBe(201);
        expect(await resend.json()).toEqual(await response.json());
        await dialog.getByRole('button', { name: '返回紀錄' }).click();
        while (await page.getByRole('button', { name: '返回', exact: true }).isVisible())
          await page.getByRole('button', { name: '返回', exact: true }).click();
        await page.getByRole('button', { name: '開始核對' }).click();
        await page.getByRole('button', { name: '重新讀取進度' }).click();
        if (await openReceipt.isVisible()) await openReceipt.click();
        await expect(receipt.getByRole('button', { name: '分類' })).toBeDisabled();
        const latest = await request.get(`${batch}/reviews`, { headers });
        expect(latest.status()).toBe(200);
        const { version, scope } = (await latest.json()) as { version: string; scope: unknown };
        expect(
          (
            await request.post(`${batch}/decisions`, {
              headers,
              data: {
                version,
                scope,
                action: { ...(itemizedDecision.action as object), mode: 'CATEGORY' },
              },
            })
          ).status(),
        ).toBe(409);
        const postAfterUndo = await request.post(`${batch}/confirmations`, repeat(postedResponse));
        expect(postAfterUndo.status()).toBe(201);
        expect(await postAfterUndo.json()).toEqual({
          ...outcome,
          groups: [{ ...group, transactionIds: [] }],
        });
        expect(await balance()).toBe(10000);
      }
      for (const id of group.transactionIds)
        expect((await request.get(`${base}/transactions/${id}`, { headers })).status()).toBe(
          protect ? 200 : 404,
        );
      expect(outside).toEqual([]);
    } finally {
      await harness.close();
    }
  });
}

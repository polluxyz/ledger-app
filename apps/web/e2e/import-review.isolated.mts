/** 以獨立瀏覽器操作匯入，透過真實暫存驗證續辦。 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import type { ReviewView } from '../src/features/import-review/review-service';
import { startImportReviewHarness, startOrdinaryImportHarness } from './import-review-harness.mjs';

const ledger = '3dda6fdf-2263-4cc2-9448-cdd5d77eacfa';
const batches = `/test-api/ledgers/${ledger}/import-batches`;
const identity = { 'X-Import-Test-Identity': 'a' };
const filterNames = ['可入帳', '待補資料', '疑似重複', '待配對', '核對異常', '已略過', '已入帳'];
test.use({ serviceWorkers: 'block' });

function fixture(file: string) {
  return fileURLToPath(new URL(`../../api/src/imports/fixtures/files/${file}`, import.meta.url));
}

interface StagedDocument {
  documentId: string;
  status: string;
  contentVersion: number;
  pageCount: number;
  pagesDone: number;
}

async function stagedBatch(request: APIRequestContext, base: string) {
  const get = async <T,>(path: string): Promise<T> => {
    const response = await request.get(base + path, { headers: identity });
    expect(response.status()).toBe(200);
    return (await response.json()) as T;
  };
  const { items } = await get<{ items: { id: string }[] }>(batches);
  expect(items).toHaveLength(1);
  const path = `${batches}/${items[0]!.id}`;
  return {
    path,
    read: () => get<{ version: number; counts: { drafts: number } }>(path),
    documents: async () => (await get<{ items: StagedDocument[] }>(path + '/documents')).items,
    sources: async () =>
      (
        await get<{ items: { reference: string; positions: object[] }[] }>(
          path + '/source-rows?limit=100',
        )
      ).items,
  };
}

async function restrictNetwork(context: BrowserContext, harness: { readonly url: string }) {
  const blocked: string[] = [];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(harness.url).origin) return route.continue();
    blocked.push(url.origin);
    return route.abort();
  });
  return blocked;
}

async function upload(
  page: Page,
  files: Parameters<ReturnType<Page['getByLabel']>['setInputFiles']>[0],
) {
  await page.getByRole('button', { name: '上傳附件' }).click();
  await page.getByLabel('選擇附件').setInputFiles(files);
  await page.getByRole('button', { name: '建立匯入批次' }).click();
  await expect(page.getByRole('heading', { name: /^匯入批次/ })).toBeVisible();
}

async function filter(page: Page, label: string) {
  const button = page
    .getByRole('group', { name: '依狀態篩選' })
    .getByRole('button', { name: new RegExp(`^${label} `) });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: '匯入工作區' })).toHaveAttribute(
    'aria-busy',
    'false',
  );
}

async function inspect(page: Page, title: string, index = 1) {
  await filter(page, '全部');
  for (let visit = 1; visit < index; visit++) {
    await page
      .getByRole('region', { name: '交易草稿' })
      .getByRole('button', { name: '下一頁' })
      .click();
    await expect(page.getByText(new RegExp(`第 ${visit + 1} 頁，共`))).toBeVisible();
  }
  await page.getByRole('button', { name: `核對 ${title}` }).click();
  return page.getByRole('region', { name: '逐列核對' });
}

async function edit(page: Page, title: string, index: number, values: Record<string, string>) {
  const panel = await inspect(page, title, index);
  await panel.getByRole('button', { name: '修正草稿' }).click();
  const dialog = page.getByRole('dialog', { name: '修正草稿' });
  for (const [label, value] of Object.entries(values))
    await dialog.getByLabel(label, { exact: true }).fill(value);
  await dialog.getByRole('button', { name: '儲存修正' }).click();
  await expect(dialog).toBeHidden();
}

async function checkPage(page: Page, index: number, count: number) {
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(`第 ${index} 頁，共 ${count} 頁`)).toBeVisible();
  const image = dialog.getByRole('img');
  const before = await image.getAttribute('src');
  await dialog.getByRole('button', { name: '遮蔽帳號' }).click();
  await expect(async () => expect(await image.getAttribute('src')).not.toBe(before)).toPass();
  await dialog.getByLabel('已檢查這一頁').click();
  await expect(dialog.getByLabel('已檢查這一頁')).toBeChecked();
}

async function consent(page: Page) {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '送給 Claude 辨識' }).click();
  await dialog.getByLabel('同意送出這份遮蔽副本').check();
  await dialog.getByRole('button', { name: '同意並送出' }).click();
  await expect(dialog).toBeHidden();
}

for (const width of [1440, 1024]) {
  test(`離線轉帳核對與鍵盤操作 ${width}`, async ({ page, context }, testInfo) => {
    page.setDefaultTimeout(15_000);
    const harness = await startImportReviewHarness('transfers');
    const blocked = await restrictNetwork(context, harness);
    const shot = (name: string) =>
      page.screenshot({
        path: testInfo.outputPath(`t18d-${width}-${name}.png`),
        animations: 'disabled',
        fullPage: true,
      });
    const inspectTransfer = async (title: string) => {
      await page.getByRole('button', { name: `核對 ${title}`, exact: true }).press('Enter');
      return page.getByRole('region', { name: '逐列核對' });
    };
    const idle = async () =>
      expect(page.getByRole('region', { name: '匯入工作區' })).toHaveAttribute(
        'aria-busy',
        'false',
      );
    const editTransfer = async (
      title: string,
      flow: 'IN' | 'OUT',
      account: string,
      capture = false,
    ) => {
      const details = await inspectTransfer(title);
      await details.getByRole('button', { name: '修正草稿' }).press('Enter');
      const dialog = page.getByRole('dialog', { name: '修正草稿' });
      await dialog.getByRole('combobox', { name: '種類' }).selectOption('TRANSFER');
      await dialog.getByRole('combobox', { name: '流向' }).selectOption(flow);
      await expect(dialog.getByRole('combobox', { name: '分類' })).toHaveCount(0);
      const opposite = dialog.getByRole('combobox', { name: '另一個帳戶' });
      await expect(opposite.locator('option:disabled')).toHaveCount(1);
      await opposite.selectOption({ label: account });
      if (capture) {
        await opposite.selectOption({ label: '待配對' });
        await expect(dialog.getByRole('button', { name: '儲存修正' })).toBeEnabled();
        await opposite.selectOption({ label: account });
        await shot('choose-account');
      }
      await dialog.getByRole('button', { name: '儲存修正' }).press('Enter');
      await expect(dialog).toBeHidden();
      await expect(details.getByRole('region', { name: '已核對的轉帳' })).toContainText(
        '虛構錢包 → 虛構信用卡',
      );
    };
    try {
      await page.setViewportSize({ width, height: 1120 });
      await page.goto(harness.url);
      await page.getByRole('button', { name: /^續辦 匯入批次/ }).press('Enter');
      await filter(page, '可入帳');
      let details = await inspectTransfer('同頁扣款');
      const candidateGroup = () => details.getByRole('region', { name: '轉帳候選' });
      await expect(candidateGroup()).toHaveCount(0);
      await expect(page.getByRole('row', { name: /核對 同頁扣款/ })).toContainText('支出');
      await expect(page.getByRole('row', { name: /核對 同頁繳款/ })).toContainText('收入');
      await details.getByRole('button', { name: '修正草稿' }).press('Enter');
      const mark = page.getByRole('dialog', { name: '修正草稿' });
      await mark.getByRole('combobox', { name: '種類' }).selectOption('TRANSFER');
      await expect(mark.getByRole('combobox', { name: '另一個帳戶' })).toHaveValue('');
      await expect(mark.getByRole('combobox', { name: '另一個帳戶' })).toContainText('待配對');
      const saveMark = mark.getByRole('button', { name: '儲存修正' });
      await expect(saveMark).toBeEnabled();
      await mark.getByLabel('摘要').fill('同頁轉帳扣款');
      await shot('mark-transfer');
      await saveMark.press('Enter');
      await expect(mark).toBeHidden();
      await filter(page, '全部');
      details = await inspectTransfer('同頁轉帳扣款');
      await expect(candidateGroup()).toContainText('同頁繳款');
      await expect(details.getByRole('button', { name: '略過這筆', exact: true })).toBeVisible();
      await shot('pair-candidate');
      await candidateGroup().getByRole('button', { name: '配對' }).press('Enter');
      await expect(details.getByRole('heading', { name: '逐列核對' })).toBeFocused();
      await expect(details.getByRole('region', { name: '已核對的轉帳' })).toContainText(
        '虛構錢包 → 虛構信用卡',
      );
      const debit = page.getByRole('checkbox', { name: '選取 同頁轉帳扣款 所屬整組' });
      const credit = page.getByRole('checkbox', { name: '選取 同頁繳款 所屬整組' });
      await expect(debit).toBeEnabled();
      await expect(credit).toBeEnabled();
      await expect(page.getByRole('row').filter({ has: debit })).toContainText('整組一起入帳');
      await shot('paired');
      await debit.press('Space');
      await expect(credit).toBeChecked();
      await expect(page.getByRole('region', { name: '本次選取' })).toContainText('預計入帳 1 筆');
      await credit.press('Space');
      await expect(debit).not.toBeChecked();
      details = await inspectTransfer('同頁繳款');
      await details.getByRole('button', { name: '解除', exact: true }).press('Enter');
      await expect(details.getByRole('region', { name: '已核對的轉帳' })).toHaveCount(0);

      const source = page.getByLabel('來源文件篩選');
      await source.selectOption({ label: 'CSV 文件 1' });
      await idle();
      details = await inspectTransfer('跨文件扣款');
      await candidateGroup().getByRole('button', { name: '配對' }).press('Enter');
      await expect(details.getByRole('list', { name: '整組成員' })).toContainText('跨文件繳款');
      await expect(page.getByRole('checkbox', { name: '選取 跨文件扣款 所屬整組' })).toBeDisabled();
      await expect(details.getByRole('button', { name: '選取整組一起入帳' })).toHaveCount(0);
      await shot('cross-document');
      await details.getByRole('button', { name: '顯示全部文件' }).press('Enter');
      await expect(source).toHaveValue('');

      await editTransfer('單列轉出', 'OUT', '虛構信用卡', true);
      await editTransfer('單列轉入', 'IN', '虛構錢包');
      details = await inspectTransfer('可連結繳款');
      const link = candidateGroup().getByRole('button', { name: '連結', exact: true });
      await expect(
        candidateGroup().getByRole('button', { name: '略過', exact: true }),
      ).toBeVisible();
      await expect(details.getByRole('button', { name: '略過這筆', exact: true })).toHaveCount(0);
      await shot('link-candidate');
      await link.press('Enter');
      const confirm = page.getByRole('dialog', { name: '確認連結' });
      await expect(confirm).toContainText('原批次無法撤銷這筆');
      await shot('link-confirmation');
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog[aria-label="確認連結"]')).toHaveCount(0);
      await expect(link).toBeFocused();
      await link.press('Enter');
      await confirm.getByRole('button', { name: '確認連結' }).press('Enter');
      await expect(details.getByRole('region', { name: '已核對的轉帳' })).toContainText('已連結');
      await details.getByRole('button', { name: '解除', exact: true }).press('Enter');
      await expect(link).toBeVisible();

      details = await inspectTransfer('另筆繳款');
      await candidateGroup().getByRole('button', { name: '不同筆' }).press('Enter');
      await expect(details.getByText('疑似重複', { exact: true })).toHaveCount(0);
      details = await inspectTransfer('本批重複繳款');
      await expect(candidateGroup()).toContainText('虛構本批已入帳');
      await expect(candidateGroup().getByRole('button', { name: '連結', exact: true })).toHaveCount(
        0,
      );
      await expect(details.getByRole('button', { name: '略過這筆', exact: true })).toHaveCount(0);
      await shot('batch-duplicate');
      await candidateGroup().getByRole('button', { name: '略過', exact: true }).press('Enter');
      await expect(details.getByText('已略過', { exact: true })).toBeVisible();
      await expect(details.getByRole('button', { name: '復原略過' })).toBeVisible();

      details = await inspectTransfer('單列轉出');
      await details.getByRole('button', { name: '修正草稿' }).press('Enter');
      const dialog = page.getByRole('dialog', { name: '修正草稿' });
      await dialog.getByRole('combobox', { name: '種類' }).selectOption('EXPENSE');
      await dialog.getByRole('combobox', { name: '分類' }).selectOption({ label: '旅遊花費' });
      await dialog.getByRole('button', { name: '儲存修正' }).press('Enter');
      await expect(dialog).toBeHidden();
      await expect(details.getByRole('region', { name: '已核對的轉帳' })).toHaveCount(0);
      await expect(details.getByText('旅遊花費', { exact: true })).toBeVisible();
      await shot('expense');

      await filter(page, '待配對');
      details = await inspectTransfer('同頁轉帳扣款');
      await details.getByRole('button', { name: '修正草稿' }).press('Enter');
      await dialog
        .getByRole('combobox', { name: '另一個帳戶' })
        .selectOption({ label: '虛構信用卡' });
      await dialog.getByLabel('摘要').fill('已更正同頁扣款');
      await dialog.getByLabel('日期').fill('2026-12-14');
      await dialog.getByLabel('金額 TWD').fill('101');
      await dialog.getByRole('button', { name: '儲存修正' }).press('Enter');
      await expect(dialog).toBeHidden();
      await filter(page, '全部');
      details = await inspectTransfer('已更正同頁扣款');
      await expect(page.getByRole('row', { name: /核對 已更正同頁扣款/ })).toContainText(
        '2026-12-14',
      );
      await expect(details).toContainText('101.00');
      await expect(details.getByRole('region', { name: '已核對的轉帳' })).toContainText(
        '虛構錢包 → 虛構信用卡',
      );

      details = await inspectTransfer('分期繳款');
      await details.getByRole('button', { name: '修正草稿' }).press('Enter');
      const saveInstallment = dialog.getByRole('button', { name: '儲存修正' });
      await dialog.getByLabel('摘要').fill('分期繳款摘要');
      const settlement = dialog.getByLabel('結算額 TWD');
      await settlement.fill('4.00');
      await expect(saveInstallment).toBeDisabled();
      await expect(dialog.getByText('請先儲存金額，再改成轉帳')).toBeVisible();
      await settlement.clear();
      await expect(saveInstallment).toBeEnabled();
      await expect(dialog.getByLabel('流向')).toHaveValue('');
      await saveInstallment.press('Enter');
      await expect(dialog).toBeHidden();
      details = await inspectTransfer('分期繳款摘要');
      await details.getByRole('button', { name: '修正草稿' }).press('Enter');
      await expect(dialog.getByLabel('金額 TWD')).toHaveValue('');
      await dialog.getByLabel('金額 TWD').fill('1.00');
      await expect(saveInstallment).toBeDisabled();
      await expect(dialog.getByText('請先儲存金額，再改成轉帳')).toBeVisible();
      await dialog.getByLabel('種類').selectOption('EXPENSE');
      await dialog.getByLabel('分類').selectOption({ label: '旅遊花費' });
      await saveInstallment.press('Enter');
      await expect(dialog).toBeHidden();
      await editTransfer('分期繳款摘要', 'OUT', '虛構信用卡');
      await expect(details.getByRole('definition').filter({ hasText: '−1.00' })).toHaveCount(2);
      expect(blocked).toEqual([]);
    } finally {
      await harness.close();
      expect(harness.reports).toEqual([{ recognized: 0, suggested: 0, writes: 0, outgoing: 0 }]);
    }
  });
}

test('桌機從虛構文件進入審核，重啟後保留人工決定', async ({ page, context }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  try {
    await page.goto(harness.url);
    await upload(page, harness.statement);
    await page.getByRole('button', { name: /^預覽 PDF/ }).click();
    const dialog = page.getByRole('dialog');
    for (let index = 1; index <= 2; index++) {
      await checkPage(page, index, 2);
      if (index === 1) await dialog.getByRole('button', { name: '下一頁' }).click();
    }
    await consent(page);
    const selection = page.getByRole('region', { name: '本次選取' });
    await expect(selection).toContainText('已選 0 筆');
    await expect(page.getByLabel('全批摘要')).toContainText('交易草稿36 筆');
    for (const label of filterNames) await filter(page, label);
    await filter(page, '全部');

    await page.getByRole('button', { name: '集中配對' }).click();
    await dialog.getByLabel('備用卡消費').uncheck();
    await dialog.getByLabel('家用採買').uncheck();
    await dialog.getByRole('button', { name: '套用至 34 筆' }).click();
    await expect(dialog).toBeHidden();
    let panel = await inspect(page, '港邊旅宿');
    await expect(panel).toContainText('USD −28.50');
    await expect(panel).toContainText('缺少可精確表示的帳本幣別結算額');
    await expect(page.getByLabel('選取 港邊旅宿', { exact: true })).toBeDisabled();
    await edit(page, '港邊旅宿', 1, {
      '結算額 TWD': '900',
      '帳單淨額 USD': '-105.90',
      帳單更正原因: '核對虛構美元帳單',
    });
    await edit(page, '海風市集', 2, { '結算額 TWD': '400' });
    await edit(page, '浮光旅店', 3, { '結算額 TWD': '2000' });
    await edit(page, '山丘旅店', 2, {
      '帳單淨額 TWD': '-16927',
      帳單更正原因: '核對虛構台幣帳單',
    });

    panel = await inspect(page, '已取消的訂位', 3);
    await panel.getByRole('button', { name: '略過這筆' }).click();
    await expect(panel.getByRole('button', { name: '復原略過' })).toBeVisible();
    await panel.getByRole('button', { name: '復原略過' }).click();
    await expect(panel.getByRole('button', { name: '略過這筆' })).toBeVisible();
    await panel.getByRole('button', { name: '略過這筆' }).click();
    await expect(panel.getByRole('button', { name: '復原略過' })).toBeVisible();

    async function selectThirty(amount: string, exercisePages = false) {
      await filter(page, '可入帳');
      if (exercisePages) {
        const table = page.getByRole('region', { name: '交易草稿' });
        const selectPage = table.getByLabel('選取本頁可批次選取的草稿');
        await selectPage.click();
        await expect(selection).toContainText('已選 12 筆');
        await table.getByRole('button', { name: '下一頁' }).click();
        await expect(table.getByText('第 2 頁，共 3 頁')).toBeVisible();
        await expect(table.locator('input:checked')).toHaveCount(0);
        await selectPage.click();
        await expect(selection).toContainText('已選 24 筆');
      }
      await page.getByRole('button', { name: '選取目前篩選的 30 筆可入帳草稿' }).click();
      await expect(selection).toContainText('已選 30 筆 · 留待續辦 6 筆');
      await selection.getByRole('button', { name: '查看確認前摘要' }).click();
      await expect(dialog.getByRole('row', { name: /^TWD / })).toContainText(amount);
      await expect(dialog.getByRole('row', { name: /^USD / })).toContainText('USD 104.90');
      await dialog.getByRole('button', { name: '返回審核' }).click();
    }
    await selectThirty('TWD 14,081.00', true);
    await filter(page, '待配對');
    await expect(page.getByText('目前篩選 2 筆')).toBeVisible();
    await expect(selection).toContainText('已選 0 筆');
    await expect(
      page.getByRole('table', { name: '逐列草稿' }).locator('input:checked'),
    ).toHaveCount(0);
    await expect(selection.getByRole('button')).toBeDisabled();
    await edit(page, '山丘旅店', 2, {
      '金額 TWD': '2500',
      '帳單淨額 TWD': '-16947',
      帳單更正原因: '山丘旅店手動更正 20 元',
    });
    await selectThirty('TWD 14,101.00');

    await page.getByRole('button', { name: '離開審核' }).click();
    await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
    await expect(selection).toContainText('已選 30 筆');
    await page.close();
    await harness.restart();
    expect(harness.reports[0]).toEqual({ recognized: 2, suggested: 0, writes: 0, outgoing: 0 });
    const reopened = await context.newPage();
    await reopened.goto(harness.url);
    await reopened.getByRole('button', { name: /^續辦 匯入批次/ }).click();
    await expect(reopened.getByRole('region', { name: '本次選取' })).toContainText('已選 30 筆');
    await expect(reopened.getByRole('region', { name: '本次選取' })).toContainText('TWD 14,101.00');
    const corrected = await inspect(reopened, '山丘旅店', 2);
    await expect(corrected).toContainText('虛構錢包');
    await expect(corrected).toContainText('TWD −2,500.00');
    await expect(corrected).toContainText('TWD −2,480.00');
    await expect(corrected).toContainText('第 1 頁');
    await expect(corrected).toContainText('第 2 頁');
    await reopened.getByLabel('測試身分').selectOption('乙');
    await expect(reopened.getByText('目前沒有可續辦的批次。')).toBeVisible();
    await expect(reopened.getByText('山丘旅店')).toHaveCount(0);
    await reopened.getByRole('button', { name: '登出測試身分' }).click();
    await expect(reopened.getByText('請選擇測試身分。')).toBeVisible();
    expect(blocked).toEqual([]);
    console.log('7 篩選，36 選 30 留 6，隱藏誤選 0，TWD 14081 → 14101，USD 104.90');
  } finally {
    await harness.close();
  }
  expect(harness.reports[1]).toEqual({ recognized: 0, suggested: 0, writes: 0, outgoing: 0 });
});

test('混合文件、表格建議、失效同意與隔離邊界', async ({ page, context, request }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  const auth = { 'X-Import-Test-Identity': 'a' };
  try {
    await page.goto(harness.url);
    const csv = {
      name: 'synthetic.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Day,Value,Currency\n2026-11-01,-10.25,TWD\n2026-11-02,-5.00,TWD\n'),
    };
    await upload(page, [
      { name: 'invalid.csv', mimeType: 'text/csv', buffer: Buffer.from([0, 255, 0]) },
      csv,
      { name: 'receipt.png', mimeType: 'image/png', buffer: await readFile(harness.receipt) },
    ]);
    await expect(page.getByText('invalid.csv', { exact: true })).toBeVisible();
    await expect(page.getByText('讀取失敗', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /^檢查欄位 CSV/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('table')).toContainText('0000-00-00');
    await expect(dialog.getByRole('table')).not.toContainText('2026-11-01');
    await dialog.getByRole('button', { name: '請 Claude 建議欄位' }).click();
    await dialog.getByLabel('同意送出表頭與遮蔽樣本').check();
    await dialog.getByRole('button', { name: '同意並取得建議' }).click();
    await expect(dialog.getByText('已取得欄位建議')).toBeVisible();
    await dialog.getByRole('button', { name: '套用欄位' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel('全批摘要')).toContainText('交易草稿2 筆');
    await page.getByRole('button', { name: /^預覽 圖片/ }).click();
    const lastCheck = page.waitForResponse(
      (response) =>
        response.url().endsWith('/desktop-review') &&
        response.request().postDataJSON()?.command?.operation?.change?.kind === 'check',
    );
    await checkPage(page, 1, 1);
    const checked = await lastCheck;
    const browserCommand = checked.request().postDataJSON() as { command: { viewer: string } };
    const approved = (await checked.json()) as { revision: string; allChecked: boolean };
    expect(approved.allChecked).toBe(true);
    await dialog.getByRole('button', { name: '送給 Claude 辨識' }).click();
    await dialog.getByLabel('同意送出這份遮蔽副本').check();

    const base = harness.apiUrl;
    const listing = (await (await request.get(base + batches, { headers: auth })).json()) as {
      items: { id: string }[];
    };
    const batch = `${batches}/${listing.items[0]!.id}`;
    const desktop = `${batch}/desktop-review`;
    const scope = { filter: 'all', documentId: '', page: 1 };
    const viewer = randomUUID();
    const command = (operation: object) => ({ command: { scope, viewer, operation } });
    const review = await request.post(base + desktop, {
      headers: auth,
      data: command({ kind: 'review' }),
    });
    expect(review.status()).toBe(200);
    const state = (await review.json()) as {
      version: string;
      documents: { id: string; name: string }[];
    };
    const image = state.documents.find(({ name }) => name.startsWith('圖片'))!;
    expect(
      (
        await request.post(base + desktop, {
          headers: { 'X-Import-Test-Identity': 'b' },
          data: command({ kind: 'review' }),
        })
      ).status(),
    ).toBe(404);
    expect(
      (
        await request.post(base + desktop.replace(ledger, 'b99eb209-20ea-4ea9-8795-b50325e63422'), {
          headers: auth,
          data: command({ kind: 'review' }),
        })
      ).status(),
    ).toBe(404);
    expect(
      (
        await request.post(base + desktop, {
          headers: auth,
          data: command({ kind: 'confirmation', version: 'old' }),
        })
      ).status(),
    ).toBe(409);
    expect(
      (
        await request.post(base + desktop, {
          headers: auth,
          data: command({ kind: 'review', uploaderId: 'invented' }),
        })
      ).status(),
    ).toBe(400);
    await page.close();
    await harness.restart();
    expect(harness.reports[0]).toEqual({ recognized: 0, suggested: 1, writes: 0, outgoing: 0 });
    const after = harness.apiUrl;
    const response = await request.post(after + desktop, {
      headers: auth,
      data: command({ kind: 'review' }),
    });
    const { version } = (await response.json()) as { version: string };
    expect(
      (
        await request.post(after + desktop, {
          headers: auth,
          data: {
            command: {
              scope,
              viewer: browserCommand.command.viewer,
              operation: {
                kind: 'apply',
                version,
                action: { kind: 'consent', documentId: image.id, revision: approved.revision },
              },
            },
          },
        })
      ).status(),
    ).toBe(409);

    const reopened = await context.newPage();
    await reopened.goto(harness.url);
    await reopened.getByRole('button', { name: /^續辦 匯入批次/ }).click();
    await reopened.getByRole('button', { name: /^預覽 圖片/ }).click();
    const nextDialog = reopened.getByRole('dialog');
    await expect(nextDialog.getByRole('button', { name: '送給 Claude 辨識' })).toHaveCount(0);
    await checkPage(reopened, 1, 1);
    await consent(reopened);
    await reopened.getByRole('button', { name: '集中配對' }).click();
    await nextDialog.getByRole('button', { name: '套用至 3 筆' }).click();
    await expect(nextDialog).toBeHidden();
    const sources = reopened.getByLabel('來源文件篩選');
    await sources.selectOption(
      (await sources
        .locator('option')
        .filter({ hasText: /CSV 文件/ })
        .getAttribute('value'))!,
    );
    await expect(reopened.getByRole('button', { name: '核對 虛構圖片收據' })).toHaveCount(0);
    await sources.selectOption('');
    // 同一筆草稿的 2 列共用店名。點第 1 列就能看到整組。
    await filter(reopened, '全部');
    const grouped = reopened.getByRole('button', { name: '核對 虛構圖片收據', exact: true });
    await expect(grouped).toHaveCount(2);
    await grouped.first().click();
    const panel = reopened.getByRole('region', { name: '逐列核對' });
    await expect(panel).toContainText('整組 2 列');
    const reviewed = reopened.waitForResponse(
      (response) =>
        response.url().endsWith('/desktop-review') &&
        response.request().postDataJSON()?.command?.operation?.action?.kind ===
          'reviewIndividually',
    );
    await panel.getByRole('button', { name: '逐筆複核' }).click();
    const reviewedResponse = await reviewed;
    expect(reviewedResponse.status()).toBe(200);
    const snapshot = (await reviewedResponse.json()) as ReviewView;
    const row = snapshot.rows.find(({ title }) => title === '虛構圖片收據');
    expect(row).toBeDefined();
    const { command: current } = reviewedResponse.request().postDataJSON() as {
      command: { scope: ReviewView['scope']; viewer: string };
    };
    const invalid = await request.post(after + desktop, {
      headers: auth,
      data: {
        command: {
          scope: current.scope,
          viewer: current.viewer,
          operation: {
            kind: 'apply',
            version: snapshot.version,
            action: { kind: 'select', id: row!.id, selected: true },
          },
        },
      },
    });
    expect(invalid.status()).toBe(400);
    expect(await invalid.json()).toMatchObject({
      errorCode: 'IMPORT_REVIEW_GROUP_REQUIRED',
      message: '請在可見範圍內核對並明選整組',
    });
    const groupSelection = reopened.getByLabel('選取 虛構圖片收據 所屬整組', { exact: true });
    await expect(groupSelection).toHaveCount(2);
    await expect(groupSelection.first()).toBeEnabled();
    await panel.getByRole('button', { name: '明選可見整組' }).click();
    await expect(reopened.getByRole('region', { name: '本次選取' })).toContainText('已選 1 筆');

    for (const missing of [
      '/api/auth/login',
      '/api/transactions',
      '/docs',
      `/api/ledgers/${ledger}/import-batches`,
      `/test-api/ledgers/${ledger}/transactions`,
    ]) {
      expect((await request.post(after + missing, { headers: auth, data: {} })).status()).toBe(404);
    }
    expect((await request.get(new URL('/', harness.url).href)).status()).toBe(404);
    expect(blocked).toEqual([]);
  } finally {
    await harness.close();
  }
  expect(harness.reports[1]).toEqual({ recognized: 1, suggested: 0, writes: 0, outgoing: 0 });
});

test('供應商錯誤保留原文且只呼叫一次', async ({ page, context }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  try {
    const invalidForProvider = fileURLToPath(
      new URL('../../api/src/imports/fixtures/preview-files/transparent.png', import.meta.url),
    );
    await page.goto(harness.url);
    await upload(page, invalidForProvider);
    await page.getByRole('button', { name: /^預覽 圖片/ }).click();
    await checkPage(page, 1, 1);
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '送給 Claude 辨識' }).click();
    await dialog.getByLabel('同意送出這份遮蔽副本').check();
    await dialog.getByRole('button', { name: '同意並送出' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('IMPORT_PROVIDER_ERROR');
    await dialog.getByRole('button', { name: '關閉' }).click();
    await page.getByRole('button', { name: '離開審核' }).click();
    await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
    await expect(page.getByText('讀取失敗', { exact: true })).toBeVisible();
    expect(blocked).toEqual([]);
  } finally {
    await harness.close();
  }
  expect(harness.reports[0]).toEqual({ recognized: 1, suggested: 0, writes: 0, outgoing: 0 });
});

// title 是清單顯示的名稱，省略時與 reference 相同。沒有店名的列改顯示來源位置。
const sourceCases: {
  name: string;
  file: string;
  pages?: number;
  drafts: number;
  reference: string;
  title?: string;
  /** 有多列同名時，列出總列數與要點開的列（從 0 起算）。 */
  rows?: { count: number; index: number };
  positions: object[];
  labels: string[];
}[] = [
  {
    name: '銀行對帳單',
    file: 'historical-bank.pdf',
    pages: 2,
    drafts: 11,
    reference: 'B06+',
    // 跨頁的同一筆交易用第一段的文字，因此 2 段同名。
    title: 'B06',
    rows: { count: 2, index: 1 },
    positions: [
      { page: 1, row: 8 },
      { page: 2, row: 2 },
    ],
    labels: ['第 1 頁・第 8 列', '第 2 頁・第 2 列'],
  },
  {
    name: '信用卡帳單',
    file: 'selection-0007.pdf',
    pages: 1,
    drafts: 30,
    reference: 'Q0007-1',
    positions: [{ page: 1, row: 2 }],
    labels: ['第 1 頁・第 2 列'],
  },
  {
    name: '網銀截圖',
    file: 'online-top.png',
    pages: 1,
    drafts: 3,
    reference: 'O01',
    positions: [{ page: 1, region: { x: 24, y: 120, width: 200, height: 24 } }],
    labels: ['第 1 頁・影像標記區'],
  },
  {
    name: '銀行匯出',
    file: 'bank-export.csv',
    drafts: 3,
    reference: 'E01',
    title: 'Transfer, incoming',
    positions: [{ sheet: '1', row: 2 }],
    labels: ['1・第 2 列'],
  },
  {
    name: '記帳 App 匯出',
    file: 'app-export.json',
    drafts: 3,
    reference: 'A02',
    title: '1・第 3 列',
    positions: [{ sheet: '1', row: 3 }],
    labels: ['1・第 3 列'],
  },
  {
    name: '存摺',
    file: 'passbook-scan.jpg',
    pages: 1,
    drafts: 2,
    reference: 'P02',
    positions: [{ page: 1, region: { x: 40, y: 166, width: 54, height: 20 } }],
    labels: ['第 1 頁・影像標記區'],
  },
  {
    name: '收據',
    file: 'receipt.png',
    pages: 1,
    drafts: 1,
    reference: 'Milk',
    title: '第 1 頁・影像標記區',
    rows: { count: 8, index: 1 },
    positions: [{ page: 1, region: { x: 24, y: 120, width: 200, height: 24 } }],
    labels: ['第 1 頁・影像標記區'],
  },
  {
    name: 'Excel 活頁簿',
    file: 'app-export.xlsx',
    drafts: 3,
    reference: '000001',
    title: '匯出・第 4 列',
    positions: [{ sheet: '匯出', row: 4 }],
    labels: ['匯出・第 4 列'],
  },
];

for (const source of sourceCases) {
  const { name, file, pages, drafts, reference, title = reference } = source;
  const { positions, labels, rows = { count: 1, index: 0 } } = source;
  test(`共用入口處理${name} ${file}`, async ({ page, context, request }) => {
    const harness = await startImportReviewHarness();
    const blocked = await restrictNetwork(context, harness);
    const xlsx = file.endsWith('.xlsx');
    try {
      await page.goto(harness.url);
      await upload(page, xlsx ? harness.workbook : fixture(file));
      const batch = await stagedBatch(request, harness.apiUrl);
      const document = page.getByRole('region', { name: '來源文件' }).getByRole('listitem');
      if (pages || xlsx) {
        expect(await batch.documents()).toEqual([
          expect.objectContaining({ status: 'PAUSED', pageCount: pages ?? 1, pagesDone: 0 }),
        ]);
        expect((await batch.read()).counts.drafts).toBe(0);
      }
      const dialog = page.getByRole('dialog');
      if (pages) {
        await expect(document).toContainText('待逐頁預覽');
        await document.getByRole('button', { name: /^預覽/ }).click();
        for (let index = 1; index <= pages; index++) {
          await checkPage(page, index, pages);
          if (index < pages) await dialog.getByRole('button', { name: '下一頁' }).click();
        }
        await consent(page);
      } else if (xlsx) {
        await expect(document).toContainText('待檢查欄位');
        await document.getByRole('button', { name: /^檢查欄位/ }).click();
        await dialog.getByRole('combobox', { name: '工作表', exact: true }).selectOption('匯出');
        await dialog.getByLabel('表頭列').fill('2');
        await dialog.getByRole('button', { name: '讀取工作表' }).click();
        await expect(dialog.getByText('已取得欄位建議')).toBeVisible();
        await expect(dialog.getByRole('combobox', { name: '日期欄' })).toHaveValue('date');
        await expect(dialog.getByRole('combobox', { name: '金額欄' })).toHaveValue('signedAmount');
        await expect(dialog.getByRole('combobox', { name: '幣別欄' })).toHaveValue('currency');
        await expect(dialog.getByRole('button', { name: '請 Claude 建議欄位' })).toHaveCount(0);
        await dialog.getByRole('button', { name: '套用欄位' }).click();
        await expect(dialog).toBeHidden();
      } else {
        await expect(document.getByRole('button', { name: /^檢查欄位/ })).toHaveCount(0);
      }

      await page.getByRole('button', { name: '離開審核' }).click();
      await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
      await expect(document).toContainText('待核對');
      await expect(document).toContainText(`${drafts} 筆草稿`);
      await expect(page.getByLabel('全批摘要')).toContainText(`交易草稿${drafts} 筆`);
      await expect(page.getByRole('region', { name: '本次選取' })).toContainText('已選 0 筆');
      await document.getByRole('button', { name: '查看來源草稿' }).click();
      await expect(page.getByRole('region', { name: '匯入工作區' })).toHaveAttribute(
        'aria-busy',
        'false',
      );
      const buttons = page.getByRole('button', { name: `核對 ${title}`, exact: true });
      await expect(buttons).toHaveCount(rows.count);
      await buttons.nth(rows.index).click();
      const panel = page.getByRole('region', { name: '逐列核對' });
      for (const label of labels) await expect(panel).toContainText(label);
      expect(await batch.documents()).toEqual([
        expect.objectContaining({
          status: 'REVIEW_READY',
          pageCount: pages ?? 1,
          pagesDone: pages ?? 1,
        }),
      ]);
      expect((await batch.read()).counts.drafts).toBe(drafts);
      expect((await batch.sources()).find((row) => row.reference === reference)?.positions).toEqual(
        positions,
      );
      expect(blocked).toEqual([]);
    } finally {
      await harness.close();
    }
    expect(harness.reports).toEqual([
      { recognized: pages ?? 0, suggested: 0, writes: 0, outgoing: 0 },
    ]);
  });
}

test('表格草稿轉成退款、改回支出及單獨更換分類', async ({ page, context }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  try {
    await page.goto(harness.url);
    await upload(page, harness.workbook);
    await page.getByRole('button', { name: /^檢查欄位/ }).click();
    const columns = page.getByRole('dialog', { name: '檢查表格欄位' });
    await columns.getByRole('combobox', { name: '工作表', exact: true }).selectOption('匯出');
    await columns.getByLabel('表頭列').fill('2');
    await columns.getByRole('button', { name: '讀取工作表' }).click();
    await expect(columns.getByText('已取得欄位建議')).toBeVisible();
    await columns.getByRole('button', { name: '套用欄位' }).click();
    await expect(columns).toBeHidden();

    const title = '匯出・第 4 列';
    const inspection = await inspect(page, title);
    const draft = page
      .getByRole('row')
      .filter({ has: page.getByRole('button', { name: `核對 ${title}` }) });
    const dialog = page.getByRole('dialog', { name: '修正草稿' });
    const type = dialog.getByRole('combobox', { name: '種類', exact: true });
    const category = dialog.getByRole('combobox', { name: '分類', exact: true });
    const open = () => inspection.getByRole('button', { name: '修正草稿' }).click();
    async function save() {
      const response = page.waitForResponse(
        (reply) =>
          reply.url().endsWith('/desktop-review') &&
          reply.request().postDataJSON()?.command?.operation?.kind === 'apply',
      );
      await dialog.getByRole('button', { name: '儲存修正' }).click();
      const reply = await response;
      expect(reply.status()).toBe(200);
      await expect(dialog).toBeHidden();
      return reply.request().postDataJSON().command.operation.action as {
        kind: string;
        type: string;
        flow: string;
        categoryId: string;
      };
    }

    await expect(draft.getByText('支出', { exact: true })).toBeVisible();
    await open();
    await type.selectOption({ label: '退款' });
    await expect(dialog.getByRole('status')).toHaveText('方向改為流入');
    await expect(category.locator('option')).toHaveText(['請選擇', '其他收入']);
    await category.selectOption({ label: '其他收入' });
    await dialog.getByRole('textbox', { name: '金額 TWD' }).fill('2.15');
    const editResponse = page.waitForResponse(
      (reply) =>
        reply.url().endsWith('/desktop-review') &&
        reply.request().postDataJSON()?.command?.operation?.action?.kind === 'edit',
    );
    expect(await save()).toMatchObject({
      kind: 'setType',
      type: 'REFUND',
      flow: 'IN',
      categoryId: expect.any(String),
    });
    const edited = await editResponse;
    expect(edited.status()).toBe(200);
    const updated = (await edited.json()) as ReviewView;
    const { id: editedId } = edited.request().postDataJSON().command.operation.action as {
      id: string;
    };
    expect(updated.rows.find(({ id }) => id === editedId)?.money?.minor).toBe('215');
    await expect(draft.getByText('退款', { exact: true })).toBeVisible();
    await expect(inspection.getByText('其他收入', { exact: true })).toBeVisible();

    await open();
    await type.selectOption({ label: '支出' });
    await expect(dialog.getByRole('status')).toHaveText('方向改為流出');
    await expect(category.locator('option')).toHaveText(['請選擇', '旅遊花費', '日常用品']);
    await category.selectOption({ label: '旅遊花費' });
    expect(await save()).toMatchObject({ kind: 'setType', type: 'EXPENSE', flow: 'OUT' });
    await expect(draft.getByText('支出', { exact: true })).toBeVisible();
    await expect(inspection.getByText('旅遊花費', { exact: true })).toBeVisible();
    await expect(inspection.getByText('TWD −2.15', { exact: true })).toBeVisible();

    await open();
    await category.selectOption({ label: '日常用品' });
    await expect(dialog.getByRole('status')).toHaveCount(0);
    expect(await save()).toMatchObject({ kind: 'setType', type: 'EXPENSE', flow: 'OUT' });
    await expect(inspection.getByText('日常用品', { exact: true })).toBeVisible();
    expect(blocked).toEqual([]);
  } finally {
    await harness.close();
  }
  expect(harness.reports).toEqual([{ recognized: 0, suggested: 0, writes: 0, outgoing: 0 }]);
});

test('直接確認辨識預填的退款種類', async ({ page, context }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  try {
    await page.goto(harness.url);
    await upload(page, harness.refund);
    await page.getByRole('button', { name: /^預覽 PDF/ }).click();
    await checkPage(page, 1, 1);
    await consent(page);
    const details = await inspect(page, '松丘咖啡');
    await expect(details.getByText('退款待核對，請確認種類')).toBeVisible();
    await details.getByRole('button', { name: '修正草稿' }).click();
    const dialog = page.getByRole('dialog', { name: '修正草稿' });
    await expect(dialog.getByRole('combobox', { name: '種類' })).toHaveValue('REFUND');
    const save = dialog.getByRole('button', { name: '儲存修正' });
    await expect(save).toBeEnabled();
    const response = page.waitForResponse(
      (reply) =>
        reply.url().endsWith('/desktop-review') &&
        reply.request().postDataJSON()?.command?.operation?.action?.kind === 'setType',
    );
    await save.click();
    expect((await response).status()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(details.getByText('退款待核對，請確認種類')).toHaveCount(0);
    expect(blocked).toEqual([]);
  } finally {
    await harness.close();
  }
  expect(harness.reports).toEqual([{ recognized: 1, suggested: 0, writes: 0, outgoing: 0 }]);
});

for (const width of [1440, 1024]) {
  test(`收據補填與記法 ${width}`, async ({ page, context }, testInfo) => {
    const harness = await startImportReviewHarness('receipts');
    const blocked = await restrictNetwork(context, harness);
    const shot = (name: string, fullPage = false) =>
      page.screenshot({
        path: testInfo.outputPath(`${width}-${name}.png`),
        animations: 'disabled',
        fullPage,
      });
    try {
      await page.setViewportSize({ width, height: 960 });
      await page.goto(harness.url);
      await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
      await page.getByRole('button', { name: '集中配對' }).click();
      const matching = page.getByRole('dialog', { name: '集中配對' });
      await matching.getByRole('button', { name: '套用至 2 筆' }).click();
      await expect(matching).toBeHidden();
      await filter(page, '全部');
      await page
        .getByRole('button', { name: '核對 第 1 頁・影像標記區', exact: true })
        .first()
        .click();
      const receipt = page.getByRole('region', { name: '收據核對' });
      const details = page.getByRole('region', { name: '逐列核對' });
      await expect(details.getByText('請補上日期')).toBeVisible();
      await expect(details.getByText('請核對收據與記法')).toBeVisible();
      await expect(details.getByText('缺少可核對的帳單總額，請逐筆複核')).toHaveCount(0);
      await expect(receipt.getByRole('button', { name: '逐項' })).toHaveCount(0);
      await expect(receipt.getByRole('button', { name: '分類' })).toHaveCount(0);
      const total = receipt.getByRole('button', { name: '總額' });
      await total.click();
      await expect(total).toHaveAttribute('aria-pressed', 'true');
      await expect(receipt).toContainText('0 筆');
      await shot('receipt-total-only');
      const date = receipt.getByLabel('日期', { exact: true });
      const merchant = receipt.getByLabel('店名', { exact: true });
      const save = receipt.getByRole('button', { name: '儲存', exact: true });
      await details.getByRole('button', { name: '略過這筆' }).click();
      await expect(date).toBeDisabled();
      await expect(merchant).toBeDisabled();
      await expect(save).toBeDisabled();
      await details.getByRole('button', { name: '復原略過' }).click();
      await expect(date).toBeEnabled();
      await date.fill('2026-12-18');
      await merchant.fill('晴日雜貨');
      await shot('receipt-details-editing');
      await save.click();
      await expect(details.getByRole('heading', { name: '晴日雜貨' })).toBeVisible();
      await expect(receipt).toContainText('1 筆');
      await expect(date).toHaveValue('2026-12-18');
      await expect(merchant).toHaveValue('晴日雜貨');
      await expect(details.getByText('請補上日期')).toHaveCount(0);
      const readyRow = page
        .getByRole('region', { name: '交易草稿' })
        .getByRole('checkbox', { name: '選取 晴日雜貨', exact: true });
      await readyRow.click();
      await expect(readyRow).toBeChecked();
      await expect(page.getByRole('button', { name: '查看確認前摘要' })).toBeEnabled();
      await shot('receipt-ready');
      await page
        .getByRole('row')
        .filter({ hasText: '2026-12-19' })
        .getByRole('button', { name: '核對 第 1 頁・影像標記區', exact: true })
        .click();
      await expect(receipt.getByRole('button', { name: '逐項' })).toBeVisible();
      await expect(receipt.getByRole('button', { name: '分類' })).toBeVisible();
      await expect(
        receipt.getByRole('list', { name: '收據品項' }).getByRole('listitem'),
      ).toHaveCount(4);
      await receipt.getByRole('button', { name: '總額' }).click();
      await expect(receipt).toContainText('1 筆');
      await shot('receipt-with-items', true);
      expect(blocked).toEqual([]);
    } finally {
      await harness.close();
    }
    expect(harness.reports).toEqual([{ recognized: 0, suggested: 0, writes: 0, outgoing: 0 }]);
  });
}

test('未同意、漏頁、改遮蔽及換檔都不能交付副本', async ({ page, context, request }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  try {
    await page.goto(harness.url);
    await upload(page, harness.statement);
    const batch = await stagedBatch(request, harness.apiUrl);
    const [document] = await batch.documents();
    const documentId = document!.documentId;
    const preview = page.getByRole('button', { name: /^預覽 PDF/ });
    const dialog = page.getByRole('dialog');
    const disclosure = dialog.getByRole('button', { name: '送給 Claude 辨識' });
    const watchCheck = () =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/desktop-review') &&
          response.request().postDataJSON()?.command?.operation?.change?.kind === 'check',
      );
    const readCheck = async (response: Awaited<ReturnType<typeof watchCheck>>) => {
      expect(response.status()).toBe(200);
      return (await response.json()) as { revision: string; allChecked: boolean };
    };
    await preview.click();
    const firstCheck = watchCheck();
    await checkPage(page, 1, 2);
    const first = await firstCheck;
    const { viewer, scope } = first.request().postDataJSON().command as {
      viewer: string;
      scope: { filter: string; documentId: string; page: number };
    };
    const operate = (operation: object) =>
      request.post(harness.apiUrl + batch.path + '/desktop-review', {
        headers: identity,
        data: { command: { viewer, scope, operation } },
      });
    const send = async (revision: string) => {
      const review = await operate({ kind: 'review' });
      expect(review.status()).toBe(200);
      const { version } = (await review.json()) as { version: string };
      return operate({ kind: 'apply', version, action: { kind: 'consent', documentId, revision } });
    };

    const incomplete = await readCheck(first);
    expect(incomplete.allChecked).toBe(false);
    await expect(disclosure).toHaveCount(0);
    const missing = await send(incomplete.revision);
    expect(missing.status()).toBe(400);
    expect(await missing.json()).toMatchObject({ message: '請先逐頁預覽並檢查' });
    await dialog.getByRole('button', { name: '稍後處理' }).click();
    await preview.click();
    await dialog.getByRole('button', { name: '下一頁' }).click();
    const secondCheck = watchCheck();
    await checkPage(page, 2, 2);
    const complete = await readCheck(await secondCheck);
    expect(complete.allChecked).toBe(true);
    await disclosure.click();
    await expect(dialog.getByRole('button', { name: '同意並送出' })).toBeDisabled();
    await dialog.getByLabel('同意送出這份遮蔽副本').check();
    await dialog.getByRole('button', { name: '關閉', exact: true }).click();
    await preview.click();
    await dialog.getByRole('button', { name: '下一頁' }).click();
    await dialog.getByRole('button', { name: '復原遮蔽' }).click();
    await expect(disclosure).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '遮蔽帳號' })).toBeEnabled();
    expect((await send(complete.revision)).status()).toBe(409);

    const nextCheck = watchCheck();
    await checkPage(page, 2, 2);
    const beforeUpload = await readCheck(await nextCheck);
    expect(beforeUpload.allChecked).toBe(true);
    const replace = async (file: string, name: string) =>
      request.post(harness.apiUrl + batch.path + '/documents', {
        headers: {
          ...identity,
          'Idempotency-Key': randomUUID(),
          'Import-Batch-Version': String((await batch.read()).version),
          'Import-Document-Version': String(document!.contentVersion),
        },
        multipart: {
          sourceType: 'PDF',
          documentId,
          file: { name, mimeType: 'application/pdf', buffer: await readFile(file) },
        },
      });
    const changed = await replace(fixture('selection-0007.pdf'), 'changed.pdf');
    expect(changed.status()).toBe(409);
    expect(await changed.json()).toMatchObject({ errorCode: 'IMPORT_DOCUMENT_REQUIRED' });
    expect((await replace(harness.statement, 'statement.pdf')).status()).toBe(201);
    expect(await batch.documents()).toEqual([
      expect.objectContaining({ contentVersion: 2, pagesDone: 0 }),
    ]);
    expect((await operate({ kind: 'process' })).status()).toBe(200);
    expect((await send(beforeUpload.revision)).status()).toBe(409);

    await page.reload();
    await page.getByRole('button', { name: /^續辦 匯入批次/ }).click();
    await preview.click();
    await expect(disclosure).toHaveCount(0);
    await checkPage(page, 1, 2);
    await dialog.getByRole('button', { name: '下一頁' }).click();
    await checkPage(page, 2, 2);
    await disclosure.click();
    await dialog.getByRole('button', { name: '先不要' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('未同意送出', { exact: true })).toBeVisible();
    expect((await batch.read()).counts.drafts).toBe(0);
    expect(await batch.sources()).toEqual([]);
    expect(blocked).toEqual([]);
  } finally {
    await harness.close();
  }
  expect(harness.reports).toEqual([{ recognized: 0, suggested: 0, writes: 0, outgoing: 0 }]);
});

test('相同檔名與舊辨識色標的未知圖片不產生草稿', async ({ page, context, request }) => {
  const harness = await startImportReviewHarness();
  const blocked = await restrictNetwork(context, harness);
  try {
    await page.goto(harness.url);
    const unknownImage = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 200;
      canvas.height = 160;
      const paint = canvas.getContext('2d')!;
      paint.fillStyle = '#008000';
      paint.fillRect(0, 0, 200, 160);
      paint.fillStyle = '#fff';
      paint.fillRect(95, 75, 10, 10);
      return canvas.toDataURL().split(',')[1]!;
    });
    await upload(page, {
      name: 'receipt.png',
      mimeType: 'image/png',
      buffer: Buffer.from(unknownImage, 'base64'),
    });
    await page.getByRole('button', { name: /^預覽 圖片/ }).click();
    await checkPage(page, 1, 1);
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '送給 Claude 辨識' }).click();
    await dialog.getByLabel('同意送出這份遮蔽副本').check();
    await dialog.getByRole('button', { name: '同意並送出' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('IMPORT_PROVIDER_ERROR');
    const batch = await stagedBatch(request, harness.apiUrl);
    expect((await batch.read()).counts.drafts).toBe(0);
    expect(await batch.sources()).toEqual([]);
    expect(blocked).toEqual([]);
  } finally {
    await harness.close();
  }
  expect(harness.reports).toEqual([{ recognized: 1, suggested: 0, writes: 0, outgoing: 0 }]);
});

test('一般啟動沒有匯入路由或暫存檔', async ({ request }) => {
  const harness = await startOrdinaryImportHarness();
  try {
    expect(await harness.stagedFiles()).toEqual([]);
    expect((await request.get(harness.url + '/api/ledgers')).status()).toBe(401);
    const batch = `${batches}/${randomUUID()}`;
    for (const prefix of ['/api', '/test-api']) {
      const ordinaryBatch = batch.replace('/test-api', prefix);
      const collection = batches.replace('/test-api', prefix);
      expect((await request.get(harness.url + collection)).status()).toBe(404);
      expect((await request.post(harness.url + collection, { data: {} })).status()).toBe(404);
      expect(
        (
          await request.post(harness.url + ordinaryBatch + '/desktop-review', { data: {} })
        ).status(),
      ).toBe(404);
    }
  } finally {
    expect(await harness.close()).toEqual({
      report: { recognized: 0, suggested: 0, writes: 0, outgoing: 0 },
      files: ['staging'],
    });
  }
});

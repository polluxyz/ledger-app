/** 驗證桌機匯入各類來源、逐筆核對及辨識排隊期間的記帳。 */
import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Request, type Response } from '@playwright/test';
import type { Transaction } from '@ledger/shared';
import type { ImportSource } from '../src/features/import-review/import-accounting';
import type { ReviewView } from '../src/features/import-review/review-service';
import {
  book,
  login,
  observe,
  startProductionImport,
  waitForImportAction,
} from './import-production-harness.mjs';

type Position = ImportSource['source']['positions'][number];
type ExpectedDraft = { amount: number; positions: Position[]; currency?: string };

const pageRow = (page: number, row: number): Position => ({ page, row });
const sheetRow = (sheet: string, row: number): Position => ({ sheet, row });
const imageRow = (row: number, passbook = false): Position => ({
  page: 1,
  region: passbook
    ? { x: 40, y: 118 + (row - 1) * 24, width: 54, height: 20 }
    : { x: 24, y: 96 + (row - 1) * 24, width: 200, height: 24 },
});

// 這份人工答案獨立於辨識替身。只計入有草稿的來源列。
const sourceCases = [
  {
    file: 'bank-export.csv',
    name: 'CSV 文件 1',
    sourceRows: 3,
    drafts: [
      { amount: 38000, positions: [sheetRow('1', 2)] },
      { amount: -125, currency: 'USD', positions: [sheetRow('1', 3)] },
      { amount: -7500, positions: [sheetRow('1', 4)] },
    ],
  },
  {
    file: 'app-export.json',
    name: 'JSON 文件 1',
    sourceRows: 3,
    drafts: [
      { amount: -8500, positions: [sheetRow('1', 2)] },
      { amount: -30000, positions: [sheetRow('1', 3)] },
      { amount: 205, currency: 'USD', positions: [sheetRow('1', 4)] },
    ],
  },
  {
    file: 'app-export.xlsx',
    name: 'XLSX 文件 1',
    sourceRows: 3,
    drafts: [-125, -225, -325].map((amount, index) => ({
      amount,
      positions: [sheetRow('虛構明細', 4 + index * 2)],
    })),
  },
  {
    file: 'historical-bank-scan.pdf',
    name: 'PDF 文件 1',
    sourceRows: 17,
    drafts: [
      ...[250000, -30000, -12345678901200, 1500, -4000].map((amount, index) => ({
        amount,
        positions: [pageRow(1, index + 3)],
      })),
      { amount: -80000, positions: [pageRow(1, 8), pageRow(2, 2)] },
      ...[120000, -7500, 6000, -300000, -2500].map((amount, index) => ({
        amount,
        positions: [pageRow(2, index + 3)],
      })),
    ],
  },
  {
    file: 'selection-0007.pdf',
    name: 'PDF 文件 1',
    sourceRows: 31,
    drafts: Array.from({ length: 30 }, (_, index) => ({
      amount: -20100 - 100 * index,
      positions: [pageRow(1, index + 2)],
    })),
  },
  {
    file: 'online-top.png',
    name: '圖片 文件 1',
    sourceRows: 4,
    drafts: [-12500, -12500, 4000].map((amount, index) => ({
      amount,
      positions: [imageRow(index + 2)],
    })),
  },
  {
    file: 'passbook-scan.jpg',
    name: '圖片 文件 1',
    sourceRows: 4,
    drafts: [20000, -5000].map((amount, index) => ({
      amount,
      positions: [imageRow(index + 3, true)],
    })),
  },
  {
    file: 'receipt.png',
    name: '圖片 文件 1',
    sourceRows: 8,
    drafts: [{ amount: -50000, positions: [2, 3, 4, 5, 6, 7, 8].map((row) => imageRow(row)) }],
  },
] satisfies { file: string; name: string; sourceRows: number; drafts: ExpectedDraft[] }[];

function displayPosition(position: Position): string {
  if ('sheet' in position) return `${position.sheet}・第 ${position.row} 列`;
  if ('row' in position) return `第 ${position.page} 頁・第 ${position.row} 列`;
  return `第 ${position.page} 頁・影像標記區`;
}

async function openAssistant(page: Page) {
  await page.goto(new URL('/transactions', page.url()).href);
  await page.getByRole('button', { name: /^AI 記帳/ }).click();
  await expect(page.getByRole('button', { name: '加入附件' })).toBeEnabled();
}

async function prepareConsent(page: Page, name: string, pages: number) {
  const card = page.locator('article').filter({ hasText: name });
  const disclosure = card.getByRole('button', { name: '送給 Claude 辨識' });
  await expect(disclosure).toHaveCount(0);
  const inspect = card.getByRole('button', { name: '檢查頁面', exact: true });
  await waitForImportAction(page, inspect);
  await inspect.click();
  const dialog = page.getByRole('dialog');
  for (let number = 1; number <= pages; number++) {
    await expect(dialog.getByRole('img', { name: `第 ${number} 頁預覽副本` })).toBeVisible();
    if (number < pages) await expect(disclosure).toHaveCount(0);
    const checked = dialog.getByLabel('已檢查這一頁');
    const saved = observe(page, '/redactions');
    await checked.click();
    expect((await saved).status()).toBe(200);
    await expect(checked).toBeChecked();
    if (number < pages) await dialog.getByRole('button', { name: '下一頁' }).click();
  }
  await dialog.getByRole('button', { name: '完成檢查' }).click();
  await expect(card.getByRole('button', { name: '同意並送出', exact: true })).toHaveCount(0);
  await disclosure.click();
  const consent = card.getByRole('button', { name: '同意並送出', exact: true });
  return async () => {
    const sent = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname.endsWith('/consents') && request.method() === 'POST',
    );
    await consent.click();
    const request = await sent;
    expect(request.postDataJSON()).toMatchObject({
      purpose: 'PAGE_RECOGNITION',
      consent: true,
      reviewedPages: Array.from({ length: pages }, (_, index) => index + 1),
    });
    return async () => {
      const response = await request.response();
      expect(response?.status()).toBe(200);
      await expect(dialog).toBeHidden();
    };
  };
}

test('桌機逐筆核對 7 類來源，辨識排隊時仍可記帳', async ({ page, context, request }, info) => {
  const harness = await startProductionImport('sources');
  const outside: string[] = [];
  const suggestions: string[] = [];
  const uploadConflicts: { file: string; errorCode: string }[] = [];
  const base = `${harness.url}/api/ledgers/${harness.ledgerId}`;
  const batches = `${base}/import-batches`;
  try {
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === harness.url) return route.continue();
      outside.push(url.origin);
      return route.abort();
    });
    page.on('request', (outgoing) => {
      if (
        outgoing.method() === 'POST' &&
        new URL(outgoing.url()).pathname.endsWith('/columns') &&
        outgoing.postDataJSON()?.action?.kind === 'suggest'
      ) {
        suggestions.push(outgoing.url());
      }
    });
    await page.goto(harness.url);
    const headers = await login(page, harness.actors[0]!);
    await book(page, /虛構共享帳本/);
    await openAssistant(page);
    const batchIds = new Map<string, string>();
    const batchUrl = (file: string) => `${batches}/${batchIds.get(file)!}`;
    const batchTitle = (file: string) => `匯入批次 ${batchIds.get(file)!.slice(0, 8)}`;
    const leave = page.getByRole('button', { name: '返回', exact: true });
    const refresh = page.getByRole('button', { name: '重新讀取', exact: true });
    async function upload(sample: (typeof sourceCases)[number]) {
      await page.locator('input[type="file"]').setInputFiles(harness.sourceFiles[sample.file]!);
      await expect(page.getByRole('button', { name: `移除 ${sample.file}` })).toBeVisible();
      const created = observe(page, '/import-batches');
      const createdId = created.then(
        async (response) => ((await response.json()) as { id: string }).id,
      );
      // 上傳回應會等檔案解碼。PDF 解碼本身最多可用 30 秒。
      const uploaded = observe(page, '/documents', 'POST', 35_000);
      const readPath = createdId.then((id) => `${new URL(batches).pathname}/${id}/reviews`);
      const opened = page.waitForResponse(
        async (response) => {
          const path = new URL(response.url()).pathname;
          return (
            path.endsWith('/reviews') &&
            response.request().method() === 'GET' &&
            path === (await readPath)
          );
        },
        { timeout: 40_000 },
      );
      const requests: Request[] = [];
      const responses = new Map<Request, Response>();
      const captureRequest = (request: Request) => {
        if (request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/reviews'))
          requests.push(request);
      };
      const captureResponse = (response: Response) => responses.set(response.request(), response);
      page.on('request', captureRequest);
      page.on('response', captureResponse);
      try {
        await page.getByRole('button', { name: '送出', exact: true }).click();
        expect((await created).status()).toBe(201);
        batchIds.set(sample.file, await createdId);
        expect((await uploaded).status(), `${sample.file} 上傳狀態`).toBe(201);
        const first = await opened;
        const path = await readPath;
        // 依批次路徑計數，查詢條件不符的額外讀取也會列入。
        const attempts = () =>
          requests.filter((request) => new URL(request.url()).pathname === path);
        const statuses = () => attempts().map((request) => responses.get(request)?.status());
        const conflictCodes = ['IMPORT_SNAPSHOT_CHANGED', 'IMPORT_VERSION_CONFLICT'];
        let manual = false;
        if (first.status() === 409) {
          const { errorCode } = (await first.json()) as { errorCode: string };
          expect(conflictCodes).toContain(errorCode);
          uploadConflicts.push({ file: sample.file, errorCode });
          await expect
            .poll(
              () =>
                statuses().includes(200) || statuses().filter((code) => code === 409).length >= 3,
            )
            .toBe(true);
          manual = !statuses().includes(200);
          if (manual) {
            expect(statuses()).toEqual([409, 409, 409]);
            await expect(
              page.getByRole('status').filter({ hasText: '無法讀取最新匯入進度' }),
            ).toBeVisible();
            await refresh.click();
          }
        } else {
          expect(first.status(), `${sample.file} 上傳後的首個審核`).toBe(200);
        }
        await expect(page.getByText(sample.file, { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: '加入附件' })).toBeEnabled();
        const completed = attempts();
        expect(completed[0]).toBe(first.request());
        expect(completed.map((request) => new URL(request.url()).search)).toEqual(
          completed.map(() => '?filter=all&page=1'),
        );
        const sequence = statuses();
        expect(sequence.length).toBeLessThanOrEqual(manual ? 6 : 3);
        expect(sequence).toEqual([...Array.from({ length: sequence.length - 1 }, () => 409), 200]);
        for (const request of completed.slice(0, -1)) {
          const conflict = (await responses.get(request)!.json()) as { errorCode: string };
          expect(conflictCodes).toContain(conflict.errorCode);
        }
      } finally {
        page.off('request', captureRequest);
        page.off('response', captureResponse);
      }
    }
    async function resume(file: string, target = page) {
      const title = batchTitle(file);
      await target.getByRole('button', { name: /^續辦 \d+ 批/ }).click();
      const readPath = new URL(batchUrl(file) + '/reviews').pathname;
      const matchesResume = (url: string, method: string) => {
        const { pathname, searchParams } = new URL(url);
        return pathname === readPath && searchParams.get('resume') === 'true' && method === 'GET';
      };
      const requests: Request[] = [];
      const responses: Response[] = [];
      const captureRequest = (request: Request) => {
        if (matchesResume(request.url(), request.method())) requests.push(request);
      };
      const captureResponse = (response: Response) => {
        if (matchesResume(response.url(), response.request().method())) responses.push(response);
      };
      target.on('request', captureRequest);
      target.on('response', captureResponse);
      const resumed = target.waitForResponse((response) =>
        matchesResume(response.url(), response.request().method()),
      );
      const latest = target.waitForResponse(
        (response) =>
          matchesResume(response.url(), response.request().method()) && response.status() === 200,
      );
      try {
        await target.getByRole('button', { name: `續辦 ${title}` }).click();
        let manual = false;
        const first = await resumed;
        if (first.status() !== 200) {
          const reload = target.getByRole('button', { name: '重新讀取', exact: true });
          manual = await Promise.race([
            latest.then(() => false),
            reload.waitFor().then(() => true),
          ]);
          if (manual) {
            expect(responses.map((response) => response.status())).toEqual([409, 409, 409]);
            await reload.click();
          }
        }
        const success = await latest;
        expect(responses.at(-1)).toBe(success);
        expect(responses.map((response) => response.request())).toEqual(requests);
        const failures = responses.slice(0, -1);
        expect(failures.length).toBeLessThanOrEqual(manual ? 5 : 2);
        for (const response of failures) {
          expect(response.status()).toBe(409);
          expect(await response.json()).toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
        }
      } finally {
        target.off('request', captureRequest);
        target.off('response', captureResponse);
      }
    }
    const collection = async <T,>(file: string, name: string) => {
      const response = await request.get(`${batchUrl(file)}/${name}?page=1&limit=100`, { headers });
      expect(response.status()).toBe(200);
      const { items, total } = (await response.json()) as { items: T[]; total: number };
      expect(items).toHaveLength(total);
      return items;
    };
    const readReview = async (file: string) => {
      const response = await request.get(`${batchUrl(file)}/reviews`, { headers });
      expect(response.status()).toBe(200);
      return (await response.json()) as ReviewView;
    };
    expect(await harness.stagedFiles()).toContain('staging.sqlite');

    const dialog = page.getByRole('dialog');
    const documents = page.getByRole('region', { name: '來源文件' });
    const document = (name: string) =>
      documents.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
    async function ready(name: string, count: number) {
      await page.getByRole('button', { name: '開始核對' }).click({ timeout: 10_000 });
      await expect(document(name)).toContainText(`${count} 筆草稿`);
    }
    const idle = {
      active: 0,
      peak: 0,
      started: 0,
      finished: 0,
      tableSuggestions: 0,
      consentsInFlight: 0,
      held: false,
    };
    for (const sample of sourceCases.slice(0, 3)) {
      await upload(sample);
      if (sample.file.endsWith('.xlsx')) {
        const checkColumns = page.getByRole('button', { name: '檢查欄位' });
        await waitForImportAction(page, checkColumns);
        await checkColumns.click();
        await dialog.getByLabel('工作表').selectOption('虛構明細');
        await dialog.getByLabel('表頭列').fill('2');
        await dialog.getByRole('button', { name: '讀取工作表' }).click();
        await expect(dialog.getByLabel('金額欄')).toHaveValue('signedAmount');
        await expect(dialog.getByRole('button', { name: '同意並取得建議' })).toHaveCount(0);
        const apply = observe(page, '/columns');
        await dialog.getByRole('button', { name: '套用欄位' }).click();
        expect((await apply).status()).toBe(200);
        await expect(dialog).toBeHidden();
      }
      await ready(sample.name, sample.drafts.length);
      expect(await harness.recognitionState()).toEqual(idle);
      await leave.click();
    }
    expect(suggestions).toEqual([]);

    const recognitionCases = sourceCases.slice(3);
    for (const sample of recognitionCases) {
      await upload(sample);
    }
    const bank = recognitionCases[0]!;
    const card = recognitionCases[1]!;
    const otherPage = await context.newPage();
    await otherPage.goto(harness.url);
    await openAssistant(otherPage);
    await resume(card.file, otherPage);
    const sendCard = await prepareConsent(otherPage, card.name, 1);
    await resume(bank.file);
    const sendBank = await prepareConsent(page, bank.name, 2);
    expect(await harness.recognitionState()).toEqual(idle);
    await harness.holdRecognition();
    // 同意後立即回覆，辨識在背景進行。第 1 份辨識中，第 2 份仍可完成同意並排隊。
    const finishBank = await sendBank();
    await finishBank();
    const held = { ...idle, active: 1, peak: 1, started: 1, held: true };
    await expect.poll(harness.recognitionState).toEqual(held);
    const finishCard = await sendCard();
    await finishCard();
    await expect.poll(harness.recognitionState).toEqual(held);
    expect((await readReview(bank.file)).documents[0]!.state).toBe('reading');
    expect((await readReview(card.file)).documents[0]!.state).toBe('queued');

    const transactions = `${base}/transactions`;
    const balance = async () => {
      const response = await request.get(`${harness.url}/api/accounts`, { headers });
      expect(response.status()).toBe(200);
      const accounts = (await response.json()) as { id: string; balance: number }[];
      return accounts.find(({ id }) => id === harness.accountId)?.balance;
    };
    const transactionCount = async () => {
      const response = await request.get(transactions, { headers });
      expect(response.status()).toBe(200);
      return ((await response.json()) as { total: number }).total;
    };
    expect(await harness.recognitionState()).toEqual(held);
    expect(await transactionCount()).toBe(0);
    expect(await balance()).toBe(10000);
    const data = {
      type: 'EXPENSE',
      title: '虛構一般記帳',
      amount: 2300,
      date: '2026-10-01',
      newCategoryName: '虛構支出',
      accountId: harness.accountId,
    };
    const posted = await request.post(transactions, {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data,
    });
    expect(posted.status()).toBe(201);
    const { id } = (await posted.json()) as Transaction;
    const read = await request.get(`${transactions}/${id}`, { headers });
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({
      id,
      title: data.title,
      amount: 2300,
      type: 'EXPENSE',
    });
    expect(await transactionCount()).toBe(1);
    expect(await balance()).toBe(7700);
    expect(await harness.recognitionState()).toEqual(held);
    await harness.releaseRecognition();
    await otherPage.close();
    for (const sample of recognitionCases.slice(2)) {
      await resume(sample.file);
      const send = await prepareConsent(page, sample.name, 1);
      const finish = await send();
      await finish();
    }

    const completed = { ...idle, started: 5, finished: 5, peak: 1 };
    await expect.poll(harness.recognitionState).toEqual(completed);
    const evidence = [];
    for (const sample of sourceCases) {
      await resume(sample.file);
      await ready(sample.name, sample.drafts.length);
      const { documents: reviewDocuments, batchTotals } = await readReview(sample.file);
      expect(reviewDocuments).toHaveLength(1);
      expect(reviewDocuments[0]).toMatchObject({ name: sample.name, state: 'ready' });
      expect(batchTotals).toMatchObject({
        sourceRows: sample.sourceRows,
        drafts: sample.drafts.length,
        booked: 0,
      });
      const sources = await collection<{ ordinal: number; positions: Position[] }>(
        sample.file,
        'source-rows',
      );
      expect(sources).toHaveLength(sample.sourceRows);
      const drafts = await collection<{
        sourceOrdinals: number[];
        currency: string;
        amountMinor: string;
      }>(sample.file, 'drafts');
      const actual = drafts.map(({ amountMinor, currency, sourceOrdinals }) => ({
        amount: Number(amountMinor),
        currency,
        positions: Array.from(
          new Set(
            sourceOrdinals.flatMap((ordinal) =>
              sources
                .find((source) => source.ordinal === ordinal)!
                .positions.map((position) => JSON.stringify(position)),
            ),
          ),
          (position) => JSON.parse(position) as Position,
        ),
      }));
      expect(actual).toHaveLength(sample.drafts.length);
      expect(actual).toEqual(
        expect.arrayContaining(
          sample.drafts.map(({ amount, currency, positions }: ExpectedDraft) => ({
            amount,
            currency: currency ?? 'TWD',
            positions,
          })),
        ),
      );

      await document(sample.name).getByRole('button', { name: '查看來源草稿' }).click();
      await page.getByRole('button', { name: '展開', exact: true }).click();
      const draftList = page.getByRole('region', { name: '交易草稿' });
      await expect(draftList.getByLabel('來源文件篩選')).toHaveValue(reviewDocuments[0]!.id);
      const opened = new Set<string>();
      let currentPage = 1;
      while (true) {
        await expect(draftList.getByText(new RegExp(`^第 ${currentPage} 頁，共`))).toBeVisible();
        for (const item of await draftList.getByRole('button', { name: /^核對 / }).all()) {
          const title = await item.getAttribute('aria-label');
          expect(title).toBeTruthy();
          await item.click();
          const inspector = page.getByRole('region', { name: '逐列核對' });
          await expect(
            inspector.getByRole('heading', { name: title!.slice(3), exact: true }),
          ).toBeVisible();
          const positions = await inspector
            .locator('dt')
            .filter({ hasText: '來源位置' })
            .locator('+ dd > div')
            .allTextContents();
          expect(positions.length).toBeGreaterThan(0);
          positions.forEach((position) => opened.add(position));
          await leave.click();
        }
        const next = draftList.getByRole('button', { name: '下一頁' });
        if (await next.isDisabled()) break;
        await next.click();
        currentPage++;
      }
      for (const { positions } of sample.drafts)
        expect([...opened]).toEqual(expect.arrayContaining(positions.map(displayPosition)));
      evidence.push({ file: sample.file, sourceRows: sources.length, drafts: actual });
      await leave.click();
    }
    expect(await transactionCount()).toBe(1);
    expect(await balance()).toBe(7700);
    expect(suggestions).toEqual([]);
    expect(outside).toEqual([]);
    await info.attach('逐檔來源與並行記帳', {
      contentType: 'application/json',
      body: JSON.stringify(
        {
          sources: evidence,
          recognition: completed,
          consentRequestsWaiting: 1,
          balances: [10000, 7700],
          uploadConflicts,
        },
        null,
        2,
      ),
    });
  } finally {
    await harness.close();
  }
});

/** 從正式桌機核對區完成規格 §6 的 5 種操作。 */
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { ReviewView } from '../src/features/import-review/review-service';
import { book, login, observe, startProductionImport } from './import-production-harness.mjs';

test('桌機配對、選另一帳戶、連結、改種類及補填收據', async ({ page, context, request }, info) => {
  const harness = await startProductionImport('corrections');
  const outside: string[] = [];
  try {
    await context.route('**/*', (route) => {
      const { origin } = new URL(route.request().url());
      if (origin === harness.url) return route.continue();
      outside.push(origin);
      return route.abort();
    });
    await page.goto(harness.url);
    const headers = await login(page, harness.actors[0]!);
    await book(page, /虛構共享帳本/);
    const ledger = `${harness.url}/api/ledgers/${harness.ledgerId}`;
    const batches = `${ledger}/import-batches`;
    const inspector = page.getByRole('region', { name: '逐列核對' });
    const drafts = page.getByRole('region', { name: '交易草稿' });
    const edit = page.getByRole('dialog', { name: '修正草稿' });
    const writeHeaders = () => ({ ...headers, 'Idempotency-Key': randomUUID() });

    async function open(kind: 'pair' | 'single' | 'link' | 'expense' | 'receipt') {
      const created = await request.post(batches, { headers: writeHeaders(), data: {} });
      expect(created.status()).toBe(201);
      const { id } = (await created.json()) as { id: string };
      const { documents } = await harness.seedReview(id, kind);
      await page.goto(new URL('/transactions', harness.url).href);
      await page.getByRole('button', { name: /^AI 記帳/ }).click();
      await page.getByRole('button', { name: /^續辦 \d+ 批/ }).click();
      await page.getByRole('button', { name: `續辦 匯入批次 ${id.slice(0, 8)}` }).click();
      await page.getByRole('button', { name: '開始核對' }).click();
      const expand = page.getByRole('button', { name: '展開', exact: true });
      await expect(drafts.or(expand).first()).toBeVisible();
      if (await expand.isVisible()) await expand.click();
      return { documents };
    }

    async function saved(click: () => Promise<void>) {
      const pending = observe(page, '/decisions');
      await click();
      const response = await pending;
      expect(response.status()).toBe(200);
      return (await response.json()) as ReviewView;
    }

    async function editType(type: 'TRANSFER' | 'REFUND' | 'EXPENSE', account?: string) {
      await inspector.getByRole('button', { name: '修正草稿' }).click();
      await edit.getByLabel('種類').selectOption(type);
      if (type === 'TRANSFER') {
        await edit.getByLabel('流向').selectOption('OUT');
        if (account) await edit.getByLabel('另一個帳戶').selectOption(account);
      } else {
        await edit.getByLabel('分類').selectOption({
          label: type === 'REFUND' ? '虛構退款' : '虛構支出',
        });
      }
      return saved(() => edit.getByRole('button', { name: '儲存修正' }).click());
    }

    async function saveStatementTotal(total: string) {
      await inspector.getByRole('button', { name: '修正草稿' }).click();
      await edit.getByLabel('帳單淨額 TWD').fill(total);
      await edit.getByLabel('帳單更正原因').fill('已核對虛構帳單合計');
      await saved(() => edit.getByRole('button', { name: '儲存修正' }).click());
      await expect(edit).toBeHidden();
    }

    async function screenshot(name: string, file: string) {
      const path = info.outputPath(file);
      await page.screenshot({ path });
      await info.attach(name, { path, contentType: 'image/png' });
    }

    const pair = await open('pair');
    await drafts.getByRole('button', { name: '核對 虛構卡片繳款' }).click();
    await saveStatementTotal('15000');
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await drafts.getByLabel('來源文件篩選').selectOption(pair.documents[0]!);
    await drafts.getByRole('button', { name: '核對 虛構銀行扣款' }).click();
    await saveStatementTotal('-15000');
    const marked = await editType('TRANSFER');
    const candidate = inspector.getByRole('region', { name: '轉帳候選' });
    const candidateId = marked.rows[0]?.transferCandidates?.find(({ kind }) => kind === 'PAIR')?.id;
    expect(candidateId).toBeDefined();
    await expect(candidate).toContainText('虛構卡片繳款');
    await expect(candidate).toContainText('虛構自用卡');
    await expect(candidate).toContainText('2026-10-04');
    await expect(candidate).toContainText('相差 3 天');
    await expect(candidate).toContainText('15,000.00');
    await expect(candidate).not.toContainText(candidateId!);
    const paired = await saved(() =>
      candidate.getByRole('button', { name: '配對', exact: true }).click(),
    );
    expect(paired.selection.selected).toBe(0);
    expect(paired.rows[0]?.groupMembers?.map(({ documentId }) => documentId)).toEqual(
      expect.arrayContaining(pair.documents),
    );
    await expect(inspector).toContainText('虛構卡片繳款');
    await screenshot('跨文件配對 1440', 'pair-1440.png');
    await page.setViewportSize({ width: 1024, height: 960 });
    await expect(inspector.getByRole('button', { name: '顯示全部文件' })).toBeVisible();
    await screenshot('跨文件配對 1024', 'pair-1024.png');
    await inspector.getByRole('button', { name: '顯示全部文件' }).click();
    await expect(drafts.getByLabel('來源文件篩選')).toHaveValue('');
    await page.setViewportSize({ width: 1440, height: 960 });
    await drafts.getByRole('button', { name: '核對 虛構銀行扣款' }).click();
    await inspector.getByRole('button', { name: '選取整組一起入帳' }).click();
    const preview = observe(page, '/confirmation-previews');
    await page.getByRole('button', { name: '查看確認前摘要' }).click();
    expect((await preview).status()).toBe(200);
    const summary = page.getByRole('dialog', { name: '確認前摘要' });
    const transferTotals = summary.getByText(/^轉帳 TWD 15,000/);
    await expect(transferTotals).toHaveCount(2);
    await expect(transferTotals.first()).toBeVisible();
    await screenshot('轉帳摘要 1440', 'transfer-preview-1440.png');
    await page.setViewportSize({ width: 1024, height: 960 });
    await expect(transferTotals.first()).toBeVisible();
    await screenshot('轉帳摘要 1024', 'transfer-preview-1024.png');
    await page.setViewportSize({ width: 1440, height: 960 });

    await open('single');
    await drafts.getByRole('button', { name: '核對 虛構單列扣款' }).click();
    const single = await editType('TRANSFER', harness.ownCardId!);
    expect(single.rows[0]).toMatchObject({
      type: 'TRANSFER',
      flow: 'OUT',
      transferAccountId: harness.ownCardId,
    });

    const transfer = await request.post(`${ledger}/transactions`, {
      headers: writeHeaders(),
      data: {
        type: 'TRANSFER',
        accountId: harness.accountId,
        toAccountId: harness.ownCardId,
        date: '2026-10-01T00:00:00+08:00',
        amount: 10000,
        title: '虛構既有轉帳',
      },
    });
    expect(transfer.status()).toBe(201);
    await open('link');
    await drafts.getByRole('button', { name: '核對 虛構另一端' }).click();
    await candidate.getByRole('button', { name: '連結', exact: true }).click();
    const linked = await saved(() =>
      page
        .getByRole('dialog', { name: '確認連結' })
        .getByRole('button', { name: '確認連結' })
        .click(),
    );
    expect(linked.rows[0]?.transfer?.kind).toBe('LINK');

    await open('expense');
    await drafts.getByRole('button', { name: '核對 虛構種類更正' }).click();
    const refund = await editType('REFUND');
    expect(refund.rows[0]).toMatchObject({
      type: 'REFUND',
      category: '虛構退款',
      money: { minor: '6000' },
    });
    const expense = await editType('EXPENSE');
    expect(expense.rows[0]).toMatchObject({
      type: 'EXPENSE',
      category: '虛構支出',
      money: { minor: '-6000' },
    });

    await open('receipt');
    await drafts
      .getByRole('button', { name: /^核對 / })
      .first()
      .click();
    const receipt = page.getByRole('region', { name: '收據核對' });
    await receipt.getByLabel('日期').fill('2026-10-06');
    await receipt.getByLabel('店名').fill('虛構補填商店');
    const filled = await saved(() =>
      receipt.getByRole('button', { name: '儲存', exact: true }).click(),
    );
    expect(filled.rows[0]?.receipt).toMatchObject({ date: '2026-10-06', merchant: '虛構補填商店' });
    expect((await harness.recognitionState()).started).toBe(0);
    expect(outside).toEqual([]);
  } finally {
    await harness.close();
  }
});

/** 以同一份 SQLite 暫存及正式測試帳本，跨基準與目前程式驗證續辦。 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Transaction } from '@ledger/shared';
import type {
  ConfirmationDetail,
  ImportSource,
  PostingResult,
  PostingSummary,
} from '../src/features/import-review/import-accounting';
import type { ReviewView } from '../src/features/import-review/review-service';
import { startProductionImport } from './import-production-harness.mjs';

test('IMP-27：基準實存決定跨版續辦，依 5 步處理退版', async ({ request }, info) => {
  const harness = await startProductionImport('rollback');
  try {
    const root = `${harness.apiUrl}/api`;
    const actor = harness.actors[0]!;
    const login = await request.post(`${root}/auth/login`, {
      data: { email: actor.email, password: actor.password },
    });
    expect(login.status()).toBe(200);
    const { accessToken } = (await login.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };
    const writeHeaders = () => ({ ...headers, 'Idempotency-Key': randomUUID() });
    const ledger = `${root}/ledgers/${harness.ledgerId}`;
    const batches = `${ledger}/import-batches`;
    async function create(kind: 'old-only' | 'old' | 'new') {
      const response = await request.post(batches, { headers: writeHeaders(), data: {} });
      expect(response.status()).toBe(201);
      const { id } = (await response.json()) as { id: string };
      await harness.seedReview(id, kind);
      return `${batches}/${id}`;
    }
    async function read(batch: string, resume = false) {
      const response = await request.get(`${batch}/reviews`, { headers, params: { resume } });
      expect(response.status()).toBe(200);
      return (await response.json()) as ReviewView;
    }
    async function act(batch: string, view: ReviewView, action: object, endpoint = 'decisions') {
      const response = await request.post(`${batch}/${endpoint}`, {
        headers,
        data: { scope: view.scope, version: view.version, action },
      });
      expect(response.status()).toBe(200);
      return (await response.json()) as ReviewView;
    }
    async function preview(batch: string, view: ReviewView) {
      const response = await request.post(`${batch}/confirmation-previews`, {
        headers,
        data: view.reviewVersion,
      });
      expect(response.status()).toBe(200);
      return (await response.json()) as { approval: object; summary: PostingSummary };
    }
    async function confirm(batch: string, view: ReviewView) {
      const { approval, summary } = await preview(batch, view);
      const response = await request.post(`${batch}/confirmations`, {
        headers: writeHeaders(),
        data: { ...approval, confirmed: true },
      });
      expect(response.status()).toBe(201);
      const { confirmationId } = (await response.json()) as PostingResult;
      expect(confirmationId).toBeDefined();
      return { count: summary.counts.plannedEntries, confirmationId: confirmationId! };
    }
    async function oldDecisions(batch: string) {
      let view = await read(batch);
      const [first, second, skipped] = view.rows;
      const duplicateIds = [first!.id, second!.id];
      const changeDuplicate = (row: ReviewView['rows'][number], keepDuplicate: boolean) =>
        act(batch, view, {
          kind: 'edit',
          id: row.id,
          fields: {
            title: '虛構同店',
            date: row.date,
            amount: row.amount,
            category: row.category,
            account: row.account,
            direction: '支出',
            keepDuplicate,
            statementTotal: '-40',
            statementReason: '核對虛構合計',
          },
        });
      for (const id of duplicateIds)
        view = await changeDuplicate(
          view.rows.find((row) => row.id === id)!,
          false,
        );
      for (const id of duplicateIds) {
        const row = view.rows.find((row) => row.id === id)!;
        expect(row.duplicateReference).toBeTruthy();
      }
      for (const id of duplicateIds) {
        view = await changeDuplicate(
          view.rows.find((row) => row.id === id)!,
          true,
        );
      }
      view = await act(batch, view, { kind: 'skip', id: skipped!.id, skipped: true });
      for (const { id } of [first!, second!])
        view = await act(batch, view, { kind: 'select', id, selected: true }, 'selections');
      expect(view.selection.expected).toBe(2);
      expect(view.rows.find(({ id }) => id === skipped!.id)?.status).toBe('skipped');
      return view;
    }
    const state = (view: ReviewView) => ({
      rows: view.rows.map(({ id, status, selected, duplicateReference }) => ({
        id,
        status,
        selected,
        duplicateReference,
      })),
      selected: view.selection.selected,
      expected: view.selection.expected,
    });

    // 基準程式寫入兩份獨立樣本。保留其中一批供退版後復驗。
    const upgrade = await create('old');
    const oldOnly = await create('old-only');
    const saved = await oldDecisions(upgrade);
    const expected = await preview(upgrade, saved);
    const preserved = state(await oldDecisions(oldOnly));
    await harness.reviewVersion('current');
    const resumed = await read(upgrade, true);
    expect(state(resumed)).toEqual(state(saved));
    expect((await preview(upgrade, resumed)).summary).toEqual({
      ...expected.summary,
      totals: expected.summary.totals.map((total) => ({ ...total, transferMinor: '0' })),
      settlementTotals: expected.summary.settlementTotals.map((total) => ({
        ...total,
        transferMinor: '0',
      })),
    });
    expect((await confirm(upgrade, resumed)).count).toBe(2);

    // 先建立未入帳與部分入帳的新版樣本。只用正式 API 新增種類決定。
    const pending = await create('new');
    const partial = await create('new');
    let partialConfirmation: string | undefined;
    for (const batch of [pending, partial]) {
      let view = await read(batch);
      const [first, second] = view.rows;
      view = await act(batch, view, {
        kind: 'edit',
        id: first!.id,
        fields: {
          title: first!.title,
          date: first!.date,
          amount: first!.amount,
          account: first!.account,
          category: first!.category,
          direction: '支出',
          keepDuplicate: false,
          statementTotal: '-70',
          statementReason: '核對虛構合計',
        },
      });
      view = await act(batch, view, {
        kind: 'setType',
        id: second!.id,
        type: 'TRANSFER',
        flow: 'OUT',
        transferAccountId: harness.ownCardId,
      });
      if (batch === partial) {
        view = await act(
          batch,
          view,
          { kind: 'select', id: first!.id, selected: true },
          'selections',
        );
        const result = await confirm(batch, view);
        expect(result.count).toBe(1);
        partialConfirmation = result.confirmationId;
      }
    }

    // 1、2：在新版逐批盤點新增決定與部分入帳來源。
    for (const batch of [pending, partial]) {
      const view = await read(batch);
      expect(view.rows.find(({ title }) => title === '虛構新決定')?.transfer?.kind).toBe('ACCOUNT');
      expect(view.batchTotals.booked).toBe(batch === partial ? 1 : 0);
    }
    const posted = (await read(partial)).rows.filter(({ status }) => status === 'booked');
    expect(posted.map(({ title }) => title)).toEqual(['虛構已入帳']);
    const listTransactions = async () => {
      const response = await request.get(`${ledger}/transactions`, { headers });
      expect(response.status()).toBe(200);
      const { items, total } = (await response.json()) as { items: Transaction[]; total: number };
      expect(items).toHaveLength(total);
      return items
        .map(({ id, type, account, toAccount, amount, date, title }) => ({
          id,
          type,
          account: account?.id,
          toAccount: toAccount?.id,
          amount,
          date,
          title,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
    };
    const original = await listTransactions();
    expect(original).toHaveLength(3);
    const postedTransaction = original.find(({ title }) => title === '虛構已入帳')!;
    expect(postedTransaction).toMatchObject({
      type: 'EXPENSE',
      account: harness.accountId,
      amount: 3000,
    });
    async function readPartialEvidence() {
      const history = await request.get(`${partial}/confirmations/${partialConfirmation!}`, {
        headers,
      });
      expect(history.status()).toBe(200);
      const confirmation = (await history.json()) as ConfirmationDetail;
      expect(confirmation.groups).toHaveLength(1);
      const sources = await request.get(
        `${ledger}/transactions/${postedTransaction.id}/import-sources`,
        {
          headers,
        },
      );
      expect(sources.status()).toBe(200);
      const sourcesByTransaction = (await sources.json()) as ImportSource[];
      expect(sourcesByTransaction).toHaveLength(1);
      return { confirmation, sourcesByTransaction };
    }
    const postedEvidence = await readPartialEvidence();
    const { source } = postedEvidence.sourcesByTransaction[0]!;
    expect(source).toMatchObject({
      ordinal: 1,
      sourceType: 'CSV',
      positions: [{ row: 2, sheetOrdinal: 1 }],
    });
    expect(`${source.documentId}:1`).toBe(posted[0]!.id);
    expect(postedEvidence.confirmation.groups[0]?.sources).toMatchObject([
      { ...source, transactionIds: [postedTransaction.id] },
    ]);
    const retainEvidence = async () => {
      expect(await listTransactions()).toEqual(original);
      expect(await readPartialEvidence()).toEqual(postedEvidence);
    };

    // 獨立探查舊版如何讀取新版決定。只送 GET，不在舊版處理這兩批。
    await harness.reviewVersion('baseline');
    const observations = [];
    for (const batch of [pending, partial]) {
      const response = await request.get(`${batch}/reviews`, { headers });
      const body = (await response.json()) as Partial<ReviewView> & { errorCode?: string };
      const changed = body.rows?.find(({ title }) => title === '虛構新決定');
      observations.push({
        sample: batch === partial ? '部分入帳' : '未入帳',
        status: response.status(),
        errorCode: body.errorCode,
        rows: body.rows?.map(({ direction, type, flow, status }) => ({
          direction,
          type,
          flow,
          status,
        })),
      });
      expect(response.status()).toBe(200);
      expect(changed?.status).toBe('match');
      expect(changed?.transfer).toBeUndefined();
    }
    const evidence = info.outputPath('baseline-read.json');
    await writeFile(evidence, JSON.stringify(observations, null, 2));
    await info.attach('舊版讀取新決定', { contentType: 'application/json', path: evidence });
    await harness.reviewVersion('current');

    // 3：演練只用可再造的虛構來源。4：新版取消兩份有新決定的暫存。
    for (const batch of [pending, partial]) {
      const latest = await request.get(batch, { headers });
      expect(latest.status()).toBe(200);
      const { version } = (await latest.json()) as { version: number };
      const removed = await request.delete(batch, {
        headers: { ...writeHeaders(), 'Import-Batch-Version': String(version) },
      });
      expect(removed.status()).toBe(204);
      expect((await request.get(batch, { headers })).status()).toBe(404);
    }
    await retainEvidence();

    // 5：停用匯入再切回基準。隔離驗收短暫開放基準以檢查舊批次。
    expect((await harness.disable()).routes).toBe(0);
    expect((await harness.reviewVersion('baseline-off')).routes).toBe(0);
    expect(await listTransactions()).toEqual(original);
    expect((await harness.reviewVersion('baseline')).routes).toBeGreaterThan(0);
    await retainEvidence();
    const postingEvidence = info.outputPath('partial-posting.json');
    await writeFile(
      postingEvidence,
      JSON.stringify({ postedTransaction, ...postedEvidence }, null, 2),
    );
    await info.attach('跨版部分入帳證據', {
      contentType: 'application/json',
      path: postingEvidence,
    });
    for (const batch of [pending, partial])
      expect((await request.get(batch, { headers })).status()).toBe(404);
    const old = await read(oldOnly, true);
    expect(state(old)).toEqual(preserved);
    expect((await confirm(oldOnly, old)).count).toBe(2);
    const afterOldConfirmation = await listTransactions();
    expect(afterOldConfirmation).toHaveLength(5);
    const originalIds = new Set(original.map(({ id }) => id));
    expect(afterOldConfirmation.filter(({ id }) => originalIds.has(id))).toEqual(original);
    expect((await harness.reviewVersion('baseline-off')).routes).toBe(0);
  } finally {
    await harness.close();
  }
});

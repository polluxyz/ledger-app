/** 以 HTTP 測試替身驗證正式匯入路徑及操作鍵。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearToken, writeToken } from '../../lib/token-storage';
import { createProductionReviewService, probeImport } from './production-review-service';

const signal = new AbortController().signal;
const scope = { filter: 'ready', documentId: 'document', page: 2 } as const;
const request = { batchId: 'batch', scope, version: 'review-token', signal };
const batch = { id: 'batch', createdAt: 1797552000000, version: 7 };

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

/** 用登入狀態、真帳本參數及虛構回應核對請求內容。 */
describe('正式匯入 HTTP 用戶端', () => {
  const serve = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  beforeEach(() => {
    serve.mockReset();
    vi.stubGlobal('fetch', serve);
    writeToken('offline-session');
  });
  afterEach(() => {
    clearToken();
    vi.unstubAllGlobals();
  });

  it('只在帳本的暫存與歷史端點可用時開放入口', async () => {
    serve.mockResolvedValueOnce(json({}, 404));
    expect(await probeImport('ledger-a', signal)).toBe('ledger-unavailable');
    serve.mockImplementation(() =>
      Promise.resolve(json({ items: [], total: 0, page: 1, limit: 1 })),
    );
    expect(await probeImport('ledger-b', signal)).toBe('open');
    expect(serve.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/ledgers/ledger-a/import-batches',
      '/api/ledgers/ledger-b/import-batches',
      '/api/ledgers/ledger-b/import-confirmations',
    ]);
    expect(new Headers(serve.mock.lastCall?.[1].headers).get('Authorization')).toBe(
      'Bearer offline-session',
    );
  });

  it.each([
    [403, 'IMPORT_NOT_OPEN', 'not-open'],
    [401, 'UNAUTHORIZED', 'login-required'],
    [403, 'FORBIDDEN', 'ledger-unavailable'],
    [503, 'INTERNAL_ERROR', 'unreachable'],
  ])('區分匯入探測狀態 %s %s', async (statusCode, errorCode, expected) => {
    serve.mockResolvedValueOnce(json({ statusCode, errorCode, message: errorCode }, statusCode));
    expect(await probeImport('ledger-a', signal)).toBe(expected);
  });

  it('分多次上傳原檔且遺失回應時保留同一批及同一個防重鍵', async () => {
    serve.mockResolvedValueOnce(json(batch, 201));
    serve.mockResolvedValueOnce(json({ version: 8 }, 201));
    serve.mockRejectedValueOnce(new TypeError('offline interruption'));
    serve.mockResolvedValueOnce(json({ version: 9 }, 201));
    const service = createProductionReviewService('ledger-a');
    const files = [new File(['csv'], 'rows.csv'), new File(['image'], 'image.png')];
    await expect(service.upload(files, signal)).rejects.toThrow('offline interruption');
    await expect(service.upload(files, signal)).resolves.toMatchObject({ id: 'batch' });
    const calls = serve.mock.calls.map(([url, init]) => ({
      url,
      init,
      headers: new Headers(init.headers),
    }));
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
      '/api/ledgers/ledger-a/import-batches',
      '/api/ledgers/ledger-a/import-batches/batch/documents',
      '/api/ledgers/ledger-a/import-batches/batch/documents',
      '/api/ledgers/ledger-a/import-batches/batch/documents',
    ]);
    expect((calls[1]?.init.body as FormData).get('file')).toBe(files[0]);
    expect((calls[3]?.init.body as FormData).get('sourceType')).toBe('IMAGE');
    expect(calls[2]?.headers.get('Import-Batch-Version')).toBe('8');
    expect(calls[3]?.headers.get('Content-Type')).toBeNull();
    expect(calls[3]?.headers.get('Idempotency-Key')).toBe(calls[2]?.headers.get('Idempotency-Key'));
    expect(calls[2]?.headers.get('Idempotency-Key')).not.toBe(
      calls[1]?.headers.get('Idempotency-Key'),
    );
  });

  it('從正式決定端點送出種類、流向及分類識別碼', async () => {
    const next = { batch, version: 'after-type', rows: [{ type: 'REFUND', flow: 'IN' }] };
    serve.mockResolvedValueOnce(json(next));
    const service = createProductionReviewService('ledger-a');
    const action = {
      kind: 'setType',
      id: 'draft',
      type: 'REFUND',
      flow: 'IN',
      categoryId: 'income-id',
    } as const;
    await expect(service.apply(request, action)).resolves.toMatchObject(next);
    expect(serve).toHaveBeenCalledTimes(1);
    const [url, init] = serve.mock.calls[0]!;
    expect(new URL(url).pathname).toBe('/api/ledgers/ledger-a/import-batches/batch/decisions');
    expect(init.body).toBe(JSON.stringify({ scope, version: request.version, action }));
  });

  it('F2 429 後續傳第 2 檔，沿用批次與防重鍵', async () => {
    serve.mockResolvedValueOnce(json(batch, 201));
    serve.mockResolvedValueOnce(json({ version: 8 }, 201));
    serve.mockResolvedValueOnce(json({ errorCode: 'TOO_MANY_REQUESTS' }, 429));
    serve.mockResolvedValueOnce(json({ version: 9 }, 201));
    const service = createProductionReviewService('ledger-a');
    const files = [new File(['one'], 'first.pdf'), new File(['two'], 'second.pdf')];
    await expect(service.upload(files, signal)).rejects.toMatchObject({ statusCode: 429 });
    await expect(service.upload(files, signal)).resolves.toMatchObject({ id: 'batch' });
    const writes = serve.mock.calls.filter(([, init]) => init.body instanceof FormData);
    expect(
      writes.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-2),
        ((init.body as FormData).get('file') as File).name,
      ]),
    ).toEqual([
      ['batch', 'first.pdf'],
      ['batch', 'second.pdf'],
      ['batch', 'second.pdf'],
    ]);
    const keys = writes.map(([, init]) => new Headers(init.headers).get('Idempotency-Key'));
    expect(keys[1]).toBe(keys[2]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each(['IMPORT_SNAPSHOT_CHANGED', 'IMPORT_VERSION_CONFLICT'])(
    'F12 同意成功後讀取遇到 %s，只重讀進度',
    async (errorCode) => {
      serve.mockResolvedValueOnce(json({ consent: true }));
      serve.mockResolvedValueOnce(json({ errorCode }, 409));
      serve.mockResolvedValueOnce(json({ batch, version: 'updated', scope }));
      const service = createProductionReviewService('ledger-a');
      await expect(
        service.apply(request, { kind: 'consent', documentId: 'document', revision: 'copy' }),
      ).resolves.toMatchObject({ version: 'updated' });
      expect(serve.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual([
        'POST',
        'GET',
        'GET',
      ]);
    },
  );

  it('同意寫入本身遇到版本衝突時只送出 1 次', async () => {
    const errorCode = 'IMPORT_VERSION_CONFLICT';
    serve.mockResolvedValueOnce(json({ errorCode }, 409));
    const service = createProductionReviewService('ledger-a');
    await expect(
      service.apply(request, { kind: 'consent', documentId: 'document', revision: 'copy' }),
    ).rejects.toMatchObject({ errorCode });
    expect(serve.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['POST']);
  });

  it('取消等待中的版本衝突重讀', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      serve.mockResolvedValueOnce(json({ errorCode: 'IMPORT_VERSION_CONFLICT' }, 409));
      const reading = createProductionReviewService('ledger-a')
        .review({
          ...request,
          signal: controller.signal,
        })
        .catch((reason: unknown) => reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(serve).toHaveBeenCalledTimes(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await reading).toMatchObject({ name: 'AbortError' });
      expect(serve).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('由伺服器套用頁面選取，確認與續辦送回原核可及同鍵', async () => {
    const approval = {
      review: { filter: 'READY', version: 'server-version' },
      previewId: 'preview',
      groupIds: ['group'],
    };
    const serverView = { batch: { id: 'batch' }, version: request.version, scope };
    serve.mockResolvedValueOnce(json(serverView));
    serve.mockResolvedValueOnce(
      json({
        approval,
        summary: {
          counts: { sourceRows: 1, drafts: 1, remainingDrafts: 0, plannedEntries: 1, linkOnly: 0 },
          totals: [],
          settlementTotals: [],
          entries: [],
          links: [],
          proposals: [],
        },
      }),
    );
    serve.mockRejectedValueOnce(new TypeError('offline interruption'));
    serve.mockResolvedValueOnce(
      json({ confirmationId: 'confirmation', groups: [{ groupId: 'group', status: 'PENDING' }] }),
    );
    serve.mockResolvedValueOnce(
      json({
        confirmationId: 'confirmation',
        groups: [{ groupId: 'group', status: 'POSTED', transactionIds: ['transaction'] }],
      }),
    );
    const service = createProductionReviewService('ledger-a');
    await service.apply(request, { kind: 'selectPage', selected: true });
    expect(JSON.parse(serve.mock.lastCall?.[1].body as string)).toMatchObject({
      scope,
      version: request.version,
      action: { kind: 'selectPage', selected: true },
    });
    await expect(service.confirmation(request)).rejects.toMatchObject({ statusCode: 409 });
    const preview = await service.confirmation({ ...request, coreVersion: approval.review });
    expect(new URL(serve.mock.lastCall![0]).pathname).toMatch(/\/confirmation-previews$/);
    expect(preview.approval).toEqual(approval);
    expect(preview.expected).toBe(1);
    await expect(
      service.post('batch', preview.approval!, 'original-key', false, signal),
    ).rejects.toThrow();
    await service.post('batch', preview.approval!, 'original-key', false, signal);
    await service.post('batch', preview.approval!, 'original-key', true, signal);
    for (const [url, init] of serve.mock.calls.slice(2)) {
      expect(new URL(url).pathname).toMatch(/\/confirmations$/);
      expect(new Headers(init.headers).get('Idempotency-Key')).toBe('original-key');
      expect(JSON.parse(init.body as string)).toMatchObject({ ...approval, confirmed: true });
    }
    expect(JSON.parse(serve.mock.lastCall?.[1].body as string)).toMatchObject({ resume: true });
  });

  it('逐頁預覽與遮蔽用途分開，外傳只提交已確認的版本及頁次', async () => {
    const service = createProductionReviewService('ledger-a');
    const document = { ...request, documentId: 'document' };
    serve.mockResolvedValueOnce(json({ page: 2, revision: 'old' }));
    serve.mockResolvedValueOnce(json({ page: 2, revision: 'masked' }));
    serve.mockResolvedValueOnce(json({ consent: true }));
    serve.mockResolvedValueOnce(json({ batch: { id: 'batch' }, documents: [] }));
    await service.preview(document, 2);
    expect(new URL(serve.mock.lastCall![0]).search).toBe('?page=2');
    expect(serve.mock.lastCall?.[1].method).toBe('GET');
    const change = {
      kind: 'mask',
      value: true,
      revision: 'old',
      rectangle: { left: 1, top: 1, right: 3, bottom: 3 },
    } as const;
    await service.preview(document, 2, change);
    expect(JSON.parse(serve.mock.lastCall?.[1].body as string)).toEqual({ page: 2, change });
    expect(new URL(serve.mock.lastCall![0]).pathname).toMatch(/\/redactions$/);
    await service.apply(request, {
      kind: 'consent',
      documentId: 'document',
      revision: 'masked',
      reviewedPages: [1, 2],
    });
    const [url, init] = serve.mock.calls[2]!;
    expect(new URL(url).pathname).toMatch(/\/consents$/);
    expect(JSON.parse(init.body as string)).toEqual({
      purpose: 'PAGE_RECOGNITION',
      revision: 'masked',
      consent: true,
      reviewedPages: [1, 2],
    });
    expect(new URL(serve.mock.lastCall![0]).pathname).toMatch(/\/reviews$/);
  });

  it('補件的回應遺失時沿用原批次版本、文件版本與防重鍵', async () => {
    const service = createProductionReviewService('ledger-a');
    const doc = {
      id: 'document',
      name: '帳單',
      state: 'paused',
      pageCount: 1,
      draftCount: 0,
      exclusion: null,
      error: 'IMPORT_DOCUMENT_REQUIRED',
      contentVersion: 5,
    } as const;
    const file = new File(['offline'], 'rows.csv');
    serve.mockResolvedValueOnce(json(batch));
    serve.mockRejectedValueOnce(new TypeError('offline interruption'));
    serve.mockResolvedValueOnce(json({ version: 8 }));
    serve.mockResolvedValueOnce(json({ batch: { id: 'batch' }, documents: [] }));
    await expect(service.replace(request, doc, file)).rejects.toThrow();
    await service.replace(request, doc, file);
    const retry = new Headers(serve.mock.calls[2]?.[1].headers);
    expect(retry.get('Import-Document-Version')).toBe('5');
    expect(retry.get('Import-Batch-Version')).toBe('7');
    expect(retry.get('Idempotency-Key')).toBe(
      new Headers(serve.mock.calls[1]?.[1].headers).get('Idempotency-Key'),
    );
    expect((serve.mock.calls[2]?.[1].body as FormData).get('documentId')).toBe('document');
  });
});

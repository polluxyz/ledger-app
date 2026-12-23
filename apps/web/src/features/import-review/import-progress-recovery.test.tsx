/** 以正式匯入服務和虛構 HTTP 回應，驗證各種讀取的續辦目標。 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearToken, writeToken } from '../../lib/token-storage';
import { createProductionReviewService } from './production-review-service';
import { INITIAL_SCOPE, type ReviewDocument, type ReviewView } from './review-service';
import { useSessionState } from './use-import-review-session-state';

const entries = [
  { entry: '上傳後讀取', displayed: ['無', '同批', '另批'] },
  { entry: '面板續辦', displayed: ['無', '同批', '另批'] },
  { entry: '手動重讀', displayed: ['無', '同批', '另批'] },
  { entry: '輪詢', displayed: ['同批'] },
  { entry: '寫入後讀取', displayed: ['同批'] },
  { entry: '清單續辦', displayed: ['無'] },
  { entry: '網址載入', displayed: ['無'] },
] as const;

const failures = [
  { status: 404, code: 'IMPORT_BATCH_NOT_FOUND' },
  { status: 410, code: 'IMPORT_BATCH_EXPIRED' },
  { status: 409, code: 'IMPORT_SNAPSHOT_CHANGED' },
  { status: 409, code: 'IMPORT_VERSION_CONFLICT' },
  { status: 503, code: 'INTERNAL_ERROR' },
] as const;

type Entry = (typeof entries)[number]['entry'];
const scenarios = entries.flatMap(({ entry, displayed }) =>
  displayed.flatMap((display) => failures.map((failure) => ({ entry, display, ...failure }))),
);

const target = 'target';
const other = 'other';
const fallback = 'fallback';
const names = [target, other, fallback];
const document: ReviewDocument = {
  id: 'doc',
  name: '測試帳單.pdf',
  state: 'preview',
  contentVersion: 1,
  pageCount: 1,
  draftCount: 0,
  error: null,
  exclusion: null,
};
const draft = new File(['pending'], '待送.pdf', { type: 'application/pdf' });
const columns = {
  columns: ['日期', '金額'],
  fields: { date: '日期', amount: '金額', title: '', direction: '', currency: '', transfer: '' },
  revision: 'table-copy',
  sample: [],
  suggested: false,
};
const documentPreview = {
  reviewVersion: 'local-version',
  page: 1,
  pageCount: 1,
  revision: 'pdf-copy',
  canConsent: true,
  allChecked: true,
  checked: true,
  masked: false,
  accountText: '',
  lines: [],
};

const batch = (id: string) => ({ id, version: 1, title: id, pending: 0, expiryNotice: null });
const snapshot = (id: string, polling: boolean, contentVersion: number): ReviewView => ({
  batch: batch(id),
  scope: INITIAL_SCOPE,
  version: 'version-one',
  pages: 1,
  rows: [],
  documents: [
    { ...document, contentVersion, state: polling ? 'queued' : 'preview' },
    { ...document, id: 'table', state: 'columns' },
    { ...document, id: 'rejected', state: 'failed', uploadRejected: true },
  ],
  counts: { all: 0, ready: 0, missing: 0, duplicate: 0, match: 0, issue: 0, skipped: 0, booked: 0 },
  batchTotals: { sourceRows: 0, drafts: 0, booked: 0 },
  bulkCount: 0,
  canMatch: false,
  accounts: [],
  categories: [],
  selection: {
    selected: 0,
    remaining: 0,
    expected: 0,
    links: 0,
    totals: [],
    notices: [],
    canSummarize: false,
  },
});

function reply(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

function harness(entry?: Entry) {
  const errors: { status: number; code: string }[] = [];
  const reads: { batchId: string; resume: string | null }[] = [];
  const readSignals: (AbortSignal | null | undefined)[] = [];
  const writes: { batchId: string; name: string; key: string | null }[] = [];
  let consentCount = 0;
  let interrupted = false;
  let contentVersion = 1;
  writeToken('offline-test');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    const parts = pathname.split('/');
    const batchId = parts[parts.indexOf('import-batches') + 1]!;
    if (pathname.endsWith('/reviews')) {
      reads.push({ batchId, resume: searchParams.get('resume') });
      readSignals.push(init.signal);
      const error = errors.shift();
      return Promise.resolve(
        error
          ? reply({ errorCode: error.code }, error.status)
          : reply(snapshot(batchId, entry === '輪詢', contentVersion)),
      );
    }
    if (init.method === 'POST' && pathname.endsWith('/import-batches'))
      return Promise.resolve(reply(batch(target), 201));
    if (init.method === 'POST' && pathname.endsWith('/documents')) {
      const file = (init.body as FormData).get('file') as File;
      writes.push({
        batchId,
        name: file.name,
        key: new Headers(init.headers).get('Idempotency-Key'),
      });
      if (interrupted && file.name === draft.name)
        return Promise.resolve(reply({ errorCode: 'RATE_LIMIT' }, 429));
      return Promise.resolve(reply({ version: 2 }, 201));
    }
    if (pathname.endsWith('/columns')) return Promise.resolve(reply(columns));
    if (pathname.endsWith('/pages')) return Promise.resolve(reply(documentPreview));
    if (pathname.endsWith('/consents')) {
      consentCount++;
      return Promise.resolve(reply({ accepted: true }));
    }
    if (pathname.endsWith('/import-batches'))
      return Promise.resolve(
        reply({ items: names.map(batch), page: 1, limit: 20, total: names.length }),
      );
    if (names.includes(batchId)) return Promise.resolve(reply(batch(batchId)));
    throw new Error('Unexpected test request: ' + pathname);
  });
  const service = createProductionReviewService('offline-ledger');
  const { result, rerender, unmount } = renderHook(
    ({ ledgerId }) =>
      useSessionState({
        identity: 'offline-test',
        ledgerId,
        createService: () => service,
        production: true,
      }),
    { initialProps: { ledgerId: 'offline-ledger' } },
  );
  const session = () => result.current;
  const step = (operation: () => void = () => undefined, ms = 0) =>
    act(async () => {
      operation();
      await vi.advanceTimersByTimeAsync(ms);
    });
  const initPage = (batchId?: string) =>
    session().initializePage(undefined, undefined, undefined, 'offline-ledger', false, batchId);
  return {
    errors,
    reads,
    readSignals,
    writes,
    session,
    step,
    initPage,
    unmount,
    switchLedger: () => rerender({ ledgerId: 'other-ledger' }),
    consentCount: () => consentCount,
    interrupt: (value: boolean) => {
      interrupted = value;
    },
    changeDocumentVersion: () => {
      contentVersion++;
    },
  };
}

/** 每格驗證失敗後的操作權限、檔案或表單，以及下一個實際讀取批次。 */
describe('T17c 讀取失敗交叉驗證', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearToken();
  });

  it.each(scenarios)(
    '$entry／$display／$status $code',
    async ({ entry, display, status, code }) => {
      const { errors, reads, writes, session, step, initPage, consentCount, interrupt } =
        harness(entry);
      const upload = entry === '上傳後讀取';
      const poll = entry === '輪詢';
      const written = entry === '寫入後讀取';
      const manual = entry === '手動重讀';
      const page = entry === '清單續辦' || entry === '網址載入';
      const expired = status === 404 || status === 410;
      const current = display === '同批' ? target : display === '另批' ? other : undefined;

      if (upload && display === '同批') {
        // 同一批仍可續傳的情境：第 1 檔已收，第 2 檔先遇到速率限制。
        interrupt(true);
        await step(() => session().panel.setFiles([documentFile(), draft]));
        await step(() => session().panel.submitFiles());
        interrupt(false);
      }
      if (current) {
        await step(() => session().panel.resumePanel(current));
        expect(session().view?.batch.id).toBe(current);
      }
      if (upload) {
        if (!session().panel.files.length)
          await step(() => session().panel.setFiles([documentFile()]));
      } else {
        await step(() => session().panel.setFiles([draft]));
      }
      if (entry === '清單續辦') {
        await step(() => initPage());
        expect(session().batches?.some(({ id }) => id === target)).toBe(true);
      }
      if (manual) {
        errors.push({ status: 503, code: 'INTERNAL_ERROR' });
        await step(() => session().panel.resumePanel(target));
        expect(session().panel.panelRefresh?.batchId).toBe(target);
      }
      if (poll) {
        const table = session().view!.documents[1]!;
        await step(() => session().columns(table, undefined, undefined, true));
        expect(session().dialog).toMatchObject({ kind: 'columns', data: columns });
      }
      const before = reads.length;
      const attempts = status === 409 ? (poll ? 9 : 3) : poll && status === 503 ? 3 : 1;
      errors.push(...Array.from({ length: attempts }, () => ({ status, code })));
      await step(
        () => {
          switch (entry) {
            case '上傳後讀取':
              session().panel.submitFiles();
              break;
            case '面板續辦':
              session().panel.resumePanel(target);
              break;
            case '手動重讀':
              session().panel.retryProgress();
              break;
            case '輪詢':
              break;
            case '寫入後讀取':
              session().apply(
                { kind: 'consent', documentId: document.id, revision: 'pdf-copy' },
                true,
                document,
              );
              break;
            case '清單續辦':
              session().resumePage(target);
              break;
            case '網址載入':
              initPage(target);
              break;
          }
        },
        poll ? (status === 409 || status === 503 ? 8000 : 2500) : 500,
      );
      expect(reads.slice(before)).toEqual(
        Array.from({ length: attempts }, () => ({ batchId: target, resume: page ? 'true' : null })),
      );
      expect(errors).toHaveLength(0);
      expect(session().busy).toBe(false);
      expect(session().view?.batch.id).toBe(expired && current === target ? undefined : current);
      expect(session().panel.files).toEqual(upload ? [] : [draft]);
      if (poll && expired) expect(session().dialog).toBeNull();
      if (poll && !expired)
        expect(session().dialog).toMatchObject({ kind: 'columns', data: columns });

      if (expired) {
        expect(session().panel.panelRefresh ?? session().pageRefresh).toBeNull();
        expect(session().panel.panelBlocked).toBe(false);
        expect(session().unavailable).toBe(false);
        if (page) {
          if (!session().batches) await step(() => session().loadBatches(1));
          expect(session().batches?.some(({ id }) => id === fallback)).toBe(true);
          await step(() => session().resumePage(fallback));
        } else {
          await step(() => session().panel.resumePanel(fallback));
        }
      } else if (page) {
        expect(session().pageRefresh).toMatchObject({ batchId: target, resume: true });
        await step(() => session().retryPageProgress());
      } else {
        expect(session().panel.panelRefresh).toMatchObject({
          batchId: target,
          source: poll ? 'poll' : 'panel',
        });
        expect(session().panel.panelBlocked).toBe(!poll);
        // 模態視窗開啟時仍可先套用欄位。此路徑選擇保留欄位資料後重讀。
        if (poll) await step(() => session().closeDialog());
        await step(() => session().panel.retryProgress());
      }
      expect(reads.slice(before + attempts)).toEqual([
        { batchId: expired ? fallback : target, resume: page ? 'true' : null },
      ]);
      expect(session().view?.batch.id).toBe(expired ? fallback : target);
      expect(session().panel.files).toEqual(upload ? [] : [draft]);
      expect(consentCount()).toBe(written ? 1 : 0);
      expect(writes).toHaveLength(upload ? (display === '同批' ? 3 : 1) : 0);
      if (upload && display === '同批') {
        expect(writes.map(({ batchId, name }) => [batchId, name])).toEqual([
          [target, '已送.pdf'],
          [target, draft.name],
          [target, draft.name],
        ]);
        expect(writes[1]?.key).toEqual(expect.any(String));
        expect(writes[2]?.key).toBe(writes[1]?.key);
      }
    },
  );

  it('連續 2 輪暫時衝突仍繼續讀，恢復後重新計數', async () => {
    const { errors, reads, session, step, changeDocumentVersion } = harness('輪詢');
    await step(() => session().panel.resumePanel(target));
    const conflict = { status: 409, code: 'IMPORT_VERSION_CONFLICT' };
    errors.push(
      ...Array.from({ length: 3 }, () => conflict),
      ...Array.from({ length: 3 }, () => ({ status: 409, code: 'IMPORT_SNAPSHOT_CHANGED' })),
    );
    for (const count of [4, 7]) {
      await step(undefined, count === 4 ? 3000 : 2500);
      expect(reads).toHaveLength(count);
      expect(session().panel.panelRefresh).toBeNull();
      expect(session().error).toBe('');
    }
    changeDocumentVersion();
    await step(undefined, 2000);
    expect(reads).toHaveLength(8);
    expect(session().view?.documents[0]?.contentVersion).toBe(2);
    errors.push(...Array.from({ length: 3 }, () => conflict));
    await step(undefined, 3000);
    expect(reads).toHaveLength(11);
    expect(session().panel.panelRefresh).toBeNull();
    expect(session().error).toBe('');
  });

  it.each(['離頁', '換帳本', '換批次'])('%s會取消等待中的輪詢重讀', async (change) => {
    const { errors, reads, readSignals, session, step, switchLedger, unmount } = harness('輪詢');
    await step(() => session().panel.resumePanel(target));
    errors.push({ status: 409, code: 'IMPORT_VERSION_CONFLICT' });
    await step(undefined, 2500);
    expect(session().panel.panelRefresh).toBeNull();
    expect(reads).toHaveLength(2);
    const signal = readSignals.at(-1);
    expect(signal?.aborted).toBe(false);
    await step(() => {
      if (change === '離頁') unmount();
      else if (change === '換帳本') switchLedger();
      else session().panel.resumePanel(fallback);
    });
    expect(signal?.aborted).toBe(true);
    await step(undefined, 8000);
    expect(reads.filter(({ batchId }) => batchId === target)).toHaveLength(2);
    if (change === '換批次') expect(reads.at(-1)?.batchId).toBe(fallback);
  });

  it.each([true, false])('文件改版時作廢面板或完整核對的補件視窗（面板=%s）', async (panel) => {
    const { session, step, changeDocumentVersion } = harness('輪詢');
    await step(() => session().panel.resumePanel(target));
    await step(() => session().setDialog({ kind: 'upload', document, panel, files: [draft] }));
    expect(session().dialog).toMatchObject({ kind: 'upload', document, files: [draft] });
    changeDocumentVersion();
    await step(undefined, 2500);
    expect(session().view?.documents[0]?.contentVersion).toBe(2);
    expect(session().dialog).toBeNull();
  });

  it('本機移除拒收檔與預覽更新版本都不會清除輪詢失敗', async () => {
    const { errors, reads, session, step } = harness('輪詢');
    await step(() => session().panel.resumePanel(target));
    errors.push(...Array.from({ length: 3 }, () => ({ status: 503, code: 'INTERNAL_ERROR' })));
    await step(undefined, 7500);
    expect(session().panel.panelRefresh?.source).toBe('poll');
    await step(() => session().panel.dismissRejected('rejected'));
    expect(session().panel.panelRefresh?.source).toBe('poll');
    await step(() => session().preview(document, 1, undefined, true));
    expect(session().view?.version).toBe('local-version');
    expect(session().panel.panelRefresh?.source).toBe('poll');
    const count = reads.length;
    await step(undefined, 7500);
    expect(reads).toHaveLength(count);
  });

  it.each([404, 410])('部分上傳的批次回 %i，只清除該次的檔案', async (status) => {
    const { errors, reads, session, step, interrupt } = harness();
    const unsubmitted = new File(['new'], '獨立新增.pdf', { type: 'application/pdf' });
    interrupt(true);
    await step(() => session().panel.setFiles([documentFile(), draft]));
    await step(() => session().panel.submitFiles());
    expect(session().panel.files).toEqual([draft]);
    await step(() => session().panel.setFiles([draft, unsubmitted]));
    errors.push({ status, code: 'IMPORT_BATCH_EXPIRED' });
    await step(() => session().panel.resumePanel(target));
    expect(session().panel.files).toEqual([unsubmitted]);
    expect(session().panel.sentNames).toEqual([]);
    expect(session().panel.panelBlocked).toBe(false);
    await step(() => session().panel.resumePanel(fallback));
    expect(reads.map(({ batchId }) => batchId)).toEqual([target, fallback]);
  });

  it('輪詢手動重讀再失敗時仍保留背景重讀及表單', async () => {
    const { errors, reads, session, step } = harness('輪詢');
    await step(() => session().panel.resumePanel(target));
    errors.push(...Array.from({ length: 3 }, () => ({ status: 503, code: 'INTERNAL_ERROR' })));
    await step(undefined, 7500);
    await step(() => session().columns(session().view!.documents[1]!, undefined, undefined, true));
    errors.push({ status: 503, code: 'INTERNAL_ERROR' });
    await step(() => session().panel.retryProgress());
    expect(session().dialog).toMatchObject({ kind: 'columns', data: columns });
    expect(session().panel.panelBlocked).toBe(false);
    expect(session().panel.panelRefresh?.source).toBe('poll');
    expect(reads.at(-1)?.batchId).toBe(target);
  });

  it('背景續辦清單確認批次失效時也解除該批的重讀鎖定', async () => {
    const { errors, reads, session, step } = harness();
    await step(() => session().panel.setFiles([draft]));
    errors.push({ status: 503, code: 'INTERNAL_ERROR' });
    await step(() => session().panel.resumePanel(target));
    expect(session().panel.panelBlocked).toBe(true);
    errors.push({ status: 410, code: 'IMPORT_BATCH_EXPIRED' });
    await step(() => session().panel.loadResumable());
    expect(session().panel.panelBlocked).toBe(false);
    expect(session().panel.files).toEqual([draft]);
    expect(session().panel.resumable.map(({ id }) => id)).toEqual([other, fallback]);
    await step(() => session().panel.resumePanel(fallback));
    expect(reads.at(-1)?.batchId).toBe(fallback);
  });
  it.each([false, true])('R4-%s 背景明細 404 解鎖，忽略較晚的 503', async (late) => {
    const { session, step, errors } = harness();
    await step(() => session().panel.setFiles([draft]));
    errors.push({ status: 503, code: 'INTERNAL_ERROR' });
    await step(() => session().panel.resumePanel(target));
    expect(session().panel.panelBlocked).toBe(true);
    const originalFetch = globalThis.fetch;
    let resolve!: (response: Response) => void;
    const delayed = new Promise<Response>((done) => {
      resolve = done;
    });
    let manualSignal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (late && path.endsWith('/target/reviews')) {
        manualSignal = init.signal;
        return delayed;
      }
      if (path.endsWith('/target')) return Promise.resolve(reply({ errorCode: 'NOT_FOUND' }, 404));
      return originalFetch(url, init);
    });
    if (late) await step(() => session().panel.retryProgress());
    await step(() => session().panel.loadResumable());
    expect(session().panel.panelBlocked).toBe(false);
    expect(session().panel.files).toEqual([draft]);
    if (late) {
      expect(manualSignal?.aborted).toBe(true);
      await step(() => resolve(reply({ errorCode: 'INTERNAL_ERROR' }, 503)));
      expect(session().panel.panelBlocked).toBe(false);
    }
    await step(() => session().panel.resumePanel(fallback));
    expect(session().panel.view?.batch.id).toBe(fallback);
  });
  it('R5-2 建立回應晚到且批次已失效，保留待送檔並建立新批', async () => {
    const { step, session } = harness();
    const baseline = globalThis.fetch;
    let releaseList!: (response: Response) => void;
    const listing = new Promise<Response>((resolve) => {
      releaseList = resolve;
    });
    let releaseCreate!: (response: Response) => void;
    const creation = new Promise<Response>((resolve) => {
      releaseCreate = resolve;
    });
    const createdKeys: (string | null)[] = [];
    const documents: { batchId: string; name: string }[] = [];
    const fresh = 'fresh';
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/import-batches')) {
        if (init.method !== 'POST') return listing;
        createdKeys.push(new Headers(init.headers).get('Idempotency-Key'));
        return createdKeys.length === 1 ? creation : Promise.resolve(reply(batch(fresh), 201));
      }
      if (pathname.endsWith('/target'))
        return Promise.resolve(reply({ errorCode: 'NOT_FOUND' }, 404));
      if (init.method === 'POST' && pathname.endsWith('/documents')) {
        const file = (init.body as FormData).get('file') as File;
        const batchId = pathname.split('/').at(-2)!;
        documents.push({ batchId, name: file.name });
        if (batchId === target) return Promise.resolve(reply({ errorCode: 'NOT_FOUND' }, 404));
      }
      return baseline(url, init);
    });
    await step(() => session().panel.loadResumable());
    await step(() => session().panel.setFiles([draft]));
    await step(() => session().panel.submitFiles());
    expect(createdKeys).toHaveLength(1);
    await step(() => releaseList(reply({ items: [batch(target)], page: 1, limit: 20, total: 1 })));
    await step(() => releaseCreate(reply(batch(target), 201)));
    expect(documents).toEqual([]);
    expect(session().panel.files).toEqual([draft]);
    expect(session().error).toContain('已到期');
    expect(session().busy).toBe(false);
    await step(() => session().panel.submitFiles());
    expect(createdKeys).toHaveLength(2);
    expect(createdKeys[0]).toEqual(expect.any(String));
    expect(createdKeys[1]).toEqual(expect.any(String));
    expect(createdKeys[0]).not.toBe(createdKeys[1]);
    expect(documents).toEqual([{ batchId: fresh, name: draft.name }]);
    expect(session().panel.view?.batch.id).toBe(fresh);
  });
});

function documentFile() {
  return new File(['uploaded'], '已送.pdf', { type: 'application/pdf' });
}

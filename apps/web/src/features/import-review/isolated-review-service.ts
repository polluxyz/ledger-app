/** 使用同源的隔離測試代理。測試身分和預覽資料只存在記憶體。 */
import { ApiError } from '../../lib/api-client';
import {
  INITIAL_SCOPE,
  type CreateReviewService,
  type ReviewBatch,
  type ReviewDocument,
  type ReviewScope,
  type ReviewView,
} from './review-service';

const path = '/test-api/ledgers/3dda6fdf-2263-4cc2-9448-cdd5d77eacfa/import-batches';
const formats: Readonly<Record<string, string>> = {
  pdf: 'PDF',
  png: 'IMAGE',
  jpg: 'IMAGE',
  jpeg: 'IMAGE',
  webp: 'IMAGE',
  csv: 'CSV',
  json: 'JSON',
  xlsx: 'XLSX',
};
interface StagingBatch {
  id: string;
  version: number;
  counts?: { drafts: number };
  expiringDraftCount?: number;
}

class IsolatedRequestError extends ApiError {
  constructor(
    readonly status: number,
    message: string,
    errorCode = '',
  ) {
    super(status, errorCode, message);
  }
}

function batchView(batch: StagingBatch): ReviewBatch {
  return {
    id: batch.id,
    title: `匯入批次 ${batch.id.slice(0, 8)}`,
    pending: batch.counts?.drafts ?? 0,
    expiryNotice: batch.expiringDraftCount ? `${batch.expiringDraftCount} 筆草稿即將到期` : null,
  };
}

export const createIsolatedReviewService: CreateReviewService = (identity) => {
  const viewer = crypto.randomUUID();
  const rejected = new Map<string, ReviewDocument[]>();
  async function request<T>(
    suffix: string,
    signal: AbortSignal,
    body?: object,
    extra?: HeadersInit,
  ): Promise<T> {
    const headers = new Headers(extra);
    headers.set('X-Import-Test-Identity', identity === '甲' ? 'a' : identity === '乙' ? 'b' : '');
    const form = body instanceof FormData;
    if (body && !form) headers.set('Content-Type', 'application/json');
    const response = await fetch(path + suffix, {
      method: body ? 'POST' : 'GET',
      signal,
      headers,
      body: form ? body : body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
        errorCode?: string;
      };
      throw new IsolatedRequestError(
        response.status,
        payload.message ?? '無法連線至隔離匯入服務',
        payload.errorCode,
      );
    }
    return (await response.json()) as T;
  }

  function operate<T>(batchId: string, scope: ReviewScope, signal: AbortSignal, operation: object) {
    return request<T>(`/${batchId}/desktop-review`, signal, {
      command: { viewer, scope, operation },
    });
  }

  async function readView(
    batchId: string,
    scope: ReviewScope,
    signal: AbortSignal,
    operation: object,
  ) {
    const view = await operate<ReviewView>(batchId, scope, signal, operation);
    return { ...view, documents: [...view.documents, ...(rejected.get(batchId) ?? [])] };
  }

  return {
    async list(signal) {
      const batches: ReviewBatch[] = [];
      for (let page = 1; ; page++) {
        const { items, total } = await request<{ items: StagingBatch[]; total: number }>(
          `?page=${page}&limit=100`,
          signal,
        );
        const details = await Promise.all(
          items.map(({ id }) => request<StagingBatch>(`/${id}`, signal)),
        );
        batches.push(...details.map(batchView));
        if (batches.length >= total || !items.length) return batches;
      }
    },
    async upload(files, signal) {
      const batch = await request<StagingBatch>(
        '',
        signal,
        {},
        { 'Idempotency-Key': crypto.randomUUID() },
      );
      let { version } = batch;
      const errors: ReviewDocument[] = [];
      for (const file of files) {
        const type = formats[file.name.split('.').at(-1)?.toLowerCase() ?? ''];
        try {
          if (!type) throw new IsolatedRequestError(415, '不支援這種檔案格式');
          const body = new FormData();
          body.set('sourceType', type);
          body.set('file', file);
          const result = await request<{ version: number }>(
            `/${batch.id}/documents`,
            signal,
            body,
            {
              'Idempotency-Key': crypto.randomUUID(),
              'Import-Batch-Version': String(version),
            },
          );
          version = result.version;
        } catch (error) {
          if (
            !(error instanceof IsolatedRequestError) ||
            ![400, 413, 415, 422].includes(error.status)
          )
            throw error;
          errors.push({
            id: crypto.randomUUID(),
            name: file.name,
            state: 'failed',
            pageCount: 0,
            draftCount: 0,
            exclusion: null,
            error: error.message,
          });
        }
      }
      if (errors.length) rejected.set(batch.id, errors);
      await operate(batch.id, INITIAL_SCOPE, signal, { kind: 'process' });
      return batchView(batch);
    },
    review: ({ batchId, scope, signal }) => readView(batchId, scope, signal, { kind: 'review' }),
    resume: ({ batchId, scope, signal }) => readView(batchId, scope, signal, { kind: 'resume' }),
    apply: ({ batchId, scope, signal, version }, action) =>
      readView(batchId, scope, signal, { kind: 'apply', version, action }),
    preview: ({ batchId, scope, signal, version, documentId }, page, change) =>
      operate(batchId, scope, signal, { kind: 'preview', version, documentId, page, change }),
    columns: ({ batchId, scope, signal, version, documentId }, suggestRevision, worksheet) =>
      operate(batchId, scope, signal, {
        kind: 'columns',
        version,
        documentId,
        suggestRevision,
        ...worksheet,
      }),
    matching: ({ batchId, scope, signal, version }) =>
      operate(batchId, scope, signal, { kind: 'matching', version }),
    confirmation: ({ batchId, scope, signal, version }) =>
      operate(batchId, scope, signal, { kind: 'confirmation', version }),
  };
};

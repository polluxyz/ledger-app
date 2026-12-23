/** 使用正式帳本路徑與登入憑證。核對、金額與操作資格由服務判定。 */
import { ApiError, apiRequest } from '../../lib/api-client';
import { ErrorCode } from '@ledger/shared';
import { toUserMessage } from '../../lib/error-messages';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import type {
  ConfirmationDetail,
  ConfirmationRecord,
  ImportSource,
  Page,
  PostingApproval,
  PostingResult,
  PostingSummary,
  UndoPreview,
  UndoResult,
} from './import-accounting';
import {
  REVIEW_FILTERS,
  type ColumnPreview,
  type DocumentPreview,
  type MatchingPreview,
  type ProductionReviewService,
  type ReviewBatch,
  type ReviewDocument,
  type ReviewScope,
  type ReviewView,
} from './review-service';

const PAGE_SIZE = 20;
const formats = new Map(
  Object.entries({
    pdf: 'PDF',
    png: 'IMAGE',
    jpg: 'IMAGE',
    jpeg: 'IMAGE',
    webp: 'IMAGE',
    csv: 'CSV',
    json: 'JSON',
    xlsx: 'XLSX',
  }),
);

function sourceType(file: File) {
  return formats.get(file.name.split('.').at(-1)?.toLowerCase() ?? '');
}

export function isSupportedImportFile(file: File) {
  return Boolean(sourceType(file));
}

interface StagingBatch {
  id: string;
  version: number;
  counts?: { drafts: number };
  expiringDraftCount?: number;
  nextDraftExpiryAt?: number | null;
}

interface UploadAttempt {
  files: File[];
  createKey: string;
  fileKeys: string[];
  batch?: StagingBatch;
  nextFile: number;
  errors: ReviewDocument[];
}

const ledgerPath = (ledgerId: string) => `/ledgers/${encodeURIComponent(ledgerId)}`;
const query = (page: number, limit = PAGE_SIZE) => `?page=${page}&limit=${limit}`;

function read<T>(path: string, signal: AbortSignal) {
  return apiRequest<T>(path, { signal, cache: 'no-store' });
}

export type ImportCapability =
  'open' | 'not-open' | 'login-required' | 'ledger-unavailable' | 'unreachable';

export function isImportNotOpen(error: unknown): boolean {
  return error instanceof ApiError && error.errorCode === ErrorCode.IMPORT_NOT_OPEN;
}

/** 區分匯入停用、登入失效、帳本失權及無法連線。 */
export async function probeImport(
  ledgerId: string,
  signal: AbortSignal,
): Promise<ImportCapability> {
  const path = ledgerPath(ledgerId);
  try {
    const batches = await read<Page<StagingBatch>>(`${path}/import-batches${query(1, 1)}`, signal);
    if (!Array.isArray(batches?.items)) return 'unreachable';
    const history = await read<Page<ConfirmationRecord>>(
      `${path}/import-confirmations${query(1, 1)}`,
      signal,
    );
    return Array.isArray(history?.items) ? 'open' : 'unreachable';
  } catch (error) {
    if (isImportNotOpen(error)) return 'not-open';
    if (error instanceof ApiError && error.statusCode === 401) return 'login-required';
    if (error instanceof ApiError && [403, 404].includes(error.statusCode))
      return 'ledger-unavailable';
    return 'unreachable';
  }
}

export function importSources(ledgerId: string, transactionId: string, signal: AbortSignal) {
  return read<ImportSource[]>(
    `${ledgerPath(ledgerId)}/transactions/${encodeURIComponent(transactionId)}/import-sources`,
    signal,
  );
}

function batchView(batch: StagingBatch): ReviewBatch {
  return {
    id: batch.id,
    title: `匯入批次 ${batch.id.slice(0, 8)}`,
    pending: batch.counts?.drafts ?? 0,
    expiryNotice: batch.expiringDraftCount ? `${batch.expiringDraftCount} 筆草稿即將到期` : null,
    ...(batch.nextDraftExpiryAt !== undefined
      ? { nextDraftExpiryAt: batch.nextDraftExpiryAt }
      : {}),
  };
}

export function createProductionReviewService(ledgerId: string): ProductionReviewService {
  const ledger = ledgerPath(ledgerId);
  const batches = `${ledger}/import-batches`;
  const batchPath = (id: string) => `${batches}/${encodeURIComponent(id)}`;
  const docs = (batch: string, doc: string) =>
    `${batchPath(batch)}/documents/${encodeURIComponent(doc)}`;
  const rejected = new Map<string, ReviewDocument[]>();
  const expiryNotices = new Map<string, ReviewBatch['expiryNotice']>();
  let upload: UploadAttempt | undefined;
  let documentAttempt:
    { scope: string; file?: File; key: string; version: number; applied: boolean } | undefined;

  function discardUpload() {
    upload = undefined;
    documentAttempt = undefined;
  }

  function send<T>(path: string, body: unknown, signal: AbortSignal, idempotencyKey?: string) {
    return apiRequest<T>(path, { method: 'POST', body, signal, cache: 'no-store', idempotencyKey });
  }

  function withRejected(view: ReviewView): ReviewView {
    const failures = rejected.get(view.batch.id);
    return {
      ...view,
      batch: {
        ...view.batch,
        expiryNotice: view.batch.expiryNotice ?? expiryNotices.get(view.batch.id) ?? null,
      },
      documents: failures?.length ? [...view.documents, ...failures] : view.documents,
    };
  }

  function readView(batchId: string, scope: ReviewScope, signal: AbortSignal, resume = false) {
    const params = new URLSearchParams({ filter: scope.filter, page: String(scope.page) });
    if (scope.documentId) params.set('documentId', scope.documentId);
    if (resume) params.set('resume', 'true');
    return read<ReviewView>(`${batchPath(batchId)}/reviews?${params}`, signal).then((view) => {
      if (view.batch.id !== batchId) throw new Error('匯入批次不符，請重新讀取。');
      return withRejected(view);
    });
  }

  async function listPage(page: number, signal: AbortSignal) {
    const result = await read<Page<StagingBatch>>(batches + query(page), signal);
    const items = await Promise.all(
      result.items.map(async ({ id }) => {
        try {
          const item = batchView(await read<StagingBatch>(batchPath(id), signal));
          signal.throwIfAborted();
          expiryNotices.set(id, item.expiryNotice);
          return item;
        } catch (error) {
          // 列表與明細之間，單批可能剛好到期。
          if (!(error instanceof ApiError) || ![404, 410].includes(error.statusCode)) throw error;
          return null;
        }
      }),
    );
    return { ...result, items: items.filter((item) => item !== null) };
  }

  function documentForm(file: File, documentId?: string) {
    const type = sourceType(file);
    if (!type) throw new ApiError(415, 'IMPORT_FORMAT', '不支援這種檔案格式。');
    const body = new FormData();
    body.set('sourceType', type);
    body.set('file', file);
    if (documentId) body.set('documentId', documentId);
    return body;
  }

  async function changeDocument(
    batchId: string,
    doc: ReviewDocument,
    scope: ReviewScope,
    signal: AbortSignal,
    file?: File,
  ) {
    if (doc.contentVersion === undefined) return readView(batchId, scope, signal);
    const path = file ? `${batchPath(batchId)}/documents` : `${docs(batchId, doc.id)}/retries`;
    const signature = JSON.stringify([path, doc.id, doc.contentVersion]);
    // 回應遺失時沿用原批次版本。重新取得版本會改變同一個請求的內容。
    if (documentAttempt?.scope !== signature || documentAttempt.file !== file) {
      const { version } = await read<StagingBatch>(batchPath(batchId), signal);
      signal.throwIfAborted();
      documentAttempt = {
        scope: signature,
        file,
        version,
        key: createIdempotencyKey(),
        applied: false,
      };
    }
    const attempt = documentAttempt;
    try {
      if (!attempt.applied) {
        signal.throwIfAborted();
        await apiRequest(path, {
          method: 'POST',
          body: file ? documentForm(file, doc.id) : {},
          signal,
          cache: 'no-store',
          idempotencyKey: attempt.key,
          importBatchVersion: attempt.version,
          importDocumentVersion: doc.contentVersion,
        });
        attempt.applied = true;
      }
      signal.throwIfAborted();
      const next = await readView(batchId, scope, signal);
      documentAttempt = undefined;
      return next;
    } catch (error) {
      if (error instanceof ApiError && error.statusCode < 500) documentAttempt = undefined;
      throw error;
    }
  }

  return {
    listPage,
    async list(signal) {
      return (await listPage(1, signal)).items;
    },
    async upload(files, signal, onBatch) {
      if (
        !upload ||
        files.length !== upload.files.length ||
        files.some((file, index) => upload?.files[index] !== file)
      ) {
        upload = {
          files: [...files],
          createKey: createIdempotencyKey(),
          fileKeys: files.map(() => createIdempotencyKey()),
          nextFile: 0,
          errors: [],
        };
      }
      const attempt = upload;
      try {
        const batch = (attempt.batch ??= await send<StagingBatch>(
          batches,
          {},
          signal,
          attempt.createKey,
        ));
        signal.throwIfAborted();
        onBatch?.(batch.id);
        for (; attempt.nextFile < attempt.files.length; attempt.nextFile++) {
          signal.throwIfAborted();
          const file = attempt.files[attempt.nextFile]!;
          try {
            const result = await apiRequest<{ version: number }>(
              `${batchPath(batch.id)}/documents`,
              {
                method: 'POST',
                body: documentForm(file),
                signal,
                cache: 'no-store',
                importBatchVersion: batch.version,
                idempotencyKey: attempt.fileKeys[attempt.nextFile],
              },
            );
            batch.version = result.version;
          } catch (error) {
            if (!(error instanceof ApiError) || ![400, 413, 415, 422].includes(error.statusCode))
              throw error;
            attempt.errors.push({
              id: attempt.fileKeys[attempt.nextFile]!,
              name: file.name,
              state: 'failed',
              pageCount: 0,
              draftCount: 0,
              exclusion: null,
              error: toUserMessage(error),
            });
          }
        }
        signal.throwIfAborted();
        if (attempt.errors.length) rejected.set(batch.id, attempt.errors);
        return batchView(batch);
      } catch (error) {
        if (error instanceof ApiError && error.statusCode < 500) upload = undefined;
        throw error;
      }
    },
    discardUpload,
    clearSession() {
      discardUpload();
      rejected.clear();
      expiryNotices.clear();
    },
    review: ({ batchId, scope, signal }) => readView(batchId, scope, signal),
    resume: ({ batchId, scope, signal }) => readView(batchId, scope, signal, true),
    retry: ({ batchId, scope, signal }, doc) => changeDocument(batchId, doc, scope, signal),
    replace: ({ batchId, scope, signal }, doc, file) =>
      changeDocument(batchId, doc, scope, signal, file),
    async apply({ batchId, scope, signal, version }, action) {
      const base = batchPath(batchId);
      const body = { scope, version, action };
      if (action.kind === 'consent' || action.kind === 'decline') {
        await send(
          `${docs(batchId, action.documentId)}/consents`,
          {
            purpose: 'PAGE_RECOGNITION',
            revision: action.revision,
            consent: action.kind === 'consent',
            reviewedPages: action.reviewedPages ?? [],
          },
          signal,
        );
        return readView(batchId, scope, signal);
      }
      if (action.kind === 'applyColumns') {
        const { documentId, ...columnAction } = action;
        await send(`${docs(batchId, documentId)}/columns`, { action: columnAction }, signal);
        return readView(batchId, scope, signal);
      }
      const endpoint =
        action.kind === 'match'
          ? 'matching'
          : action.kind.startsWith('select') || action.kind === 'clearScope'
            ? 'selections'
            : 'decisions';
      const next = await send<ReviewView>(`${base}/${endpoint}`, body, signal);
      // 收據決定可能改變整組草稿。重讀目前範圍及最新的確認版本。
      if (action.kind === 'receipt' || action.kind === 'correctRow') {
        return readView(batchId, scope, signal);
      }
      return withRejected(next);
    },
    preview({ batchId, signal, documentId }, page, change) {
      const path = docs(batchId, documentId);
      return change
        ? send<DocumentPreview>(`${path}/redactions`, { page, change }, signal)
        : read<DocumentPreview>(
            `${path}/pages?${new URLSearchParams({ page: String(page) })}`,
            signal,
          );
    },
    columns({ batchId, signal, documentId }, suggestRevision, worksheet) {
      const path = `${docs(batchId, documentId)}/columns`;
      if (suggestRevision)
        return send<ColumnPreview>(
          path,
          {
            action: {
              kind: 'suggest',
              purpose: 'TABLE_COLUMNS',
              consent: true,
              revision: suggestRevision,
            },
          },
          signal,
        );
      const params = worksheet
        ? `?${new URLSearchParams({ sheet: worksheet.sheet, headerRow: String(worksheet.headerRow) })}`
        : '';
      return read<ColumnPreview>(path + params, signal);
    },
    matching({ batchId, scope, signal, version }) {
      const params = new URLSearchParams({
        filter: scope.filter,
        page: String(scope.page),
        version,
      });
      if (scope.documentId) params.set('documentId', scope.documentId);
      return read<MatchingPreview>(`${batchPath(batchId)}/matching?${params}`, signal);
    },
    async confirmation({ batchId, scope, signal, coreVersion }) {
      if (!coreVersion) throw new ApiError(409, 'IMPORT_VERSION_CONFLICT', '請重新讀取審核版本。');
      const { approval, summary } = await send<{
        approval: PostingApproval;
        summary: PostingSummary;
      }>(`${batchPath(batchId)}/confirmation-previews`, coreVersion, signal);
      const { counts } = summary;
      return {
        scope: REVIEW_FILTERS[scope.filter],
        selected: counts.drafts,
        remaining: counts.remainingDrafts,
        sourceRows: counts.sourceRows,
        drafts: counts.drafts,
        expected: counts.plannedEntries,
        links: counts.linkOnly,
        totals: [],
        accounts: summary.proposals
          .filter(({ kind }) => kind === 'ACCOUNT')
          .map(({ name }) => name),
        categories: summary.proposals
          .filter(({ kind }) => kind === 'CATEGORY')
          .map(({ name }) => name),
        approval,
        posting: summary,
      };
    },
    post: (batchId, approval, key, resume, signal) =>
      send<PostingResult>(
        `${batchPath(batchId)}/confirmations`,
        { ...approval, confirmed: true, ...(resume ? { resume: true } : {}) },
        signal,
        key,
      ),
    history: (page, signal) =>
      read<Page<ConfirmationRecord>>(`${ledger}/import-confirmations${query(page)}`, signal),
    record: (batchId, confirmationId, signal) =>
      read<ConfirmationDetail>(
        `${batchPath(batchId)}/confirmations/${encodeURIComponent(confirmationId)}`,
        signal,
      ),
    undoPreview: (batchId, confirmationId, signal, groupIds) =>
      send<UndoPreview>(
        `${batchPath(batchId)}/undo-previews`,
        { confirmationId, ...(groupIds ? { groupIds } : {}) },
        signal,
      ),
    undo: (batchId, approval, key, signal) =>
      send<UndoResult>(
        `${batchPath(batchId)}/undos`,
        { ...approval, confirmed: true },
        signal,
        key,
      ),
    undoRecord: (batchId, undoId, signal) =>
      read<UndoResult>(`${batchPath(batchId)}/undos/${encodeURIComponent(undoId)}`, signal),
  };
}

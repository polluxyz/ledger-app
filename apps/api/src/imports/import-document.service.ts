/** 只將逐頁核可的副本交給明確注入的辨識能力。 */
import { randomUUID } from 'node:crypto';
import { AppException } from '../common/exceptions/app.exception';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import type { PrismaService } from '../prisma/prisma.service';
import type { decodeImportFile } from './import-decode';
import { ImportPreview, type ImportPreviewCopy } from './import-preview';
import { recognizerTimeoutMs } from '../claude-cli/import-recognizer-wire';
import {
  IMPORT_RECOGNITION_MODEL,
  ImportRecognitionFailure,
  ImportRecognitionTurn,
  hasRecognitionDeadline,
  waitUnlessAborted,
  type OfflineRecognitionAuthorization,
} from './import-recognition';
import { claimRecognition, prepareRecognitionDocument } from './import-recognizer-delivery';
import { taiwanDay } from './import-recognition-day';
import type { ImportRecognizerClient, ImportRecognizerSlot } from './import-recognizer-client';
import { importPreviewPixels } from './import-preview-pixels';
import type { RedactionRectangle } from './import-preview-image';
import type {
  DocumentTurn,
  ImportStagingService,
  OfflineProcessor,
  PublicationGuard,
} from './import-staging.service';
import { convertImportTable, readLocalImportTable } from './import-table';
import {
  type DocumentScope,
  type BatchScope,
  type ImportJob,
  type ImportPage,
  type Mutation,
  type OwnerScope,
  type StagedRecognitionDocument,
  type RecognitionBatchSize,
} from './import-staging.types';

/** 單次只交付一頁像素。替身無法從參數取得原檔、帳本或使用者。 */
export type OfflineDocumentRecognizer = (
  input: {
    png: Buffer;
    page: number;
    signal: AbortSignal;
  } & typeof IMPORT_RECOGNITION_MODEL,
) => ImportPage | Promise<ImportPage>;

/** 合送只交付本次的頁碼、像素和中止訊號。 */
export type OfflineDocumentBatchRecognizer = (
  input: {
    pages: { page: number; png: Buffer }[];
    signal: AbortSignal;
  } & typeof IMPORT_RECOGNITION_MODEL,
) => ImportPage[] | Promise<ImportPage[]>;

interface DocumentReview {
  interrupted?: boolean;
  scope: DocumentScope;
  contentVersion: number;
  preview?: ImportPreview;
  approved?: {
    version: string;
    stillAuthorized?: OfflineRecognitionAuthorization;
    stop: AbortController;
    plan?: {
      firstPage: number;
      sizes: readonly RecognitionBatchSize[];
      maxPages: RecognitionBatchSize;
    };
  };
  expiry: NodeJS.Timeout;
  offset: number;
}

interface ProviderErrorReport {
  scope: DocumentScope;
  report: (error: unknown) => void;
}

function documentKey(scope: DocumentScope): string {
  return JSON.stringify([scope.uploaderId, scope.ledgerId, scope.batchId, scope.documentId]);
}

function accessLost(error: unknown): boolean {
  return (
    error instanceof AppException &&
    ['FORBIDDEN', 'NOT_FOUND', 'LEDGER_ARCHIVED'].includes(error.errorCode)
  );
}

// 第 1 版實機驗過 1、2 頁。保留暫存原值供扣頁前比對，不讓舊文件以 4 頁送件。
function deliveryLimit(stored: RecognitionBatchSize): 1 | 2 {
  return stored === 1 ? 1 : 2;
}

/** 從剩餘頁數與每次上限排定呼叫順序。 */
function planCalls(remaining: number, maxPages: RecognitionBatchSize): RecognitionBatchSize[] {
  const calls: RecognitionBatchSize[] = [];
  for (const size of [2, 1] as const) {
    if (size > deliveryLimit(maxPages)) continue;
    while (remaining >= size) {
      calls.push(size);
      remaining -= size;
    }
  }
  return calls;
}

/** S2 核對欄位和金額。此處再核對副本中的頁碼與圖片座標。 */
function validatePage(
  result: ImportPage,
  expected: number,
  pages: readonly Buffer[],
  offset: number,
) {
  if (result?.page !== expected || result.proposals?.length || !Array.isArray(result.rows)) {
    throw new Error('辨識頁次或資料形狀不符');
  }
  for (const row of result.rows) {
    if (!row.positions.some((position) => 'page' in position && position.page === expected))
      throw new Error('辨識列缺少本頁位置');
    for (const position of row.positions) {
      if ('sheet' in position || !Number.isSafeInteger(position.page) || position.page > expected) {
        throw new Error('辨識位置超出已處理頁面');
      }
      const png = pages[position.page - offset - 1];
      if (
        !png ||
        ('region' in position &&
          (position.region.x + position.region.width > png.readUInt32BE(16) ||
            position.region.y + position.region.height > png.readUInt32BE(20)))
      ) {
        throw new Error('辨識位置超出核可副本');
      }
    }
  }
  if (result.drafts?.some((draft) => draft.matches || draft.candidateGroups || draft.draftId)) {
    throw new Error('辨識結果含後續配對或編輯欄位');
  }
}

/** 先核對整次回覆，再將來源列與草稿的列序加上暫存偏移。 */
function convertBatchPages(
  result: ImportPage[],
  firstPage: number,
  copies: readonly Buffer[],
  rowsDone: number,
): ImportPage[] {
  if (!Array.isArray(result) || result.length !== copies.length) throw new Error('辨識頁數不符');
  let rowCount = 0;
  for (const [index, page] of result.entries()) {
    validatePage(page, firstPage + index, copies, firstPage - 1);
    for (const row of page.rows) {
      if (row.ordinal !== ++rowCount) throw new Error('辨識列序不連續');
    }
  }
  // 提案及配對欄位由 validatePage 拒絕，允許的列序只在來源列及草稿。
  const converted = structuredClone(result);
  for (const page of converted) {
    for (const row of page.rows) row.ordinal += rowsDone;
    for (const draft of page.drafts ?? []) {
      if (!Array.isArray(draft.rowOrdinals)) throw new Error('辨識草稿缺少列序');
      draft.rowOrdinals = Array.from(draft.rowOrdinals, (ordinal) => {
        if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > rowCount)
          throw new Error('辨識草稿引用本次以外的列');
        return ordinal + rowsDone;
      });
    }
  }
  return converted;
}

/** 審核暫存在程序內，用量與進度由暫存執行緒保存。 */
export class ImportDocumentService {
  private readonly reviews = new Map<string, DocumentReview>();
  private closed = false;

  constructor(
    private readonly staging: ImportStagingService,
    private readonly prisma: PrismaService,
    private readonly recognize: OfflineDocumentRecognizer | undefined,
    private readonly dailyPageLimit: number,
    private readonly clock: () => number,
    private readonly decode?: (
      input: unknown,
      expiresAt: number,
    ) => ReturnType<typeof decodeImportFile>,
    private readonly recognizeBatch?: OfflineDocumentBatchRecognizer,
    private readonly turn = new ImportRecognitionTurn(),
    // T14 需要固定對照組與部分送件。正式審核由伺服器排定頁數。
    private readonly trialPlan = false,
    private readonly recognizer?: ImportRecognizerClient,
  ) {}

  async usage(scope: OwnerScope): Promise<number> {
    return this.staging.recognitionUsage(scope);
  }

  async preview(scope: DocumentScope, initialize = false): Promise<ImportPreviewCopy | undefined> {
    if (initialize && !(await this.reviewFor(scope))) {
      const document = await this.document(scope);
      if (
        !this.closed &&
        document &&
        ['QUEUED', 'PAUSED'].includes(document.status) &&
        document.expiresAt > this.clock() &&
        !this.reviews.has(documentKey(scope))
      ) {
        this.createReview({ ...scope, contentVersion: document.contentVersion }, document);
      }
    }
    return this.withPixels(scope, async (review) => {
      const copy = await review.preview?.preview(scope);
      if (copy && (await this.reviewFor(scope))?.review === review) return copy;
    });
  }

  revokeConsent(scope: DocumentScope): void {
    const review = this.reviews.get(documentKey(scope));
    if (review) {
      review.approved?.stop.abort();
      review.approved = undefined;
      review.preview?.revokeConsent();
    }
  }

  hasApproval(scope: DocumentScope, version: string): boolean {
    const review = this.reviews.get(documentKey(scope));
    return review?.approved !== undefined && review.approved.version === version;
  }

  interruptApproval(scope: DocumentScope, version: string, contentVersion: number): void {
    const review = this.reviews.get(documentKey(scope));
    if (review?.contentVersion !== contentVersion || review.approved?.version !== version) return;
    // 保留舊頁碼，讓排程內的遮蔽操作能修改使用者當時看見的那一頁。
    review.interrupted = true;
    this.revokeConsent(scope);
  }

  async advanceInterruptedPreview(scope: DocumentScope): Promise<number | undefined> {
    if (!this.reviews.get(documentKey(scope))?.interrupted) return;
    const state = await this.reviewFor(scope);
    if (!state?.review.interrupted) return;
    const { review, document } = state;
    const skipped = document.pagesDone - review.offset;
    review.preview?.skipPublishedPages(skipped);
    review.offset = document.pagesDone;
    review.interrupted = false;
    return skipped;
  }

  /** 遮蔽或撤回已換版。頁碼也沒變時，使用者可直接檢查並同意，不必重開預覽。 */
  private settleInterruption(review: DocumentReview, document: StagedRecognitionDocument): void {
    if (document.pagesDone === review.offset) review.interrupted = false;
  }

  async setRedactions(
    scope: DocumentScope,
    pageIndex: number,
    rectangles: readonly RedactionRectangle[],
    version?: string,
  ): Promise<boolean> {
    return (
      (await this.withPixels(scope, (review, document) => {
        if (version !== undefined && review.preview?.version !== version) return false;
        review.approved?.stop.abort();
        review.approved = undefined;
        const changed = review.preview?.setRedactions(scope, pageIndex, rectangles) ?? false;
        if (changed) this.settleInterruption(review, document);
        return changed;
      })) ?? false
    );
  }

  /** 確認所有頁後才重新排入辨識。原有 PAUSED 狀態也用於等候核可。 */
  async confirm(
    scope: DocumentScope,
    version: string,
    reviewedPages: readonly number[],
    consent: boolean,
    stillAuthorized?: OfflineRecognitionAuthorization,
    callPlan?: readonly number[],
  ): Promise<boolean> {
    if (consent === false) {
      const state = await this.reviewFor(scope);
      if (state) {
        const { review, document } = state;
        review.approved?.stop.abort();
        review.approved = undefined;
        review.preview?.confirm(scope, version, [], false);
        this.settleInterruption(review, document);
      }
      return false;
    }
    // 呼叫者可能在驗權期間改動陣列。核可須綁定呼叫當下的頁數及頁次。
    const suppliedPlan: unknown = callPlan;
    if (suppliedPlan !== undefined && !Array.isArray(suppliedPlan)) return false;
    const sizes = callPlan && [...callPlan];
    if (sizes && !this.trialPlan) return false;
    const suppliedReview: unknown = reviewedPages;
    const reviewed = Array.isArray(suppliedReview) ? [...reviewedPages] : [];
    return (
      (await this.withPixels(scope, (review, document) =>
        this.approve(scope, review, document, version, reviewed, stillAuthorized, sizes),
      )) ?? false
    );
  }

  private async approve(
    scope: DocumentScope,
    review: DocumentReview,
    document: StagedRecognitionDocument,
    version: string,
    reviewed: readonly number[],
    stillAuthorized?: OfflineRecognitionAuthorization,
    sizes?: readonly number[],
  ): Promise<boolean> {
    if (review.interrupted) return false;
    if (
      this.reviews.get(documentKey(scope)) !== review ||
      document.contentVersion !== review.contentVersion
    ) {
      return false;
    }
    const { recognitionMaxPages: maxPages, pageCount, pagesDone } = document;
    if (
      this.recognizer &&
      (!this.recognizer.available() || !hasRecognitionDeadline(stillAuthorized))
    )
      return false;
    const remaining = pageCount - pagesDone;
    const plan =
      sizes ??
      ((this.recognizer || this.recognizeBatch) && !this.trialPlan
        ? planCalls(remaining, maxPages)
        : undefined);
    const validPlan =
      plan?.length &&
      plan.every(
        (size): size is RecognitionBatchSize =>
          (size === 1 || size === 2 || size === 4) && size <= maxPages,
      );
    if (
      plan &&
      ((!this.recognizer && !this.recognizeBatch) ||
        !validPlan ||
        plan.reduce((sum, size) => sum + size, 0) > remaining)
    )
      return false;
    if ((!plan && !this.recognize) || document.status === 'PROCESSING') return false;
    review.approved?.stop.abort();
    review.approved = undefined;
    if (!review.preview?.confirm(scope, version, reviewed, true)) return false;
    const approved = {
      version,
      stillAuthorized,
      stop: new AbortController(),
      plan: validPlan ? { sizes: plan, firstPage: pagesDone + 1, maxPages } : undefined,
    };
    review.approved = approved;
    try {
      await this.resume(scope);
      return review.approved === approved;
    } catch (error) {
      if (review.approved === approved) review.approved = undefined;
      throw error;
    }
  }

  /** 額度恢復或重啟後由伺服器明確續辦。遺失核可時先重建預覽。 */
  async resume(scope: DocumentScope): Promise<void> {
    const document = await this.document(scope);
    if (!document || (document.sourceType !== 'PDF' && document.sourceType !== 'IMAGE')) return;
    if (document.status !== 'PAUSED' && document.status !== 'FAILED') return;
    const { version } = (await this.staging.batch(scope)) as { version: number };
    await this.staging.mutate(
      { action: 'retry', scope, version, documentVersion: document.contentVersion },
      randomUUID(),
    );
  }

  /** 取消走 S2 的原操作，成功後同步移除記憶體中的預覽。 */
  async cancel(
    mutation:
      | Extract<Mutation, { action: 'removeBatch' }>
      | {
          action: 'cancel';
          scope: DocumentScope;
          version: number;
          documentVersion: number;
        },
    key: string,
  ): Promise<unknown> {
    const result = await this.staging.mutate(mutation, key);
    for (const [id, { scope, contentVersion }] of this.reviews) {
      if (
        scope.uploaderId === mutation.scope.uploaderId &&
        scope.ledgerId === mutation.scope.ledgerId &&
        scope.batchId === mutation.scope.batchId &&
        (mutation.action === 'removeBatch' ||
          (scope.documentId === mutation.scope.documentId &&
            contentVersion === mutation.documentVersion))
      )
        this.forget(id);
    }
    return result;
  }

  /** 記憶體副本不寫入磁碟。關閉時立即釋放。 */
  close(): void {
    this.closed = true;
    for (const key of this.reviews.keys()) this.forget(key);
  }

  invalidate(scope: DocumentScope): void {
    this.forget(documentKey(scope));
  }

  invalidateBatch(scope: BatchScope): void {
    for (const [key, { scope: candidate }] of this.reviews) {
      if (
        candidate.ledgerId === scope.ledgerId &&
        candidate.uploaderId === scope.uploaderId &&
        candidate.batchId === scope.batchId
      )
        this.forget(key);
    }
  }

  async drain(
    processTable?: OfflineProcessor,
    reportTo?: ProviderErrorReport,
    documentTurn?: DocumentTurn,
  ): Promise<number> {
    let failure: { error: unknown; contentVersion: number } | undefined;
    const handled = await this.staging.drain(
      (input) =>
        this.process(input, processTable, (job, error) => {
          if (reportTo && documentKey(reportTo.scope) === documentKey(job)) {
            failure = { error, contentVersion: job.contentVersion };
          }
        }),
      documentTurn,
    );
    if (failure && reportTo) {
      const document = await this.document(reportTo.scope);
      if (document?.status === 'FAILED' && document.contentVersion === failure.contentVersion) {
        await this.checkAccess(reportTo.scope);
        reportTo.report(failure.error);
      }
    }
    return handled;
  }

  private checkAccess(scope: OwnerScope): Promise<unknown> {
    return requireLedgerAccess(this.prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
  }

  /** T14 的比較測試保留每頁驗權。正式合送每次只做一次驗權。 */
  private async canDeliverCall(
    job: ImportJob,
    start: number,
    end: number,
    stillAuthorized?: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      for (let page = start; page < end; page += 1) {
        const state = await this.document(job);
        if (
          state?.status !== 'PROCESSING' ||
          state.contentVersion !== job.contentVersion ||
          state.pagesDone !== start - 1
        )
          return false;
        if (stillAuthorized && !(await stillAuthorized())) return false;
        await this.checkAccess(job);
      }
      return true;
    } catch (error) {
      if (!accessLost(error)) throw error;
      return false;
    }
  }

  private async document(scope: DocumentScope): Promise<StagedRecognitionDocument | undefined> {
    return this.staging.recognitionDocument(scope);
  }

  async maxPages(scope: DocumentScope): Promise<RecognitionBatchSize> {
    const stored = (await this.document(scope))?.recognitionMaxPages ?? 4;
    return this.trialPlan ? stored : deliveryLimit(stored);
  }

  private forget(key: string): void {
    const review = this.reviews.get(key);
    this.reviews.delete(key);
    if (review) {
      clearTimeout(review.expiry);
      review.approved?.stop.abort();
      review.approved = undefined;
      if (review.preview) importPreviewPixels.discard(review.preview);
      review.preview = undefined;
    }
  }

  private async reviewFor(
    scope: DocumentScope,
  ): Promise<{ review: DocumentReview; document: StagedRecognitionDocument } | undefined> {
    const key = documentKey(scope);
    const review = this.reviews.get(key);
    if (!review) return;
    const document = await this.document(scope);
    if (this.reviews.get(key) !== review) return;
    if (
      !document ||
      document.contentVersion !== review.contentVersion ||
      (!this.trialPlan &&
        (this.recognizer || this.recognizeBatch) &&
        !review.interrupted &&
        document.pagesDone !== review.offset) ||
      document.expiresAt <= this.clock() ||
      document.status === 'CANCELLED' ||
      document.status === 'REVIEW_READY'
    ) {
      this.forget(key);
      return;
    }
    return { review, document };
  }

  private async withPixels<T>(
    scope: DocumentScope,
    use: (review: DocumentReview, document: StagedRecognitionDocument) => T | Promise<T>,
  ): Promise<T | undefined> {
    const state = await this.reviewFor(scope);
    if (!state) return;
    const { review } = state;
    const release = await this.acquirePixels(review);
    if (!release) return;
    try {
      const current = await this.reviewFor(scope);
      if (current?.review === review) return await use(review, current.document);
    } finally {
      release();
    }
  }

  private acquirePixels(review: DocumentReview, original?: Buffer) {
    const { scope, preview, contentVersion } = review;
    if (!preview) return;
    const key = documentKey(scope);
    const current = () => this.reviews.get(key) === review;
    return importPreviewPixels.acquire(
      preview,
      async () => {
        try {
          const bytes = original ?? (await this.staging.readPreviewOriginal(scope, contentVersion));
          const version = preview.version;
          const restored = await preview.restore(scope, bytes);
          if (!restored && original === undefined && current()) this.forget(key);
          if (version !== preview.version) this.revokeConsent(scope);
          return restored;
        } catch (error) {
          if (
            current() &&
            error instanceof AppException &&
            (accessLost(error) ||
              ['IMPORT_DOCUMENT_REQUIRED', 'IMPORT_VERSION_CONFLICT'].includes(error.errorCode))
          )
            this.forget(key);
          throw error;
        }
      },
      current,
    );
  }

  private createReview(
    job: DocumentScope & { contentVersion: number },
    document: StagedRecognitionDocument,
  ): DocumentReview {
    const key = documentKey(job);
    const scope = {
      uploaderId: job.uploaderId,
      ledgerId: job.ledgerId,
      batchId: job.batchId,
      documentId: job.documentId,
    };
    const offset =
      (this.recognizer || this.recognizeBatch) && !this.trialPlan
        ? document.pagesDone
        : document.originalPageOffset;
    const preview: ImportPreview = new ImportPreview(
      scope,
      document.uploadedAt,
      (): boolean =>
        this.reviews.get(key)?.preview === preview && this.clock() < document.expiresAt,
      this.clock,
      this.decode && ((input) => this.decode!(input, document.expiresAt)),
      offset - document.originalPageOffset,
    );
    const expiry = setTimeout(
      () => this.forget(key),
      Math.max(0, document.expiresAt - this.clock()),
    );
    expiry.unref();
    const review = { scope, contentVersion: job.contentVersion, preview, expiry, offset };
    this.reviews.set(key, review);
    return review;
  }

  private async *process(
    input: Parameters<OfflineProcessor>[0],
    processTable: OfflineProcessor | undefined,
    report: (job: ImportJob, error: unknown) => void,
  ): AsyncIterable<ImportPage | ImportPage[]> {
    const { job, original, signal } = input;
    const key = documentKey(job);
    const document = await this.document(job).catch((error: unknown) => {
      if (!accessLost(error)) throw error;
      this.forget(key);
      return undefined;
    });
    if (this.closed || signal.aborted || document?.contentVersion !== job.contentVersion) return;
    if (
      document.sourceType === 'CSV' ||
      document.sourceType === 'JSON' ||
      document.sourceType === 'XLSX'
    ) {
      if (processTable && document.sourceType !== 'XLSX') {
        yield* processTable(input);
        return;
      }
      // S2 已領件。回傳資料讓 S2 發布，未知欄位則由 S2 暫停。
      const { table, needsSelection } = await readLocalImportTable(
        original,
        document.sourceType,
        undefined,
        { signal },
      );
      if (needsSelection || signal.aborted) return;
      const result = convertImportTable(table);
      if (result.status === 'MAPPED') yield result.page;
      return;
    }
    const review = this.reviews.get(key);
    if (!review || review.contentVersion !== job.contentVersion) {
      this.forget(key);
      const created = this.createReview(job, document);
      const release = await this.acquirePixels(created, original);
      release?.();
      if (this.reviews.get(key) === created && (!release || signal.aborted)) {
        this.forget(key);
        if (!signal.aborted) throw new Error('無法建立文件預覽');
      }
      return;
    }
    const approval = review.approved;
    if (!approval || (!approval.plan && !this.recognize)) return;
    const revoke = () => {
      if (this.reviews.get(key) === review) this.forget(key);
    };
    // 入帳鎖可能延後發布。解鎖後也須檢查核可時的登入與帳本權限。
    const stillAuthorized = approval.stillAuthorized;
    const approvalCurrent = () =>
      !this.recognizer ||
      (!approval.stop.signal.aborted &&
        hasRecognitionDeadline(stillAuthorized) &&
        this.clock() < stillAuthorized.sessionExpiresAt);
    if (stillAuthorized && (!this.recognizer || !approval.plan))
      input.setPublishAuthorization?.(async () => {
        if (approvalCurrent() && (await stillAuthorized()) && approvalCurrent()) return true;
        if (!review.interrupted) revoke();
        return false;
      });
    signal.addEventListener('abort', revoke, { once: true });
    let release: (() => void) | undefined;
    try {
      release = await this.acquirePixels(review, original);
      if (release) yield* this.recognizeReviewed(job, input, document, review, approval, report);
    } finally {
      release?.();
      signal.removeEventListener('abort', revoke);
      // 呼叫可能已交付但尚未暫存。中途停止時須重新核可，避免沿用原計畫重送。
      if (approval.plan && this.reviews.get(key) === review && review.approved === approval)
        this.forget(key);
    }
  }

  private async *recognizeReviewed(
    job: ImportJob,
    { signal, setPublishAuthorization }: Parameters<OfflineProcessor>[0],
    document: StagedRecognitionDocument,
    review: DocumentReview,
    approval: NonNullable<DocumentReview['approved']>,
    report: (job: ImportJob, error: unknown) => void,
  ): AsyncIterable<ImportPage | ImportPage[]> {
    const key = documentKey(job);
    const recognize = this.recognize;
    const deliverySignal = AbortSignal.any([signal, approval.stop.signal]);
    const stillAuthorized = approval.stillAuthorized;
    const current = () =>
      !deliverySignal.aborted &&
      this.reviews.get(key) === review &&
      review.approved === approval &&
      this.clock() < document.expiresAt &&
      (!this.recognizer ||
        (hasRecognitionDeadline(stillAuthorized) &&
          this.clock() < stillAuthorized.sessionExpiresAt));
    const canPublish = async (guard?: PublicationGuard) => {
      const isCurrent = guard ? () => guard.current() : current;
      if (!isCurrent()) return false;
      try {
        const session = stillAuthorized?.();
        const authorized =
          !session || (guard ? await waitUnlessAborted(session, guard.signal) : await session);
        if (authorized && isCurrent()) {
          const access = this.checkAccess(job);
          if (guard) await waitUnlessAborted(access, guard.signal);
          else await access;
          return isCurrent();
        }
      } catch (error) {
        if (guard && !isCurrent()) return false;
        if (!accessLost(error)) throw error;
      }
      if (this.reviews.get(key) === review && (!guard || review.approved === approval))
        this.forget(key);
      return false;
    };
    let pages: readonly Buffer[] | undefined;
    {
      const preview = review.preview;
      const candidate = await preview?.preview(job);
      if (
        !preview ||
        !candidate ||
        candidate.version !== approval.version ||
        candidate.pages.length !== job.pageCount - review.offset ||
        !(await preview.simulateSend(job, candidate, (copy) => {
          pages = copy;
        })) ||
        !pages
      )
        return;
    }
    if (approval.plan) {
      const recognizeBatch = this.recognizeBatch;
      const { firstPage, sizes, maxPages } = approval.plan;
      if (
        (!this.recognizer && !recognizeBatch) ||
        firstPage !== job.pagesDone + 1 ||
        job.rowsDone === undefined
      )
        return;
      const { sourceType } = document;
      if (sourceType !== 'PDF' && sourceType !== 'IMAGE') return;
      let start = firstPage;
      let rowsDone = job.rowsDone;
      for (let index = 0; index < sizes.length; index += 1) {
        const day = taiwanDay(this.clock());
        const size = sizes[index]!;
        const end = start + size;
        const copyStart = start - review.offset - 1;
        const copies = pages.slice(copyStart, copyStart + size);
        const remaining = this.recognizer
          ? Math.min(
              recognizerTimeoutMs,
              Math.min(document.expiresAt, stillAuthorized?.sessionExpiresAt ?? 0) - this.clock(),
            )
          : undefined;
        if (remaining !== undefined && remaining <= 0) return;
        const deadlineAtMs = remaining === undefined ? undefined : Date.now() + remaining;
        const deadline = remaining === undefined ? Infinity : performance.now() + remaining;
        const turnSignal =
          remaining === undefined
            ? deliverySignal
            : AbortSignal.any([deliverySignal, AbortSignal.timeout(remaining)]);
        const guard =
          deadlineAtMs === undefined
            ? undefined
            : {
                signal: turnSignal,
                current: () => current() && !turnSignal.aborted && performance.now() < deadline,
              };
        // 等候辨識時也可能中止或失敗。先設守衛，收尾才不必再等帳本查詢。
        if (guard && stillAuthorized) setPublishAuthorization?.(stillAuthorized, guard);
        const releaseTurn = await this.turn.document(turnSignal);
        if (!releaseTurn) {
          if (remaining !== undefined && current()) throw new ImportRecognitionFailure('TIMEOUT');
          return;
        }
        let reply: ImportPage[];
        let slot: ImportRecognizerSlot | undefined;
        try {
          if (
            this.trialPlan &&
            !(await this.canDeliverCall(job, start, end, approval.stillAuthorized))
          )
            return;
          const request = {
            ...IMPORT_RECOGNITION_MODEL,
            signal: deliverySignal,
            pages: copies.map((png, offset) => ({ page: start + offset, png: Buffer.from(png) })),
          };
          const target = { job, firstPage: start, pages: size, maxPages };
          let send = () => recognizeBatch!(request);
          if (this.recognizer && deadlineAtMs !== undefined) {
            if (!hasRecognitionDeadline(stillAuthorized) || !current()) return;
            const prepared = prepareRecognitionDocument({ sourceType, pages: request.pages });
            const claimed = await claimRecognition(
              this.recognizer,
              deliverySignal,
              deadlineAtMs,
              prepared.limitBytes,
            );
            slot = claimed;
            send = claimed.prepareDocument(prepared.input);
          }
          const activeSlot = slot;
          const sent = await this.staging.deliverRecognition(
            target,
            this.dailyPageLimit,
            () =>
              current() &&
              (activeSlot === undefined ||
                (activeSlot.current() && taiwanDay(this.clock()) === day)),
            stillAuthorized,
            send,
            undefined,
            activeSlot?.delivered,
            activeSlot?.signal,
          );
          if (!sent) {
            if (activeSlot?.signal.reason instanceof ImportRecognitionFailure)
              throw activeSlot.signal.reason;
            return;
          }
          reply = await sent.result;
        } catch (error) {
          if (!current()) return;
          const failure =
            error instanceof ImportRecognitionFailure
              ? error
              : new ImportRecognitionFailure('OTHER');
          report(job, failure);
          throw failure;
        } finally {
          slot?.release();
          releaseTurn();
        }
        if (!(await canPublish(guard))) return;
        let result: ImportPage[];
        try {
          result = convertBatchPages(reply, start, copies, rowsDone);
        } catch {
          if (guard && !guard.current()) return;
          const failure = new ImportRecognitionFailure('INVALID_FORMAT');
          report(job, failure);
          throw failure;
        }
        rowsDone += result.reduce((sum, page) => sum + page.rows.length, 0);
        start = end;
        if (!this.recognizer && index === sizes.length - 1) this.forget(key);
        yield result;
      }
      return;
    }
    if (!recognize) return;
    for (let page = job.pagesDone + 1; page <= job.pageCount; page += 1) {
      try {
        const state = await this.document(job);
        if (state?.status !== 'PROCESSING' || state.contentVersion !== job.contentVersion) return;
        if (approval.stillAuthorized && !(await approval.stillAuthorized())) {
          this.forget(key);
          return;
        }
        // 憑證查驗期間仍可能失去編輯權，因此最後重查成員。
        await this.checkAccess(job);
      } catch (error) {
        if (!accessLost(error)) throw error;
        this.forget(key);
        return;
      }
      let result: ImportPage;
      try {
        const png = Buffer.from(pages[page - review.offset - 1]!);
        const sent = await this.staging.deliverRecognition(
          { job, firstPage: page, pages: 1, maxPages: document.recognitionMaxPages },
          this.dailyPageLimit,
          current,
          approval.stillAuthorized,
          () => recognize({ ...IMPORT_RECOGNITION_MODEL, png, page, signal }),
        );
        if (!sent) return;
        result = await sent.result;
      } catch (error) {
        if (!current()) return;
        const failure =
          error instanceof ImportRecognitionFailure ? error : new ImportRecognitionFailure('OTHER');
        report(job, failure);
        throw failure;
      }
      if (!(await canPublish())) return;
      validatePage(result, page, pages, job.originalPageOffset);
      if (page === job.pageCount) this.forget(key);
      yield structuredClone(result);
    }
  }
}

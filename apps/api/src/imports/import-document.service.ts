/** 只將逐頁核可的副本交給明確注入的辨識能力。 */
import { randomUUID } from 'node:crypto';
import { AppException } from '../common/exceptions/app.exception';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import type { PrismaService } from '../prisma/prisma.service';
import type { decodeImportFile } from './import-decode';
import { ImportPreview, type ImportPreviewCopy } from './import-preview';
import type { RedactionRectangle } from './import-preview-image';
import type { ImportStagingService, OfflineProcessor } from './import-staging.service';
import { convertImportTable, readLocalImportTable } from './import-table';
import {
  DAY,
  type DocumentScope,
  type BatchScope,
  type ImportJob,
  type ImportPage,
  type Mutation,
  type OwnerScope,
  type SourceType,
} from './import-staging.types';

/** 單次只交付一頁像素。替身無法從參數取得原檔、帳本或使用者。 */
export type OfflineDocumentRecognizer = (input: {
  png: Buffer;
  page: number;
  signal: AbortSignal;
}) => ImportPage | Promise<ImportPage>;

interface StagedDocument {
  documentId: string;
  contentVersion: number;
  sourceType: SourceType;
  uploadedAt: number;
  expiresAt: number;
  status: string;
}

interface DocumentReview {
  scope: DocumentScope;
  contentVersion: number;
  preview: ImportPreview;
  approved?: { version: string; stillAuthorized?: () => Promise<boolean> };
  expiry: NodeJS.Timeout;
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

/** 模擬額度以世界協調時間日期歸帳。每次交付計 1 頁，失敗也計入。 */
class SimulatedDocumentUsage {
  private day?: number;
  private total = 0;
  private readonly byUploader = new Map<string, number>();

  constructor(
    private readonly limit: number,
    private readonly clock: () => number,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('模擬頁數上限無效');
  }

  private rollDay(): void {
    const day = Math.floor(this.clock() / DAY);
    if (day !== this.day) {
      this.day = day;
      this.total = 0;
      this.byUploader.clear();
    }
  }

  used(uploaderId: string): number {
    this.rollDay();
    return this.byUploader.get(uploaderId) ?? 0;
  }

  take(uploaderId: string): boolean {
    const used = this.used(uploaderId);
    if (this.total >= this.limit) return false;
    this.total += 1;
    this.byUploader.set(uploaderId, used + 1);
    return true;
  }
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

/** 離線服務核心。確認與用量限目前程序。重啟後須重新預覽及確認。 */
export class ImportDocumentService {
  private readonly reviews = new Map<string, DocumentReview>();
  private readonly simulatedUsage: SimulatedDocumentUsage;
  private closed = false;

  constructor(
    private readonly staging: ImportStagingService,
    private readonly prisma: PrismaService,
    private readonly recognize: OfflineDocumentRecognizer | undefined,
    dailyPageLimit: number,
    private readonly clock: () => number,
    private readonly decode?: typeof decodeImportFile,
  ) {
    this.simulatedUsage = new SimulatedDocumentUsage(dailyPageLimit, clock);
  }

  async usage(scope: OwnerScope): Promise<number> {
    await this.checkAccess(scope);
    return this.simulatedUsage.used(scope.uploaderId);
  }

  async preview(scope: DocumentScope): Promise<ImportPreviewCopy | undefined> {
    const review = await this.reviewFor(scope);
    if (!review) return;
    const copy = await review.preview.preview(scope);
    if (copy && (await this.reviewFor(scope)) === review) return copy;
  }

  async setRedactions(
    scope: DocumentScope,
    pageIndex: number,
    rectangles: readonly RedactionRectangle[],
  ): Promise<boolean> {
    const review = await this.reviewFor(scope);
    if (!review) return false;
    review.approved = undefined;
    return review.preview.setRedactions(scope, pageIndex, rectangles);
  }

  /** 確認所有頁後才重新排入辨識。原有 PAUSED 狀態也用於等候核可。 */
  async confirm(
    scope: DocumentScope,
    version: string,
    reviewedPages: readonly number[],
    consent: boolean,
    stillAuthorized?: () => Promise<boolean>,
  ): Promise<boolean> {
    const review = await this.reviewFor(scope);
    if (!review) return false;
    const document = await this.document(scope);
    if (
      this.reviews.get(documentKey(scope)) !== review ||
      document?.contentVersion !== review.contentVersion
    ) {
      return false;
    }
    if (consent && (!this.recognize || document.status === 'PROCESSING')) return false;
    review.approved = undefined;
    if (!review.preview.confirm(scope, version, reviewedPages, consent)) return false;
    const approved = { version, stillAuthorized };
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

  async drain(processTable?: OfflineProcessor, reportTo?: ProviderErrorReport): Promise<number> {
    let failure: { error: unknown; contentVersion: number } | undefined;
    const handled = await this.staging.drain((input) =>
      this.process(input, processTable, (job, error) => {
        if (reportTo && documentKey(reportTo.scope) === documentKey(job)) {
          failure = { error, contentVersion: job.contentVersion };
        }
      }),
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

  private async document(scope: DocumentScope): Promise<StagedDocument | undefined> {
    const limit = 100;
    for (let page = 1; ; page += 1) {
      const { items, total } = (await this.staging.collection(scope, 'documents', {
        page,
        limit,
      })) as {
        items: StagedDocument[];
        total: number;
      };
      const document = items.find((item) => item.documentId === scope.documentId);
      if (document || page * limit >= total) return document;
    }
  }

  private forget(key: string): void {
    const review = this.reviews.get(key);
    if (review) clearTimeout(review.expiry);
    this.reviews.delete(key);
  }

  private async reviewFor(scope: DocumentScope): Promise<DocumentReview | undefined> {
    const key = documentKey(scope);
    const review = this.reviews.get(key);
    if (!review) return;
    const document = await this.document(scope);
    if (this.reviews.get(key) !== review) return;
    if (
      !document ||
      document.contentVersion !== review.contentVersion ||
      document.expiresAt <= this.clock() ||
      document.status === 'REVIEW_READY'
    ) {
      this.forget(key);
      return;
    }
    return review;
  }

  private async createReview(
    job: ImportJob,
    original: Buffer,
    document: StagedDocument,
  ): Promise<void> {
    const key = documentKey(job);
    const scope = {
      uploaderId: job.uploaderId,
      ledgerId: job.ledgerId,
      batchId: job.batchId,
      documentId: job.documentId,
    };
    const preview: ImportPreview = new ImportPreview(
      scope,
      document.uploadedAt,
      (): boolean =>
        this.reviews.get(key)?.preview === preview && this.clock() < document.expiresAt,
      this.clock,
      this.decode,
    );
    const expiry = setTimeout(
      () => this.forget(key),
      Math.max(0, document.expiresAt - this.clock()),
    );
    expiry.unref();
    this.reviews.set(key, { scope, contentVersion: job.contentVersion, preview, expiry });
    if (!(await preview.replace(scope, original))) {
      this.forget(key);
      throw new Error('無法建立文件預覽');
    }
  }

  private async *process(
    input: Parameters<OfflineProcessor>[0],
    processTable: OfflineProcessor | undefined,
    report: (job: ImportJob, error: unknown) => void,
  ): AsyncIterable<ImportPage> {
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
      await this.createReview(job, original, document);
      if (signal.aborted) this.forget(key);
      return;
    }
    const approval = review.approved;
    if (!approval || !this.recognize) return;
    const revoke = () => {
      if (this.reviews.get(key) === review) this.forget(key);
    };
    signal.addEventListener('abort', revoke, { once: true });
    try {
      yield* this.recognizeReviewed(job, signal, document, review, approval, report);
    } finally {
      signal.removeEventListener('abort', revoke);
    }
  }

  private async *recognizeReviewed(
    job: ImportJob,
    signal: AbortSignal,
    document: StagedDocument,
    review: DocumentReview,
    approval: NonNullable<DocumentReview['approved']>,
    report: (job: ImportJob, error: unknown) => void,
  ): AsyncIterable<ImportPage> {
    const key = documentKey(job);
    const recognize = this.recognize;
    if (!recognize) return;
    const current = () =>
      !signal.aborted &&
      this.reviews.get(key) === review &&
      review.approved === approval &&
      this.clock() < document.expiresAt;
    const candidate = await review.preview.preview(job);
    if (
      !candidate ||
      candidate.version !== approval.version ||
      candidate.pages.length !== job.pageCount - job.originalPageOffset
    )
      return;
    let pages: readonly Buffer[] | undefined;
    if (
      !(await review.preview.simulateSend(job, candidate, (copy) => {
        pages = copy;
      })) ||
      !pages
    )
      return;
    for (let page = job.pagesDone + 1; page <= job.pageCount; page += 1) {
      try {
        const state = await this.document(job);
        if (state?.status !== 'PROCESSING' || state.contentVersion !== job.contentVersion) return;
        // 最後一步只查當下成員權限。查驗回來後同步檢查取消與核可，再呼叫替身。
        await this.checkAccess(job);
        if (approval.stillAuthorized && !(await approval.stillAuthorized())) {
          this.forget(key);
          return;
        }
      } catch (error) {
        if (!accessLost(error)) throw error;
        this.forget(key);
        return;
      }
      if (!current() || !this.simulatedUsage.take(job.uploaderId)) return;
      let result: ImportPage;
      try {
        result = await recognize({
          png: Buffer.from(pages[page - job.originalPageOffset - 1]!),
          page,
          signal,
        });
      } catch (error) {
        if (!current()) return;
        report(job, error);
        throw new Error('文件離線辨識失敗');
      }
      if (!current() || (approval.stillAuthorized && !(await approval.stillAuthorized()))) return;
      validatePage(result, page, pages, job.originalPageOffset);
      if (page === job.pageCount) this.forget(key);
      yield structuredClone(result);
    }
  }
}

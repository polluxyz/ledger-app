/** 將欄位協助接到離線暫存。只有確認過的本機結果能發布草稿。 */
import { randomUUID } from 'node:crypto';
import type { OfflineRecognitionAuthorization, SuggestionTurn } from './import-recognition';
import type { ImportRecognizerClient } from './import-recognizer-client';
import { AppException } from '../common/exceptions/app.exception';
import type { ImportStagingService, RecognitionOpening } from './import-staging.service';
import { DAY, type DocumentScope, type ImportPage, type SourceType } from './import-staging.types';
import { readLocalImportTable } from './import-table';
import { ImportTableError, type ImportTableFormat } from './import-table-reader';
import {
  ImportTableAssist,
  type ImportTableAssistApproval,
  type ImportTableAssistScope,
  type ImportTableAssistSource,
  type ImportTableAssistTransport,
} from './import-table-assist';
import type { ImportTableAssistSelection } from './import-table-assist-copy';
import type { XlsxSelection } from './import-xlsx';

interface StagingOptions {
  staging: ImportStagingService;
  transport?: ImportTableAssistTransport;
  recognizer?: ImportRecognizerClient;
  dailyPageLimit?: number;
  /** 由權限來源提供編輯權版本。撤銷再授權也須更換版本。 */
  accessVersion: (scope: Readonly<DocumentScope>) => Promise<number | undefined>;
  clock?: () => number;
}

interface SourceVersion {
  contentVersion: number;
  accessVersion: number;
  expiresAt: number;
}

interface StagedSource extends SourceVersion {
  documentId: string;
  sourceType: SourceType;
  status: string;
  pageCount: number;
  pagesDone: number;
}

interface Confirmation {
  id: string;
  page: ImportPage;
  source: SourceVersion;
}

interface Attempt {
  assist: ImportTableAssist;
  scope: ImportTableAssistScope;
  source?: SourceVersion;
  approval?: ImportTableAssistApproval;
  sent?: boolean;
  opening?: RecognitionOpening;
  confirmation?: Confirmation;
  confirming?: boolean;
  expiresAt: number;
  expiryTimer?: NodeJS.Timeout;
}

type AssistResult = Awaited<ReturnType<ImportTableAssist['prepare']>>;
type StagedResult =
  | Exclude<AssistResult, { status: 'FIXED' | 'MANUAL' | 'SUGGESTED' }>
  | (Extract<AssistResult, { status: 'FIXED' | 'MANUAL' | 'SUGGESTED' }> & {
      confirmationId?: string;
    });

const denied = Object.freeze({ status: 'DENIED' } as const);
const expectedUnavailable = new Set([
  'FORBIDDEN',
  'NOT_FOUND',
  'LEDGER_ARCHIVED',
  'IMPORT_DOCUMENT_REQUIRED',
  'IMPORT_VERSION_CONFLICT',
]);

function scopeKey({ uploaderId, ledgerId, batchId, documentId }: DocumentScope): string {
  return JSON.stringify([uploaderId, ledgerId, batchId, documentId]);
}

function isTable(format: SourceType): format is ImportTableFormat {
  return format === 'CSV' || format === 'JSON' || format === 'XLSX';
}

function sameVersion(left: SourceVersion, right: SourceVersion): boolean {
  return (
    left.contentVersion === right.contentVersion &&
    left.accessVersion === right.accessVersion &&
    left.expiresAt === right.expiresAt
  );
}

/** 呼叫端提供已驗證的上傳者身分。讀取原檔及手動對應不佔排隊名額。 */
export class ImportTableAssistStaging {
  private readonly attempts = new Map<string, Attempt>();
  private readonly clock: () => number;
  private closed = false;

  constructor(private readonly options: StagingOptions) {
    this.clock = options.clock ?? Date.now;
  }

  async prepare(
    scope: DocumentScope,
    options: { xlsx?: XlsxSelection; share?: ImportTableAssistSelection } = {},
  ): Promise<StagedResult> {
    if (this.closed) return denied;
    const [key, attempt] = this.begin(scope, options.xlsx);
    return this.runAttempt(key, attempt, () =>
      attempt.assist.prepare(attempt.scope, options.share),
    );
  }

  async suggest(
    scope: DocumentScope,
    approval: ImportTableAssistApproval,
    stillAuthorized?: OfflineRecognitionAuthorization,
    turn?: SuggestionTurn,
    opening?: RecognitionOpening,
  ): Promise<StagedResult> {
    const key = scopeKey(scope);
    const attempt = this.current(key);
    if (
      !attempt?.approval ||
      attempt.sent ||
      approval?.reviewId !== attempt.approval.reviewId ||
      approval.copyDigest !== attempt.approval.copyDigest
    )
      return denied;
    attempt.sent = true;
    attempt.opening = opening;
    return this.runAttempt(key, attempt, async () => {
      const result = await attempt.assist.suggest(
        attempt.scope,
        approval,
        undefined,
        stillAuthorized,
        turn,
      );
      if (turn && !turn.current()) return denied;
      if (opening) this.options.staging.verifyRecognitionOpening(scope, opening);
      return result;
    });
  }

  async manuallyMap(
    scope: DocumentScope,
    mapping: unknown,
    xlsx?: XlsxSelection,
  ): Promise<StagedResult> {
    if (this.closed) return denied;
    const [key, attempt] = this.begin(scope, xlsx);
    return this.runAttempt(key, attempt, () => attempt.assist.manuallyMap(attempt.scope, mapping));
  }

  async confirm(
    scope: DocumentScope,
    confirmationId: string,
    stillAuthorized?: () => Promise<boolean>,
  ): Promise<{ status: 'PUBLISHED' | 'DENIED' }> {
    const currentScope = { ...scope };
    const key = scopeKey(currentScope);
    const attempt = this.current(key);
    if (!attempt?.confirmation || attempt.confirmation.id !== confirmationId || attempt.confirming)
      return denied;
    // 先鎖定確認再等待驗權。保留識別碼讓當次確認仍可取消。
    attempt.confirming = true;
    try {
      const published = await this.withOriginal(currentScope, async (_bytes, _format, source) => {
        const verifiedSource = attempt.confirmation?.source;
        if (
          this.current(key) !== attempt ||
          !verifiedSource ||
          !sameVersion(source, verifiedSource)
        )
          return false;
        // 最後一次驗權完成後才取得草稿，到期時可清除等待中請求的草稿引用。
        await this.options.staging.publishMappedTable(
          currentScope,
          source.contentVersion,
          () => (this.current(key) === attempt ? attempt.confirmation?.page : undefined),
          async () =>
            (!stillAuthorized || (await stillAuthorized())) &&
            (await this.options.accessVersion(currentScope)) === source.accessVersion,
        );
        return true;
      });
      return published ? { status: 'PUBLISHED' } : denied;
    } finally {
      this.retire(key, attempt);
    }
  }

  cancel(scope: DocumentScope, requestId: string): void {
    const key = scopeKey(scope);
    const attempt = this.attempts.get(key);
    if (
      attempt &&
      (attempt.approval?.reviewId === requestId || attempt.confirmation?.id === requestId)
    )
      this.retire(key, attempt);
  }

  invalidate(scope: DocumentScope): void {
    const key = scopeKey(scope);
    const attempt = this.attempts.get(key);
    if (attempt) this.retire(key, attempt);
  }

  close(): void {
    this.closed = true;
    for (const [key, attempt] of this.attempts) this.retire(key, attempt);
  }

  private begin(input: DocumentScope, xlsx?: XlsxSelection): [string, Attempt] {
    const scope = { ...input };
    const selected = xlsx && { ...xlsx };
    const key = scopeKey(scope);
    for (const pending of this.attempts.keys()) this.current(pending);
    const previous = this.attempts.get(key);
    if (previous) this.retire(key, previous);
    const attempt: Attempt = {
      scope: { actorId: scope.uploaderId, ledgerId: scope.ledgerId, documentId: scope.documentId },
      // 讀到實際期限前，沿用原檔最長保留時間限制等候。
      expiresAt: this.clock() + DAY,
      assist: new ImportTableAssist({
        clock: this.clock,
        transport: this.options.transport,
        recognizer: this.options.recognizer,
        deliver: (source, current, stillAuthorized, send, delivered, stop) =>
          this.options.staging.deliverRecognition(
            { scope, contentVersion: source.contentVersion },
            this.options.dailyPageLimit ?? 100,
            current,
            Object.assign(
              async () =>
                (!stillAuthorized || (await stillAuthorized())) &&
                (await this.options.accessVersion(scope)) === source.accessVersion,
              {
                sessionExpiresAt: stillAuthorized?.sessionExpiresAt,
                checkDelivery: stillAuthorized?.checkDelivery?.bind(
                  undefined,
                  source.accessVersion,
                ),
              },
            ),
            send,
            attempt.opening,
            delivered,
            stop,
          ),
        resolve: async () => {
          if (this.current(key) !== attempt) return;
          const source = await this.readSource(scope, selected);
          if (!source || this.current(key) !== attempt) return;
          attempt.source = {
            contentVersion: source.contentVersion,
            accessVersion: source.accessVersion,
            expiresAt: source.expiresAt,
          };
          return source;
        },
      }),
    };
    this.attempts.set(key, attempt);
    this.setExpiry(key, attempt, attempt.expiresAt);
    return [key, attempt];
  }

  private current(key: string): Attempt | undefined {
    const attempt = this.attempts.get(key);
    if (attempt && this.clock() >= attempt.expiresAt) {
      this.retire(key, attempt);
      return;
    }
    return attempt;
  }

  private retire(key: string, attempt: Attempt): void {
    if (this.attempts.get(key) !== attempt) return;
    this.attempts.delete(key);
    clearTimeout(attempt.expiryTimer);
    attempt.expiryTimer = undefined;
    attempt.approval = undefined;
    attempt.confirmation = undefined;
    attempt.source = undefined;
    attempt.assist.close();
  }

  private setExpiry(key: string, attempt: Attempt, expiresAt: number): boolean {
    const remaining = expiresAt - this.clock();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      this.retire(key, attempt);
      return false;
    }
    if (attempt.expiryTimer && attempt.expiresAt === expiresAt) return true;
    clearTimeout(attempt.expiryTimer);
    attempt.expiresAt = expiresAt;
    const delay = Math.min(remaining, DAY);
    const timer = setTimeout(() => {
      if (this.attempts.get(key) !== attempt || attempt.expiryTimer !== timer) return;
      attempt.expiryTimer = undefined;
      if (delay < remaining) this.setExpiry(key, attempt, expiresAt);
      else this.retire(key, attempt);
    }, delay).unref();
    attempt.expiryTimer = timer;
    return true;
  }

  private async runAttempt(
    key: string,
    attempt: Attempt,
    run: () => Promise<AssistResult>,
  ): Promise<StagedResult> {
    try {
      return this.accept(key, attempt, await run());
    } catch (error) {
      if (error instanceof AppException && error.errorCode === 'IMPORT_RECOGNITION_BUSY') {
        attempt.sent = false;
        attempt.opening = undefined;
      } else {
        this.retire(key, attempt);
      }
      throw error;
    }
  }

  private accept(key: string, attempt: Attempt, result: AssistResult): StagedResult {
    if (this.current(key) !== attempt) return denied;
    if (result.status === 'REVIEW') {
      if (!this.setExpiry(key, attempt, result.expiresAt)) return denied;
      attempt.approval = { ...result.approval };
      return result;
    }
    if (
      result.status === 'DENIED' ||
      result.status === 'NEEDS_MAPPING' ||
      result.preview.reconciliation.status === 'MISMATCH' ||
      !attempt.source
    ) {
      this.retire(key, attempt);
      return result;
    }
    const expiresAt = attempt.approval
      ? Math.min(attempt.expiresAt, attempt.source.expiresAt)
      : attempt.source.expiresAt;
    if (!this.setExpiry(key, attempt, expiresAt)) return denied;
    attempt.approval = undefined;
    const id = randomUUID();
    attempt.confirmation = { id, page: result.preview.page, source: attempt.source };
    // 回傳獨立副本，畫面或呼叫端的修改不會改動已核對的草稿。
    return { ...result, preview: structuredClone(result.preview), confirmationId: id };
  }

  private readSource(
    scope: DocumentScope,
    selected?: XlsxSelection,
  ): Promise<ImportTableAssistSource | undefined> {
    return this.withOriginal(scope, async (bytes, format, source) => {
      if (format === 'XLSX' && !selected?.sheet) return;
      const { table, preview, needsSelection } = await readLocalImportTable(
        bytes,
        format,
        selected,
      );
      if (needsSelection || (format === 'XLSX' && preview?.headerRow === undefined)) return;
      if ((await this.options.accessVersion(scope)) !== source.accessVersion) return;
      const formulaCells = table.rows.flatMap(({ row, formulaColumns }) =>
        (formulaColumns ?? []).map((column) => ({ row, column })),
      );
      return {
        ...source,
        uploaderId: scope.uploaderId,
        ledgerId: scope.ledgerId,
        documentId: scope.documentId,
        table,
        headerRow: preview?.headerRow ?? 1,
        formulaCells,
      };
    });
  }

  private async document(
    scope: DocumentScope,
  ): Promise<Omit<StagedSource, 'accessVersion'> | undefined> {
    const limit = 100;
    for (let page = 1; ; page++) {
      const result = (await this.options.staging.collection(scope, 'documents', {
        page,
        limit,
      })) as {
        items: Omit<StagedSource, 'accessVersion'>[];
        total: number;
      };
      const current = result.items.find(({ documentId }) => documentId === scope.documentId);
      if (current || page * limit >= result.total) return current;
    }
  }

  private async withOriginal<T>(
    scope: DocumentScope,
    run: (
      bytes: Buffer,
      format: ImportTableFormat,
      source: SourceVersion,
    ) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const { staging, accessVersion } = this.options;
    try {
      const document = await this.document(scope);
      if (
        !document ||
        !isTable(document.sourceType) ||
        document.expiresAt <= this.clock() ||
        !['QUEUED', 'PAUSED'].includes(document.status) ||
        document.pagesDone !== 0 ||
        document.pageCount !== 1
      )
        return;
      const version = await accessVersion(scope);
      if (version === undefined || !Number.isSafeInteger(version) || version < 1) return;
      const bytes = await staging.readPreviewOriginal(scope, document.contentVersion);
      if ((await accessVersion(scope)) !== version) return;
      return await run(bytes, document.sourceType, {
        contentVersion: document.contentVersion,
        accessVersion: version,
        expiresAt: document.expiresAt,
      });
    } catch (error) {
      if (
        error instanceof ImportTableError ||
        (error instanceof AppException && expectedUnavailable.has(error.errorCode))
      )
        return;
      throw error;
    }
  }
}

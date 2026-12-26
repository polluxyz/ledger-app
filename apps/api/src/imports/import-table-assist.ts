/** 離線欄位協助。以單次同意交付遮蔽副本，結果只回到本機預覽。 */
import { createHash, randomUUID } from 'node:crypto';
import { AppException } from '../common/exceptions/app.exception';
import {
  buildImportTableAssistCopy,
  type ImportTableAssistSelection,
  type ImportTableFormulaCell,
} from './import-table-assist-copy';
import {
  applyImportTableAssistMapping,
  convertWithImportTableAssist,
  parseImportTableAssistResponse,
  validateManualImportTableAssistMapping,
  type ImportTableAssistMapping,
  type ImportTableAssistPreview,
} from './import-table-assist-mapping';
import { type ImportTable } from './import-table-reader';
import { previewImportTable } from './import-table';
import { currencyDigits } from './import-reconciliation-amounts';
import {
  IMPORT_RECOGNITION_MODEL,
  ImportRecognitionFailure,
  hasRecognitionDeadline,
  withSuggestionDeadline,
  type OfflineRecognitionAuthorization,
  type SuggestionTurn,
  type SuggestionWindow,
} from './import-recognition';
import { claimRecognition, prepareRecognitionSuggestion } from './import-recognizer-delivery';
import { taiwanDay } from './import-recognition-day';
import type { ImportRecognizerClient, ImportRecognizerSlot } from './import-recognizer-client';

export interface ImportTableAssistScope {
  /** 呼叫端從已驗證的登入身分取得，不使用上傳資料內的值。 */
  actorId: string;
  ledgerId: string;
  documentId: string;
}

export interface ImportTableAssistSource {
  uploaderId: string;
  ledgerId: string;
  documentId: string;
  contentVersion: number;
  /** 編輯權變動時遞增，包含撤銷後再授權。 */
  accessVersion: number;
  expiresAt: number;
  table: ImportTable;
  /** XLSX 由讀表端提供選定的表頭列和所有公式儲存格。純值表傳空陣列。 */
  headerRow?: number;
  formulaCells?: readonly ImportTableFormulaCell[];
}

export interface ImportTableAssistTransport {
  suggest(
    request: typeof IMPORT_RECOGNITION_MODEL & { copy: string },
    signal: AbortSignal,
  ): Promise<string>;
}

interface Dependencies {
  /** 每次讀取時查驗目前的編輯權，失權、取消或原檔不存在時回傳 undefined。 */
  resolve: (
    scope: Readonly<ImportTableAssistScope>,
  ) => Promise<ImportTableAssistSource | undefined>;
  transport?: ImportTableAssistTransport;
  recognizer?: ImportRecognizerClient;
  deliver?: (
    source: ImportTableAssistSource,
    current: () => boolean,
    stillAuthorized: OfflineRecognitionAuthorization | undefined,
    send: () => Promise<string>,
    delivered?: () => boolean,
    stop?: AbortSignal,
  ) => Promise<{ result: Promise<string> } | undefined>;
  clock?: () => number;
}

export interface ImportTableAssistApproval {
  reviewId: string;
  copyDigest: string;
}

interface Review {
  approval: ImportTableAssistApproval;
  sourceDigest: string;
  copy: string;
  columns: ReadonlySet<number>;
  expiresAt: number;
  consumed: boolean;
}

interface Attempt {
  controller: AbortController;
  review?: Review;
  expiryTimer?: NodeJS.Timeout;
}

type Denied = { status: 'DENIED' };
type ManualReason =
  'MANUAL_SELECTED' | 'SELECTION_INVALID' | 'MAPPING_INVALID' | 'UNSURE' | 'TRANSPORT_FAILED';
type NeedsMapping = {
  status: 'NEEDS_MAPPING';
  reason: ManualReason;
  preview: ReturnType<typeof previewImportTable>;
};
type Converted = {
  status: 'FIXED' | 'MANUAL' | 'SUGGESTED';
  preview: ImportTableAssistPreview;
  mapping?: ImportTableAssistMapping;
};
type Reviewed = {
  status: 'REVIEW';
  approval: ImportTableAssistApproval;
  copy: string;
  expiresAt: number;
};

const REVIEW_DURATION_MS = 10 * 60 * 1000;
const denied: Denied = Object.freeze({ status: 'DENIED' });

function keyFor(scope: ImportTableAssistScope): string {
  return JSON.stringify([scope.actorId, scope.ledgerId, scope.documentId]);
}

function sourceDigest(source: ImportTableAssistSource): string {
  const { table } = source;
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      source.uploaderId,
      source.ledgerId,
      source.documentId,
      source.contentVersion,
      source.accessVersion,
      source.expiresAt,
      table.format,
      table.sheet,
      source.headerRow ?? 1,
      table.headers,
      source.formulaCells ?? [],
    ]),
  );
  // 逐列雜湊可抓到樣本以外的變動，也不用建立一份完整原表的字串。
  for (const row of table.rows)
    hash.update(JSON.stringify([row.row, row.repeatedHeader, row.cells]));
  return hash.digest('hex');
}

function needsMapping(table: ImportTable, reason: ManualReason): NeedsMapping {
  return { status: 'NEEDS_MAPPING', reason, preview: previewImportTable(table) };
}

function fixedConversion(source: ImportTableAssistSource): Converted | undefined {
  const { table, formulaCells = [] } = source;
  const fixed =
    previewImportTable(table).suggestedMapping ??
    (String(table.format) === 'XLSX'
      ? previewImportTable({ ...table, format: 'CSV' }).suggestedMapping
      : undefined);
  if (fixed)
    return { status: 'FIXED', preview: convertWithImportTableAssist(table, formulaCells, fixed) };
}

/** 同意及模擬送件都存在記憶體，僅供離線流程串接。 */
export class ImportTableAssist {
  private readonly attempts = new Map<string, Attempt>();
  private readonly clock: () => number;
  private closed = false;

  constructor(private readonly dependencies: Dependencies) {
    this.clock = dependencies.clock ?? Date.now;
  }

  async prepare(
    scope: ImportTableAssistScope,
    selection?: ImportTableAssistSelection,
  ): Promise<Denied | NeedsMapping | Converted | Reviewed> {
    const currentScope = { ...scope };
    const key = keyFor(currentScope);
    const attempt = this.begin(key);
    if (!attempt) return denied;
    try {
      const source = await this.read(currentScope);
      if (!source || !this.isCurrent(key, attempt)) return denied;
      const { table, formulaCells = [] } = source;
      const fixed = fixedConversion(source);
      if (fixed) return fixed;

      if (selection === undefined) return needsMapping(table, 'MANUAL_SELECTED');
      const copy = buildImportTableAssistCopy(table, formulaCells, selection);
      if (!copy) return needsMapping(table, 'SELECTION_INVALID');
      const approval = {
        reviewId: randomUUID(),
        copyDigest: createHash('sha256').update(copy.text).digest('hex'),
      };
      const expiresAt = Math.min(source.expiresAt, this.clock() + REVIEW_DURATION_MS);
      const digest = sourceDigest(source);
      const remainingMs = expiresAt - this.clock();
      if (remainingMs <= 0) return denied;
      attempt.review = {
        approval,
        sourceDigest: digest,
        copy: copy.text,
        columns: copy.columns,
        expiresAt,
        consumed: false,
      };
      // 逾期回呼只清除自己持有的核可，即使同一份文件已建立新核可。
      attempt.expiryTimer = setTimeout(() => {
        if (this.attempts.get(key) === attempt) this.finish(key, attempt);
      }, remainingMs).unref();
      return { status: 'REVIEW', approval: { ...approval }, copy: copy.text, expiresAt };
    } finally {
      if (!attempt.review) this.finish(key, attempt);
    }
  }

  async suggest(
    scope: ImportTableAssistScope,
    approval: ImportTableAssistApproval,
    signal?: AbortSignal,
    stillAuthorized?: OfflineRecognitionAuthorization,
    turn?: SuggestionTurn,
  ): Promise<Denied | NeedsMapping | Converted> {
    const currentScope = { ...scope };
    const key = keyFor(currentScope);
    const attempt = this.attempts.get(key);
    if (
      !attempt ||
      !attempt.review ||
      attempt.review.consumed ||
      approval?.reviewId !== attempt.review.approval.reviewId ||
      approval.copyDigest !== attempt.review.approval.copyDigest
    )
      return denied;

    const reviewToSend = attempt.review;
    const { recognizer, transport } = this.dependencies;
    // 離線替身沒有遠端名額，維持進入時就領用同意。
    if (!recognizer) reviewToSend.consumed = true;
    let keepApproval = false;
    const cancellation = signal
      ? AbortSignal.any([signal, attempt.controller.signal])
      : attempt.controller.signal;
    if (signal)
      cancellation.addEventListener('abort', () => this.finish(key, attempt), {
        once: true,
        signal: attempt.controller.signal,
      });
    const run = async (window: SuggestionWindow): Promise<Denied | NeedsMapping | Converted> => {
      const activeSignal = AbortSignal.any([cancellation, window.signal]);
      const currentAttempt = () =>
        !activeSignal.aborted &&
        window.current() &&
        this.isCurrent(key, attempt) &&
        (!recognizer ||
          (hasRecognitionDeadline(stillAuthorized) &&
            this.clock() < stillAuthorized.sessionExpiresAt));
      if (!currentAttempt()) return denied;
      const source = await this.read(currentScope);
      if (
        !source ||
        !attempt.review ||
        !currentAttempt() ||
        sourceDigest(source) !== attempt.review.sourceDigest
      )
        return denied;

      if (!recognizer && !transport) return needsMapping(source.table, 'TRANSPORT_FAILED');
      let response: string | undefined;
      let slot: ImportRecognizerSlot | undefined;
      try {
        const request = { ...IMPORT_RECOGNITION_MODEL, copy: attempt.review.copy };
        const day = taiwanDay(this.clock());
        let sendCopy = () => transport!.suggest(request, activeSignal);
        if (recognizer) {
          if (!hasRecognitionDeadline(stillAuthorized) || !this.dependencies.deliver) return denied;
          const remaining =
            Math.min(source.expiresAt, stillAuthorized.sessionExpiresAt) - this.clock();
          if (remaining <= 0) return denied;
          const padded = prepareRecognitionSuggestion(request.copy);
          const claimed = await claimRecognition(
            recognizer,
            activeSignal,
            Math.min(window.deadlineAtMs, Date.now() + remaining),
            padded.limitBytes,
          );
          slot = claimed;
          if (
            !currentAttempt() ||
            !claimed.current() ||
            attempt.review !== reviewToSend ||
            reviewToSend.consumed
          ) {
            keepApproval = reviewToSend.consumed;
            return denied;
          }
          // 名額已取得。同步核對並領用同意，平行請求無法重複領用。
          reviewToSend.consumed = true;
          sendCopy = claimed.prepareSuggestion(padded.copy);
        }
        const send = () => {
          const result = sendCopy();
          turn?.holdUntilSettled(result);
          return result;
        };
        if (this.dependencies.deliver) {
          const delivered = await this.dependencies.deliver(
            source,
            () =>
              currentAttempt() &&
              (slot === undefined || (slot.current() && taiwanDay(this.clock()) === day)),
            stillAuthorized,
            send,
            slot?.delivered,
            slot?.signal,
          );
          if (delivered) response = await delivered.result;
          else if (slot?.signal.aborted) return denied;
        } else {
          if (stillAuthorized && !(await stillAuthorized())) return denied;
          if (!currentAttempt()) return denied;
          response = await send();
        }
      } catch (error) {
        if (
          error instanceof ImportRecognitionFailure &&
          error.kind === 'BUSY' &&
          currentAttempt()
        ) {
          keepApproval = true;
          throw new AppException(409, 'IMPORT_RECOGNITION_BUSY', '辨識忙碌，請稍後再試。');
        }
        // 供應商錯誤可能含回傳原文。只回傳固定原因，讓使用者改用人工對應。
      } finally {
        slot?.release();
      }

      if (!currentAttempt()) return denied;
      if (stillAuthorized && !(await stillAuthorized())) return denied;
      if (!currentAttempt()) return denied;
      const current = await this.read(currentScope);
      const review = attempt.review;
      if (!current || !review || sourceDigest(current) !== review.sourceDigest || !currentAttempt())
        return denied;
      if (response === undefined) return needsMapping(current.table, 'TRANSPORT_FAILED');
      const mapping = parseImportTableAssistResponse(response, review.columns);
      if (mapping === 'UNSURE') return needsMapping(current.table, 'UNSURE');
      if (!mapping) return needsMapping(current.table, 'MAPPING_INVALID');
      if ('fixed' in mapping.currency) {
        const { fixed } = mapping.currency;
        const conflicts = current.table.rows.some(
          ({ repeatedHeader, cells }) =>
            !repeatedHeader &&
            cells.some((cell) => {
              if (typeof cell !== 'string') return false;
              const code = cell.trim().toUpperCase();
              return code !== fixed && currencyDigits(code) !== undefined;
            }),
        );
        if (conflicts) return needsMapping(current.table, 'UNSURE');
      }
      return {
        status: 'SUGGESTED',
        preview: applyImportTableAssistMapping(
          current.table,
          current.formulaCells ?? [],
          mapping,
          true,
        ),
        mapping,
      };
    };
    try {
      return await (turn ? run(turn) : withSuggestionDeadline(run, () => denied, cancellation));
    } finally {
      if (!keepApproval) this.finish(key, attempt);
    }
  }

  async manuallyMap(
    scope: ImportTableAssistScope,
    input: unknown,
  ): Promise<Denied | NeedsMapping | Converted> {
    const currentScope = { ...scope };
    const key = keyFor(currentScope);
    const attempt = this.begin(key);
    if (!attempt) return denied;
    try {
      const source = await this.read(currentScope);
      if (!source || !this.isCurrent(key, attempt)) return denied;
      const { table, formulaCells = [] } = source;
      const fixed = fixedConversion(source);
      if (fixed) return fixed;
      const mapping = validateManualImportTableAssistMapping(table, input);
      if (!mapping) return needsMapping(table, 'MAPPING_INVALID');
      return {
        status: 'MANUAL',
        preview: applyImportTableAssistMapping(table, formulaCells, mapping),
      };
    } finally {
      this.finish(key, attempt);
    }
  }

  cancel(scope: ImportTableAssistScope, reviewId: string): void {
    const key = keyFor(scope);
    const attempt = this.attempts.get(key);
    if (attempt?.review?.approval.reviewId === reviewId) this.finish(key, attempt);
  }

  /** 關閉離線協助，清除副本並中止進行中的請求。 */
  close(): void {
    this.closed = true;
    for (const [key, attempt] of this.attempts) this.finish(key, attempt);
  }

  private async read(
    scope: Readonly<ImportTableAssistScope>,
  ): Promise<ImportTableAssistSource | undefined> {
    let source: ImportTableAssistSource | undefined;
    try {
      source = await this.dependencies.resolve(scope);
    } catch {
      return;
    }
    if (
      !source ||
      scope.actorId !== source.uploaderId ||
      scope.ledgerId !== source.ledgerId ||
      scope.documentId !== source.documentId ||
      !Number.isSafeInteger(source.expiresAt) ||
      this.clock() >= source.expiresAt ||
      !Number.isSafeInteger(source.contentVersion) ||
      source.contentVersion < 1 ||
      !Number.isSafeInteger(source.accessVersion) ||
      source.accessVersion < 1
    )
      return;
    const headerRow = source.headerRow ?? 1;
    if (
      !Number.isSafeInteger(headerRow) ||
      headerRow < 1 ||
      (String(source.table.format) === 'XLSX' &&
        (!source.formulaCells || source.headerRow === undefined))
    )
      return;
    if (source.formulaCells?.length) {
      const rows = new Map(source.table.rows.map((row) => [row.row, row]));
      if (
        source.formulaCells.some(
          ({ row, column }) =>
            !rows.has(row) ||
            rows.get(row)?.repeatedHeader ||
            !Number.isSafeInteger(column) ||
            column < 1 ||
            column > source.table.headers.length,
        )
      )
        return;
    }
    return source;
  }

  private begin(key: string): Attempt | undefined {
    if (this.closed) return;
    for (const [pendingKey, attempt] of this.attempts) {
      if (pendingKey === key || !this.isCurrent(pendingKey, attempt))
        this.finish(pendingKey, attempt);
    }
    if (this.closed) return;
    const attempt = { controller: new AbortController() };
    this.attempts.set(key, attempt);
    return attempt;
  }

  private isCurrent(key: string, attempt: Attempt): boolean {
    return (
      this.attempts.get(key) === attempt &&
      (!attempt.review || this.clock() < attempt.review.expiresAt)
    );
  }

  private finish(key: string, attempt: Attempt): void {
    if (this.attempts.get(key) === attempt) this.attempts.delete(key);
    clearTimeout(attempt.expiryTimer);
    attempt.expiryTimer = undefined;
    attempt.review = undefined;
    attempt.controller.abort();
  }
}

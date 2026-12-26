/** 逐頁遮蔽及表格建議由 S3 處理。在程序內保存本次畫面核對進度。 */
import { randomUUID } from 'node:crypto';
import { AppException } from '../common/exceptions/app.exception';
import type { PrismaService } from '../prisma/prisma.service';
import {
  ImportDocumentService,
  type OfflineDocumentBatchRecognizer,
} from './import-document.service';
import {
  IMPORT_RECOGNITION_DISCLOSURE,
  ImportRecognitionTurn,
  type OfflineRecognitionAuthorization,
  type SuggestionTurn,
} from './import-recognition';
import type { ImportRecognizerClient } from './import-recognizer-client';
import type { ColumnFields } from './import-review-view.types';
import type { RedactionRectangle } from './import-preview-image';
import { invalidDesktop, staleDesktop } from './import-review-view';
import type {
  DocumentTurn,
  ImportStagingService,
  RecognitionOpening,
} from './import-staging.service';
import type { BatchScope, DocumentScope, SourceType } from './import-staging.types';
import { previewImportTable, readLocalImportTable, type ImportTableMapping } from './import-table';
import { ImportTableAssistStaging } from './import-table-assist-staging';
import type { ImportTableAssistApproval, ImportTableAssistTransport } from './import-table-assist';
import type { ManualImportTableMapping } from './import-table-assist-mapping';
import type { XlsxSelection } from './import-xlsx';
import { z } from 'zod';

export type PageChange =
  | { kind: 'mask'; value: boolean; revision: string; rectangle?: RedactionRectangle }
  | { kind: 'replace'; revision: string; rectangles: readonly RedactionRectangle[] }
  | { kind: 'check'; value: boolean; revision: string };
type Columns = { suggestRevision?: string; sheet?: string; headerRow?: number };
type ColumnPreview = ReturnType<typeof tableView>;

export interface StagedReviewDocument {
  documentId: string;
  sourceType: SourceType;
  pageCount: number;
  pagesDone: number;
  contentVersion: number;
  status: string;
  failureCode?: string | null;
  expiresAt: number;
}

export interface ImportDisclosure {
  recipient: string;
  purpose: string;
  fields: string;
  retention: string;
}

export interface DocumentReviewOptions {
  recognize?: OfflineDocumentBatchRecognizer;
  recognizer?: ImportRecognizerClient;
  dailyPageLimit?: number;
  transport?: ImportTableAssistTransport;
  previewPolicy?: {
    defaultRectangle: (width: number, height: number) => RedactionRectangle;
    requireMask: boolean;
  };
  reportProviderError?: (error: unknown) => void;
  documentTurn?: DocumentTurn;
  accessVersion(scope: DocumentScope): Promise<number | undefined>;
  clock: () => number;
}

interface PageProgress {
  scope: DocumentScope;
  viewer: string;
  version: string;
  revision: string;
  masked: Set<number>;
  seen: Set<number>;
  checked: Set<number>;
  declined: boolean;
  consentUsed?: boolean;
  expiresAt: number;
}

interface TableProgress {
  scope: DocumentScope;
  viewer: string;
  revision: string;
  version: number;
  expiresAt: number;
  approval?: ImportTableAssistApproval;
  confirmationId?: string;
  xlsx?: XlsxSelection;
  view: ColumnPreview;
}

const unavailable = () => new AppException(503, 'IMPORT_PROVIDER_UNAVAILABLE', '辨識能力未啟用');
const disabledDisclosure: ImportDisclosure = {
  recipient: '未啟用',
  purpose: '辨識文件',
  fields: '核對後的影像副本',
  retention: '預覽副本暫存在記憶體',
};

const emptyFields: ColumnFields = {
  date: '',
  title: '',
  direction: '',
  amount: '',
  currency: '',
  transfer: '',
};
const columnAliases = {
  date: /^(?:date|day|recorded|日期)$/i,
  amount: /^(?:amount|value|金額)$/i,
  direction: /^(?:flow|type|方向)$/i,
  currency: /^(?:currency|ccy|幣別)$/i,
};
const copySchema = z.object({
  headers: z.array(z.object({ column: z.number(), label: z.string() })),
  samples: z.array(z.array(z.object({ column: z.number(), value: z.string() }))),
});

function tableView(columns: string[], revision: string, xlsx?: XlsxSelection, sheets?: string[]) {
  return {
    columns,
    revision,
    fields: { ...emptyFields },
    suggested: false,
    canSuggest: false,
    sample: [] as string[][],
    sampleHeaders: [] as string[],
    sheet: xlsx?.sheet,
    headerRow: xlsx?.headerRow ?? 1,
    sheets,
  };
}

function mapping(columns: string[], fields: ColumnFields): ManualImportTableMapping {
  const index = (name: string) => {
    const position = columns.indexOf(name);
    if (position < 0 || columns.lastIndexOf(name) !== position)
      throw invalidDesktop('請選擇名稱唯一的表格欄位');
    return position + 1;
  };
  const amount = index(fields.amount);
  const direction = fields.direction ? index(fields.direction) : undefined;
  return {
    dates: { column: index(fields.date), format: 'ISO' },
    amount: direction
      ? {
          unsigned: amount,
          type: direction,
          income: ['income', '收入'],
          expense: ['expense', '支出'],
          transfer: fields.transfer ? ['transfer', '轉帳'] : [],
        }
      : { signed: amount, positive: 'CREDIT' },
    currency: fields.currency ? { column: index(fields.currency) } : { fixed: 'TWD' },
    description: fields.title ? index(fields.title) : undefined,
    account: fields.account ? index(fields.account) : undefined,
    category: fields.category ? index(fields.category) : undefined,
    transferAccount: fields.transfer ? index(fields.transfer) : undefined,
    numberFormat: { decimal: 'DOT', grouping: false },
  };
}

function columnFields(
  columns: string[],
  {
    dates,
    amount,
    currency,
    description,
    account,
    category,
    transferAccount,
  }: ImportTableMapping | ManualImportTableMapping,
): ColumnFields {
  const label = (column?: number) => columns[(column ?? 0) - 1] ?? '';
  const date =
    'single' in dates
      ? dates.single
      : 'column' in dates
        ? dates.column
        : dates[dates.basis === 'PURCHASE' ? 'purchase' : 'posting'];
  return {
    date: label(typeof date === 'number' ? date : date?.column),
    amount: label(
      'unsigned' in amount ? amount.unsigned : 'signed' in amount ? amount.signed : undefined,
    ),
    direction: label('type' in amount ? amount.type : undefined),
    currency: label('column' in currency ? currency.column : undefined),
    title: label(description),
    account: label(account),
    category: label(category),
    transfer: label(transferAccount),
  };
}

/** 拒用另一個畫面的暫時同意。重啟後由隔離暫存重新產生副本。 */
export class ImportDocumentReview {
  private readonly images: ImportDocumentService;
  private readonly recognitionTurn = new ImportRecognitionTurn();
  private readonly tables: ImportTableAssistStaging;
  private readonly pages = new Map<string, PageProgress>();
  private readonly columns = new Map<string, TableProgress>();
  private pruneTimer?: NodeJS.Timeout;
  private draining: Promise<number> = Promise.resolve(0);

  constructor(
    private readonly staging: ImportStagingService,
    prisma: PrismaService,
    private readonly options: DocumentReviewOptions,
  ) {
    this.images = new ImportDocumentService(
      staging,
      prisma,
      undefined,
      options.dailyPageLimit ?? 100,
      options.clock,
      (input, expiresAt) => staging.decodePreview(input, expiresAt),
      options.recognize,
      this.recognitionTurn,
      false,
      options.recognizer,
    );
    this.tables = new ImportTableAssistStaging({ staging, ...options });
  }

  private canRecognize(): boolean {
    return this.options.recognizer?.available() ?? this.options.recognize !== undefined;
  }

  private canSuggest(): boolean {
    return this.options.recognizer?.available() ?? this.options.transport !== undefined;
  }

  close() {
    this.images.close();
    this.tables.close();
    clearTimeout(this.pruneTimer);
    this.pages.clear();
    this.columns.clear();
  }

  declined(scope: DocumentScope): boolean {
    this.prune();
    return this.pages.get(this.key(scope))?.declined ?? false;
  }

  hasImageApproval(scope: DocumentScope, revision: string): boolean {
    if (!this.options.recognizer) return false;
    const progress = this.pages.get(this.key(scope));
    return progress?.revision === revision && this.images.hasApproval(scope, progress.version);
  }

  interruptApproval(
    scope: DocumentScope,
    viewer: string,
    revision: string,
    contentVersion: number,
  ): void {
    const progress = this.pages.get(this.key(scope));
    if (progress?.viewer === viewer && progress.revision === revision)
      this.images.interruptApproval(scope, progress.version, contentVersion);
  }

  invalidate(scope: DocumentScope): void {
    const key = this.key(scope);
    this.pages.delete(key);
    this.columns.delete(key);
    this.images.invalidate(scope);
    this.tables.invalidate(scope);
  }

  invalidateBatch(scope: BatchScope): void {
    for (const progress of [...this.pages.values(), ...this.columns.values()]) {
      const candidate = progress.scope;
      if (
        candidate.ledgerId === scope.ledgerId &&
        candidate.uploaderId === scope.uploaderId &&
        candidate.batchId === scope.batchId
      )
        this.invalidate(candidate);
    }
    this.images.invalidateBatch(scope);
  }

  private key(scope: DocumentScope): string {
    return JSON.stringify([scope.ledgerId, scope.uploaderId, scope.batchId, scope.documentId]);
  }

  drain(scope?: DocumentScope) {
    // 同一個暫存服務只有一個領件者。等上一輪結束才處理下一輪。
    const run = () =>
      this.images.drain(
        undefined,
        scope && this.options.reportProviderError
          ? { scope, report: this.options.reportProviderError }
          : undefined,
        this.options.documentTurn,
      );
    const draining = this.draining.then(run);
    this.draining = draining.catch(() => 0);
    return draining;
  }

  private prune() {
    const now = this.options.clock();
    for (const map of [this.pages, this.columns]) {
      for (const [key, progress] of map) if (progress.expiresAt <= now) map.delete(key);
    }
  }

  private schedulePrune() {
    clearTimeout(this.pruneTimer);
    const expiresAt = Math.min(
      ...[...this.pages.values(), ...this.columns.values()].map((progress) => progress.expiresAt),
    );
    if (!Number.isFinite(expiresAt)) return;
    this.pruneTimer = setTimeout(
      () => {
        this.prune();
        this.schedulePrune();
      },
      Math.max(1, expiresAt - this.options.clock()),
    );
    this.pruneTimer.unref();
  }

  private async image(scope: DocumentScope, rebuild: boolean) {
    const copy = await this.images.preview(scope, rebuild);
    if (!copy) throw staleDesktop();
    return copy;
  }

  async preview(
    scope: DocumentScope,
    document: StagedReviewDocument,
    viewer: string,
    page: number,
    change?: PageChange,
  ) {
    this.prune();
    if (document.sourceType !== 'PDF' && document.sourceType !== 'IMAGE')
      throw invalidDesktop('請選擇可逐頁預覽的文件');
    if (document.status === 'FAILED' || document.status === 'REVIEW_READY') throw staleDesktop();
    const skipped = change ? undefined : await this.images.advanceInterruptedPreview(scope);
    const index = page - 1;
    let copy = await this.image(scope, !change);
    let png = copy.pages[index];
    if (!png) throw invalidDesktop('找不到這一頁');
    let progress = this.pages.get(this.key(scope));
    if (!progress || progress.viewer !== viewer || progress.version !== copy.version) {
      if (change) throw staleDesktop();
      if (progress?.viewer !== viewer) this.images.revokeConsent(scope);
      // 換身分或重開頁面後須重新檢查。保留既有像素遮蔽供再次預覽。
      progress = {
        scope,
        viewer,
        version: copy.version,
        revision: randomUUID(),
        masked:
          skipped !== undefined && progress
            ? new Set(
                [...progress.masked]
                  .filter((page) => page >= skipped)
                  .map((page) => page - skipped),
              )
            : progress?.version === copy.version
              ? progress.masked
              : new Set(),
        checked: new Set(),
        seen: new Set(),
        declined: skipped !== undefined && (progress?.declined ?? false),
        expiresAt: document.expiresAt,
      };
      this.pages.set(this.key(scope), progress);
      this.schedulePrune();
    }
    if (change) {
      if (progress.revision !== change.revision) throw staleDesktop();
      if (change.kind !== 'check') {
        const width = png.readUInt32BE(16);
        const height = png.readUInt32BE(20);
        const rectangles =
          change.kind === 'replace'
            ? change.rectangles
            : change.value
              ? [change.rectangle ?? this.options.previewPolicy?.defaultRectangle(width, height)]
              : [];
        if (
          rectangles.some(
            (rectangle) =>
              !rectangle ||
              rectangle.left >= rectangle.right ||
              rectangle.top >= rectangle.bottom ||
              rectangle.right > width ||
              rectangle.bottom > height,
          )
        )
          throw invalidDesktop('遮蔽框須在預覽頁面內');
        progress.revision = randomUUID();
        progress.checked.delete(index);
        if (
          !(await this.images.setRedactions(
            scope,
            index,
            rectangles.filter((rectangle) => rectangle !== undefined),
            copy.version,
          ))
        )
          throw staleDesktop();
        copy = await this.image(scope, false);
        progress.version = copy.version;
        png = copy.pages[index]!;
        if (rectangles.length) progress.masked.add(index);
        else progress.masked.delete(index);
      } else if (change.value) {
        if (this.options.previewPolicy?.requireMask && !progress.masked.has(index))
          throw invalidDesktop('請先遮蔽這一頁');
        if (!progress.seen.has(index)) throw invalidDesktop('請先讀取這一頁');
        progress.checked.add(index);
      } else progress.checked.delete(index);
      if (change.kind === 'check') progress.revision = randomUUID();
      progress.consentUsed = false;
    }
    progress.seen.add(index);
    const sourcePage = document.pageCount - copy.pages.length + page;
    const maxPages = await this.images.maxPages(scope);
    const canConsent = this.canRecognize();
    const disclosure = canConsent ? IMPORT_RECOGNITION_DISCLOSURE : disabledDisclosure;
    return {
      page,
      sourcePage,
      pageCount: copy.pages.length,
      revision: progress.revision,
      checked: progress.checked.has(index),
      allChecked: progress.checked.size === copy.pages.length,
      masked: progress.masked.has(index),
      accountText: '',
      lines: [],
      image: { pngBase64: png.toString('base64'), alt: `第 ${sourcePage} 頁預覽副本` },
      canConsent,
      disclosure:
        canConsent || !this.options.recognizer
          ? {
              ...disclosure,
              fields: `${disclosure.fields}。這次送 ${copy.pages.length} 頁，每次最多 ${maxPages} 頁。`,
            }
          : disabledDisclosure,
    };
  }

  async readColumns(
    scope: DocumentScope,
    document: StagedReviewDocument,
    viewer: string,
    op: Columns,
    stillAuthorized?: OfflineRecognitionAuthorization,
    request?: {
      opening: RecognitionOpening;
      verifyResponse: (current: () => boolean) => Promise<void>;
    },
  ): Promise<ColumnPreview & { disclosure?: ImportDisclosure }> {
    this.prune();
    if (document.sourceType === 'PDF' || document.sourceType === 'IMAGE')
      throw invalidDesktop('這份文件不是表格');
    if ((op.sheet && document.sourceType !== 'XLSX') || (op.headerRow && !op.sheet))
      throw invalidDesktop('只有 Excel 可指定工作表與表頭');
    const revisionToSuggest = op.suggestRevision;
    if (revisionToSuggest) {
      const opening = request?.opening ?? this.staging.captureRecognitionOpening(scope);
      return this.recognitionTurn.suggestion(
        (turn) =>
          this.suggestColumns(
            scope,
            document,
            viewer,
            revisionToSuggest,
            stillAuthorized,
            turn,
            opening,
            request?.verifyResponse,
          ),
        opening.signal,
      );
    }

    const xlsx = op.sheet ? { sheet: op.sheet, headerRow: op.headerRow ?? 1 } : undefined;
    const loaded = await readLocalImportTable(
      await this.staging.readPreviewOriginal(scope, document.contentVersion),
      document.sourceType,
      xlsx,
    );
    const { table, preview, needsSelection } = loaded;
    const revision = randomUUID();
    const view = tableView(table.headers, revision, xlsx, preview?.availableSheets);
    const pending: TableProgress = {
      scope,
      viewer,
      revision,
      version: document.contentVersion,
      view,
      xlsx,
      expiresAt: document.expiresAt,
    };
    this.columns.set(this.key(scope), pending);
    this.schedulePrune();
    if (needsSelection) return view;
    const columns = table.headers.map((_, index) => index + 1).slice(0, 32);
    const row = table.rows.find((entry) => !entry.repeatedHeader);
    const cells = Object.entries(columnAliases).flatMap(([key, pattern]) => {
      const column = table.headers.findIndex((label) => pattern.test(label)) + 1;
      const kind =
        key === 'date'
          ? 'DATE'
          : key === 'currency'
            ? 'CURRENCY'
            : key === 'amount'
              ? 'NUMBER'
              : 'TYPE';
      return column > 0 && columns.includes(column) ? [{ column, kind } as const] : [];
    });
    const prepared = await this.tables.prepare(scope, {
      xlsx,
      share: {
        columns,
        samples: row && cells.length && table.rows.length > 1 ? [{ row: row.row, cells }] : [],
      },
    });
    const fixed = previewImportTable(table).suggestedMapping;
    if (prepared.status === 'FIXED' && prepared.confirmationId && fixed) {
      // 選定工作表後可沿用本機轉換的結果。再次指定欄位才需重新對應。
      pending.confirmationId = prepared.confirmationId;
      view.fields = columnFields(view.columns, fixed);
      view.suggested = true;
    }
    if (prepared.status === 'REVIEW') {
      pending.approval = prepared.approval;
      pending.expiresAt = Math.min(pending.expiresAt, prepared.expiresAt);
      this.schedulePrune();
      const copy = copySchema.parse(JSON.parse(prepared.copy));
      view.canSuggest = this.canSuggest();
      view.sampleHeaders = copy.headers.map(({ label }) => label);
      view.sample = copy.samples.map((sample) =>
        copy.headers.map(
          ({ column }) => sample.find((cell) => cell.column === column)?.value ?? '—',
        ),
      );
    }
    return { ...view, disclosure: view.canSuggest ? IMPORT_RECOGNITION_DISCLOSURE : undefined };
  }

  private async suggestColumns(
    scope: DocumentScope,
    document: StagedReviewDocument,
    viewer: string,
    revision: string,
    stillAuthorized: OfflineRecognitionAuthorization | undefined,
    turn: SuggestionTurn,
    opening: RecognitionOpening,
    verifyResponse?: (current: () => boolean) => Promise<void>,
  ): Promise<ColumnPreview> {
    if (!this.canSuggest()) throw unavailable();
    const pending = this.columns.get(this.key(scope));
    if (
      !pending ||
      pending.viewer !== viewer ||
      pending.revision !== revision ||
      pending.version !== document.contentVersion ||
      !pending.approval
    )
      throw staleDesktop();
    const approval = pending.approval;
    const result = await this.tables.suggest(scope, approval, stillAuthorized, turn, opening);
    pending.approval = undefined;
    if (result.status !== 'SUGGESTED' || !result.confirmationId || !result.mapping)
      throw invalidDesktop('無法取得可用建議，請手動指定欄位');
    await verifyResponse?.(turn.current);
    this.staging.verifyRecognitionOpening(scope, opening);
    if (this.columns.get(this.key(scope)) !== pending || pending.revision !== revision)
      throw staleDesktop();
    const view = {
      ...pending.view,
      revision: randomUUID(),
      suggested: true,
      fields: columnFields(pending.view.columns, result.mapping),
    };
    if (!turn.commit()) throw invalidDesktop('無法取得可用建議，請手動指定欄位');
    pending.revision = view.revision;
    pending.confirmationId = result.confirmationId;
    pending.view = view;
    return view;
  }

  async applyColumns(
    scope: DocumentScope,
    doc: StagedReviewDocument,
    viewer: string,
    action: { revision: string; fields: ColumnFields },
    stillAuthorized?: () => Promise<boolean>,
  ) {
    this.prune();
    const pending = this.columns.get(this.key(scope));
    if (
      !pending ||
      pending.viewer !== viewer ||
      pending.revision !== action.revision ||
      pending.version !== doc.contentVersion
    )
      throw staleDesktop();
    pending.revision = randomUUID();
    const sameMapping = Object.entries(action.fields).every(
      ([key, value]) => pending.view.fields[key as keyof ColumnFields] === value,
    );
    const result =
      pending.confirmationId && sameMapping
        ? pending.confirmationId
        : await this.tables.manuallyMap(
            scope,
            mapping(pending.view.columns, action.fields),
            pending.xlsx,
          );
    const confirmationId =
      typeof result === 'string'
        ? result
        : 'confirmationId' in result
          ? result.confirmationId
          : undefined;
    if (!confirmationId) throw invalidDesktop('欄位對應無法產生可核對的草稿');
    if ((await this.tables.confirm(scope, confirmationId, stillAuthorized)).status !== 'PUBLISHED')
      throw staleDesktop();
    this.columns.delete(this.key(scope));
  }

  async consent(
    scope: DocumentScope,
    viewer: string,
    action: { revision: string; consent: boolean; reviewedPages?: readonly number[] },
    stillAuthorized?: OfflineRecognitionAuthorization,
  ) {
    this.prune();
    const progress = this.pages.get(this.key(scope));
    if (action.consent && progress?.consentUsed) throw staleDesktop();
    const copy = await this.image(scope, false);
    if (
      progress?.viewer !== viewer ||
      progress.revision !== action.revision ||
      progress.version !== copy.version
    )
      throw staleDesktop();
    // 正式同意只回布林值。外送期間沿用同一版，讓使用者能修改或撤回。
    if (!this.options.recognizer || !action.consent) progress.revision = randomUUID();
    if (!action.consent) {
      await this.images.confirm(scope, copy.version, [], false);
      progress.checked.clear();
      const renewed = await this.image(scope, false);
      progress.version = renewed.version;
      progress.declined = true;
      progress.consentUsed = false;
      return;
    }
    if (!this.canRecognize()) throw unavailable();
    const checked = action.reviewedPages?.map((page) => page - 1) ?? [...progress.checked];
    if (
      checked.length !== copy.pages.length ||
      new Set(checked).size !== checked.length ||
      // 清單由前端送來。遮蔽或撤回會清除後端的檢查紀錄，須重新檢查才可送出。
      checked.some((page) => !progress.checked.has(page)) ||
      (this.options.previewPolicy?.requireMask && progress.masked.size !== copy.pages.length)
    )
      throw invalidDesktop('請先逐頁預覽並檢查');
    if (!(await this.images.confirm(scope, copy.version, checked, true, stillAuthorized)))
      throw staleDesktop();
    progress.declined = false;
    if (this.options.recognizer) progress.consentUsed = true;
    // 桌機替身回傳本次辨識結果。正式入口在回覆同意後由背景佇列處理。
    if (!this.options.documentTurn) {
      await this.drain(scope);
      this.pages.delete(this.key(scope));
    }
  }
}

/** 桌機審核所需的讀取及暫存操作。測試服務可替換固定回應。 */
import type {
  ConfirmationDetail,
  ConfirmationRecord,
  Page,
  PostingApproval,
  PostingResult,
  PostingSummary,
  UndoApproval,
  UndoPreview,
  UndoResult,
} from './import-accounting';

export const REVIEW_FILTERS = {
  all: '全部',
  ready: '可入帳',
  missing: '待補資料',
  duplicate: '疑似重複',
  match: '待配對',
  issue: '核對異常',
  skipped: '已略過',
  booked: '已入帳',
  undone: '已撤銷',
} as const;

export type ReviewFilter = keyof typeof REVIEW_FILTERS;
export type ReviewScope = { filter: ReviewFilter; documentId: string; page: number };
export const INITIAL_SCOPE: ReviewScope = { filter: 'all', documentId: '', page: 1 };

export interface ReviewBatch {
  id: string;
  title: string;
  pending: number;
  expiryNotice: string | null;
  nextDraftExpiryAt?: number | null;
}

export interface ResumableBatch extends ReviewBatch {
  matches: number;
}

export interface ReviewDocument {
  uploadRejected?: boolean;
  id: string;
  name: string;
  state: 'preview' | 'declined' | 'columns' | 'ready' | 'failed' | 'paused' | 'queued' | 'reading';
  pageCount: number;
  draftCount: number;
  exclusion: { position: string; reason: string } | null;
  error: string | null;
  contentVersion?: number;
  pagesDone?: number;
}

export interface DocumentPreview {
  reviewVersion?: string;
  page: number;
  sourcePage?: number;
  pageCount: number;
  revision: string;
  checked: boolean;
  allChecked: boolean;
  masked: boolean;
  accountText: string;
  lines: { date: string; title: string; amount: ReviewAmount | null }[];
  image?: { pngBase64: string; alt: string };
  canConsent?: boolean;
  disclosure?: { recipient: string; purpose: string; fields: string; retention: string };
}

export const COLUMN_LABELS = {
  date: '日期欄',
  title: '摘要欄',
  direction: '方向欄',
  amount: '金額欄',
  currency: '幣別欄',
  transfer: '轉帳關係欄',
} as const;

export type ColumnFields = Record<keyof typeof COLUMN_LABELS, string> & {
  account?: string;
  category?: string;
};
export interface ColumnPreview {
  reviewVersion?: string;
  revision: string;
  columns: string[];
  sample: string[][];
  fields: ColumnFields;
  suggested: boolean;
  canSuggest?: boolean;
  disclosure?: DocumentPreview['disclosure'];
  sampleHeaders?: string[];
  sheets?: string[];
  sheet?: string;
  headerRow?: number;
}

export interface ReviewAmount {
  currency: string;
  minor: number | string;
  decimalPlaces: number;
}

export type ReceiptMode = 'TOTAL' | 'ITEMS' | 'CATEGORY';

export interface ReceiptSource {
  id: string;
  title: string;
  positions: string[];
  money: ReviewAmount | null;
}

export interface ReviewReceipt {
  date: string;
  merchant: string;
  mode: ReceiptMode | null;
  paid: ReceiptSource | null;
  items: (ReceiptSource & { categoryId: string | null })[];
  adjustments: (ReceiptSource & { itemId: string | null; kind: 'DISCOUNT' | 'TAX' })[];
  categories: { id: string; name: string }[];
  difference: ReviewAmount | null;
  plannedEntries: number;
  canEdit: boolean;
  issues: string[];
}

export interface DraftFields {
  title: string;
  date: string;
  /** 保留使用者輸入的十進位字串，交給服務驗證。 */
  amount: string;
  direction: '支出' | '收入' | '轉帳';
  account: string;
  category: string;
  keepDuplicate: boolean;
  settlement?: string;
  statementTotal?: string;
  statementReason?: string;
}

export const REVIEW_TYPE_LABELS = {
  EXPENSE: '支出',
  INCOME: '收入',
  REFUND: '退款',
  FEE: '手續費',
  TRANSFER: '轉帳',
} as const;

export type ReviewType = keyof typeof REVIEW_TYPE_LABELS;
export type EditableReviewType = ReviewType;
export type ReviewFlow = 'IN' | 'OUT';

export interface ReviewCategory {
  id: string;
  name: string;
  type: 'EXPENSE' | 'INCOME';
}

export interface ReviewTransferCandidate {
  id: string;
  kind: 'PAIR' | 'EXISTING' | 'DUPLICATE';
  documentId?: string;
  title: string;
  date: string;
  account: string;
  money: ReviewAmount | null;
  dayGap: number | null;
  canLink: boolean;
  canSkipDuplicate: boolean;
}

export interface ReviewDraft extends DraftFields {
  id: string;
  /** 收據決定使用的草稿識別碼。一般操作仍使用清單列的 id。 */
  draftId?: string;
  receipt?: ReviewReceipt;
  documentId: string;
  status: Exclude<ReviewFilter, 'all'>;
  reasons: string[];
  positions: string[];
  money: ReviewAmount | null;
  sourceMoney: ReviewAmount | null;
  selection: 'none' | 'explicit' | 'bulk';
  selected: boolean;
  canReviewIndividually: boolean;
  canEdit: boolean;
  canSkip: boolean;
  duplicateReference: string | null;
  group: string | null;
  canSelectGroup?: boolean;
  accountId?: string;
  transferAccountId?: string;
  transfer?: { kind: 'PAIR' | 'ACCOUNT' | 'LINK'; from: string; to: string; otherDraftId?: string };
  transferCandidates?: ReviewTransferCandidate[];
  groupMembers?: { id: string; documentId: string; title: string }[];
  staged?: boolean;
  settlementCurrency?: string;
  type?: ReviewType | null;
  flow?: ReviewFlow | null;
  canSetType?: boolean;
  typeConfirmationRequired?: boolean;
  refundReferences?: { id: string; extent: 'FULL' | 'PARTIAL'; reference?: string }[];
}

export type ReviewStatusCode =
  | 'READY'
  | 'NEEDS_DATA'
  | 'DUPLICATE'
  | 'NEEDS_MATCH'
  | 'RECONCILIATION_ISSUE'
  | 'SKIPPED'
  | 'POSTED'
  | 'UNDONE';

export interface ReviewView {
  batch: ReviewBatch;
  version: string;
  reviewVersion?: PostingApproval['review'];
  scope: ReviewScope;
  documents: ReviewDocument[];
  batchTotals: { sourceRows: number; drafts: number; booked: number; undone: number };
  counts: Record<ReviewFilter, number>;
  /** 整批各主狀態筆數，不受篩選與文件條件影響。 */
  statusCounts?: Record<ReviewStatusCode, number>;
  rows: ReviewDraft[];
  pages: number;
  bulkCount: number;
  canMatch: boolean;
  accounts: string[];
  categories: string[];
  categoryOptions?: ReviewCategory[];
  accountOptions?: { id: string; name: string }[];
  selection: {
    selected: number;
    remaining: number;
    expected: number;
    links: number;
    notices: string[];
    canSummarize: boolean;
    totals: CurrencyTotals[];
  };
}

export interface MatchingPreview {
  revision: string;
  account: { name: string; kind: string; institution: string };
  category: string;
  categoryId?: string | null;
  candidates: { id: string; title: string; source: string; exception: string | null }[];
  suggestedIds: string[];
}

export interface CurrencyTotals {
  currency: string;
  count: number;
  income: ReviewAmount;
  expense: ReviewAmount;
  transfer: ReviewAmount;
}

export interface ConfirmationPreview {
  scope: string;
  selected: number;
  remaining: number;
  sourceRows: number;
  drafts: number;
  expected: number;
  links: number;
  totals: CurrencyTotals[];
  accounts: string[];
  categories: string[];
  approval?: PostingApproval;
  posting?: PostingSummary;
}

export type SetDraftType = {
  kind: 'setType';
  id: string;
  type: EditableReviewType;
  flow: ReviewFlow;
  categoryId?: string;
  transferAccountId?: string;
};
export type EditDraft = { kind: 'edit'; id: string; fields: DraftFields };

export type ReviewAction =
  | { kind: 'select'; id: string; selected: boolean }
  | { kind: 'selectGroup'; id: string; selected: boolean }
  | { kind: 'selectPage'; selected: boolean }
  | { kind: 'selectScope' | 'clearScope' }
  | EditDraft
  | SetDraftType
  | {
      kind: 'receipt';
      id: string;
      mode: ReceiptMode;
      paid: string;
      items: Pick<ReviewReceipt['items'][number], 'id' | 'categoryId'>[];
      adjustments: Pick<ReviewReceipt['adjustments'][number], 'id' | 'itemId' | 'kind'>[];
    }
  | { kind: 'receiptDetails'; id: string; date?: string; merchant?: string }
  | { kind: 'correctRow'; id: string; itemId: string; amount: string; reason: string }
  | { kind: 'skip'; id: string; skipped: boolean; existingId?: string }
  | { kind: 'pairTransfer'; id: string; otherDraftId: string; existingId?: string }
  | { kind: 'linkTransfer'; id: string; existingId: string }
  | { kind: 'unlinkTransfer'; id: string }
  | { kind: 'reviewIndividually'; id: string }
  | {
      kind: 'match';
      revision: string;
      ids: string[];
      account: string;
      category?: string;
      categoryId?: string;
    }
  | { kind: 'consent' | 'decline'; documentId: string; revision: string; reviewedPages?: number[] }
  | { kind: 'applyColumns'; documentId: string; revision: string; fields: ColumnFields };

export interface ReviewRequest {
  batchId: string;
  scope: ReviewScope;
  signal: AbortSignal;
}

export type VersionedReviewRequest = ReviewRequest & {
  version: string;
  coreVersion?: PostingApproval['review'];
};
export type DocumentRequest = VersionedReviewRequest & { documentId: string };

/** 每份服務只用於同一個身分及帳本。 */
export interface ImportReviewService {
  list(signal: AbortSignal): Promise<ReviewBatch[]>;
  upload(
    files: File[],
    signal: AbortSignal,
    onBatch?: (batchId: string) => void,
    onFile?: (file: File, accepted: boolean) => void,
  ): Promise<ReviewBatch>;
  seedExample?(signal: AbortSignal): Promise<ReviewBatch>;
  review(request: ReviewRequest): Promise<ReviewView>;
  resume?(request: ReviewRequest): Promise<ReviewView>;
  apply(
    request: VersionedReviewRequest,
    action: ReviewAction,
    onWritten?: () => void,
  ): Promise<ReviewView>;
  preview(
    request: DocumentRequest,
    page: number,
    change?:
      | { kind: 'check'; value: boolean; revision: string }
      | {
          kind: 'mask';
          value: boolean;
          revision: string;
          rectangle?: { top: number; left: number; bottom: number; right: number };
        },
  ): Promise<DocumentPreview>;
  columns(
    request: DocumentRequest,
    suggestRevision?: string,
    worksheet?: { sheet: string; headerRow: number },
  ): Promise<ColumnPreview>;
  matching(request: VersionedReviewRequest): Promise<MatchingPreview>;
  confirmation(request: VersionedReviewRequest): Promise<ConfirmationPreview>;
}

export type CreateReviewService = (identity: string) => ImportReviewService;

/** 正式入口才提供正式寫入與歷史。 */
export interface ProductionReviewService extends ImportReviewService {
  listPage(
    page: number,
    signal: AbortSignal,
    batchStatus?: { isExpired: (id: string) => boolean; expire: (id: string) => void },
  ): Promise<Page<ReviewBatch>>;
  retry(request: ReviewRequest, document: ReviewDocument): Promise<ReviewView>;
  replace(request: ReviewRequest, document: ReviewDocument, file: File): Promise<ReviewView>;
  post(
    batchId: string,
    approval: PostingApproval,
    key: string,
    resume: boolean,
    signal: AbortSignal,
  ): Promise<PostingResult>;
  history(page: number, signal: AbortSignal): Promise<Page<ConfirmationRecord>>;
  record(batchId: string, confirmationId: string, signal: AbortSignal): Promise<ConfirmationDetail>;
  undoPreview(
    batchId: string,
    confirmationId: string,
    signal: AbortSignal,
    groupIds?: string[],
  ): Promise<UndoPreview>;
  undo(
    batchId: string,
    approval: UndoApproval,
    key: string,
    signal: AbortSignal,
  ): Promise<UndoResult>;
  undoRecord(batchId: string, undoId: string, signal: AbortSignal): Promise<UndoResult>;
  dismissRejected(batchId: string, documentId: string): void;
  discardUpload(): void;
  discardPanelUpload(batchId: string): ReadonlySet<File> | undefined;
  clearSession(): void;
}

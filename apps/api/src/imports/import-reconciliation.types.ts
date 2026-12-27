/** 離線核對的輸入與預覽形狀。來源列與草稿欄位沿用暫存型別。 */
import type { CategoryType } from '@ledger/shared';
import type { TransactionType } from '../generated/prisma/client';
import type { ReviewReason } from './import-review-reasons';
import type {
  BatchScope,
  DraftInput,
  DraftValues,
  MatchRole,
  SourceRow,
} from './import-staging.types';

export interface ReconciliationDraft extends DraftValues {
  id: string;
  sourceOrdinals: Readonly<DraftInput['rowOrdinals']>;
  issueCodes: Readonly<DraftInput['issueCodes']>;
  status?: string;
  recognized?: DraftValues;
  correction?: DraftValues;
  matchingTransfer?: true;
  matches?: readonly { role: MatchRole; targetKind: string; targetId: string; selected: boolean }[];
}

export interface ReconciliationDocument {
  documentId: string;
  pageCount: number;
  pagesDone: number;
  status: string;
  rows: readonly SourceRow[];
  drafts: readonly ReconciliationDraft[];
}

export interface ReconciliationSnapshot {
  scope: BatchScope;
  documents: readonly ReconciliationDocument[];
  version?: number;
}

export interface ReconciliationAccess {
  ownedAccountIds: readonly string[];
  categoryIds: readonly string[];
  /** T09 預計入帳必須能以帳本幣別精確表示。 */
  ledgerCurrency?: string;
  /** 只有 T07 驗過的提案才能用於預覽。識別碼與正式資料分開。 */
  accountProposalIds?: readonly string[];
  categoryProposalTypes?: ReadonlyMap<string, CategoryType>;
  categoryTypes?: ReadonlyMap<string, CategoryType>;
}

export interface ReconciliationReference extends DraftValues {
  id: string;
  origin: 'PAST_IMPORT' | 'EXISTING';
  ledgerId: string;
  uploaderId?: string;
  visibleTo?: string;
  deletedAt?: unknown;
  accountId: string;
  transferAccountId?: string;
  merchant?: string;
  categoryName?: string;
  transactionType?: TransactionType;
  reference?: string;
  pastImport?: true;
  manualExpense?: true;
  /** 還原總額與借還帳只供查重。已還原的收支份額仍可供退款核對。 */
  usage?: 'duplicates' | 'refunds';
  /** 候選查詢保留原始時間及本批關聯，與一般收支的同日資料分開。 */
  transferEvidence?: {
    at: Date;
    cents: number;
    batchDisposition?: 'CREATED' | 'MATCHED';
  };
}

export interface MoneyAmount {
  currency: string;
  amountMinor: string;
  minorUnitDigits?: number;
}

export const editableTransactionKinds = ['EXPENSE', 'INCOME', 'REFUND', 'FEE'] as const;
export const transactionFlows = ['IN', 'OUT'] as const;
export type EditableTransactionKind = (typeof editableTransactionKinds)[number];
export type TransactionFlow = (typeof transactionFlows)[number];
export const categoryTypeByKind = {
  EXPENSE: 'EXPENSE',
  INCOME: 'INCOME',
  REFUND: 'INCOME',
  FEE: 'EXPENSE',
} as const satisfies Record<EditableTransactionKind, CategoryType>;

/** S3 尚無這些欄位。混測可用對應到草稿的人工資料補上。 */
export interface ReconciliationDetail {
  accountId?: string;
  categoryId?: string;
  transferAccountId?: string;
  merchant?: string;
  kind?: 'TRANSFER' | EditableTransactionKind;
  installment?: { current: number; total: number; currentAmountMinor: string };
  original?: MoneyAmount;
  /** 使用者核對的實際結算額，正負方向須與來源一致。 */
  settlement?: MoneyAmount;
  fee?: MoneyAmount & { included: boolean; draftId?: string };
}

export interface RowPointer {
  documentId: string;
  ordinal: number;
}

export type StatementControl = { currency: string } & (
  | { kind: 'NET'; expectedMinor: string }
  | { kind: 'NET'; subtotalOrdinals: readonly number[] }
  | { kind: 'BANK' | 'CARD'; openingMinor: string; closingMinor: string }
  | { kind: 'BANK' | 'CARD'; openingOrdinal: number; closingOrdinal: number }
);

export interface ReceiptControl {
  draftId: string;
  mode?: 'TOTAL' | 'ITEMS' | 'CATEGORY';
  paidOrdinal: number;
  items: readonly { ordinal: number; categoryId?: string }[];
  adjustments?: readonly { ordinal: number; itemOrdinal: number; kind: 'DISCOUNT' | 'TAX' }[];
}

export interface TransferSelection {
  fromDraftId: string;
  toDraftId: string;
  existingId?: string;
}

export interface ReconciliationOptions {
  formalTransferCandidates?: boolean;
  transferLinks?: Readonly<Record<string, string>>;
  duplicateTransferSkips?: Readonly<Record<string, string>>;
  /** 正式庫已占用且未撤銷的來源識別碼。 */
  postedSourceUnits?: ReadonlySet<string>;
  /** 正式庫已占用且已撤銷的來源識別碼。同樣不得重新入帳。 */
  undoneSourceUnits?: ReadonlySet<string>;
  details?: Readonly<Record<string, ReconciliationDetail>>;
  corrections?: Readonly<Record<string, DraftValues>>;
  controls?: Readonly<Record<string, readonly StatementControl[]>>;
  receipts?: Readonly<Record<string, ReceiptControl>>;
  rowCorrections?: readonly (RowPointer & Partial<MoneyAmount>)[];
  decisions?: Readonly<Record<string, 'KEEP' | 'SKIP'>>;
  skippedRows?: readonly RowPointer[];
  transfers?: readonly TransferSelection[];
  /** 使用者確認這些匯出列已包含轉帳兩端。仍須逐列選取及複核。 */
  singleTransferDraftIds?: readonly string[];
  reviewedDraftIds?: readonly string[];
  selectedDraftIds?: readonly string[];
}

export type ReviewStatus =
  | 'READY'
  | 'NEEDS_DATA'
  | 'DUPLICATE'
  | 'NEEDS_MATCH'
  | 'RECONCILIATION_ISSUE'
  | 'SKIPPED'
  | 'POSTED'
  | 'UNDONE';

export interface DuplicateCandidate {
  origin: 'SAME_DOCUMENT' | 'SAME_BATCH' | ReconciliationReference['origin'];
  id: string;
  documentId?: string;
  reasons: ('SOURCE_REFERENCE' | 'SAME_TRANSACTION' | 'DIFFERENT_AMOUNT')[];
  details: DraftValues & {
    merchant?: string;
    categoryId?: string;
    categoryName?: string;
    transactionType?: TransactionType;
    transferMatch?: {
      accountId?: string;
      purchaseDate?: string;
      postingDate?: string;
      transferAccountId?: string;
      batchDisposition?: 'CREATED' | 'MATCHED';
    };
  };
}

export interface RefundCandidate {
  id: string;
  extent: 'FULL' | 'PARTIAL';
}

export interface ReviewRow extends RowPointer {
  source: SourceRow;
  title: string;
  draftIds: string[];
  drafts: ReviewedDraft[];
  exclusion?: string;
  status: ReviewStatus;
  statuses: ReviewStatus[];
  issues: string[];
  duplicates: DuplicateCandidate[];
  transferCandidates: string[];
  resolvedCounterpartDraftIds?: string[];
  existingTransferCandidates: string[];
  refundCandidates: RefundCandidate[];
}

export interface CurrencyCheck {
  currency?: string;
  status: 'MATCHED' | 'DIFFERENCE' | 'TOTAL_UNAVAILABLE' | 'MISSING_PAGES' | 'UNRESOLVED_AMOUNT';
  expectedMinor?: string;
  calculatedMinor?: string;
  differenceMinor?: string;
  components?: {
    purchasesMinor: string;
    feesMinor: string;
    refundsMinor: string;
    paymentsMinor: string;
  };
}

export interface EntryPreview extends MoneyAmount {
  kind: 'INCOME' | 'EXPENSE' | 'TRANSFER';
  date: string;
  title?: string;
  dateBasis?: DraftValues['dateBasis'];
  categoryId?: string;
  categoryProposalId?: string;
  settlement?: MoneyAmount;
  draftIds: string[];
  sources: RowPointer[];
  movements: (({ accountId: string } | { accountProposalId: string }) & { amountMinor: string })[];
}

export interface ReconciliationReview {
  version?: number;
  rows: ReviewRow[];
  documents: { documentId: string; checks: CurrencyCheck[] }[];
  counts: { sourceRows: number; drafts: number; plannedEntries: number };
  statusCounts: Record<ReviewStatus, number>;
  entries: EntryPreview[];
  links: { transactionId: string; sources: RowPointer[] }[];
  /** 現有來源與修正已無法成立的兩列配對。 */
  invalidTransfers?: TransferSelection[];
  totals: { currency: string; incomeMinor: string; expenseMinor: string }[];
}

/** 逐列預覽使用的欄位。提案及正式配對各自保留識別碼。 */
export interface ReviewedDraft
  extends Omit<ReconciliationDraft, 'matchingTransfer'>, ReconciliationDetail {
  accountProposalId?: string;
  categoryProposalId?: string;
  pairedTransfer?: true;
  transferDates?: Pick<DraftValues, 'date' | 'purchaseDate' | 'postingDate'>;
}

/** 每次重算暫存辨識值、已保存修正與此次修正。 */
export interface CheckedDraft {
  documentId: string;
  data: ReviewedDraft;
  sources: SourceRow[];
  merchant?: string;
  amount?: bigint;
  isReceipt?: boolean;
  transferCounterpartResolved?: boolean;
  issues: Map<ReviewReason, ReviewStatus>;
  duplicates: DuplicateCandidate[];
  transfers: string[];
  existingTransfers: string[];
  refunds: RefundCandidate[];
  decision?: 'KEEP' | 'SKIP';
}

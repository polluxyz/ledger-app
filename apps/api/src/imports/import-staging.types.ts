/** 離線暫存與工作執行緒共用的資料形狀。 */
import type { AccountType, CategoryType, InstitutionId } from '@ledger/shared';
import type {
  MoneyAmount,
  ReceiptControl,
  ReconciliationDetail,
  ReviewStatus,
  StatementControl,
} from './import-reconciliation.types';

export interface OwnerScope {
  ledgerId: string;
  uploaderId: string;
}

export interface BatchScope extends OwnerScope {
  batchId: string;
}

export interface DocumentScope extends BatchScope {
  documentId: string;
}

export interface ImportJob extends DocumentScope {
  opening?: number;
  generation: string;
  executionId: string;
  contentVersion: number;
  pageCount: number;
  pagesDone: number;
  /** 領件時的累計列數。既有逐頁處理器可省略。 */
  rowsDone?: number;
  originalPageOffset: number;
}

export interface SourceRow {
  ordinal: number;
  reference: string;
  description?: string;
  positions: SourcePosition[];
  disposition: string;
  currency?: string;
  amountMinor?: string;
  minorUnitDigits?: number;
  /** 跨次接續時核對來源明示的方向。 */
  continuationDirection?: 'IN' | 'OUT';
}

export type SourcePosition =
  | { page: number; row: number }
  | { sheet: string; row: number; sheetOrdinal?: number }
  | { page: number; region: { x: number; y: number; width: number; height: number } };

export interface DraftValues {
  date?: string;
  purchaseDate?: string;
  postingDate?: string;
  dateBasis?: 'PURCHASE' | 'POSTING';
  currency?: string;
  amountMinor?: string;
  minorUnitDigits?: number;
}

export type MatchRole = 'CATEGORY' | 'ACCOUNT' | 'TRANSFER_ACCOUNT' | 'TRANSACTION';
export type MatchTarget =
  | { proposalIndex: number }
  | { proposalId: string }
  | { kind: 'ACCOUNT'; id: string; ownerId: string }
  | { kind: 'CATEGORY'; id: string; ledgerId: string }
  | { kind: 'TRANSACTION'; id: string; ledgerId: string; visibleTo: string };

export interface DraftMatch {
  role: MatchRole;
  candidates: { target: MatchTarget; reason: string }[];
  selection?: { candidateIndex: number; reason: string };
}

export interface DraftInput<Issue extends string = string> extends DraftValues {
  rowOrdinals: number[];
  draftId?: string;
  issueCodes: Issue[];
  matches?: { role: 'CATEGORY' | 'ACCOUNT' | 'TRANSFER_ACCOUNT'; proposalIndex: number }[];
  candidateGroups?: DraftMatch[];
}

export interface ProposalInput {
  kind: 'ACCOUNT' | 'CATEGORY';
  name: string;
}

export interface ImportPage<Issue extends string = string> {
  page: number;
  rows: SourceRow[];
  drafts?: DraftInput<Issue>[];
  proposals?: ProposalInput[];
}

export interface PageQuery {
  page: number;
  limit: number;
  status?: string;
}

/** 世代識別可使還原前的版本失效。 */
export interface ReviewVersion {
  generation: string;
  sourceVersion: number;
  decisionVersion: number;
}

type ReviewDraftSubject = { subjectKind: 'DRAFT'; subjectId: string };
type ReviewDocumentSubject = { subjectKind: 'DOCUMENT'; subjectId: string };
type ReviewRowSubject = { subjectKind: 'SOURCE_ROW'; subjectId: number };
type ReviewProposalSubject = { subjectKind: 'PROPOSAL'; subjectId: string };
type ManualStatementControl = Extract<
  StatementControl,
  { expectedMinor: string } | { openingMinor: string }
>;

export type ReviewProposal = { name: string; draftIds: readonly string[] } & (
  | { kind: 'ACCOUNT'; type: AccountType; institutionId?: InstitutionId | null }
  | { kind: 'CATEGORY'; type: CategoryType }
);

export type ReviewMatch = { groupId?: string } & (
  { kind: 'EXISTING' | 'STAGED_PROPOSAL' | 'PROPOSAL'; id: string } | { kind: 'DEFER' }
);

/** 人工決定只存結構化欄位。來源與草稿識別碼須在同批暫存查得。 */
export type ReviewDecision = { documentId: string } & (
  | (ReviewDraftSubject & {
      decisionKind: 'MATCH';
      role: Exclude<MatchRole, 'TRANSACTION'>;
      value: ReviewMatch;
    })
  | (ReviewProposalSubject & { decisionKind: 'PROPOSAL'; value: ReviewProposal })
  | (ReviewDraftSubject & { decisionKind: 'CORRECTION'; value: DraftValues })
  | (ReviewRowSubject & {
      decisionKind: 'ROW_CORRECTION';
      value: Partial<MoneyAmount> & { reason: string };
    })
  | (ReviewDraftSubject & { decisionKind: 'SKIP'; value: boolean | { transactionId: string } })
  | (ReviewRowSubject & { decisionKind: 'SKIP'; value: boolean })
  | (ReviewDraftSubject & { decisionKind: 'DUPLICATE'; value: 'KEEP' | 'SKIP' })
  | (ReviewDraftSubject & {
      decisionKind: 'TRANSFER';
      value: { toDraftId: string; existingId?: string };
    })
  | (ReviewDraftSubject & { decisionKind: 'SINGLE_TRANSFER' | 'REVIEWED'; value: boolean })
  | (ReviewDraftSubject & {
      decisionKind: 'DETAIL';
      value: Omit<ReconciliationDetail, 'accountId' | 'categoryId'> & {
        settlement?: MoneyAmount;
        linkedTransferId?: string;
      };
    })
  | (ReviewDraftSubject & { decisionKind: 'RECEIPT'; value: Omit<ReceiptControl, 'draftId'> })
  | (ReviewDocumentSubject & {
      decisionKind: 'STATEMENT_CONTROL';
      value:
        | (ManualStatementControl & { reason: string })
        | (Exclude<StatementControl, ManualStatementControl> & { reason?: never });
    })
);

type WithoutValue<T> = T extends { value: unknown } ? Omit<T, 'value'> : never;
export type ReviewDecisionKey = WithoutValue<ReviewDecision>;

type ReviewFilter = ReviewStatus | 'ALL';
export type ReviewSelection = { draftId: string; groupId: string } & (
  { mode: 'EXPLICIT'; filter?: ReviewFilter } | { mode: 'ALL_FILTERED'; filter: ReviewFilter }
);

interface ReviewRetention {
  basisDigest: string;
  expiresAt: number;
  requiresReview: boolean;
}

export interface ReviewState {
  version: ReviewVersion;
  updatedAt: number | null;
  expiresAt: number | null;
  decisions: (ReviewDecision & ReviewRetention)[];
  selections: (ReviewSelection & ReviewRetention & { decisionVersion: number })[];
}

/** 上層核對可加上自己的摘要，並指定更短的保留期限。 */
export interface ReviewWriteBasis {
  basisDigest?: string;
  expiresAt?: number;
}

/** 決定採局部修改。提供選取清單時取代全部選取。 */
export interface SaveReviewState {
  expected: ReviewVersion & { validUntil?: number };
  decisions?: readonly (ReviewDecision & ReviewWriteBasis)[];
  removeDecisions?: readonly ReviewDecisionKey[];
  selections?: readonly (ReviewSelection & ReviewWriteBasis)[];
}

export const IMPORT_SOURCE_TYPES = ['PDF', 'IMAGE', 'CSV', 'JSON', 'XLSX'] as const;
export type SourceType = (typeof IMPORT_SOURCE_TYPES)[number];
export type RecognitionBatchSize = 1 | 2 | 4;
export interface StagedRecognitionDocument {
  documentId: string;
  contentVersion: number;
  sourceType: SourceType;
  uploadedAt: number;
  expiresAt: number;
  status: string;
  pageCount: number;
  pagesDone: number;
  originalPageOffset: number;
  recognitionMaxPages: RecognitionBatchSize;
}
export type Collection = 'documents' | 'source-rows' | 'drafts' | 'proposals';

export interface UploadInput {
  fileId: string;
  bytes: number;
  pageCount: number;
  sourceType: SourceType;
  receivedAt: number;
  contentDigest: string;
  pageDigests: string[];
}

export type Mutation =
  | { action: 'create'; scope: OwnerScope }
  | { action: 'removeBatch'; scope: BatchScope; version: number }
  | {
      action: 'upload';
      scope: BatchScope;
      version: number;
      document?: { id: string; version: number };
      upload: UploadInput;
    }
  | { action: 'retry' | 'cancel'; scope: DocumentScope; version: number; documentVersion: number };

export interface PostingBasis extends ReviewVersion {
  validUntil: number;
}

export type Operation =
  | { operation: 'initialize' | 'open' | 'sweep' | 'sweepMaintenance' | 'next' | 'queued' }
  | { operation: 'skip'; scope: DocumentScope }
  | { operation: 'mutate'; mutation: Mutation; key: string; digest: string }
  | { operation: 'reserveUpload'; scope: BatchScope; fileId: string }
  | { operation: 'reserveDecode'; scope: BatchScope; fileId: string }
  | { operation: 'finishFileWrite'; fileId: string }
  | { operation: 'releaseUpload'; fileId: string; removeWork?: boolean }
  | { operation: 'deferDecodeCleanup'; name: string }
  | {
      operation: 'checkUpload';
      scope: BatchScope;
      version: number;
      document?: { id: string; version: number };
      key: string;
      digest: string;
    }
  | { operation: 'batches'; scope: OwnerScope; query: PageQuery }
  | { operation: 'batch'; scope: BatchScope }
  | { operation: 'readReviewState'; scope: BatchScope }
  | { operation: 'saveReviewState'; scope: BatchScope; update: SaveReviewState }
  | { operation: 'lockPosting' | 'unlockPosting'; scope: BatchScope; token: string }
  | { operation: 'verifyPosting'; scope: BatchScope; token: string; basis: PostingBasis }
  | { operation: 'readPostingProgress'; scope: BatchScope }
  | { operation: 'readPostingFailures'; scope: BatchScope; previewId: string }
  | { operation: 'readFailedPostingPreviewIds'; scope: BatchScope; code: string }
  | {
      operation: 'recordPostingFailure';
      scope: BatchScope;
      previewId: string;
      groupId: string;
      code: string;
      expiresAt: number;
    }
  | { operation: 'syncPostingProgress'; scope: BatchScope; groups: readonly string[] }
  | {
      operation: 'collection';
      scope: BatchScope;
      collection: Collection;
      query: PageQuery;
      includeReviewExpiry?: true;
    }
  | { operation: 'claim'; scope: DocumentScope }
  | { operation: 'recognitionDocument'; scope: DocumentScope }
  | { operation: 'recognitionUsage'; scope: OwnerScope }
  | {
      operation: 'deductRecognition';
      limit: number;
      debitId?: string;
      target:
        | {
            job: ImportJob;
            firstPage: number;
            pages: RecognitionBatchSize;
            maxPages: RecognitionBatchSize;
          }
        | { scope: DocumentScope; contentVersion: number };
    }
  | { operation: 'settleRecognitionDebit'; debitId: string; refund: boolean; refundBefore: number }
  | {
      operation: 'readPreviewOriginal';
      scope: DocumentScope;
      contentVersion: number;
      verifyOnly?: true;
    }
  | { operation: 'read' | 'pause' | 'verify'; job: ImportJob }
  | { operation: 'invalidate'; job: ImportJob }
  | { operation: 'correct'; job: ImportJob; draftId: string; correction: DraftValues }
  | {
      operation: 'fail';
      job: ImportJob;
      failureCode: 'IMPORT_DECODE_FAILED' | 'IMPORT_PROCESSING_FAILED';
      reduceBatch?: boolean;
    }
  | { operation: 'publish'; job: ImportJob; pages: readonly ImportPage[]; callPlan?: true }
  | {
      operation: 'publishMappedTable';
      scope: DocumentScope;
      contentVersion: number;
      page: ImportPage;
    };

export type WorkerRequest = Operation & { now: number; permitId?: string };
export interface StagingCapacity {
  batch: number;
  uploader: number;
  total: number;
  document?: number;
}

export interface StagingWorkerOptions {
  root: string;
  generation: string;
  capacity?: StagingCapacity;
  mountedDisk?: import('./import-staging-disk').StagingDisk;
  permit?: {
    disk: import('./import-staging-disk').StagingDisk;
    location: import('./import-staging-disk').PermitLocation;
  };
  allowedUserIds?: readonly string[];
  wallClock?: boolean;
}

export const DAY = 86_400_000;
export const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
export const MAX_XLSX_ROW = 1_048_576;

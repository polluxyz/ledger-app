/** 離線暫存與工作執行緒共用的資料形狀。 */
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
  generation: string;
  executionId: string;
  contentVersion: number;
  pageCount: number;
  pagesDone: number;
  originalPageOffset: number;
}

export interface SourceRow {
  ordinal: number;
  reference: string;
  positions: SourcePosition[];
  disposition: string;
  currency?: string;
  amountMinor?: string;
  minorUnitDigits?: number;
}

export type SourcePosition =
  | { page: number; row: number }
  | { sheet: string; row: number }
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

export interface DraftInput extends DraftValues {
  rowOrdinals: number[];
  draftId?: string;
  issueCodes: string[];
  matches?: { role: 'CATEGORY' | 'ACCOUNT' | 'TRANSFER_ACCOUNT'; proposalIndex: number }[];
  candidateGroups?: DraftMatch[];
}

export interface ProposalInput {
  kind: 'ACCOUNT' | 'CATEGORY';
  name: string;
}

export interface ImportPage {
  page: number;
  rows: SourceRow[];
  drafts?: DraftInput[];
  proposals?: ProposalInput[];
}

export interface PageQuery {
  page: number;
  limit: number;
  status?: string;
}

export type SourceType = 'PDF' | 'IMAGE' | 'CSV' | 'JSON';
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

export type Operation =
  | { operation: 'initialize' | 'sweep' | 'next' | 'queued' }
  | { operation: 'skip'; scope: DocumentScope }
  | { operation: 'mutate'; mutation: Mutation; key: string; digest: string }
  | { operation: 'reserveUpload'; scope: BatchScope; fileId: string }
  | { operation: 'reserveDecode'; scope: BatchScope; fileId: string }
  | { operation: 'releaseUpload'; fileId: string }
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
  | { operation: 'collection'; scope: BatchScope; collection: Collection; query: PageQuery }
  | { operation: 'claim'; scope: DocumentScope }
  | { operation: 'read' | 'pause' | 'verify'; job: ImportJob }
  | { operation: 'invalidate'; job: ImportJob }
  | { operation: 'correct'; job: ImportJob; draftId: string; correction: DraftValues }
  | {
      operation: 'fail';
      job: ImportJob;
      failureCode: 'IMPORT_DECODE_FAILED' | 'IMPORT_PROCESSING_FAILED';
    }
  | { operation: 'publish'; job: ImportJob; page: ImportPage };

export type WorkerRequest = Operation & { now: number };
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
}

export const DAY = 86_400_000;
export const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

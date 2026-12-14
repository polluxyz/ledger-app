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
  executionId: string;
  contentVersion: number;
  pageCount: number;
  pagesDone: number;
  originalPageOffset: number;
}

export interface SourceRow {
  ordinal: number;
  reference: string;
  positions: { page: number; row: number }[];
  disposition: string;
  currency?: string;
  amountMinor?: string;
}

export interface DraftInput {
  rowOrdinals: number[];
  date: string;
  currency: string;
  amountMinor: string;
  issueCodes: string[];
  matches?: { role: 'CATEGORY' | 'ACCOUNT' | 'TRANSFER_ACCOUNT'; proposalIndex: number }[];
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
  | { operation: 'mutate'; mutation: Mutation; key: string; digest: string }
  | { operation: 'reserveUpload'; scope: BatchScope; fileId: string }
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
  | { operation: 'read' | 'pause'; job: ImportJob }
  | {
      operation: 'fail';
      job: ImportJob;
      failureCode: 'IMPORT_DECODE_FAILED' | 'IMPORT_PROCESSING_FAILED';
    }
  | { operation: 'publish'; job: ImportJob; page: ImportPage };

export type WorkerRequest = Operation & { now: number };
export const DAY = 86_400_000;
export const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

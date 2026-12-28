/** 正式入帳、歷史及撤銷回應。畫面依服務提供的組別及資格顯示。 */
export interface PostingApproval {
  review: { filter: string; version: string; documentId?: string };
  previewId: string;
  groupIds: string[];
}

export interface SourcePosition {
  page?: number;
  row?: number;
  sheetOrdinal?: number;
  sheet?: string;
  region?: { x: number; y: number; width: number; height: number };
}

export interface SourceRow {
  documentId: string;
  ordinal: number;
  sourceType: string;
  positions: SourcePosition[];
}

export interface PostingSummary {
  counts: {
    sourceRows: number;
    drafts: number;
    plannedEntries: number;
    linkOnly: number;
    remainingDrafts: number;
    alreadyPostedDrafts?: number;
  };
  totals: { currency: string; incomeMinor: string; expenseMinor: string; transferMinor: string }[];
  settlementTotals: PostingSummary['totals'];
  entries: {
    date: string;
    kind: 'INCOME' | 'EXPENSE' | 'TRANSFER';
    currency: string;
    amountMinor: string;
    minorUnitDigits?: number;
    settlement?: { currency: string; amountMinor: string; minorUnitDigits?: number };
    sources: { documentId: string; ordinal: number }[];
  }[];
  links: { transactionId: string; sources: { documentId: string; ordinal: number }[] }[];
  proposals: { id: string; kind: 'ACCOUNT' | 'CATEGORY'; name: string }[];
  notices?: string[];
}

export type PostingResult = {
  confirmationId?: string;
  groups: (
    | { groupId: string; status: 'POSTED'; transactionIds: string[] }
    | { groupId: string; status: 'PENDING' }
    | { groupId: string; status: 'FAILED'; code: string }
  )[];
  progressSynced?: boolean;
};

export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}

export interface ConfirmationRecord {
  batchId: string;
  confirmationId: string;
  createdAt: string;
  groupCount: number;
  undoneGroupCount: number;
  transactionCount: number;
  sourceTypes: string[];
}

export interface ConfirmationDetail {
  id: string;
  createdAt: string;
  groups: {
    groupId: string;
    protectedAt: string | null;
    undo: { id: string; createdAt: string } | null;
    sources: (SourceRow & { transactionIds: string[] })[];
    transactions: { transactionId: string; disposition: string; deleted: boolean }[];
  }[];
}

export interface ImportSource {
  batchId: string;
  confirmationId: string;
  source: SourceRow;
}

interface UndoGroupApproval {
  groupId: string;
  version: string;
  eligible: boolean;
}

export interface UndoApproval {
  confirmationId: string;
  previewId: string;
  groups: UndoGroupApproval[];
}

export interface UndoPreview {
  approval: UndoApproval;
  groups: (UndoGroupApproval & {
    expectedTransactionCount: number;
    reason: string;
    members: { transactionId: string; reason: string }[];
  })[];
}

export interface UndoResult {
  groups: { id: string; groupId: string; createdAt: string; transactionIds: string[] }[];
}

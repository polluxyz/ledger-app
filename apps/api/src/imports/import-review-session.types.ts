/** T09 後端審核與暫存讀寫介面。只傳結構化決定與同批參照。 */
import type { SavedMatchingDecision } from './import-matching.service';
import type {
  EntryPreview,
  MoneyAmount,
  ReceiptControl,
  ReconciliationDetail,
  ReconciliationReview,
  ReviewRow,
  ReviewStatus,
  RowPointer,
  StatementControl,
} from './import-reconciliation.types';
import type { BatchScope, DraftValues } from './import-staging.types';

export type ReviewFilter = ReviewStatus | 'ALL';
type ReviewScope = { filter: ReviewFilter; documentId?: string };
export type ReviewPage = ReviewScope & { page?: number; limit?: number };
export type ReviewVersion = ReviewScope & { version: string };

type DraftDecision = { draftId: string } & (
  | { kind: 'CORRECTION'; values: DraftValues }
  | {
      kind: 'DETAIL';
      detail: Omit<ReconciliationDetail, 'accountId' | 'categoryId'> & {
        linkedTransferId?: string;
      };
    }
  | { kind: 'SKIP'; skipped: boolean; existingId?: string }
  | { kind: 'DUPLICATE'; keep: boolean }
  | { kind: 'TRANSFER'; toDraftId: string; existingId?: string }
  | { kind: 'SINGLE_TRANSFER' }
  | { kind: 'REVIEWED' }
);

type ControlDecision = { kind: 'CONTROL' } & (
  | {
      origin: 'SOURCE';
      control: Exclude<StatementControl, { expectedMinor: string } | { openingMinor: string }>;
    }
  | {
      origin: 'MANUAL';
      control: Extract<StatementControl, { expectedMinor: string } | { openingMinor: string }>;
      reason: string;
    }
);

export type ReviewDecision = { documentId: string } & (
  | DraftDecision
  | ControlDecision
  | { kind: 'RECEIPT'; receipt: ReceiptControl }
  | { kind: 'ROW_CORRECTION'; ordinal: number; values: Partial<MoneyAmount>; reason: string }
  | { kind: 'ROW_SKIP'; ordinal: number; skipped: boolean }
);

export interface SavedReviewDecision {
  decision: ReviewDecision;
  basisDigest: string;
  expiresAt: number;
  requiresReview?: boolean;
}

export type ReviewSelection = ReviewVersion &
  ({ mode: 'EXPLICIT'; rows: readonly RowPointer[] } | { mode: 'ALL_FILTERED' });

export interface SavedReviewSelection {
  draftId: string;
  groupId: string;
  mode: ReviewSelection['mode'];
  filter: ReviewFilter;
  decisionVersion: number;
  basisDigest: string;
  expiresAt: number;
  requiresReview?: boolean;
}

type Versions = { generation: string; sourceVersion: number; decisionVersion: number };
export interface ReviewSessionState extends Versions {
  scope: BatchScope;
  decisions: readonly SavedReviewDecision[];
  matching: readonly SavedMatchingDecision[];
  selections: readonly SavedReviewSelection[];
}

export type ReviewSessionChanges = Partial<
  Pick<ReviewSessionState, 'decisions' | 'matching' | 'selections'>
>;

export interface ReviewSessionStore {
  /** 無審核資料的現有批次回傳空清單與目前來源版本。 */
  read(scope: BatchScope): Promise<ReviewSessionState | undefined>;
  /** 同批驗權並核對版本及期限。只寫指定清單，同次增加 1 次決定版本。 */
  compareAndSwap(
    scope: BatchScope,
    expected: Versions & { validUntil?: number },
    changes: ReviewSessionChanges,
  ): Promise<boolean>;
}

export interface SessionReviewRow extends ReviewRow {
  groupId?: string;
  groupSize?: number;
  selectable: { explicit: boolean; allFiltered: boolean };
  selected: boolean;
}

export interface SessionSelectionSummary {
  counts: ReconciliationReview['counts'] & { linkOnly: number; remainingDrafts: number };
  totals: ReconciliationReview['totals'];
  settlementTotals: ReconciliationReview['totals'];
  entries: EntryPreview[];
  links: ReconciliationReview['links'];
  proposals: import('./import-matching.service').MatchingReview['proposals'];
}

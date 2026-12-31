/** 審核畫面與文件預覽共用的操作及欄位。 */
import type {
  EditableTransactionKind,
  ReceiptControl,
  TransactionFlow,
} from './import-reconciliation.types';

export const desktopFilters = [
  'all',
  'ready',
  'missing',
  'duplicate',
  'match',
  'issue',
  'skipped',
  'booked',
  'undone',
] as const;
export type ReviewViewScope = {
  filter: (typeof desktopFilters)[number];
  documentId: string;
  page: number;
};
export type ColumnFields = {
  date: string;
  title: string;
  direction: string;
  amount: string;
  currency: string;
  transfer: string;
  account?: string;
  category?: string;
};
export type DraftFields = {
  title: string;
  date: string;
  amount: string;
  direction: '支出' | '收入' | '轉帳';
  account: string;
  category: string;
  keepDuplicate: boolean;
  settlement?: string;
  statementTotal?: string;
  statementReason?: string;
};
export const receiptModes = ['TOTAL', 'ITEMS', 'CATEGORY'] as const;
export const receiptAdjustmentKinds = ['DISCOUNT', 'TAX'] as const;

export type ReceiptAction = {
  kind: 'receipt';
  id: string;
  mode: NonNullable<ReceiptControl['mode']>;
  paid: string;
  items: { id: string; categoryId: string | null }[];
  adjustments: {
    id: string;
    itemId: string | null;
    kind: (typeof receiptAdjustmentKinds)[number];
  }[];
};

export const receiptDatePattern = /^(?!0000-)\d{4}-\d{2}-\d{2}$/;

export type ReceiptDetailsAction = {
  kind: 'receiptDetails';
  id: string;
  date?: string;
  merchant?: string;
};

export type CorrectRowAction = {
  kind: 'correctRow';
  id: string;
  itemId: string;
  amount: string;
  reason: string;
};

export type SetTypeAction = {
  kind: 'setType';
  id: string;
  type: EditableTransactionKind;
  flow: TransactionFlow;
  categoryId?: string;
};

export type ReviewViewAction =
  | { kind: 'select' | 'selectGroup'; id: string; selected: boolean }
  | { kind: 'selectPage'; selected: boolean }
  | { kind: 'selectScope' | 'clearScope' }
  | { kind: 'edit'; id: string; fields: DraftFields }
  | { kind: 'skip'; id: string; skipped: boolean }
  | { kind: 'reviewIndividually'; id: string }
  | ReceiptAction
  | ReceiptDetailsAction
  | CorrectRowAction
  | SetTypeAction
  | {
      kind: 'match';
      revision: string;
      ids: string[];
      account: string;
      category?: string;
      categoryId?: string;
    };

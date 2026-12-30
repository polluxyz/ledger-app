import type { Account, LedgerStatistics, LedgerSummary, TransactionDraft } from '@ledger/shared';

/** 手機助手測試共用的虛構資料。 */
export const fictionalLedger: LedgerSummary = {
  id: 'fictional-ledger',
  name: '日常帳本',
  kind: 'PERSONAL',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
};

export const fictionalDraft: TransactionDraft = {
  ledgerId: fictionalLedger.id,
  type: 'EXPENSE',
  amount: 14500,
  date: '2026-12-22',
  title: '午餐',
  categoryId: 'fictional-food',
  newCategoryName: null,
  accountId: 'fictional-cash',
  toAccountId: null,
  accountCandidateIds: [],
  toAccountCandidateIds: [],
};

const emptyTotals = { income: 0, expense: 0, net: 0 };
const cash: Account = {
  id: 'fictional-cash',
  name: '現金',
  type: 'CASH',
  initialBalance: 0,
  balance: 0,
  isTemporary: false,
  hasTransactions: false,
  institutionId: null,
  institutionName: null,
  bankAccountLastDigits: null,
  creditCard: null,
  createdAt: fictionalLedger.createdAt,
};
const statistics: LedgerStatistics = {
  ledgerId: fictionalLedger.id,
  from: '2026-12-01',
  to: '2026-12-31',
  ledger: emptyTotals,
  mine: emptyTotals,
  totals: emptyTotals,
  expenseGroups: [],
  incomeGroups: [],
  people: null,
};

/** 提供原頁與對話的唯讀資料，不啟動任何後端服務。 */
export function fictionalLedgerRead(path: string): unknown {
  if (path === '/users/me') return { id: 'fictional-user', name: '測試使用者' };
  if (path === '/users/me/home-layout/web') return { layout: null, revision: 0 };
  if (path.endsWith('/statistics')) return statistics;
  if (path.endsWith('/statistics/trend') || path.endsWith('/balance-trend')) return { months: [] };
  if (path.endsWith('/statistics/entries')) {
    return {
      totals: { ledger: emptyTotals, mine: emptyTotals },
      count: 0,
      entries: [],
      nextOffset: null,
      version: '0'.repeat(64),
    };
  }
  if (path.endsWith('/transactions') || path === '/counterparties') {
    return { items: [], total: 0, page: 1, limit: 20 };
  }
  if (path.endsWith('/categories')) {
    return [{ id: 'fictional-food', name: '餐飲', type: 'EXPENSE', icon: null, sortOrder: 0 }];
  }
  if (path === '/accounts') return [cash];
  return [];
}

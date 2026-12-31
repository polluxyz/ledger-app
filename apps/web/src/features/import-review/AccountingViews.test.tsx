/** 在正式確認視窗驗證原幣及結算幣的轉帳合計。 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ConfirmationDialog } from './ReviewDialogs';
import type { PostingSummary } from './import-accounting';

function showSummary(incomeMinor: string, expenseMinor: string, transferMinor: string) {
  const counts = { sourceRows: 1, drafts: 1, plannedEntries: 1, linkOnly: 0, remainingDrafts: 0 };
  const totals = [{ currency: 'TWD', incomeMinor, expenseMinor, transferMinor }];
  return renderSummary({
    counts,
    totals,
    settlementTotals: totals,
    entries: [],
    links: [],
    proposals: [],
  });
}

function renderSummary(posting: PostingSummary) {
  render(
    <ConfirmationDialog
      summary={{
        scope: '全部',
        selected: 1,
        remaining: 0,
        sourceRows: 1,
        drafts: 1,
        expected: 1,
        links: 0,
        totals: [],
        accounts: [],
        categories: [],
        posting,
      }}
      onClose={() => undefined}
    />,
  );
  return within(screen.getByRole('dialog', { name: '確認前摘要' }));
}

// 直接讀取確認視窗中原幣與結算幣的合計列。
describe('確認前摘要的合計', () => {
  it('以原幣與結算幣明細的精度顯示 USD 12.34 與 JPY 1,234', () => {
    const dialog = renderSummary({
      counts: { sourceRows: 1, drafts: 1, plannedEntries: 1, linkOnly: 0, remainingDrafts: 0 },
      totals: [{ currency: 'USD', incomeMinor: '0', expenseMinor: '0', transferMinor: '1234' }],
      settlementTotals: [
        { currency: 'JPY', incomeMinor: '0', expenseMinor: '0', transferMinor: '1234' },
      ],
      entries: [
        {
          kind: 'TRANSFER',
          date: '2026-12-28',
          currency: 'USD',
          amountMinor: '1234',
          minorUnitDigits: 2,
          settlement: { currency: 'JPY', amountMinor: '1234', minorUnitDigits: 0 },
          sources: [{ documentId: '虛構帳單', ordinal: 1 }],
        },
      ],
      links: [],
      proposals: [],
    });
    expect(dialog.getByText('轉帳 USD 12.34', { exact: true })).toBeVisible();
    expect(dialog.getByText('轉帳 JPY 1,234', { exact: true })).toBeVisible();
  });

  it('有轉帳時依收入、支出、轉帳順序顯示', () => {
    const dialog = showSummary('30000', '-10000', '1500000');
    expect(dialog.getAllByText(/^收入 .* · 支出 .* · 轉帳 .*15,000/)).toHaveLength(2);
  });

  it('合計只有轉帳時省略收入和支出', () => {
    const dialog = showSummary('0', '0', '1500000');
    expect(dialog.getAllByText(/^轉帳 .*15,000/)).toHaveLength(2);
    expect(dialog.queryByText(/收入|支出/)).toBeNull();
  });

  it('沒有轉帳時省略轉帳合計', () => {
    const dialog = showSummary('0', '-10000', '0');
    expect(dialog.getAllByText(/^支出 .*100/)).toHaveLength(2);
    expect(dialog.queryByText(/轉帳/)).toBeNull();
  });

  it('全部為 0 時仍顯示收入和支出', () => {
    const dialog = showSummary('0', '0', '0');
    expect(dialog.getAllByText(/^收入 .*0.* · 支出 .*0/)).toHaveLength(2);
    expect(dialog.queryByText(/轉帳/)).toBeNull();
  });
});

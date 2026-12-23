/** 以逐頁回應驗證計數。未知頁面與過期副本不得當成已知。 */
import { describe, expect, it } from 'vitest';
import { collectCheckedPage, checkedPagesLabel } from './checked-pages';
import type { DocumentPreview } from './review-service';

const page = (
  number: number,
  revision: string,
  checked: boolean,
  allChecked = false,
): DocumentPreview => ({
  page: number,
  pageCount: 3,
  revision,
  checked,
  allChecked,
  masked: false,
  accountText: '',
  lines: [],
});

/** 模擬使用者實際進入、勾選及遮蔽所收到的回應。 */
describe('檢查頁數', () => {
  it('只顯示後端已確認的數字，重新整理後保留未知狀態', () => {
    const one = collectCheckedPage(undefined, page(1, 'one', true), false);
    expect(checkedPagesLabel(one)).toBe('還有頁面未檢查');
    const two = collectCheckedPage(one, page(2, 'one', true), false);
    expect(checkedPagesLabel(two)).toBe('還有頁面未檢查');
    const three = collectCheckedPage(two, page(3, 'one', false), false);
    expect(checkedPagesLabel(three)).toBe('已檢查 2／3 頁');
    expect(checkedPagesLabel(undefined)).toBe('繼續檢查');
    const all = collectCheckedPage(undefined, page(3, 'two', true, true), false);
    expect(checkedPagesLabel(all)).toBe('已檢查 3／3 頁');
  });

  it('保留本次勾選與遮蔽之外的頁面，清除別處變更的舊紀錄', () => {
    let progress = collectCheckedPage(undefined, page(1, 'one', true), false);
    progress = collectCheckedPage(progress, page(2, 'two', true), true);
    progress = collectCheckedPage(progress, page(3, 'two', false), false);
    expect(checkedPagesLabel(progress)).toBe('已檢查 2／3 頁');
    progress = collectCheckedPage(progress, page(2, 'three', false), true);
    expect(checkedPagesLabel(progress)).toBe('已檢查 1／3 頁');
    progress = collectCheckedPage(progress, page(2, 'from-another-tab', false), false);
    expect(checkedPagesLabel(progress)).toBe('還有頁面未檢查');
  });
});

import {
  AI_ENTRY_ACTIONS,
  AI_HELP_CODES,
  AI_NOT_FOUND_TARGETS,
  AI_REJECT_REASONS,
  AI_UNSUPPORTED_CODES,
} from '@ledger/shared';
import { describe, expect, it } from 'vitest';
import {
  getAssistantHelpItem,
  getAssistantHelpItems,
  getEntryActionNotice,
  getNotFoundText,
  getRejectedText,
  getUnsupportedResponse,
  OTHER_REQUEST_TEXT,
  OUT_OF_SCOPE_TEXT,
  skippedReadOnlyText,
  UNCLEAR_TEXT,
} from './assistant-help';

/** 驗證固定回覆與使用說明目錄涵蓋所有契約代號，不依賴模型文字。 */
describe('assistant-help 固定回覆目錄', () => {
  it('涵蓋全部 10 則使用說明，每則有標題、最多 4 步驟與按鈕', () => {
    const all = getAssistantHelpItems({ importOpen: true });
    expect(all.map((item) => item.code)).toEqual([...AI_HELP_CODES]);
    for (const code of AI_HELP_CODES) {
      const item = getAssistantHelpItem(code);
      expect(item.title.length).toBeGreaterThan(0);
      expect(item.steps.length).toBeGreaterThanOrEqual(1);
      expect(item.steps.length).toBeLessThanOrEqual(4);
      expect(item.actionLabel.length).toBeGreaterThan(0);
    }
  });

  it('匯入功能關閉時不列出上傳匯入說明', () => {
    const items = getAssistantHelpItems({ importOpen: false });
    expect(items.some((item) => item.code === 'IMPORT_FILE')).toBe(false);
    expect(items.some((item) => item.code === 'RECORD_ENTRY')).toBe(true);
    expect(items.some((item) => item.code === 'IMPORT_HISTORY')).toBe(true);
  });

  it('涵蓋全部 11 個尚未支援代號並附上可手動操作的按鈕', () => {
    for (const code of AI_UNSUPPORTED_CODES) {
      const reply = getUnsupportedResponse(code);
      expect(reply.title).toBe('目前還不能這樣做');
      expect(reply.actionLabel.length).toBeGreaterThan(0);
      expect(reply.action.kind).toMatch(/^(route|panel)$/);
    }
  });

  it('涵蓋全部動作引導、找不到、拒絕與固定回覆文字', () => {
    for (const action of AI_ENTRY_ACTIONS) {
      const notice = getEntryActionNotice(action);
      expect(notice.foundText.length).toBeGreaterThan(0);
      expect(notice.missingText.length).toBeGreaterThan(0);
    }
    for (const target of AI_NOT_FOUND_TARGETS) {
      expect(getNotFoundText(target, '旅遊')).toContain('旅遊');
    }
    for (const reason of AI_REJECT_REASONS) {
      const text =
        reason === 'RANGE_TOO_LONG' ? getRejectedText(reason) : getRejectedText(reason, '家庭帳本');
      expect(text.length).toBeGreaterThan(0);
      if (reason === 'RANGE_TOO_LONG') {
        expect(text).toContain('366');
      } else {
        expect(text).toContain('家庭帳本');
      }
    }
    expect(OUT_OF_SCOPE_TEXT).toBe('我只能處理記帳相關的事');
    expect(UNCLEAR_TEXT).toBe('我看不懂這句，請換個說法');
    expect(OTHER_REQUEST_TEXT).toBe('其他要求請分開輸入');
    expect(skippedReadOnlyText(2)).toBe('有 2 筆的帳本只能檢視');
  });

  it('修正後的分帳與修改刪除說明符合實際畫面', () => {
    const split = getAssistantHelpItem('SPLIT_AND_SETTLE');
    expect(split.steps.join(' ')).toContain('勾選「分帳」');
    expect(split.steps.join(' ')).not.toContain('分帳選項');
    expect(split.steps.join(' ')).toContain('「借還」');
    expect(split.steps.join(' ')).toContain('「共享」');

    const edit = getAssistantHelpItem('EDIT_TRANSACTION');
    expect(edit.steps.join(' ')).toContain('按「儲存」');
    expect(edit.steps.join(' ')).toContain('「刪除」');
    expect(edit.steps.join(' ')).not.toContain('儲存變更');
  });
});

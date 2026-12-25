/**
 * 固定說法（4e 決策 559）：確認、撤銷與刪除不需要 AI 判斷。
 *
 * 只比對整句，「全部入帳要怎麼做」這種問句不會被當成指令。
 * 這裡只回報使用者說了哪一種，不執行任何寫入；執行仍由前端按既有按鈕。
 */
import type { AiEntryAction } from '@ledger/shared';

const PHRASES: ReadonlyMap<string, AiEntryAction> = new Map([
  ['全部入帳', 'CONFIRM'],
  ['全部確認', 'CONFIRM'],
  ['全部確認入帳', 'CONFIRM'],
  ['確認入帳', 'CONFIRM'],
  ['全部都入帳', 'CONFIRM'],
  ['撤銷', 'UNDO'],
  ['復原', 'UNDO'],
  ['撤銷匯入', 'UNDO'],
  ['撤銷上次匯入', 'UNDO'],
  ['刪除', 'DELETE'],
  ['全部刪除', 'DELETE'],
]);

export function matchFixedPhrase(text: string): AiEntryAction | null {
  const normalized = text.replace(/\s+/g, '').replace(/[。．.，,、！!？?；;～~…]+$/, '');
  return PHRASES.get(normalized) ?? null;
}

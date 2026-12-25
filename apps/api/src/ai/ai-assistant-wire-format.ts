/**
 * 助手判斷端點的第 2 種模型輸出格式（4e 決策 557～568）。
 *
 * 記帳回應要能和舊格式一樣短，所以最外層與草稿都沒有必填的選填欄位：
 * 記帳時只回 `{"drafts":[...]}`，沒提的欄位整個省略。其他種類才寫 `kind`。
 * 格式保持扁平：小模型不必先選分支，選填欄位總數也在供應商的上限（24）內。
 */
import {
  AI_ENTRY_ACTIONS,
  AI_HELP_CODES,
  AI_NOT_FOUND_TARGETS,
  AI_UNSUPPORTED_CODES,
} from '@ledger/shared';
import { AI_WIRE_JSON_SCHEMA } from './ai-wire-format';

/** 模型能寫的種類；沒有 `DRAFTS`（有 `drafts` 就是）與 `REJECTED`（只由程式判定）。 */
export const AI_ASSISTANT_WIRE_KINDS = [
  'QUERY',
  'FOLLOW_UP',
  'HELP',
  'ENTRY_ACTION',
  'UNSUPPORTED',
  'NOT_FOUND',
  'OUT_OF_SCOPE',
  'UNCLEAR',
] as const;

/** `categories` 裡代表未分類的固定代號。 */
export const AI_UNCATEGORIZED_CODE = 'NONE';

const oldDraftItems = (
  AI_WIRE_JSON_SCHEMA as {
    properties: { drafts: { maxItems: number; items: { properties: Record<string, unknown> } } };
  }
).properties.drafts;

const nullableString = { type: ['string', 'null'] } as const;
/** `code` 欄的全部代號；哪個代號配哪個種類由 `ai-assistant-validation.ts` 檢查。 */
export const AI_ASSISTANT_CODE_VALUES: readonly (string | null)[] = [
  ...new Set<string>([
    ...AI_HELP_CODES,
    ...AI_UNSUPPORTED_CODES,
    ...AI_ENTRY_ACTIONS,
    ...AI_NOT_FOUND_TARGETS,
  ]),
  null,
];
/** 整月寫 `YYYY-MM`，月初、月底與閏年由程式計算。 */
const nullablePeriod = { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}(-\\d{2})?$' } as const;

export const AI_ASSISTANT_WIRE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [],
  // 欄位順序就是模型輸出的順序：先決定種類，再寫該種類的內容。
  properties: {
    kind: { type: 'string', enum: [...AI_ASSISTANT_WIRE_KINDS] },
    drafts: {
      type: 'array',
      maxItems: oldDraftItems.maxItems,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type'],
        properties: oldDraftItems.items.properties,
      },
    },
    hasOtherRequest: { type: 'boolean' },
    ledger: nullableString,
    from: nullablePeriod,
    to: nullablePeriod,
    perspective: { type: ['string', 'null'], enum: ['LEDGER', 'MINE', null] },
    // "ALL" 代表收支都看。省略代表沿用，所以清掉方向需要 1 個明確的值。
    direction: { type: ['string', 'null'], enum: ['EXPENSE', 'INCOME', 'ALL', null] },
    categories: { type: 'array', items: { type: 'string' } },
    code: { type: ['string', 'null'], enum: [...AI_ASSISTANT_CODE_VALUES] },
    term: { type: ['string', 'null'], maxLength: 50 },
  },
};

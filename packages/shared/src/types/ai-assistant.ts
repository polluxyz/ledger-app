import type { ParseTransactionRequest, TransactionDraft } from './ai';
import type { StatisticsDirection, StatisticsPerspective } from './statistics';

/**
 * 對話式助手（4e 第 1 段，spec `docs/specs/phase-4e-assistant-chat.md` §4.1）的契約。
 *
 * `POST /ai/assistant-turns` 只回「這句話要做哪一件事」與檢查過的條件（決策 557、560）。
 * 它不寫入帳本，也不回金額查詢結果。回覆文字由前端依代號產生，模型寫的句子不會傳出來。
 */

/**
 * 使用說明的代號（決策 570）。只列已上線的功能。
 *
 * 前端依代號顯示固定的標題、步驟與按鈕。
 */
export const AI_HELP_CODES = [
  'RECORD_ENTRY',
  'IMPORT_FILE',
  'IMPORT_HISTORY',
  'EDIT_TRANSACTION',
  'VIEW_STATISTICS',
  'MANAGE_CATEGORIES',
  'MANAGE_ACCOUNTS',
  'MANAGE_LEDGERS',
  'SPLIT_AND_SETTLE',
  'DEBTS',
] as const;
export type AiHelpCode = (typeof AI_HELP_CODES)[number];

/**
 * 助手還不能做、但屬於本系統的要求（規格 §1）。前端依代號帶使用者到可手動操作的位置。
 *
 * - `NAME_QUERY`、`ACCOUNT_BALANCE`、`DEBT_BALANCE`：1b（依名稱查詢、帳戶餘額、誰欠誰）。
 * - `EDIT_DRAFT`：第 2 段（用對話改草稿）。
 * - `IMPORT_RULES`：第 3 段（用對話指定附件的規則）。
 * - 其餘是範圍外：改或刪已入帳的交易、分帳與借還草稿、比較與趨勢類分析、
 *   用對話新增分類、帳戶、帳本或成員。
 */
export const AI_UNSUPPORTED_CODES = [
  'NAME_QUERY',
  'ACCOUNT_BALANCE',
  'DEBT_BALANCE',
  'EDIT_DRAFT',
  'IMPORT_RULES',
  'EDIT_TRANSACTION',
  'SPLIT_OR_DEBT',
  'STATISTICS_ANALYSIS',
  'MANAGE_CATEGORIES',
  'MANAGE_ACCOUNTS',
  'MANAGE_LEDGERS',
] as const;
export type AiUnsupportedCode = (typeof AI_UNSUPPORTED_CODES)[number];

/** 使用者想按的按鈕（決策 559）。對話本身不會執行這些動作。 */
export const AI_ENTRY_ACTIONS = ['CONFIRM', 'UNDO', 'DELETE'] as const;
export type AiEntryAction = (typeof AI_ENTRY_ACTIONS)[number];

export const AI_NOT_FOUND_TARGETS = ['LEDGER', 'CATEGORY'] as const;
export type AiNotFoundTarget = (typeof AI_NOT_FOUND_TARGETS)[number];

export const AI_REJECT_REASONS = [
  'RANGE_TOO_LONG',
  'LEDGER_AMBIGUOUS',
  'LEDGER_READ_ONLY',
  'LEDGER_ARCHIVED',
] as const;
export type AiRejectReason = (typeof AI_REJECT_REASONS)[number];

/** 1 組查詢條件，規則同明細端點（規格 §4.2）。不含金額。 */
export interface AssistantQuery {
  ledgerId: string;
  /** `YYYY-MM-DD`，起訖日皆包含，最多 366 天。 */
  from: string;
  to: string;
  perspective: StatisticsPerspective;
  /** 不帶＝收入與支出都看。 */
  direction?: StatisticsDirection;
  categoryIds: string[];
  includeUncategorized: boolean;
}

export interface AssistantTurnRequest extends Pick<
  ParseTransactionRequest,
  'text' | 'ledgerId' | 'today'
> {
  /** 上一次 `QUERY` 回應裡的查詢條件，不含 `kind`（決策 566）。 */
  previousQuery?: AssistantQuery;
}

export type AssistantTurnResponse =
  | {
      kind: 'DRAFTS';
      drafts: TransactionDraft[];
      /** 同一句還有別的要求，畫面提示「其他要求請分開輸入」（決策 558）。 */
      hasOtherRequest: boolean;
      /** 因為帳本只能檢視或已封存而沒列出的筆數（決策 567）。 */
      skippedReadOnlyCount: number;
    }
  | ({ kind: 'QUERY' } & AssistantQuery)
  | { kind: 'HELP'; code: AiHelpCode }
  | { kind: 'ENTRY_ACTION'; action: AiEntryAction }
  | { kind: 'UNSUPPORTED'; code: AiUnsupportedCode }
  | { kind: 'NOT_FOUND'; target: AiNotFoundTarget; term: string }
  | { kind: 'REJECTED'; reason: 'RANGE_TOO_LONG' }
  | { kind: 'REJECTED'; reason: Exclude<AiRejectReason, 'RANGE_TOO_LONG'>; ledgerName: string }
  | { kind: 'OUT_OF_SCOPE' }
  | { kind: 'UNCLEAR' };

export type AssistantTurnKind = AssistantTurnResponse['kind'];

import type {
  AiEntryAction,
  AiHelpCode,
  AiNotFoundTarget,
  AiRejectReason,
  AiUnsupportedCode,
} from '@ledger/shared';

export type AssistantActionTarget =
  { kind: 'route'; to: string } | { kind: 'panel'; target: 'input' | 'file' | 'history' | 'help' };

export interface AssistantHelpItem {
  code: AiHelpCode;
  title: string;
  steps: readonly string[];
  actionLabel: string;
  action: AssistantActionTarget;
}

export interface AssistantUnsupportedReply {
  title: string;
  label: string;
  actionLabel: string;
  action: AssistantActionTarget;
}

export const OUT_OF_SCOPE_TEXT = '我只能處理記帳相關的事';
export const UNCLEAR_TEXT = '我看不懂這句，請換個說法';
export const OTHER_REQUEST_TEXT = '其他要求請分開輸入';

export function skippedReadOnlyText(count: number): string {
  return `有 ${count} 筆的帳本只能檢視`;
}

/** 固定說明清單（決策 570）。所有標題、步驟與按鈕皆對應現有畫面。 */
const HELP_ITEMS: Record<AiHelpCode, AssistantHelpItem> = {
  RECORD_ENTRY: {
    code: 'RECORD_ENTRY',
    title: '用一句話記帳',
    steps: [
      '在輸入框輸入項目與金額。',
      '按送出產生交易草稿。',
      '核對分類與帳戶。',
      '按「確認入帳」。',
    ],
    actionLabel: '開始記帳',
    action: { kind: 'panel', target: 'input' },
  },
  IMPORT_FILE: {
    code: 'IMPORT_FILE',
    title: '上傳收據或帳單',
    steps: [
      '按輸入框旁的「＋」選檔。',
      '按送出上傳文件。',
      '完成頁面或欄位檢查。',
      '核對草稿後按「確認入帳」。',
    ],
    actionLabel: '選擇檔案',
    action: { kind: 'panel', target: 'file' },
  },
  IMPORT_HISTORY: {
    code: 'IMPORT_HISTORY',
    title: '查看匯入紀錄與撤銷',
    steps: [
      '按標題列的「匯入紀錄」。',
      '點選該批紀錄的「查看紀錄」。',
      '按「預覽撤銷」。',
      '核對後按「確認撤銷」。',
    ],
    actionLabel: '查看匯入紀錄',
    action: { kind: 'panel', target: 'history' },
  },
  EDIT_TRANSACTION: {
    code: 'EDIT_TRANSACTION',
    title: '修改或刪除交易',
    steps: [
      '前往「交易」頁面。',
      '點開要調整的交易。',
      '修改欄位後按「儲存」。',
      '要刪除時按「刪除」並確認。',
    ],
    actionLabel: '前往交易',
    action: { kind: 'route', to: '/transactions' },
  },
  VIEW_STATISTICS: {
    code: 'VIEW_STATISTICS',
    title: '查看統計',
    steps: [
      '前往「統計」頁面。',
      '選擇期間與帳本。',
      '按漏斗調整篩選條件。',
      '切換「分類」或「每月收支」。',
    ],
    actionLabel: '前往統計',
    action: { kind: 'route', to: '/stats' },
  },
  MANAGE_CATEGORIES: {
    code: 'MANAGE_CATEGORIES',
    title: '管理分類',
    steps: ['前往「分類」頁面。', '確認目前編輯的帳本。', '新增、改名或刪除分類。'],
    actionLabel: '前往分類',
    action: { kind: 'route', to: '/categories' },
  },
  MANAGE_ACCOUNTS: {
    code: 'MANAGE_ACCOUNTS',
    title: '管理帳戶',
    steps: ['前往「帳戶」頁面。', '按「新增帳戶」或選取帳戶。', '設定名稱、種類與機構。'],
    actionLabel: '前往帳戶',
    action: { kind: 'route', to: '/accounts' },
  },
  MANAGE_LEDGERS: {
    code: 'MANAGE_LEDGERS',
    title: '管理帳本與成員',
    steps: ['前往「帳本」頁面。', '按「建立帳本」或點開帳本。', '在明細頁管理成員或封存。'],
    actionLabel: '前往帳本',
    action: { kind: 'route', to: '/ledgers' },
  },
  SPLIT_AND_SETTLE: {
    code: 'SPLIT_AND_SETTLE',
    title: '分帳與結清',
    steps: [
      '新增或點開共享帳本的交易。',
      '勾選「分帳」，按旁側「›」調整分攤。',
      '結清請前往「交易」的「借還」。',
      '切換到「共享」分頁操作。',
    ],
    actionLabel: '前往交易',
    action: { kind: 'route', to: '/transactions' },
  },
  DEBTS: {
    code: 'DEBTS',
    title: '借還紀錄',
    steps: ['前往「交易」頁面。', '切換到「借還」。', '從「對象」管理往來對象。'],
    actionLabel: '前往借還',
    action: { kind: 'route', to: '/transactions?view=debts' },
  },
};

const HELP_ORDER: readonly AiHelpCode[] = [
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
];

export function getAssistantHelpItem(code: AiHelpCode): AssistantHelpItem {
  return HELP_ITEMS[code];
}

export function getAssistantHelpItems({
  importOpen,
}: {
  importOpen: boolean;
}): AssistantHelpItem[] {
  return HELP_ORDER.filter((code) => importOpen || code !== 'IMPORT_FILE').map(
    (code) => HELP_ITEMS[code],
  );
}

const UNSUPPORTED_REPLIES: Record<AiUnsupportedCode, AssistantUnsupportedReply> = {
  NAME_QUERY: {
    title: '目前還不能這樣做',
    label: '依名稱查詢',
    actionLabel: '前往交易',
    action: { kind: 'route', to: '/transactions' },
  },
  ACCOUNT_BALANCE: {
    title: '目前還不能這樣做',
    label: '查詢帳戶餘額',
    actionLabel: '前往帳戶',
    action: { kind: 'route', to: '/accounts' },
  },
  DEBT_BALANCE: {
    title: '目前還不能這樣做',
    label: '查詢誰欠誰',
    actionLabel: '前往借還',
    action: { kind: 'route', to: '/transactions?view=debts' },
  },
  EDIT_DRAFT: {
    title: '目前還不能這樣做',
    label: '用對話修改草稿',
    actionLabel: '看可以做什麼',
    action: { kind: 'panel', target: 'help' },
  },
  IMPORT_RULES: {
    title: '目前還不能這樣做',
    label: '用對話設定匯入規則',
    actionLabel: '查看匯入紀錄',
    action: { kind: 'panel', target: 'history' },
  },
  EDIT_TRANSACTION: {
    title: '目前還不能這樣做',
    label: '用對話修改或刪除交易',
    actionLabel: '前往交易',
    action: { kind: 'route', to: '/transactions' },
  },
  SPLIT_OR_DEBT: {
    title: '目前還不能這樣做',
    label: '分帳或借還草稿',
    actionLabel: '前往交易',
    action: { kind: 'route', to: '/transactions' },
  },
  STATISTICS_ANALYSIS: {
    title: '目前還不能這樣做',
    label: '比較與趨勢分析',
    actionLabel: '前往統計',
    action: { kind: 'route', to: '/stats' },
  },
  MANAGE_CATEGORIES: {
    title: '目前還不能這樣做',
    label: '用對話管理分類',
    actionLabel: '前往分類',
    action: { kind: 'route', to: '/categories' },
  },
  MANAGE_ACCOUNTS: {
    title: '目前還不能這樣做',
    label: '用對話管理帳戶',
    actionLabel: '前往帳戶',
    action: { kind: 'route', to: '/accounts' },
  },
  MANAGE_LEDGERS: {
    title: '目前還不能這樣做',
    label: '用對話管理帳本',
    actionLabel: '前往帳本',
    action: { kind: 'route', to: '/ledgers' },
  },
};

export function getUnsupportedResponse(code: AiUnsupportedCode): AssistantUnsupportedReply {
  return UNSUPPORTED_REPLIES[code];
}

const ENTRY_ACTION_NOTICES: Record<AiEntryAction, { foundText: string; missingText: string }> = {
  CONFIRM: {
    foundText: '請按對應的確認按鈕',
    missingText: '目前沒有可確認的草稿',
  },
  UNDO: {
    foundText: '請從匯入紀錄操作撤銷',
    missingText: '目前沒有可撤銷的匯入紀錄',
  },
  DELETE: {
    foundText: '請按對應的移除按鈕',
    missingText: '目前沒有可移除的草稿',
  },
};

export function getEntryActionNotice(action: AiEntryAction) {
  return ENTRY_ACTION_NOTICES[action];
}

export function getNotFoundText(target: AiNotFoundTarget, term: string): string {
  return target === 'LEDGER' ? `找不到帳本「${term}」` : `找不到分類「${term}」`;
}

export function getRejectedText(reason: AiRejectReason, ledgerName?: string): string {
  switch (reason) {
    case 'RANGE_TOO_LONG':
      return '查詢期間最多 366 天';
    case 'LEDGER_AMBIGUOUS':
      return ledgerName
        ? `有同名的帳本「${ledgerName}」，請先切換帳本`
        : '有同名的帳本，請先切換帳本';
    case 'LEDGER_READ_ONLY':
      return ledgerName ? `帳本「${ledgerName}」只能檢視` : '這個帳本只能檢視';
    case 'LEDGER_ARCHIVED':
      return ledgerName ? `帳本「${ledgerName}」已封存` : '這個帳本已封存';
  }
}

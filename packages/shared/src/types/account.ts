import type { Cents } from '../money';
import type { InstitutionId } from '../constants/institutions';

/**
 * 帳戶種類（2q 決策 443）：固定 4 種，**不設「其他」**——每個帳戶一定是付款或收款的管道。
 * 畫面名稱依序為「現金」「銀行」「信用卡」「電子錢包／票證」；帳戶頁也照這個順序分段（決策 458）。
 *
 * 種類只用於呈現（決策 451）：不限制轉帳、不改餘額公式與總資產。
 */
export const ACCOUNT_TYPES = ['CASH', 'BANK', 'CREDIT_CARD', 'STORED_VALUE'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/**
 * 銀行帳號末碼的格式（2q 決策 460）：半形數字 5～6 碼，去前後空白後比對。
 * 存成字串以保留前導 0。Web 用它擋送出、後端 DTO 用它驗證，兩邊規則一致。
 */
export const BANK_ACCOUNT_LAST_DIGITS_PATTERN = /^[0-9]{5,6}$/;

/** 信用卡每月日號的範圍（2q 決策 446）：1～31，31 代表月底。 */
export const CREDIT_CARD_DAY_MIN = 1;
export const CREDIT_CARD_DAY_MAX = 31;

/**
 * 信用卡的每月結帳日與繳款日（2q 決策 446、447）。
 *
 * 只存、只顯示：後端不算本期帳單、不依假日順延、不提醒、不扣款。
 * 兩者都選填，null＝還沒填。
 */
export interface CreditCardDetails {
  statementDay: number | null;
  paymentDueDay: number | null;
}

/**
 * 帳戶——錢實際放在哪裡（現金、某家銀行、某張信用卡）。
 *
 * 帳戶屬於**使用者**而非帳本：同一張信用卡若綁在帳本上，在多本帳本就得各建一次、
 * 餘額各算各的，那必定是錯的。因此帳戶跨帳本共用，端點也放在頂層 `/accounts`
 * 而不在 `/ledgers/{id}` 之下。
 */
export interface Account {
  id: string;
  name: string;
  /**
   * 開始使用本系統時，這個帳戶已經有的金額。單位：分。
   * **可為負**——例如信用卡在導入前就已經有的欠款。
   */
  initialBalance: Cents;
  /**
   * 目前餘額，單位：分。由後端**即時計算**（初始餘額 ± 各筆交易），**不是儲存欄位**。
   *
   * 之所以不存起來：只要有任何一條路徑忘了更新它，數字就會永久失準，而且
   * 從外面完全看不出來；算出來的則不可能失準。
   *
   * 計算時排除軟刪除的交易。3h 起所有帳本的交易都算進來（決策 165）。
   */
  balance: Cents;
  /**
   * 臨時帳戶（3h 決策 167～169）：每個使用者剛好一個，算進總資產。共享帳本裡別人替我記、
   * 選不到我的帳戶時，金額先記在這裡，之後由我本人換到真正的帳戶。
   *
   * 不能在任何表單裡手動選（送進來回 400 `TEMPORARY_ACCOUNT_NOT_SELECTABLE`），也不能改名
   * 或刪除（409 `TEMPORARY_ACCOUNT_LOCKED`）。帳戶頁只在它裡面有交易時才顯示（W174）。
   */
  isTemporary: boolean;
  /**
   * 有沒有任何未刪除的交易用到這個帳戶（當轉出或轉入都算）。帳戶頁靠它決定臨時帳戶要不要顯示
   * （W174：裡面有交易才顯示，全部換到別的帳戶後就消失）；餘額為 0 不代表沒有交易。
   */
  hasTransactions: boolean;
  /** 帳戶種類（2q 決策 444）。只有臨時帳戶是 null。 */
  type: AccountType | null;
  /**
   * 機構目錄的內部代號，例如 `taishin`（2s 決策 475、484）。帳戶頁依代號分組。
   * 現金與臨時帳戶一定是 null；其餘 null＝未選。停用的代號仍保留。
   */
  institutionId: InstitutionId | null;
  /** 後端從目錄查出的標準名稱，例如「台新銀行」；未選機構時為 null。 */
  institutionName: string | null;
  /**
   * 銀行帳號末 5～6 碼（2q 決策 460），只用來讓使用者對照是哪個戶頭。
   * 只有 `BANK` 可以有值，其餘一定是 null。只在帳戶頁與表單顯示，不送 AI。
   */
  bankAccountLastDigits: string | null;
  /** `type` 為 `CREDIT_CARD` 時一定是物件，其餘一定是 null（2q 決策 455）。 */
  creditCard: CreditCardDetails | null;
  /** ISO 8601 時間戳。 */
  createdAt: string;
}

/** POST /accounts 的請求 body。 */
export interface CreateAccountRequest {
  name: string;
  /** 單位：分；省略時視為 0，可為負數。 */
  initialBalance?: Cents;
  /** 必填（2q 決策 444）。 */
  type: AccountType;
  /**
   * 省略或 null＝未選；必須是機構目錄內的代號，不接受自由文字。
   * 種類不允許或機構已停用時回 400（2s 決策 477、479）。
   */
  institutionId?: InstitutionId | null;
  /**
   * 省略或 null＝沒填。去前後空白後必須符合 `BANK_ACCOUNT_LAST_DIGITS_PATTERN`；空字串、數字型別回 400。
   * 非銀行帶非 null 回 400 `BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`（2q 決策 461）。
   */
  bankAccountLastDigits?: string | null;
  /**
   * 只有 `CREDIT_CARD` 可以帶；其他種類帶了（含空物件）回 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`。
   * 省略的子欄位存 null。
   */
  creditCard?: Partial<CreditCardDetails>;
}

/**
 * PATCH /accounts/{accountId} 的請求 body：可以改名、改種類、改機構、改信用卡日期。
 *
 * 改名不影響歷史交易，因為交易存的是 id，不是名稱快照。
 *
 * 跨欄位規則依「更新後的種類」判斷（2q spec §4.3、2s 決策 478）：改離信用卡時日期清空；
 * 改離銀行時末碼清空；原機構不相容且未指定新機構時，在同一次更新清空。違反規則時整筆不寫入。
 *
 * `initialBalance` 刻意不在這裡：它是「開始使用本系統那一刻」的歷史事實，不是設定值。
 * 開放事後修改，等於讓一個數字無聲地改變所有歷史餘額。填錯的補救方式是刪掉帳戶重建
 * （沒有交易引用時後端允許）；已經有交易的帳戶則要等「批量修改交易的帳戶」功能。
 */
export interface UpdateAccountRequest {
  name?: string;
  /** 省略＝不改；不接受 null。 */
  type?: AccountType;
  /**
   * 省略＝保留相容的原機構；null＝清除。明確指定不相容的代號回 400。
   * 停用的代號僅在與原機構相同時接受（2s 決策 479）。
   */
  institutionId?: InstitutionId | null;
  /** 省略＝不改（改離銀行時仍清空）；null＝清除。 */
  bankAccountLastDigits?: string | null;
  /**
   * 省略＝不改（改離信用卡時仍清空）。物件＝只寫有帶的子欄位，子欄位 null＝清空該日期。
   * null＝兩個日期都清空。
   */
  creditCard?: Partial<CreditCardDetails> | null;
}

/**
 * `GET /users/me/record-defaults` 的回應（3h 決策 174、W177）：記帳表單預設帶入的帳本與帳戶。
 *
 * 跟著帳號走：由後端查「我建立、帳戶是我的真正帳戶（不是臨時帳戶）」的最近一筆交易。
 * `ledgerId` 只回我還能寫入的帳本（EDITOR 以上、未封存、沒退出），不符合就是 `null`；
 * 從沒記過帳時兩個都是 `null`。
 */
export interface RecordDefaults {
  ledgerId: string | null;
  accountId: string | null;
}

/** `GET /users/me/record-defaults` 的查詢參數。 */
export interface RecordDefaultsQuery {
  /**
   * 帳本已由頁面決定的表單用（W177）：回我在這本帳本最近用的帳戶，沒用過才回整體最近一次；
   * `ledgerId` 照原值回傳。我沒權限的帳本回 404。
   */
  ledgerId?: string;
}

/** 資產趨勢的一個月。 */
export interface BalanceTrendMonth {
  /** `YYYY-MM`，台灣時間的完整曆月。 */
  month: string;
  /** 那個月底（台灣時間）所有帳戶的餘額合計，單位：分。可以是負數（決策 255）。 */
  total: Cents;
}

/**
 * `GET /accounts/balance-trend` 的回應（2j spec §4.3）。
 *
 * 只算呼叫者自己的帳戶，沒有帳本或使用者參數可以改範圍（決策 257）。餘額沿用帳戶頁的
 * 公式（決策 254），所以最後一個月若是本月，`total` 等於帳戶頁的總資產。
 */
export interface BalanceTrend {
  /** 由舊到新，每個月都有。沒有帳戶時每個月都是 0。 */
  months: BalanceTrendMonth[];
}

/** `GET /accounts/balance-trend` 的查詢參數。 */
export interface GetBalanceTrendQuery {
  /** 最後一個月，`YYYY-MM`。 */
  endMonth: string;
  /** 往前幾個月（含 `endMonth`），1～24 的整數，預設 12。 */
  months?: number;
}

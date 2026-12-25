/**
 * API 回傳的、穩定且機器可讀的錯誤代碼。
 *
 * 客戶端應以這些代碼分支判斷，而非依賴人類可讀的 `message`——後者僅供參考、
 * 可能隨時變動。這也是未來 i18n 的擴充點：前端把代碼對應到在地化字串。
 *
 * 功能專屬的代碼（帳本成員、交易……）會隨著各模組開發，陸續加到這裡。
 */
export const ErrorCode = {
  /** 請求 body／query 未通過 DTO 驗證。 */
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  /** 未認證，或憑證／token 無效。 */
  UNAUTHORIZED: 'UNAUTHORIZED',
  /** 登入失敗：email 或密碼錯誤（絕不說明是哪一個）。 */
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  /** 已認證，但無權執行此動作。 */
  FORBIDDEN: 'FORBIDDEN',
  /** 資源不存在，或呼叫者本就不該知道它存在。 */
  NOT_FOUND: 'NOT_FOUND',
  /** 請求與目前狀態衝突（重複、破壞不變量）。 */
  CONFLICT: 'CONFLICT',
  /** 首頁版面已被其他編輯工作階段更新。 */
  HOME_LAYOUT_REVISION_CONFLICT: 'HOME_LAYOUT_REVISION_CONFLICT',
  /** 註冊時用了已被占用的 email。 */
  EMAIL_ALREADY_EXISTS: 'EMAIL_ALREADY_EXISTS',
  /** 以某 email 加入成員，但沒有已註冊的使用者用該 email。 */
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  /** 該使用者已是此帳本的成員。 */
  ALREADY_MEMBER: 'ALREADY_MEMBER',
  /** 此動作會讓帳本失去所有 owner。 */
  LAST_OWNER_CANNOT_LEAVE: 'LAST_OWNER_CANNOT_LEAVE',
  /** 非 owner 試圖移除或修改其他成員。 */
  CANNOT_MANAGE_OTHER_MEMBER: 'CANNOT_MANAGE_OTHER_MEMBER',
  /** 同帳本、同型別下已存在同名分類。 */
  CATEGORY_NAME_TAKEN: 'CATEGORY_NAME_TAKEN',
  /** 仍有交易引用該分類時，不可刪除。 */
  CATEGORY_IN_USE: 'CATEGORY_IN_USE',
  /** 所選分類的型別與交易型別不符。 */
  CATEGORY_TYPE_MISMATCH: 'CATEGORY_TYPE_MISMATCH',
  /** 同一使用者下已存在同名帳戶。 */
  ACCOUNT_NAME_TAKEN: 'ACCOUNT_NAME_TAKEN',
  /** 仍有交易引用該帳戶時，不可刪除（含已軟刪除的交易，歷史須可追溯）。 */
  ACCOUNT_IN_USE: 'ACCOUNT_IN_USE',
  /** 付款人是我卻沒指定帳戶（3h 決策 159：每一筆都要有帳戶）。 */
  ACCOUNT_REQUIRED: 'ACCOUNT_REQUIRED',
  /** 錢不經過我的帳戶的情況（別人替我付、替我收），卻指定了帳戶。 */
  ACCOUNT_NOT_ALLOWED: 'ACCOUNT_NOT_ALLOWED',
  /** 轉帳的轉出與轉入是同一個帳戶。 */
  TRANSFER_SAME_ACCOUNT: 'TRANSFER_SAME_ACCOUNT',
  /** 帳本已封存，僅可讀取，不可再寫入。 */
  LEDGER_ARCHIVED: 'LEDGER_ARCHIVED',
  /** 帳本內有其他成員記下的交易，或記到別人帳戶的交易（3j 決策 187），因此不可刪除（請改用封存）。 */
  LEDGER_HAS_OTHERS_TRANSACTIONS: 'LEDGER_HAS_OTHERS_TRANSACTIONS',
  /** 取消封存一本沒封存的帳本（3j 決策 184）。409。 */
  LEDGER_NOT_ARCHIVED: 'LEDGER_NOT_ARCHIVED',
  /** 帳本的「私人 / 共享」建立後不可變更。 */
  LEDGER_KIND_IMMUTABLE: 'LEDGER_KIND_IMMUTABLE',
  /** 私人帳本不得加入成員。想共享請另建一本共享帳本。 */
  PERSONAL_LEDGER_CANNOT_SHARE: 'PERSONAL_LEDGER_CANNOT_SHARE',
  /** 邀請自己，或接受自己產生的邀請連結。 */
  CANNOT_FRIEND_SELF: 'CANNOT_FRIEND_SELF',
  /** 對方已經是好友。 */
  ALREADY_FRIENDS: 'ALREADY_FRIENDS',
  /** 已經有一筆送給同一個人、尚未回應的邀請。 */
  FRIEND_REQUEST_PENDING: 'FRIEND_REQUEST_PENDING',
  /** 邀請已被接受、拒絕或取消，不能再改變狀態。 */
  FRIEND_REQUEST_NOT_PENDING: 'FRIEND_REQUEST_NOT_PENDING',
  /**
   * 邀請連結無效：不存在、已使用、已過期，或已被同一人產生的新連結取代。
   * 四種情況刻意不區分——補救方法都一樣（請對方重新產生）。
   */
  INVITE_LINK_INVALID: 'INVITE_LINK_INVALID',
  /** 同一位使用者已有同名的往來對象（名字去掉前後空白後比對）。 */
  COUNTERPARTY_NAME_TAKEN: 'COUNTERPARTY_NAME_TAKEN',
  /** 往來對象還有未刪除的往來紀錄，不能刪除。 */
  COUNTERPARTY_HAS_ENTRIES: 'COUNTERPARTY_HAS_ENTRIES',
  /** 對方目前沒有欠我（往來餘額 ≤ 0），沒有東西可以免除。 */
  NOTHING_TO_FORGIVE: 'NOTHING_TO_FORGIVE',
  /** 往來餘額為 0，沒有欠款可以還。 */
  NOTHING_TO_REPAY: 'NOTHING_TO_REPAY',
  /** 還款超過目前欠款、又沒有勾以此結清；寫入會讓欠款方向反過來。 */
  REPAYMENT_EXCEEDS_BALANCE: 'REPAYMENT_EXCEEDS_BALANCE',
  /** 結清差額與免除是系統算出的調整紀錄，不能改金額；要調整就刪除後重記。 */
  DEBT_ENTRY_NOT_EDITABLE: 'DEBT_ENTRY_NOT_EDITABLE',
  /** 由往來紀錄產生的交易（借還交易、代付支出）只能從往來帳端點修改或刪除。 */
  DEBT_TRANSACTION_READ_ONLY: 'DEBT_TRANSACTION_READ_ONLY',
  /** 帳本內有往來紀錄產生的交易，不能真刪（請改用封存）。 */
  LEDGER_HAS_DEBT_TRANSACTIONS: 'LEDGER_HAS_DEBT_TRANSACTIONS',
  /** 刪除私人帳本會撤銷借還或分帳，但沒帶 `withdrawDebts=true`（3j 決策 186）。409。 */
  DEBT_WITHDRAWAL_REQUIRED: 'DEBT_WITHDRAWAL_REQUIRED',
  /** 這兩位使用者已經連動，或這個對象已經連到別人（3b-2 決策 57）。 */
  ALREADY_LINKED: 'ALREADY_LINKED',
  /** 這個對象正在連動中：不能刪除，也不能再接到另一個人（決策 57、72）。 */
  COUNTERPARTY_LINKED: 'COUNTERPARTY_LINKED',
  /** 對方已經對你發出連動邀請，請直接接受（決策 61）。 */
  LINK_INVITE_FROM_THEM: 'LINK_INVITE_FROM_THEM',
  /** 這個提議已經被接受、拒絕或作廢。 */
  PROPOSAL_NOT_PENDING: 'PROPOSAL_NOT_PENDING',
  /**
   * 合併條件不符（3b-2 修訂 1，決策 80）：併入的一方必須已連動、被併的一方必須未連動，
   * 而且不能是同一個。
   */
  MERGE_NOT_ALLOWED: 'MERGE_NOT_ALLOWED',
  /** 分帳的名單不合法：空的、同一人出現兩次，或「我」出現兩次（3c §3.4 第 1 步）。400。 */
  SPLIT_PARTICIPANTS_INVALID: 'SPLIT_PARTICIPANTS_INVALID',
  /** 自訂金額加總不等於總額，或自訂比例加總不是 100%（3c §3.4）。400。 */
  SPLIT_SUM_MISMATCH: 'SPLIT_SUM_MISMATCH',
  /** 算出來有人的份額 ≤ 0（3c 決策 93）。400。 */
  SPLIT_SHARE_NOT_POSITIVE: 'SPLIT_SHARE_NOT_POSITIVE',
  /** 別人先付（代收）的分帳，名單裡沒有我（3c 決策 97）。400。 */
  SPLIT_WITHOUT_ME: 'SPLIT_WITHOUT_ME',
  /** 我付（收）且名單只有我：這是一般交易，不是分帳（3c §3.5）。400。 */
  SPLIT_NOT_NEEDED: 'SPLIT_NOT_NEEDED',
  /** 分帳產生的交易只能從分帳端點修改或刪除（3c 決策 106）。409。 */
  SPLIT_TRANSACTION_READ_ONLY: 'SPLIT_TRANSACTION_READ_ONLY',
  /** 分帳產生的往來紀錄只能從分帳端點修改或刪除（3c §5.3）。409。 */
  SPLIT_ENTRY_READ_ONLY: 'SPLIT_ENTRY_READ_ONLY',
  /** 這筆交易不能轉成分帳：不是自己記的一般支出或收入，或已屬於分帳、往來（3c §5.1）。409。 */
  TRANSACTION_NOT_CONVERTIBLE: 'TRANSACTION_NOT_CONVERTIBLE',
  /**
   * 共享帳本的付款人或名單用錯地方（3e 決策 122）：個人帳本帶了 `payerPersonId`／`ledgerSplit`，
   * 或這種交易不能帶名單（轉帳、借還、3c 分帳產生的交易）。400。
   */
  LEDGER_SPLIT_NOT_ALLOWED: 'LEDGER_SPLIT_NOT_ALLOWED',
  /** 付款人或名單放了已離開的成員、已刪除的非成員（3e 決策 134）。400。 */
  LEDGER_PERSON_NOT_SELECTABLE: 'LEDGER_PERSON_NOT_SELECTABLE',
  /** 同一本帳本的非成員名字重複（3e 決策 136）。409。 */
  LEDGER_PERSON_NAME_TAKEN: 'LEDGER_PERSON_NAME_TAKEN',
  /** 非成員還出現在交易或結清裡，不能刪除（3e 決策 139）。409。 */
  LEDGER_PERSON_IN_USE: 'LEDGER_PERSON_IN_USE',
  /** 帳戶不屬於付款人（收錢的人），或替別人選帳戶（3e 決策 123、129）。400。 */
  ACCOUNT_NOT_PAYERS: 'ACCOUNT_NOT_PAYERS',
  /** 把臨時帳戶當成要記的帳戶（3h 決策 169）。臨時帳戶只能由後端代填。400。 */
  TEMPORARY_ACCOUNT_NOT_SELECTABLE: 'TEMPORARY_ACCOUNT_NOT_SELECTABLE',
  /** 改名或刪除臨時帳戶（3h 決策 169）。409。 */
  TEMPORARY_ACCOUNT_LOCKED: 'TEMPORARY_ACCOUNT_LOCKED',
  /** 非信用卡帶了 `creditCard` 物件（含空物件）（2q 決策 455）。400。 */
  CREDIT_CARD_DETAILS_NOT_ALLOWED: 'CREDIT_CARD_DETAILS_NOT_ALLOWED',
  /** 機構不允許帳戶更新後的種類（2s 決策 477）。400。 */
  INSTITUTION_NOT_ALLOWED: 'INSTITUTION_NOT_ALLOWED',
  /** 銀行、信用卡缺少機構（決策 503）。 */
  INSTITUTION_REQUIRED: 'INSTITUTION_REQUIRED',
  /** 新建帳戶或改成另一個已停用機構（2s 決策 479）。400。 */
  INSTITUTION_RETIRED: 'INSTITUTION_RETIRED',
  /** 更新後的種類不是銀行，卻帶了非 null 的銀行帳號末碼（2q 決策 461）。400。 */
  BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED: 'BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED',
  /** 結清的付錢的人與收錢的人是同一個（3e §5.4）。400。 */
  SETTLEMENT_SAME_PERSON: 'SETTLEMENT_SAME_PERSON',
  /** 結清產生的交易只能從結清端點修改或刪除（3e 決策 132）。409。 */
  SETTLEMENT_TRANSACTION_READ_ONLY: 'SETTLEMENT_TRANSACTION_READ_ONLY',
  /** 單獨撤銷綁定在還款上的結清差額；要撤銷就撤銷那筆還款（3g 決策 157）。409。 */
  SETTLEMENT_BOUND_TO_REPAYMENT: 'SETTLEMENT_BOUND_TO_REPAYMENT',
  /** 刪除共享帳本時還有其他成員（3k 決策 204）。409。 */
  LEDGER_HAS_OTHER_MEMBERS: 'LEDGER_HAS_OTHER_MEMBERS',
  /** 移除的成員在這本帳本還有帳，只能改成檢視者、由他自己退出（3k 決策 206）。409。 */
  MEMBER_HAS_TRANSACTIONS: 'MEMBER_HAS_TRANSACTIONS',
  /** 用舊的移除成員端點退出自己；退出一律走 `POST /ledgers/{id}/leave`（3k 決策 207）。409。 */
  LEAVE_REQUIRES_MERGE: 'LEAVE_REQUIRES_MERGE',
  /** 替合併過的交易補帳戶；它的帳已經在目標帳本（3k 決策 199）。409。 */
  TRANSACTION_ALREADY_MERGED: 'TRANSACTION_ALREADY_MERGED',
  /** 用沒連動的對象加入帳本成員（3f §4.3）。400。 */
  COUNTERPARTY_NOT_LINKED: 'COUNTERPARTY_NOT_LINKED',
  /** AI 記帳沒設定好：`LLM_PROVIDER=glm` 卻缺金鑰或模型（4a 決策 249）。503。 */
  AI_NOT_CONFIGURED: 'AI_NOT_CONFIGURED',
  AI_SUBSCRIPTION_LIMIT: 'AI_SUBSCRIPTION_LIMIT',
  /** AI 的 provider 回錯誤、連不上或逾時（4a 決策 248）。不帶 provider 的原始錯誤。503。 */
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',
  /** 超過每人每日的 AI 記帳解析次數（4a 額度決策 296）。429。 */
  AI_DAILY_LIMIT: 'AI_DAILY_LIMIT',
  /** 匯入目前不開放給此請求。403。 */
  IMPORT_NOT_OPEN: 'IMPORT_NOT_OPEN',
  /** 統計明細已更新，請重新載入。409。 */
  STATISTICS_ENTRIES_CHANGED: 'STATISTICS_ENTRIES_CHANGED',
  /** 防重複送出的鍵缺少、空白、不是 UUID 或有多個值（R1 決策 363）。這時什麼都不寫入。400。 */
  IDEMPOTENCY_KEY_INVALID: 'IDEMPOTENCY_KEY_INVALID',
  /** 同一把鍵已用在別的端點、別的帳本或對象、或不同的內容（R1 決策 366 (a)）。409。 */
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  /** 同一把鍵建立的紀錄已經刪除；不重建、不還原（R1 決策 366 (e)）。409。 */
  IDEMPOTENCY_RESOURCE_DELETED: 'IDEMPOTENCY_RESOURCE_DELETED',
  /** 請求過於頻繁（被限流）。 */
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  /** 非預期的伺服器端錯誤；細節絕不外洩給客戶端。 */
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** API 回傳的每個錯誤回應的統一形狀。 */
export interface ApiErrorResponse {
  statusCode: number;
  errorCode: string;
  message: string;
  /** 欄位層級的錯誤訊息；僅在驗證失敗時出現。 */
  details?: string[];
}

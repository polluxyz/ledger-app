# Spec：2q — 帳戶種類、機構、銀行帳號末碼與信用卡結帳日、繳款日

> 狀態：**已完成**（開發者 2026-11-30 核可，含銀行帳號末碼；2026-12-01 以 PR #255 合併）。
> 依據：
>
> - 開發者 2026-11-30 在 account-types 工作區回覆 9 題假設（§10 核可紀錄）。
> - 兩位 advisor（orchestration run `run_254989f4a256`：Codex `gpt-6.2-sol` xhigh、Gemini `gemini-4-hydrogen-xhigh`）各自建議，經 2 輪分歧交流後一致。
> - 機構欄位：兩位 advisor（run `run_5b0dfbc3b990`）經 3 輪分歧交流後一致。
> - 銀行帳號末碼：兩位 advisor（run `run_b3c4cc9603f6`）經 2 輪分歧交流後一致。
> - 觸發 2c §8「帳戶型別」重評：開發者需要信用卡結帳日、繳款日與行動支付、悠遊卡等儲值帳戶。
>
> 前置：無。本 spec 改 schema 與 API（§14 Ask first，開發者 2026-11-30 核可）。
> 編號：決策 443～461、W331～W335、SC-AT1～SC-AT18（main 2026-11-30 分配決策 443～462、W331～W340、前綴 `SC-AT`）。

## 1. 目標

每個帳戶有一個種類：現金、銀行、信用卡、電子錢包／票證。銀行、信用卡、電子錢包／票證可以選填機構（例如「台新」），帳戶頁依種類分段、段內依機構分組，讓同一家銀行的多個子帳戶排在一起。銀行帳戶可以選填帳號末 5～6 碼，方便對照是哪個戶頭。信用卡另外記每月的結帳日與繳款日。種類、機構與末碼只用來呈現，不改變餘額、總資產、轉帳或任何既有交易流程。

### 範圍外

- 計算本期帳單金額、未出帳金額、帳單週期統計（2j 第四期仍保留）。
- 帳單提醒、自動扣款、假日順延（開發者 2026-11-30 第 8 題：先把分類做出來）。
- 交易上的「支付管道」欄位、綁卡付款的代理帳戶。
- 信用額度、卡號末 4 碼、完整卡號、安全碼、有效期限。
- 依銀行帳號末碼自動比對轉帳、帳單匯入、圖片匯入的帳戶（留到匯入 spec，決策 461）。
- 機構小計、種類小計（決策 458）。
- 內建銀行清單、機構別名合併、機構資料表、父子帳戶（決策 456）。
- 首頁帳戶列、記帳表單的帳戶下拉選單、統計頁依種類或機構分組或排序（決策 452）。
- 外幣、點數、股票與基金市值。
- 手機 app（尚未開始）；手機網頁沿用同一套元件，不另做版面。

## 2. 過去決策的延續與調整

| 過去決策                                                      | 本次處理                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 2c 決策 5：帳戶不分型別、餘額可為負                           | 「不分型別」由決策 443 取代；「餘額可為負」不變                                             |
| 2c 決策 15：註冊只預設「現金」                                | 不變；種類為現金（決策 453）                                                                |
| 2c §8 重評（2026-08-22）：維持不做，等觸發條件                | 觸發：開發者需要信用卡結帳日。§8 末尾加註「由 2q 實作」                                     |
| 2c §8 補充（2026-08-27）：型別只用於呈現與彙總，不可限制轉帳  | 沿用為決策 451                                                                              |
| 2c §8：初始餘額建立後不可改                                   | 不變                                                                                        |
| 2a 付款方式（綁帳本的標籤，含「行動支付」）已廢止，由帳戶取代 | 不恢復；「電子錢包／票證」是帳戶種類，不是交易標籤（決策 448）                              |
| 3h 決策 167～169、W174：臨時帳戶不可選、不可改名刪除          | 不變；臨時帳戶沒有種類與機構，也不能設定（決策 444、445、456）                              |
| 3k 決策 190～192：退出帳本清掉我的帳戶                        | 不變；種類與機構跟著帳戶走，與帳本無關                                                      |
| 2j 決策 254、255：總資產與資產趨勢＝全部帳戶餘額相加          | 不變；信用卡負數直接相減（決策 451）                                                        |
| 4a 決策 253：送給模型的資料只有我的帳戶名稱（不含臨時帳戶）   | 加上非空的機構名稱；仍不送種類、餘額、卡片日期、銀行帳號末碼（決策 459、461）。4a spec 加註 |

## 3. 決策

| #   | 決策                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 來源                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 443 | 帳戶種類固定 4 種：`CASH` 現金、`BANK` 銀行、`CREDIT_CARD` 信用卡、`STORED_VALUE` 電子錢包／票證。**不設「其他」**：每個帳戶一定是你付款或收款的管道。畫面名稱由開發者 11-30 選定（§10）                                                                                                                                                                                                                                                                                                                                                                                                       | 開發者 2026-11-30 第 4、5 題                     |
| 444 | 每個非臨時帳戶都必須有種類；臨時帳戶沒有種類。資料庫以 CHECK 約束強制 `"isTemporary" = ("type" IS NULL)`。`POST /accounts` 必帶 `type`，Web 新增表單也必選                                                                                                                                                                                                                                                                                                                                                                                                                                     | 開發者第 5、9 題；兩位 advisor 第 2 輪一致       |
| 445 | 種類建立後可以修改。改離信用卡時，結帳日與繳款日在同一次更新清空。臨時帳戶仍是任何修改都回 409 `TEMPORARY_ACCOUNT_LOCKED`                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 兩位 advisor 一致                                |
| 446 | 信用卡的結帳日、繳款日都存成每月日號，整數 1～31，**兩者都選填**（可以先建卡、之後再補）。31 代表月底；遇到小月份，畫面說明「當月最後一天」。不存實際日期，不存「結帳後第 N 天」                                                                                                                                                                                                                                                                                                                                                                                                               | 開發者第 1、2 題                                 |
| 447 | 兩個日期**只存**，只在新增、編輯表單看得到（開發者 12-01 要求帳戶頁不顯示）：後端不計算本期帳單、未出帳金額，不依假日順延，不提醒，不扣款                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 開發者第 8 題；兩位 advisor 一致                 |
| 448 | 「電子錢包／票證」只代表有自己預存餘額的錢包或卡片，例如街口、全支付、LINE Pay Money、悠遊付錢包、實體或手機悠遊卡、一卡通、icash、商店儲值卡。分類只看有沒有獨立的預存餘額，不看裝置或品牌。記法沿用既有交易：從銀行或信用卡儲值＝轉帳；用餘額付款＝支出；轉到自己的其他帳戶＝轉帳；轉給別人＝支出或借出。**綁卡付款**（Apple Pay、Google Pay、綁卡的 LINE Pay）直接記在那張卡或那個銀行帳戶，不開電子錢包／票證帳戶，因此不會重複記帳。交易不加「支付管道」欄位                                                                                                                              | 開發者第 3、4 題與 11-30 追問                    |
| 449 | 歸類指引（不寫進程式，只在本 spec 與使用說明）：金融卡、數位銀行（LINE Bank 等）、證券交割戶 → 銀行；綁在電子錢包上的銀行子帳戶（例如街口綁的台新街利存）→ 銀行，錢實際放在哪裡就歸哪一類，建議帳戶名稱含平常講的支付名稱，例如「街口（街利存）」，讓 AI 記帳對得到；先買後付、無卡分期 → 信用卡；悠遊卡自動加值 → 每次加值記「信用卡 → 悠遊卡」轉帳；悠遊付錢包與悠遊卡餘額各自獨立，各開一個帳戶，錢包加值給卡片記轉帳；只綁卡扣款的悠遊付不開帳戶；手機悠遊卡沿用同一份餘額時沿用原帳戶；聯名卡的信用額度與票證餘額是兩個帳戶                                                               | 開發者 11-30 追問；協調者整理                    |
| 450 | 不存信用額度、卡號末 4 碼。**永遠不存**完整卡號、安全碼、有效期限                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 開發者第 7 題；兩位 advisor 一致                 |
| 451 | 種類與機構只用於呈現。不限制轉帳可選的帳戶；不改餘額公式、總資產、資產趨勢；不依正負號判斷資產或負債；信用卡照舊顯示負數                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 2c §8（2026-08-27）；開發者第 7 題               |
| 452 | 種類與機構只出現在帳戶頁與新增、編輯帳戶的表單（帳戶頁的分組見決策 458）。首頁帳戶列、記帳表單的帳戶下拉選單、統計頁都不變，排序仍是「臨時帳戶最後、其餘依建立時間」；`GET /accounts` 仍回平面清單，排序不變                                                                                                                                                                                                                                                                                                                                                                                   | 開發者 11-30 選首頁方案 A；11-30 核可機構        |
| 453 | 註冊時仍只自動建立「現金」一個帳戶，種類為 `CASH`；臨時帳戶照舊，種類為 null                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 開發者第 7 題                                    |
| 454 | 既有資料：migration 把既有非臨時帳戶的種類設為 `CASH`（技術預設，讓 migration 在任何資料庫都能成功），機構為 null，不刪任何資料。部署到 dev 時另外清空 `ledger_dev`，由開發者重新註冊、重建帳戶。清空前必須再取得開發者明確同意，並先通知 main                                                                                                                                                                                                                                                                                                                                                 | 開發者第 5 題與 11-30 回覆；main 11-30           |
| 455 | API 形狀：回應與請求都把信用卡資訊收在 `creditCard` 物件，非信用卡為 `null`。這樣前後端型別邊界清楚；日後若把信用卡欄位拆成另一張表，API 不必改。詳細規則見 §4.3                                                                                                                                                                                                                                                                                                                                                                                                                               | 兩位 advisor 第 1 輪後一致                       |
| 456 | **機構**：帳戶加選填的 `institution`，填銀行或發行者的簡稱（例如「台新」「國泰世華」「悠遊卡」）。銀行、信用卡、電子錢包／票證可以填；現金與臨時帳戶一律 null，資料庫以 CHECK 約束強制。去前後空白後 1～50 字；空字串或純空白回 400，null＝沒填。分組只依去空白後的完整值比對，不自動合併「台新」與「台新銀行」，不內建銀行清單。每個子帳戶仍是一個獨立帳戶，有自己的餘額，子帳戶之間移動金額記轉帳。帳戶名稱仍全使用者唯一，建議名稱帶機構，例如「台新 Richart 主帳戶」「台新 街利存（街口）」，因為首頁與記帳下拉選單只顯示名稱                                                              | 開發者 11-30 核可；兩位 advisor 3 輪後一致       |
| 457 | 機構建立後可以修改。種類改成現金時，機構在同一次更新清空；種類是現金時帶非 null 的機構回 400 `INSTITUTION_NOT_ALLOWED`（新錯誤碼）。銀行、信用卡、電子錢包／票證之間互改時，機構保留                                                                                                                                                                                                                                                                                                                                                                                                           | 兩位 advisor 一致                                |
| 458 | **帳戶頁分組**：依決策 443 的順序分成 4 段，沒有帳戶的段不顯示。段內依機構分組，機構組與未填機構的帳戶依各自最早建立時間排序，組內帳戶依建立時間排序。同一機構的銀行與信用卡分在各自的種類段，不跨種類合併。臨時帳戶照現狀列在最後，不屬於任何段。**不顯示機構小計與種類小計**；日後要小計必須另經核可，由後端用同一批帳戶餘額計算，不在 Web 加總                                                                                                                                                                                                                                              | 開發者 11-30 核可；兩位 advisor 一致             |
| 459 | **AI 記帳**：`loadAiCatalog` 多查 `institution`，`buildAiCatalog` 只在非 null 時把帳戶投影成 `{code, name, institution}`，仍只含本人非臨時帳戶，不送種類、餘額、卡片日期、id。prompt 加規則：使用者只提機構或其簡稱、而對得到多個帳戶時回 `"?"`（即使只有其中一個名稱含該字也不能猜）；名稱足以選定唯一帳戶時回該代號；轉帳兩端分別判斷。原因：`null` 會套用預設帳戶，只有 `"?"` 會讓帳戶欄留空等使用者補選（`ai-draft-validation.ts:90`）                                                                                                                                                     | 兩位 advisor 第 3 輪一致；開發者 11-30           |
| 460 | **銀行帳號末碼**：帳戶加選填的 `bankAccountLastDigits`（扁平、可空字串），只有銀行可以填；其他種類與臨時帳戶一律 null，資料庫以 CHECK 約束強制。格式是半形數字 5～6 碼（`/^[0-9]{5,6}$/`），保留前導 0，不轉成數字；JSON 數字型別回 400。先以 `@TrimName()` 去前後空白再驗格式；空字串或純空白回 400，Web 空欄送 null。不設唯一性。2q 只存、只顯示：只出現在帳戶頁與新增、編輯表單，首頁、記帳下拉選單、統計頁不顯示。Web 輸入框不設 `maxLength`（瀏覽器會把貼上的完整帳號截成前 6 碼，存錯且使用者看不出來）；超過 6 碼時提示並擋住送出，絕不自動截斷。決策 450 不變：信用卡仍不存卡號末 4 碼 | 開發者 11-30 提出並核可；兩位 advisor 2 輪後一致 |
| 461 | 末碼建立後可以修改，null＝清除。種類改離銀行時，末碼在同一次更新清空；更新後不是銀行卻帶非 null 的末碼回 400 `BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`（新錯誤碼），整筆不寫入；臨時帳戶照舊回 409。末碼**不送 AI**（`ai-catalog.ts` 明確投影，不含末碼）。錯誤訊息不回顯輸入值，log 不記末碼。依末碼自動比對帳戶留到匯入 spec，比對放後端                                                                                                                                                                                                                                                        | 兩位 advisor 一致；開發者 11-30                  |

## 4. 結構影響

### 4.1 資料模型（`apps/api/prisma/schema.prisma`）

```prisma
enum AccountType {
  CASH
  BANK
  CREDIT_CARD
  STORED_VALUE
}

model Account {
  // 既有欄位不變
  type          AccountType? // 只有臨時帳戶是 null（決策 444）
  institution   String?      // 機構簡稱，去空白後 1～50 字；現金與臨時帳戶必為 null（決策 456）
  bankAccountLastDigits String? // 銀行帳號末 5～6 碼，半形數字；只有銀行可以有值（決策 460）
  statementDay  Int?         // 每月結帳日 1～31，31＝月底；只有信用卡可以有值（決策 446）
  paymentDueDay Int?         // 每月繳款日 1～31，同上
}
```

`type` 在 Prisma 宣告為可空，是為了讓臨時帳戶存 null；「非臨時帳戶必有種類」由 CHECK 約束負責。

### 4.2 Migration

一個 migration，依序：

1. 建立 enum `AccountType`，加 5 個可空欄位。
2. `UPDATE "Account" SET "type" = 'CASH' WHERE NOT "isTemporary"`（決策 454）。
3. 手寫 CHECK 約束（Prisma schema 表達不了，比照 `20260924090000_add_debts` 的寫法）：
   - `Account_type_matches_temporary`：`"isTemporary" = ("type" IS NULL)`。
   - `Account_card_days_only_for_card`：`"type" IS NOT DISTINCT FROM 'CREDIT_CARD' OR ("statementDay" IS NULL AND "paymentDueDay" IS NULL)`。必須用 `IS NOT DISTINCT FROM`：寫成 `"type" = 'CREDIT_CARD'` 時，臨時帳戶的 `NULL = ...` 結果是 NULL，CHECK 會直接放行。
   - `Account_statement_day_range`：`"statementDay" BETWEEN 1 AND 31`。
   - `Account_payment_due_day_range`：`"paymentDueDay" BETWEEN 1 AND 31`。
   - `Account_institution_allowed_type`：`("type" IS NOT NULL AND "type" IN ('BANK', 'CREDIT_CARD', 'STORED_VALUE')) OR "institution" IS NULL`。前半必須先判斷 `IS NOT NULL`：只寫 `"type" IN (...)` 時，臨時帳戶得到 `NULL OR FALSE = NULL`，CHECK 會放行。明列 3 種，日後新增種類不會意外開放。
   - `Account_institution_format`：`"institution" IS NULL OR ("institution" = btrim("institution") AND char_length("institution") BETWEEN 1 AND 50)`。
   - `Account_bank_digits_only_for_bank`：`"type" IS NOT DISTINCT FROM 'BANK' OR "bankAccountLastDigits" IS NULL`。理由同信用卡日期，防臨時帳戶的 NULL 放行。
   - `Account_bank_digits_format`：`"bankAccountLastDigits" IS NULL OR "bankAccountLastDigits" ~ '^[0-9]{5,6}$'`。

migration 不刪資料、不改既有欄位。往回退的方式是刪 5 個欄位、8 個約束與 enum，不影響餘額。

### 4.3 API 與 shared 型別

`packages/shared/src/types/account.ts`：

```ts
export const ACCOUNT_TYPES = ['CASH', 'BANK', 'CREDIT_CARD', 'STORED_VALUE'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/** 信用卡的每月日號，1～31；31 代表月底。null＝還沒填。 */
export interface CreditCardDetails {
  statementDay: number | null;
  paymentDueDay: number | null;
}

export interface Account {
  // 既有欄位不變
  type: AccountType | null; // 只有臨時帳戶是 null
  institution: string | null; // 現金與臨時帳戶一定是 null
  bankAccountLastDigits: string | null; // 只有 BANK 可以有值
  creditCard: CreditCardDetails | null; // type 為 CREDIT_CARD 時一定是物件，其餘一定是 null
}

export interface CreateAccountRequest {
  name: string;
  initialBalance?: Cents;
  type: AccountType; // 必填
  institution?: string | null; // 省略或 null＝沒填
  bankAccountLastDigits?: string | null; // 省略或 null＝沒填；只有 BANK 可以帶值
  creditCard?: Partial<CreditCardDetails>; // 只有 CREDIT_CARD 可以帶
}

export interface UpdateAccountRequest {
  name?: string;
  type?: AccountType; // 省略＝不改；不接受 null
  institution?: string | null; // 省略＝不改；null＝清除
  bankAccountLastDigits?: string | null; // 省略＝不改；null＝清除
  creditCard?: Partial<CreditCardDetails> | null;
}
```

`POST /accounts` 規則：

| 請求                                                   | 結果                                                   |
| ------------------------------------------------------ | ------------------------------------------------------ |
| 缺 `type`、`type: null`、不在 4 種之內                 | 400 `VALIDATION_FAILED`                                |
| `type: CREDIT_CARD`，不帶 `creditCard`                 | 201，兩個日期都是 null                                 |
| `type: CREDIT_CARD`，`creditCard` 帶 1～31 或 null     | 201，照存                                              |
| 日期不是整數、小於 1、大於 31；`creditCard` 有多餘欄位 | 400 `VALIDATION_FAILED`                                |
| 非信用卡帶 `creditCard`（含空物件）                    | 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`（新錯誤碼）      |
| 省略 `institution` 或 `institution: null`              | 201，機構為 null                                       |
| `institution` 去空白後是空字串、超過 50 字、不是字串   | 400 `VALIDATION_FAILED`                                |
| 非現金帶合法 `institution`                             | 201，存去空白後的值                                    |
| 現金帶非 null 的 `institution`                         | 400 `INSTITUTION_NOT_ALLOWED`（新錯誤碼）              |
| 省略 `bankAccountLastDigits` 或帶 null                 | 201，末碼為 null                                       |
| 銀行帶 `" 012345 "`                                    | 201，存 `"012345"`                                     |
| 末碼去空白後不是 5～6 個半形數字、是數字型別、是空字串 | 400 `VALIDATION_FAILED`，訊息不回顯輸入值              |
| 非銀行帶非 null 的末碼                                 | 400 `BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`（新錯誤碼） |

`PATCH /accounts/{accountId}` 規則（先算出「更新後的種類」＝請求的 `type` 或原本的種類）：

| 請求                                       | 結果                                                   |
| ------------------------------------------ | ------------------------------------------------------ |
| 臨時帳戶，任何欄位                         | 409 `TEMPORARY_ACCOUNT_LOCKED`（不變）                 |
| 他人或不存在的帳戶                         | 404（不變）                                            |
| `type: null`                               | 400 `VALIDATION_FAILED`                                |
| 省略 `creditCard`                          | 日期不變；若種類改離信用卡則清空                       |
| 更新後是信用卡，`creditCard` 是物件        | 有帶的子欄位照寫（null＝清空），沒帶的子欄位不變       |
| 更新後是信用卡，`creditCard: null`         | 兩個日期都清空，種類不變                               |
| 更新後不是信用卡，`creditCard` 是物件      | 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`，整筆不寫入      |
| 更新後不是信用卡，`creditCard: null`       | 允許，日期本來就是 null                                |
| 改成信用卡、不帶 `creditCard`              | 種類改為信用卡，兩個日期都是 null                      |
| 省略 `institution`                         | 機構不變；若種類改成現金則清空                         |
| `institution: null`                        | 清除機構                                               |
| 更新後不是現金，`institution` 是合法字串   | 存去空白後的值                                         |
| 更新後是現金，`institution` 是非 null 字串 | 400 `INSTITUTION_NOT_ALLOWED`，整筆不寫入              |
| `institution` 去空白後是空字串或超過 50 字 | 400 `VALIDATION_FAILED`，整筆不寫入                    |
| 省略 `bankAccountLastDigits`               | 末碼不變；若種類改離銀行則清空                         |
| `bankAccountLastDigits: null`              | 清除末碼                                               |
| 更新後是銀行，末碼合法                     | 存去空白後的值                                         |
| 更新後不是銀行，末碼是非 null 字串         | 400 `BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`，整筆不寫入 |
| 末碼格式不合法                             | 400 `VALIDATION_FAILED`，整筆不寫入，訊息不回顯輸入值  |

- 驗證分兩層：DTO 驗形狀（`@IsEnum`、`@ValidateNested`、1～31 整數、機構 `@TrimName()` 後 1～50 字、末碼 `@TrimName()` 後 `@IsString()` 與 `@Matches(/^[0-9]{5,6}$/)`、`forbidNonWhitelisted` 擋多餘子欄位）；跨欄位規則需要讀既有種類，放在 `AccountsService`。`TrimName()` 只去空白、不把空字串轉 null，所以空字串必須由長度驗證擋下；Web 空欄明確送 null。
- `GET /accounts` 與所有回傳 `Account` 的端點都帶 `type`、`institution`、`bankAccountLastDigits`、`creditCard`；清單仍是平面陣列，排序不變。
- 錯誤訊息只寫規則，不帶資料庫內容。末碼的驗證訊息自訂，不用 class-validator 預設會帶出輸入值的寫法；違反 CHECK 時轉成 `AppException`，不洩漏 SQL。
- OpenAPI：`type` 標 enum，`institution` 標 nullable 字串與長度，`bankAccountLastDigits` 標 nullable 字串與 pattern，`creditCard` 標巢狀 schema 與 nullable。
- 新錯誤碼 `CREDIT_CARD_DETAILS_NOT_ALLOWED`、`INSTITUTION_NOT_ALLOWED`、`BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED` 加進 `packages/shared/src/constants/error-codes.ts`，Web 顯示中文訊息。

### 4.4 其他後端

- `auth.service.ts` 註冊時建立「現金」帶 `type: 'CASH'`；`DEFAULT_ACCOUNTS` 改成同時描述名稱與種類。
- `apps/api/src/ai/ai-catalog.ts`：`CatalogAccount` 加 `institution: string | null`；`loadAiCatalog` 的帳戶查詢多選 `institution`，條件仍是 `{ userId, isTemporary: false }`；`buildAiCatalog` 依決策 459 投影並在 prompt 第 59 行的帳戶規則後加機構歧義規則。帳戶查詢用明確的 `select`，不選 `bankAccountLastDigits`（決策 461）。輸出 JSON schema 與 `ai-draft-validation.ts` 不改。
- 餘額計算、資產趨勢、交易、借還、分帳、退出與合併帳本：不改程式。

### 4.5 Web（Codex 設計與實作）

| #    | 項目                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 依據               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| W331 | **新增、編輯帳戶表單加「種類」**：4 選 1。新增時沒有預選，未選不能送出。編輯時預選目前種類，可以改。文字極簡，不加說明段                                                                                                                                                                                                                                                                                                                                                                                                | 決策 443～445      |
| W332 | **信用卡日期欄位**：種類選信用卡時才出現「結帳日」「繳款日」兩欄，選 1～31 或留空，31 顯示為「月底」。改成其他種類時兩欄消失，送出時日期一併清空（依 §4.3 規則）                                                                                                                                                                                                                                                                                                                                                        | 決策 446           |
| W333 | **帳戶頁依種類分段、段內依機構分組**（決策 458）：每列顯示帳戶名稱與餘額；信用卡不顯示結帳日與繳款日（開發者 12-01 要求）。不顯示任何小計，不在 Web 加總金額。樣式（開發者 12-01 選定）：每個種類一張卡；卡內機構組之間與未填機構的帳戶之間留 8px 無陰影間隔；有機構的組從標題到最後一列加中性邊框色左線（不用強調金色），未填機構的帳戶不加線也不加字。所有組與帳戶都貼齊卡緣，機構標題、帳戶名稱與未填機構的帳戶名稱左緣對齊（開發者 12-01 看 PR 截圖後要求移除機構組左側縮排）。首頁帳戶列、記帳下拉選單、統計頁不變 | 決策 446、452、458 |
| W334 | **表單「機構」欄位**：種類為銀行、信用卡、電子錢包／票證時才出現，選填。可點選本人既有帳戶用過的機構值（去重，依 `useAccounts()` 已有資料），也可直接輸入新值。空欄送 null。改成現金時欄位消失，送出時不帶機構（後端清空）                                                                                                                                                                                                                                                                                              | 決策 456、457      |
| W335 | **銀行帳號末碼**：種類為銀行時表單才出現「帳號末碼」欄位，選填，數字鍵盤（`inputMode="numeric"`），不設 `maxLength`。去前後空白後不是 5～6 個半形數字時，欄位下方提示並擋住送出，不自動截斷。空欄送 null。改成其他種類時欄位消失，送出時不帶末碼（後端清空）。帳戶頁有填才在銀行帳戶列顯示末碼；首頁、記帳下拉選單、統計頁不顯示                                                                                                                                                                                        | 決策 460、461      |

## 5. 對既有文件的影響

- `docs/specs/phase-2c-accounts.md`：§2 決策 5 加註「型別部分由 2q 決策 443 取代」；§8「帳戶型別」列與重評段落末尾加註「由 2q 實作」。
- `docs/specs/phase-4a-ai-text.md`：決策 253 加註「帳戶的機構名稱由 2q 決策 459 加入」。
- `docs/README.md` spec 索引加 2q 一列。
- `docs/handoff.md` 編號登記由 main 合併；本工作區寫 `docs/handoff/account-types.md`。

## 6. 界線

- Always：DTO 驗證所有新欄位；帳戶查詢一律以 `userId` 過濾；schema 只透過 migration 變更；新錯誤碼進 shared；繁體中文介面極簡；AI 只收本人非臨時帳戶的名稱與非空機構。
- Ask first：清空 `ledger_dev`；新增種類或專屬欄位；機構小計、種類小計；首頁、下拉選單、統計頁依種類或機構的任何改動；帳單計算、提醒、扣款；內建銀行清單或機構別名合併；依末碼自動比對帳戶；在帳戶頁與表單以外顯示末碼。
- Never：依種類或機構限制轉帳；儲存餘額或改餘額公式；在 Web 加總金額；存完整卡號、完整銀行帳號、安全碼、有效期限；依帳戶名稱推測種類或機構；讓臨時帳戶有種類、機構或末碼；把機構當成可選的帳戶送給 AI；把末碼送給 AI、寫進 log 或回顯在錯誤訊息；自動截斷使用者輸入的末碼。

## 7. 成功條件

- **SC-AT1**（決策 443、444）：`POST /accounts` 缺 `type`、`type: null`、`type: "OTHER"` 都回 400，資料庫沒有新帳戶。4 種種類各建立 1 個都回 201，回應的 `type` 與送出相同。
- **SC-AT2**（決策 444）：直接以 SQL 寫入「非臨時帳戶 `type` 為 null」或「臨時帳戶 `type` 為 `CASH`」都被 CHECK 約束拒絕。
- **SC-AT3**（決策 446、455）：信用卡帶 `creditCard: {statementDay: 31, paymentDueDay: 15}` 回 201 並照存；帶 0、32、1.5、字串、多餘子欄位都回 400。不帶 `creditCard` 時回應為 `{statementDay: null, paymentDueDay: null}`。
- **SC-AT4**（決策 455）：非信用卡帶 `creditCard`（含 `{}`）回 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`。非信用卡回應的 `creditCard` 是 `null`。直接以 SQL 寫入非信用卡的日期被 CHECK 拒絕，臨時帳戶也一樣。
- **SC-AT5**（決策 445、455）：§4.3 PATCH 表的每一列各有 1 個 e2e 測試；其中「信用卡改成銀行」後讀回日期為 null；「改種類＋非法 `creditCard`」回 400 後讀回種類與日期都沒變。
- **SC-AT6**（決策 445）：對臨時帳戶 PATCH `type`、`institution` 或 `creditCard` 回 409，讀回仍是 `type: null`、`institution: null`。對他人帳戶 PATCH 回 404，且對方帳戶沒有改變。
- **SC-AT7**（決策 453）：新註冊使用者的帳戶清單是「現金（`CASH`、機構 null）＋臨時帳戶（`null`）」，與修改前一樣只有這兩個。
- **SC-AT8**（決策 454）：在含既有帳戶與交易的資料庫跑 migration：非臨時帳戶全部變成 `CASH`、臨時帳戶仍為 null、所有機構為 null、所有帳戶餘額與總資產與 migration 前相同、交易筆數不變。
- **SC-AT9**（決策 451）：既有餘額、資產趨勢、轉帳（含「銀行 → 信用卡」與「信用卡 → 現金」）的單元與 e2e 測試全部照舊通過，沒有修改斷言的數值。
- **SC-AT10**（W331、W332）：Web 新增帳戶未選種類時送不出去；選信用卡才出現兩個日期欄；31 顯示為「月底」；把信用卡改成銀行後重新開啟表單，日期欄不見，後端讀回為 null。
- **SC-AT11**（W333、決策 452、458）：帳戶頁依種類分段、段內依機構分組，信用卡列不顯示結帳日與繳款日，沒有任何小計；首頁帳戶列、記帳表單下拉選單的 DOM 結構與修改前相同（既有測試照舊通過）。附淺色、深色 × 1280、390 共 4 張截圖（不進版控），畫面含同一機構的 2 個銀行帳戶與 1 張信用卡。
- **SC-AT12**：`pnpm format:check`（本次檔案）、`lint`、`typecheck`、`test`、build、API e2e、Web e2e 全部通過；OpenAPI 文件含 `AccountType` enum、`institution`、`bankAccountLastDigits` 與 `creditCard` 巢狀 schema。
- **SC-AT13**（決策 456）：`POST /accounts` 帶 `"  台新  "` 存成 `"台新"`；帶 `""`、`"   "`、51 字、數字都回 400；現金帶機構回 400 `INSTITUTION_NOT_ALLOWED`，資料庫沒有新帳戶。直接以 SQL 寫入「現金有機構」「臨時帳戶有機構」「機構前後有空白」「機構為空字串」都被 CHECK 拒絕。
- **SC-AT14**（決策 457）：§4.3 PATCH 表中機構相關的每一列各有 1 個 e2e 測試；其中「銀行改成現金」後讀回機構為 null；「改成現金＋帶機構」回 400 後讀回種類與機構都沒變；「銀行改成信用卡」機構保留。
- **SC-AT15**（W333、W334、決策 458）：Web 元件或 e2e 測試：依序建立「台新 A（銀行）」「國泰 B（銀行）」「台新 C（銀行）」「台新卡（信用卡）」後，帳戶頁銀行段內台新組含 A、C 且排在國泰組前，台新卡在信用卡段；機構欄可點選既有值「台新」；清空機構送出的請求是 `institution: null`。
- **SC-AT16**（決策 459）：`ai-catalog.spec.ts`：有機構的帳戶投影為 `{code, name, institution}`，沒有機構的只有 `{code, name}`；不含他人帳戶、臨時帳戶、種類、餘額、日期；prompt 含機構歧義規則。假模型回 `"?"` 時草稿帳戶欄留空、回 `null` 時套預設帳戶，照舊。這組測試只證明投影與流程，不證明真實模型一定判對。
- **SC-AT17**（決策 460、461）：`POST /accounts` 銀行帶 `"012345"`、`"12345"` 回 201 並照存，前導 0 保留；帶 `" 012345 "` 存成 `"012345"`。帶 `""`、`"   "`、`"1234"`、`"1234567"`、`"12a45"`、全形數字、數字型別 12345 都回 400，回應內容不含送出的值。非銀行帶末碼回 400 `BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`，資料庫沒有新帳戶。§4.3 PATCH 表中末碼相關的每一列各有 1 個 e2e 測試；其中「銀行改成信用卡」後讀回末碼為 null；「改成現金＋帶末碼」回 400 後讀回種類與末碼都沒變；臨時帳戶 PATCH 末碼回 409。直接以 SQL 寫入「非銀行有末碼」「臨時帳戶有末碼」「末碼 4 碼」「末碼含空白或英文」都被 CHECK 拒絕。`ai-catalog.spec.ts`：有末碼的銀行帳戶送給模型的資料不含末碼。
- **SC-AT18**（W335）：Web 元件測試：種類選銀行才出現末碼欄，輸入框沒有 `maxLength`；貼上 14 碼時欄位保留 14 碼、顯示提示、送出按鈕擋住、沒有送出請求；清空末碼送出的請求是 `bankAccountLastDigits: null`；帳戶頁有末碼的銀行帳戶列顯示末碼，首頁帳戶列不顯示。

## 8. 測試策略

- **單元（`AccountsService`）**：create 與 update 的跨欄位規則（§4.3 兩張表）；改離信用卡清空日期；改成現金清空機構；改離銀行清空末碼；臨時帳戶鎖定；名稱重複 409 照舊。
- **單元（`AuthService`）**：註冊種子帶 `CASH`、機構 null、末碼 null。
- **單元（AI）**：`ai-catalog.spec.ts` 依 SC-AT16 與 SC-AT17 最後一句。
- **API e2e**：SC-AT1～AT7、AT13、AT14、AT17 的每條路徑；以 Prisma `$executeRaw` 驗 8 個 CHECK 約束（SC-AT2、AT4、AT13、AT17）；跨使用者 404（隔離）。既有 12 個檔案共 24 處 `POST /api/accounts` 與 7 個直接用 Prisma 建帳戶的測試檔補上 `type`，斷言數值不改。
- **Migration**：在測試資料庫先套上一個 migration、寫入帳戶與交易，再套本 migration，驗 SC-AT8。
- **Web 元件測試**：表單必選種類、信用卡欄位、機構欄位與末碼欄位顯示與隱藏、31 顯示「月底」、既有機構可點選、超長末碼提示並擋送出、送出內容符合 §4.3；帳戶頁分段分組依 SC-AT15，末碼顯示依 SC-AT18。
- **Web e2e**：`apps/web/e2e/api.ts` 的 `createAccount` 補 `type`；新增 1 個帳戶頁流程測試涵蓋 SC-AT10。
- 授權與隔離：PATCH 他人帳戶、臨時帳戶都必須有測試。

## 9. 待決

無。

## 10. 核可紀錄

- 開發者 2026-11-30 回覆假設：1a（結帳日每月日號）、2a（繳款日每月日號）、3（只做有餘額的錢包，綁卡記信用卡）、4（名稱用「行動支付」，含行動支付轉帳）、5（不設「其他」，測試資料可全部刪除重建）、6 選首頁方案 A、7（現金仍是現金）、8（先做分類，提醒扣款之後）、9（同意改 schema 與 API）。
- 開發者 2026-11-30 看到實體悠遊卡屬「電子票證」、不算行動支付後，第 4 種改名。兩位 advisor（run `run_73d76e424513`）一致建議維持 4 種、enum `STORED_VALUE`；畫面名稱分別建議「儲值卡／電子錢包」與「儲值帳戶」。開發者選定「電子錢包／票證」。
- 開發者 2026-11-30 問電子錢包算不算銀行：查證後電子支付的儲值款項依電子支付機構管理條例交付信託或由銀行履約保證，不是銀行存款；街利存是台新為街口設計的銀行子帳戶。開發者同意決策 449 補上「綁在電子錢包上的銀行子帳戶 → 銀行」。
- 開發者 2026-11-30 提出同一家銀行有多個子帳戶。兩位 advisor（run `run_5b0dfbc3b990`）經 3 輪一致建議：2q 加選填機構、帳戶頁依種類與機構分組、只列本人用過的機構值、不顯示小計、AI 投影機構並在多個候選時回 `"?"`。開發者同意 2q 一併做，包括改動決策 452、W333、§6 與 4a 決策 253 的外送資料（決策 456～459、W334）。
- 開發者 2026-11-30 核可本 spec、plan、todo 與 schema／API 改動。
- 開發者 2026-11-30 同意刪除範圍：部署時清空整個 `ledger_dev`，清空前再問一次。
- 開發者 2026-11-30 提出銀行帳戶可填帳號末 5 或 6 碼，供轉帳、帳單匯入、圖片匯入對照。兩位 advisor（run `run_b3c4cc9603f6`）第 1 輪在 6 項一致；第 2 輪就 3 個分歧定案：不設 `maxLength`、超長提示不截斷；先去前後空白再驗格式；扁平欄位 `bankAccountLastDigits`。開發者同意 2q 一併做（決策 460、461、W335）。
- 開發者 2026-12-01 看 Codex 的 A（種類卡片）、B（單表分欄）兩案截圖後選 A，並採兩位 advisor（run `run_ac42efec9010`）經 3 輪一致的修正：卡內各組 8px 無陰影間隔、有機構的組加中性色左線、未填機構的帳戶不加線，避免被誤認屬於上一個機構。決策 458 的排序不變（W333）。
- 開發者 2026-12-01 看 PR #255 截圖後要求移除機構組左側縮排（看起來歪掉）。Codex 改成所有組貼齊卡緣、名稱左緣對齊；左線保留但貼齊卡緣後較不明顯，未填機構的帳戶與上一組之間只剩 8px 間隔。協調者提出可能被誤認屬於上一個機構，開發者確認帳戶頁照此版合併（W333）。
- 開發者 2026-12-01 在 dev 看到帳戶頁信用卡列「結帳日 2 日 · 繳款日 12 日」後表示不用特別顯示。帳戶頁移除兩個日期；表單欄位與儲存不變（決策 447、W333、SC-AT11）。

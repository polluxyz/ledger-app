# Spec：2q — 帳戶種類與信用卡結帳日、繳款日

> 狀態：**草稿，待開發者核可**。
> 依據：
>
> - 開發者 2026-11-30 在 account-types 工作區回覆 9 題假設（§10 核可紀錄）。
> - 兩位 advisor（orchestration run `run_254989f4a256`：Codex `gpt-6.2-sol` xhigh、Gemini `gemini-4-hydrogen-xhigh`）各自建議，經 2 輪分歧交流後一致。
> - 觸發 2c §8「帳戶型別」重評：開發者需要信用卡結帳日、繳款日與行動支付、悠遊卡等儲值帳戶。
>
> 前置：無。本 spec 改 schema 與 API（§14 Ask first，開發者 2026-11-30 第 9 題同意方向；schema／API 細節隨本 spec 一併核可）。
> 編號：決策 443～455、W331～W333、SC-AT1～SC-AT12（main 2026-11-30 分配決策 443～462、W331～W340、前綴 `SC-AT`）。

## 1. 目標

每個帳戶有一個種類：現金、銀行、信用卡、電子錢包／票證。信用卡另外記每月的結帳日與繳款日。種類只用來呈現，不改變餘額、總資產、轉帳或任何既有交易流程。

### 範圍外

- 計算本期帳單金額、未出帳金額、帳單週期統計（2j 第四期仍保留）。
- 帳單提醒、自動扣款、假日順延（開發者 2026-11-30 第 8 題：先把分類做出來）。
- 交易上的「支付管道」欄位、綁卡付款的代理帳戶。
- 信用額度、卡號末 4 碼、完整卡號、安全碼、有效期限。
- 首頁帳戶列、記帳表單的帳戶下拉選單、統計頁依種類分組或排序（決策 452）。
- 外幣、點數、股票與基金市值。
- 手機 app（尚未開始）；手機網頁沿用同一套元件，不另做版面。

## 2. 過去決策的延續與調整

| 過去決策                                                      | 本次處理                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------- |
| 2c 決策 5：帳戶不分型別、餘額可為負                           | 「不分型別」由決策 443 取代；「餘額可為負」不變                |
| 2c 決策 15：註冊只預設「現金」                                | 不變；種類為現金（決策 453）                                   |
| 2c §8 重評（2026-08-22）：維持不做，等觸發條件                | 觸發：開發者需要信用卡結帳日。§8 末尾加註「由 2q 實作」        |
| 2c §8 補充（2026-08-27）：型別只用於呈現與彙總，不可限制轉帳  | 沿用為決策 451                                                 |
| 2c §8：初始餘額建立後不可改                                   | 不變                                                           |
| 2a 付款方式（綁帳本的標籤，含「行動支付」）已廢止，由帳戶取代 | 不恢復；「電子錢包／票證」是帳戶種類，不是交易標籤（決策 448） |
| 3h 決策 167～169、W174：臨時帳戶不可選、不可改名刪除          | 不變；臨時帳戶沒有種類，也不能設定種類（決策 444、445）        |
| 3k 決策 190～192：退出帳本清掉我的帳戶                        | 不變；種類跟著帳戶走，與帳本無關                               |
| 2j 決策 254、255：總資產與資產趨勢＝全部帳戶餘額相加          | 不變；信用卡負數直接相減（決策 451）                           |

## 3. 決策

| #   | 決策                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 來源                                       |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 443 | 帳戶種類固定 4 種：`CASH` 現金、`BANK` 銀行、`CREDIT_CARD` 信用卡、`STORED_VALUE` 電子錢包／票證。**不設「其他」**：每個帳戶一定是你付款或收款的管道。畫面名稱由開發者 11-30 選定（§10）                                                                                                                                                                                                                                                                          | 開發者 2026-11-30 第 4、5 題               |
| 444 | 每個非臨時帳戶都必須有種類；臨時帳戶沒有種類。資料庫以 CHECK 約束強制 `"isTemporary" = ("type" IS NULL)`。`POST /accounts` 必帶 `type`，Web 新增表單也必選                                                                                                                                                                                                                                                                                                        | 開發者第 5、9 題；兩位 advisor 第 2 輪一致 |
| 445 | 種類建立後可以修改。改離信用卡時，結帳日與繳款日在同一次更新清空。臨時帳戶仍是任何修改都回 409 `TEMPORARY_ACCOUNT_LOCKED`                                                                                                                                                                                                                                                                                                                                         | 兩位 advisor 一致                          |
| 446 | 信用卡的結帳日、繳款日都存成每月日號，整數 1～31，**兩者都選填**（可以先建卡、之後再補）。31 代表月底；遇到小月份，畫面說明「當月最後一天」。不存實際日期，不存「結帳後第 N 天」                                                                                                                                                                                                                                                                                  | 開發者第 1、2 題                           |
| 447 | 兩個日期**只存、只顯示**：後端不計算本期帳單、未出帳金額，不依假日順延，不提醒，不扣款                                                                                                                                                                                                                                                                                                                                                                            | 開發者第 8 題；兩位 advisor 一致           |
| 448 | 「電子錢包／票證」只代表有自己預存餘額的錢包或卡片，例如街口、全支付、LINE Pay Money、悠遊付錢包、實體或手機悠遊卡、一卡通、icash、商店儲值卡。分類只看有沒有獨立的預存餘額，不看裝置或品牌。記法沿用既有交易：從銀行或信用卡儲值＝轉帳；用餘額付款＝支出；轉到自己的其他帳戶＝轉帳；轉給別人＝支出或借出。**綁卡付款**（Apple Pay、Google Pay、綁卡的 LINE Pay）直接記在那張卡或那個銀行帳戶，不開電子錢包／票證帳戶，因此不會重複記帳。交易不加「支付管道」欄位 | 開發者第 3、4 題與 11-30 追問              |
| 449 | 歸類指引（不寫進程式，只在本 spec 與使用說明）：金融卡、數位銀行（LINE Bank 等）、證券交割戶 → 銀行；先買後付、無卡分期 → 信用卡；悠遊卡自動加值 → 每次加值記「信用卡 → 悠遊卡」轉帳；悠遊付錢包與悠遊卡餘額各自獨立，各開一個帳戶，錢包加值給卡片記轉帳；只綁卡扣款的悠遊付不開帳戶；手機悠遊卡沿用同一份餘額時沿用原帳戶；聯名卡的信用額度與票證餘額是兩個帳戶                                                                                                  | 開發者 11-30 追問；協調者整理              |
| 450 | 不存信用額度、卡號末 4 碼。**永遠不存**完整卡號、安全碼、有效期限                                                                                                                                                                                                                                                                                                                                                                                                 | 開發者第 7 題；兩位 advisor 一致           |
| 451 | 種類只用於呈現。不限制轉帳可選的帳戶；不改餘額公式、總資產、資產趨勢；不依正負號判斷資產或負債；信用卡照舊顯示負數                                                                                                                                                                                                                                                                                                                                                | 2c §8（2026-08-27）；開發者第 7 題         |
| 452 | 種類只出現在帳戶頁與新增、編輯帳戶的表單。首頁帳戶列、記帳表單的帳戶下拉選單、統計頁都不變，排序仍是「臨時帳戶最後、其餘依建立時間」                                                                                                                                                                                                                                                                                                                              | 開發者 11-30 選首頁方案 A                  |
| 453 | 註冊時仍只自動建立「現金」一個帳戶，種類為 `CASH`；臨時帳戶照舊，種類為 null                                                                                                                                                                                                                                                                                                                                                                                      | 開發者第 7 題                              |
| 454 | 既有資料：migration 把既有非臨時帳戶的種類設為 `CASH`（技術預設，讓 migration 在任何資料庫都能成功），不刪任何資料。部署到 dev 時另外清空 `ledger_dev`，由開發者重新註冊、重建帳戶。清空前必須再取得開發者明確同意，並先通知 main                                                                                                                                                                                                                                 | 開發者第 5 題與 11-30 回覆；main 11-30     |
| 455 | API 形狀：回應與請求都把信用卡資訊收在 `creditCard` 物件，非信用卡為 `null`。這樣前後端型別邊界清楚；日後若把信用卡欄位拆成另一張表，API 不必改。詳細規則見 §4.3                                                                                                                                                                                                                                                                                                  | 兩位 advisor 第 1 輪後一致                 |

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
  statementDay  Int?         // 每月結帳日 1～31，31＝月底；只有信用卡可以有值（決策 446）
  paymentDueDay Int?         // 每月繳款日 1～31，同上
}
```

`type` 在 Prisma 宣告為可空，是為了讓臨時帳戶存 null；「非臨時帳戶必有種類」由 CHECK 約束負責。

### 4.2 Migration

一個 migration，依序：

1. 建立 enum `AccountType`，加 3 個可空欄位。
2. `UPDATE "Account" SET "type" = 'CASH' WHERE NOT "isTemporary"`（決策 454）。
3. 手寫 CHECK 約束（Prisma schema 表達不了，比照 `20260924090000_add_debts` 的寫法）：
   - `Account_type_matches_temporary`：`"isTemporary" = ("type" IS NULL)`。
   - `Account_card_days_only_for_card`：`"type" IS NOT DISTINCT FROM 'CREDIT_CARD' OR ("statementDay" IS NULL AND "paymentDueDay" IS NULL)`。必須用 `IS NOT DISTINCT FROM`：寫成 `"type" = 'CREDIT_CARD'` 時，臨時帳戶的 `NULL = ...` 結果是 NULL，CHECK 會直接放行。
   - `Account_statement_day_range`：`"statementDay" BETWEEN 1 AND 31`。
   - `Account_payment_due_day_range`：`"paymentDueDay" BETWEEN 1 AND 31`。

migration 不刪資料、不改既有欄位。往回退的方式是刪 3 個欄位、4 個約束與 enum，不影響餘額。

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
  creditCard: CreditCardDetails | null; // type 為 CREDIT_CARD 時一定是物件，其餘一定是 null
}

export interface CreateAccountRequest {
  name: string;
  initialBalance?: Cents;
  type: AccountType; // 必填
  creditCard?: Partial<CreditCardDetails>; // 只有 CREDIT_CARD 可以帶
}

export interface UpdateAccountRequest {
  name?: string;
  type?: AccountType; // 省略＝不改；不接受 null
  creditCard?: Partial<CreditCardDetails> | null;
}
```

`POST /accounts` 規則：

| 請求                                                   | 結果                                              |
| ------------------------------------------------------ | ------------------------------------------------- |
| 缺 `type`、`type: null`、不在 4 種之內                 | 400 `VALIDATION_FAILED`                           |
| `type: CREDIT_CARD`，不帶 `creditCard`                 | 201，兩個日期都是 null                            |
| `type: CREDIT_CARD`，`creditCard` 帶 1～31 或 null     | 201，照存                                         |
| 日期不是整數、小於 1、大於 31；`creditCard` 有多餘欄位 | 400 `VALIDATION_FAILED`                           |
| 非信用卡帶 `creditCard`（含空物件）                    | 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`（新錯誤碼） |

`PATCH /accounts/{accountId}` 規則（先算出「更新後的種類」＝請求的 `type` 或原本的種類）：

| 請求                                  | 結果                                              |
| ------------------------------------- | ------------------------------------------------- |
| 臨時帳戶，任何欄位                    | 409 `TEMPORARY_ACCOUNT_LOCKED`（不變）            |
| 他人或不存在的帳戶                    | 404（不變）                                       |
| `type: null`                          | 400 `VALIDATION_FAILED`                           |
| 省略 `creditCard`                     | 日期不變；若種類改離信用卡則清空                  |
| 更新後是信用卡，`creditCard` 是物件   | 有帶的子欄位照寫（null＝清空），沒帶的子欄位不變  |
| 更新後是信用卡，`creditCard: null`    | 兩個日期都清空，種類不變                          |
| 更新後不是信用卡，`creditCard` 是物件 | 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`，整筆不寫入 |
| 更新後不是信用卡，`creditCard: null`  | 允許，日期本來就是 null                           |
| 改成信用卡、不帶 `creditCard`         | 種類改為信用卡，兩個日期都是 null                 |

- 驗證分兩層：DTO 驗形狀（`@IsEnum`、`@ValidateNested`、1～31 整數、`forbidNonWhitelisted` 擋多餘子欄位）；跨欄位規則需要讀既有種類，放在 `AccountsService`。
- `GET /accounts` 與所有回傳 `Account` 的端點都帶 `type`、`creditCard`。
- 錯誤訊息只寫規則，不帶資料庫內容。
- OpenAPI：`type` 標 enum，`creditCard` 標巢狀 schema 與 nullable。
- 新錯誤碼加進 `packages/shared/src/constants/error-codes.ts`，Web 顯示中文訊息。

### 4.4 其他後端

- `auth.service.ts` 註冊時建立「現金」帶 `type: 'CASH'`；`DEFAULT_ACCOUNTS` 改成同時描述名稱與種類。
- 餘額計算、資產趨勢、交易、借還、分帳、AI 草稿、退出與合併帳本：不改程式。

### 4.5 Web（Codex 設計與實作）

| #    | 項目                                                                                                                                                                                    | 依據          |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| W331 | **新增、編輯帳戶表單加「種類」**：4 選 1。新增時沒有預選，未選不能送出。編輯時預選目前種類，可以改。文字極簡，不加說明段                                                                | 決策 443～445 |
| W332 | **信用卡日期欄位**：種類選信用卡時才出現「結帳日」「繳款日」兩欄，選 1～31 或留空，31 顯示為「月底」。改成其他種類時兩欄消失，送出時日期一併清空（依 §4.3 規則）                        | 決策 446      |
| W333 | **帳戶頁列表顯示種類**：每列看得出種類（文字或圖示，由 Codex 提案、開發者看截圖選）。信用卡有填日期時，同列顯示結帳日與繳款日。臨時帳戶不顯示種類。首頁帳戶列、記帳下拉選單、統計頁不變 | 決策 446、452 |

## 5. 對既有文件的影響

- `docs/specs/phase-2c-accounts.md`：§2 決策 5 加註「型別部分由 2q 決策 443 取代」；§8「帳戶型別」列與重評段落末尾加註「由 2q 實作」。
- `docs/README.md` spec 索引加 2q 一列。
- `docs/handoff.md` 編號登記由 main 合併；本工作區寫 `docs/handoff/account-types.md`。

## 6. 界線

- Always：DTO 驗證所有新欄位；帳戶查詢一律以 `userId` 過濾；schema 只透過 migration 變更；新錯誤碼進 shared；繁體中文介面極簡。
- Ask first：清空 `ledger_dev`；新增種類或專屬欄位；依種類排序、分組或彙總；首頁、下拉選單、統計頁的任何改動；帳單計算、提醒、扣款。
- Never：依種類限制轉帳；儲存餘額或改餘額公式；存完整卡號、安全碼、有效期限；依帳戶名稱推測種類；讓臨時帳戶有種類。

## 7. 成功條件

- **SC-AT1**（決策 443、444）：`POST /accounts` 缺 `type`、`type: null`、`type: "OTHER"` 都回 400，資料庫沒有新帳戶。4 種種類各建立 1 個都回 201，回應的 `type` 與送出相同。
- **SC-AT2**（決策 444）：直接以 SQL 寫入「非臨時帳戶 `type` 為 null」或「臨時帳戶 `type` 為 `CASH`」都被 CHECK 約束拒絕。
- **SC-AT3**（決策 446、455）：信用卡帶 `creditCard: {statementDay: 31, paymentDueDay: 15}` 回 201 並照存；帶 0、32、1.5、字串、多餘子欄位都回 400。不帶 `creditCard` 時回應為 `{statementDay: null, paymentDueDay: null}`。
- **SC-AT4**（決策 455）：非信用卡帶 `creditCard`（含 `{}`）回 400 `CREDIT_CARD_DETAILS_NOT_ALLOWED`。非信用卡回應的 `creditCard` 是 `null`。直接以 SQL 寫入非信用卡的日期被 CHECK 拒絕，臨時帳戶也一樣。
- **SC-AT5**（決策 445、455）：§4.3 PATCH 表的每一列各有 1 個 e2e 測試；其中「信用卡改成銀行」後讀回日期為 null；「改種類＋非法 `creditCard`」回 400 後讀回種類與日期都沒變。
- **SC-AT6**（決策 445）：對臨時帳戶 PATCH `type` 或 `creditCard` 回 409，讀回仍是 `type: null`。對他人帳戶 PATCH 回 404，且對方帳戶沒有改變。
- **SC-AT7**（決策 453）：新註冊使用者的帳戶清單是「現金（`CASH`）＋臨時帳戶（`null`）」，與修改前一樣只有這兩個。
- **SC-AT8**（決策 454）：在含既有帳戶與交易的資料庫跑 migration：非臨時帳戶全部變成 `CASH`、臨時帳戶仍為 null、所有帳戶餘額與總資產與 migration 前相同、交易筆數不變。
- **SC-AT9**（決策 451）：既有餘額、資產趨勢、轉帳（含「銀行 → 信用卡」與「信用卡 → 現金」）的單元與 e2e 測試全部照舊通過，沒有修改斷言的數值。
- **SC-AT10**（W331、W332）：Web 新增帳戶未選種類時送不出去；選信用卡才出現兩個日期欄；31 顯示為「月底」；把信用卡改成銀行後重新開啟表單，日期欄不見，後端讀回為 null。
- **SC-AT11**（W333、決策 452）：帳戶頁每列看得出種類，信用卡同列顯示已填的日期；首頁帳戶列、記帳表單下拉選單的 DOM 結構與修改前相同（既有測試照舊通過）。附淺色、深色 × 1280、390 共 4 張截圖（不進版控）。
- **SC-AT12**：`pnpm format:check`（本次檔案）、`lint`、`typecheck`、`test`、build、API e2e、Web e2e 全部通過；OpenAPI 文件含 `AccountType` enum 與 `creditCard` 巢狀 schema。

## 8. 測試策略

- **單元（`AccountsService`）**：create 與 update 的跨欄位規則（§4.3 兩張表）；改離信用卡清空日期；臨時帳戶鎖定；名稱重複 409 照舊。
- **單元（`AuthService`）**：註冊種子帶 `CASH`。
- **API e2e**：SC-AT1～AT7 的每條路徑；以 Prisma `$executeRaw` 驗 4 個 CHECK 約束（SC-AT2、AT4）；跨使用者 404（隔離）。既有 12 個檔案共 24 處 `POST /api/accounts` 與 7 個直接用 Prisma 建帳戶的測試檔補上 `type`，斷言數值不改。
- **Migration**：在測試資料庫先套上一個 migration、寫入帳戶與交易，再套本 migration，驗 SC-AT8。
- **Web 元件測試**：表單必選種類、信用卡欄位顯示與隱藏、31 顯示「月底」、送出內容符合 §4.3。
- **Web e2e**：`apps/web/e2e/api.ts` 的 `createAccount` 補 `type`；新增 1 個帳戶頁流程測試涵蓋 SC-AT10。
- 授權與隔離：PATCH 他人帳戶、臨時帳戶都必須有測試。

## 9. 待決

無。

## 10. 核可紀錄

- 開發者 2026-11-30 回覆假設：1a（結帳日每月日號）、2a（繳款日每月日號）、3（只做有餘額的錢包，綁卡記信用卡）、4（名稱用「行動支付」，含行動支付轉帳）、5（不設「其他」，測試資料可全部刪除重建）、6 選首頁方案 A、7（現金仍是現金）、8（先做分類，提醒扣款之後）、9（同意改 schema 與 API）。
- 開發者 2026-11-30 看到實體悠遊卡屬「電子票證」、不算行動支付後，第 4 種改名。兩位 advisor（run `run_73d76e424513`）一致建議維持 4 種、enum `STORED_VALUE`；畫面名稱分別建議「儲值卡／電子錢包」與「儲值帳戶」。開發者選定「電子錢包／票證」。
- 開發者 2026-11-30 同意刪除範圍：部署時清空整個 `ledger_dev`，清空前再問一次。
- 本 spec 待開發者核可。

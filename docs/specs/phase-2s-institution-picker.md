# Spec：2s — 機構改成選單，可用代碼搜尋

> 狀態：**已完成**（開發者 2026-12-02 核可及預覽通過；PR #261 合併為 `a972596`，同日已部署 dev）。計畫見 [`tasks/archive/institution-picker-plan.md`](../../tasks/archive/institution-picker-plan.md)。
> 依據：
>
> - 開發者 2026-12-02 看完 2r 後提出：建立帳戶挑選機構時，要像銀行轉帳一樣，輸入銀行代碼（例如 812）就找到對應的銀行；機構欄改成給選項，不讓使用者自行輸入。
> - 兩位 advisor（Codex、Gemini）各自建議，協調者整理成 6 個問題。開發者 12-02 逐項回覆（§10）。
>
> 前置：2q（[`phase-2q-account-types.md`](phase-2q-account-types.md)）與 2r（[`phase-2r-institution-logos.md`](phase-2r-institution-logos.md)）已合併。本 spec **改 schema 與 API**（開發者 12-02 同意），不加相依套件，不改 CI。
> 編號：決策 473～489、W346～W352、SC-IP1～SC-IP13（main 2026-12-02 分配決策 473～492、W346～W355、前綴 `SC-IP`）。

## 1. 目標

新增或編輯銀行、信用卡、電子錢包／票證帳戶時，「機構」欄是一個可以打字搜尋的選單（Combobox，輸入框加下拉清單）。使用者輸入代碼（812）、名稱（台新）或常用別稱（Richart）就能找到機構，只能從清單裡選，也可以不選。資料庫改存機構的內部代號（例如 `taishin`），不再存使用者打的文字。帳戶頁因此能把同一家機構的帳戶確實分在同一組。

### 範圍外

- 外國銀行在台分行、信用合作社、農會與漁會信用部、Visa／Mastercard 這類卡片組織（開發者 12-02 選「本國銀行全收」，不含這些）。
- 清單外的機構用自由文字輸入或「其他」選項（開發者 12-02 同意：清單外就留空）。
- 機構資料表、Prisma enum、管理介面；使用者自己新增機構。
- 依日期自動停用機構（決策 479 採手動標記）。
- 首頁、記帳下拉選單、統計頁顯示機構（2q 決策 452 不變）。
- 表單裡的 logo 預覽（2r 範圍外不變）。
- 把代號或別名送給 AI（決策 486）。
- 有錢卡等其他電子票證；日後要加，改 shared 清單即可（決策 487）。

## 2. 過去決策的延續與調整

| 過去決策                                                      | 本次處理                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 2q 決策 456：機構是選填自由文字，1～50 字，不內建銀行清單     | 修訂：機構改成內建清單的代號，不能自由輸入（決策 473～475）                         |
| 2q 決策 457：改成現金時清空機構；其他種類互改時保留           | 修訂：其他種類互改時，新種類不允許該機構就在同一次更新清空（決策 478）              |
| 2q 決策 458：帳戶頁依種類分段、段內依機構完整文字分組         | 修訂分組依據：改依代號分組；排序規則不變（決策 484）                                |
| 2q 決策 459：AI 只收帳戶名稱與非空機構                        | 不變；送的機構值改成標準名稱（決策 486）                                            |
| 2q W334：機構欄自由輸入，可點選本人用過的值                   | 取代：改成可搜尋的選單（W346～W350），移除「用過的值」按鈕（W352）                  |
| 2r 決策 463、465、466：對照表只用來挑 logo，依別名完全比對    | 修訂：對照表擴充成機構目錄（決策 487）；logo 直接依代號挑，不再比對文字（決策 485） |
| 2r 決策 467：第一波 31 個機構                                 | 擴充成約 55 筆（§4.2）；2r 的 31 個代號全部沿用，本機 logo 檔名不用改               |
| 2r 決策 468～472：logo 不進 git、建置隔離、圖形標誌、徽章樣式 | 不變；僅本機指定的 6 個圖檔依決策 489 例外處理                                      |
| 2r SC-IL4：「台新」與「台新銀行」仍是兩組                     | 取代：同一個代號只有一組（決策 484）                                                |

## 3. 決策

| #   | 決策                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 來源                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 473 | **機構只能從清單選**：銀行、信用卡、電子錢包／票證帳戶的機構欄改成選單，只能選清單裡的機構，也可以不選（存 null）。清單外的機構不能輸入，機構留空。帳戶名稱仍可自由填，例如「Richart 活存」。現金與臨時帳戶仍沒有機構                                                                                                                                                                                                                                                     | 開發者 12-02（第 2 項「同意」）                              |
| 474 | **清單範圍**：（1）本國銀行全部，加中華郵政，含輸出入銀行、全國農業金庫、花旗（台灣）；（2）專營信用卡機構 2 家：美國運通、台灣樂天信用卡；（3）電子支付機構 10 家；（4）電子票證 3 種：悠遊卡、一卡通、icash。不收：外國銀行在台分行、信用合作社、農漁會信用部、卡片組織、已停業的機構（例如國際連 394）。內容見 §4.2                                                                                                                                                    | 開發者 12-02 選「本國銀行全收」                              |
| 475 | **資料存代號**：`Account` 新增 `institutionId String?`，值是 §4.2 的內部代號（小寫英數字，例如 `taishin`），刪除舊的 `institution` 自由文字欄位。清單放在 `packages/shared`，比照 `CATEGORY_ICONS`：資料庫只存字串、DTO 用 `@IsIn` 驗證，不用 Prisma enum，也不建資料表，所以日後增加機構不必跑 migration。欄位名稱用 `institutionId` 而不是 `institutionCode`，避免和 812 這種轉帳代碼混淆                                                                               | 開發者 12-02（第 3 項「可以」）；Codex advisor 建議的命名    |
| 476 | **API 形狀**：請求（`POST /accounts`、`PATCH /accounts/{accountId}`）改帶 `institutionId`；回應（`Account`）帶 `institutionId` 與後端從清單查出的 `institutionName`（標準名稱，例如「台新銀行」），沒有機構時兩者都是 null。舊的 `institution` 欄位從請求與回應移除；舊版用戶端送 `institution` 會被全域 `forbidNonWhitelisted` 擋成 400。因此 Web 必須和 API 同一版上線，手機 app 尚未實作，不受影響。OpenAPI 把 `institutionId` 標成列舉                                | 開發者 12-02（第 3 項）                                      |
| 477 | **驗證**：不在清單的代號回 400（DTO 層）。種類不允許該機構時回 400 `INSTITUTION_NOT_ALLOWED`（沿用 2q 錯誤碼，範圍從「現金」擴大到「種類與機構不相容」），例如 `STORED_VALUE`＋`taishin`、`CREDIT_CARD`＋`post`、`CASH`＋任何代號。資料庫 CHECK 約束只擋「種類不是銀行、信用卡、電子錢包／票證卻有代號」與「代號格式不符 `^[a-z0-9]{2,30}$`」；種類與機構是否相容由 service 依清單判斷，因為清單不在資料庫裡                                                              | 兩位 advisor 一致                                            |
| 478 | **PATCH 規則依更新後的種類**：（1）只改種類、沒帶 `institutionId`：新種類允許原機構就保留，不允許就在同一次更新清空（例如中華郵政的銀行帳戶改成信用卡）；（2）明確帶了新種類不允許的機構：回 400，整筆不寫入；（3）帶 null＝清空。service 在同一個資料庫交易裡先用 `SELECT … FOR UPDATE` 鎖住帳戶列，讀出目前的種類與機構，算出結果再寫入。這樣兩個同時送出的 PATCH（一個改種類、一個改機構）不會留下不相容的組合                                                         | Codex advisor；協調者整理                                    |
| 479 | **停用機制**：清單項目可以標 `retired: true`。停用的代號不刪除、不重複使用；不出現在選單；新建帳戶或把機構改成另一個停用代號都回 400 `INSTITUTION_RETIRED`（新錯誤碼）；PATCH 帶的代號與帳戶目前的代號相同時照常接受；既有帳戶照常顯示名稱與 logo。**第一版沒有任何停用項目**。台新與新光、永豐與京城預定 2027-01-01 合併：第一版 4 家都在清單；合併生效後另開小 PR 把新光、京城標成停用，不依日期自動切換，因為合併日期可能延後                                          | 開發者 12-02（第 6 項「ok」）；Codex advisor                 |
| 480 | **顯示與搜尋**：銀行、中華郵政、電子支付機構顯示成「代碼 名稱」，例如「812 台新銀行」「396 街口支付」。專營信用卡與電子票證只顯示名稱（美國運通、悠遊卡），它們的監理代號（樂天卡 960、美國運通 975）不顯示也不能搜尋，避免和銀行代碼混淆。可以用代碼、名稱、別名搜尋。輸入先做 2r 決策 466 的 3 個處理（全形轉半形、去前後空白、英文轉小寫）。排序：代碼開頭符合 → 名稱開頭符合 → 別名開頭符合 → 名稱包含 → 別名包含；同一級依清單順序。沒有輸入時列出該種類全部可選項目 | 開發者 12-02（第 4 項「同意」）；Gemini advisor 的排序       |
| 481 | **依種類過濾**：選單只列出目前種類允許的機構。銀行種類：全部銀行與中華郵政。信用卡種類：有發信用卡的銀行，加 2 家專營信用卡機構；中華郵政、輸出入銀行、3 家純網銀（將來、連線、樂天銀行）不列。電子錢包／票證種類：10 家電子支付加 3 種電子票證。每家銀行是否發卡，依官方的信用卡發卡機構名單核對（決策 482）                                                                                                                                                             | 開發者 12-02（第 4 項）；兩位 advisor                        |
| 482 | **清單內容要對官方來源**：每一筆的代碼與名稱，都要對照官方原始檔核對，不能只憑記憶或第三方整理。來源：中央銀行「金融機構代號一覽表」、財金公司參加單位代號、金管會銀行局本國銀行名單與信用卡發卡機構統計、金管會電子支付機構名單。核對結果與來源網址、下載日期寫進 `tasks/` 的 plan；和 §4.2 不同的地方先回報協調者，核可後才改                                                                                                                                           | Codex advisor；協調者整理                                    |
| 483 | **既有資料轉換**（migration）：舊的機構文字做 2r 決策 466 的處理後，完全等於某個「允許該帳戶種類」的清單項目的名稱或別名，就轉成該代號；對不上的直接清空，不先統計回報。帳戶本身、交易、餘額都不變。轉換完刪除舊欄位，舊文字無法復原。dev 資料都是測試資料（記憶「dev 資料全是測試用」），所以接受這個不可逆操作                                                                                                                                                          | 開發者 12-02（第 5 項「同意 並且把非現存機構的名稱給刪除」） |
| 484 | **帳戶頁依代號分組**：種類段內改依 `institutionId` 分組，組標題顯示「徽章＋標準名稱」，不顯示代碼。排序規則照 2q 決策 458（組與未填機構的帳戶依各自最早建立時間排序）。以前寫成「台新」和「台新銀行」的兩組，轉換後會變成同一組                                                                                                                                                                                                                                           | 協調者；附圖請開發者確認（§4.4）                             |
| 485 | **logo 依代號挑**：`InstitutionBadge` 直接用 `institutionId` 查本機 logo，不再比對文字。2r 的 31 個代號全部沿用，主工作區 `local/` 的檔名不用改。新加入的機構沒有 logo，顯示標準名稱第一個字的文字頭像（「上海商銀」顯示「上」）。2r 決策 468～472 的檔案規則與建置隔離不變                                                                                                                                                                                               | 協調者                                                       |
| 486 | **AI 記帳**：`loadAiCatalog` 改查 `institutionId`，`buildAiCatalog` 投影成 `{code, name, institution}` 時，`institution` 放清單的標準名稱，不放內部代號。prompt 的機構歧義規則不變                                                                                                                                                                                                                                                                                        | Gemini advisor；修訂 2q 決策 459 的投影來源                  |
| 487 | **shared 機構目錄**：`packages/shared/src/constants/institution-brands.ts` 改名為 `institutions.ts`，內容從 2r 的對照表擴充成機構目錄（§4.1）。目錄同時供 API 驗證、Web 選單、帳戶頁、logo 使用，日後手機 app 也能共用。搜尋與排序屬於呈現，放 shared 是為了 Web 與手機一致；機構是否允許、是否停用的判斷由 API 用同一份目錄執行，不信任用戶端。2r 的 `matchInstitutionBrand` 移除                                                                                        | 兩位 advisor 一致                                            |
| 488 | **Combobox 自己寫**：不加相依套件。用 WAI-ARIA 的 combobox 模式（輸入框 `role="combobox"`、清單 `role="listbox"`、選項 `role="option"`、`aria-activedescendant` 標目前項目）。清單開著時按 Esc 只關清單，不關外層對話框；清單關著時 Esc 照舊關對話框（`Dialog.tsx` 有 Esc 監聽，原生 `<dialog>` 也有 cancel 事件，兩者都要處理）                                                                                                                                          | Gemini advisor                                               |
| 489 | **本機 logo 補齊**：開發者預覽後要求補齊 55 個機構，並指定彰化銀行、輸出入銀行、三信銀行、中國信託、LINE Pay Money、簡單付的圖案。這 6 個圖檔可例外使用指定的含字樣圖形、舊標誌或白底方形圖示。其餘圖檔照 2r 決策 468～472；不變更徽章樣式、圖檔來源紀錄、建置隔離與文字頭像回退。所有圖檔只保留在主工作區本機。                                                                                                                                                          | 開發者 12-02 指定圖案並確認不再修改                          |

## 4. 結構影響

### 4.1 shared（`packages/shared/src/constants/institutions.ts`）

```ts
export interface Institution {
  /** 內部代號，存進資料庫；永不重複使用（決策 479）。 */
  readonly id: string;
  /** 3 碼代碼；只有銀行、中華郵政、電子支付有值，其餘 null（決策 480）。 */
  readonly code: string | null;
  /** 標準名稱，API 回應與 AI 用這個（決策 476、486）。 */
  readonly name: string;
  readonly types: readonly AccountType[];
  /** 已處理過的別名（2r 決策 466），用於搜尋與 migration 轉換。 */
  readonly aliases: readonly string[];
  /** 只在銀行種類有效的別名，例如 richart、大戶。 */
  readonly bankOnlyAliases?: readonly string[];
  readonly retired?: true;
}

export const INSTITUTIONS = [/* §4.2 */] as const satisfies readonly Institution[];
export type InstitutionId = (typeof INSTITUTIONS)[number]['id'];
export const INSTITUTION_IDS: readonly InstitutionId[];

export function getInstitution(id: string): Institution | null;
/** 種類允許該機構才回 true；不看是否停用。 */
export function isInstitutionAllowed(id: string, type: AccountType | null): boolean;
/** 「812 台新銀行」或「美國運通」。 */
export function formatInstitutionLabel(institution: Institution): string;
/** 選單用：只回該種類允許、未停用的項目，依決策 480 排序。 */
export function searchInstitutions(query: string, type: AccountType): Institution[];
```

- `types/account.ts`：`Account.institution` 換成 `institutionId: InstitutionId | null` 與 `institutionName: string | null`；`CreateAccountRequest`、`UpdateAccountRequest` 的 `institution` 換成 `institutionId`；刪除 `ACCOUNT_INSTITUTION_MAX_LENGTH`。註解改寫成新規則。
- `index.ts` 改匯出 `institutions.ts`；刪除 `institution-brands.ts` 與其測試，測試內容併入新檔的測試。
- 搜尋與驗證函式可以接受目錄參數（預設 `INSTITUTIONS`），讓測試用含停用項目的假目錄驗決策 479。
- 受測檔只用 `import type`；改完先跑 `pnpm --filter @ledger/shared build`。

### 4.2 機構目錄

代碼與名稱是協調者 12-02 依官方來源整理的初稿，實作時逐筆核對（決策 482）。「卡」欄：✓＝信用卡種類也列出；✗＝不列；「核」＝依信用卡發卡機構名單決定。別名欄只列必要的例子，實作時補齊正式全名、台／臺與匯／滙異體字，2r 的別名全部保留。

**銀行與中華郵政（40 筆，種類：銀行；「卡」欄另計）**

| 代碼 | 代號                | 名稱       | 卡  | 別名例                        |
| ---- | ------------------- | ---------- | --- | ----------------------------- |
| 004  | `bot`               | 臺灣銀行   | ✓   | 台銀、台灣銀行                |
| 005  | `landbank`          | 土地銀行   | ✓   | 土銀、臺灣土地銀行            |
| 006  | `tcb`               | 合作金庫   | ✓   | 合庫、合作金庫銀行            |
| 007  | `firstbank`         | 第一銀行   | ✓   | 一銀                          |
| 008  | `hncb`              | 華南銀行   | ✓   | 華南                          |
| 009  | `chb`               | 彰化銀行   | ✓   | 彰銀                          |
| 011  | `scsb`              | 上海商銀   | ✓   | 上海商業儲蓄銀行、上海銀行    |
| 012  | `fubon`             | 台北富邦   | ✓   | 富邦、北富銀                  |
| 013  | `cathay`            | 國泰世華   | ✓   | 國泰                          |
| 015  | `eximbank`          | 輸出入銀行 | ✗   | 中國輸出入銀行                |
| 016  | `bok`               | 高雄銀行   | 核  | 高雄銀                        |
| 017  | `megabank`          | 兆豐銀行   | ✓   | 兆豐                          |
| 018  | `agribank`          | 農業金庫   | 核  | 全國農業金庫                  |
| 021  | `citibank`          | 花旗銀行   | ✓   | 花旗、花旗（台灣）銀行        |
| 048  | `obank`             | 王道銀行   | 核  | 王道、o-bank                  |
| 050  | `tbb`               | 臺灣企銀   | ✓   | 台企銀、臺灣中小企業銀行      |
| 052  | `standardchartered` | 渣打銀行   | ✓   | 渣打                          |
| 053  | `taichungbank`      | 台中銀行   | ✓   | 台中銀                        |
| 054  | `kingstown`         | 京城銀行   | 核  | 京城                          |
| 081  | `hsbc`              | 滙豐銀行   | ✓   | 匯豐、滙豐（台灣）            |
| 101  | `taipeistar`        | 瑞興銀行   | 核  | 瑞興                          |
| 102  | `hwatai`            | 華泰銀行   | 核  | 華泰                          |
| 103  | `skbank`            | 新光銀行   | ✓   | 新光                          |
| 108  | `sunnybank`         | 陽信銀行   | ✓   | 陽信                          |
| 118  | `bop`               | 板信銀行   | 核  | 板信                          |
| 147  | `cotabank`          | 三信銀行   | 核  | 三信                          |
| 700  | `post`              | 中華郵政   | ✗   | 郵局                          |
| 803  | `ubot`              | 聯邦銀行   | ✓   | 聯邦                          |
| 805  | `feib`              | 遠東銀行   | ✓   | 遠東商銀                      |
| 806  | `yuanta`            | 元大銀行   | ✓   | 元大                          |
| 807  | `sinopac`           | 永豐銀行   | ✓   | 永豐；大戶、dawho（只限銀行） |
| 808  | `esun`              | 玉山銀行   | ✓   | 玉山                          |
| 809  | `kgi`               | 凱基銀行   | ✓   | 凱基                          |
| 810  | `dbs`               | 星展銀行   | ✓   | 星展、dbs                     |
| 812  | `taishin`           | 台新銀行   | ✓   | 台新；richart（只限銀行）     |
| 816  | `entie`             | 安泰銀行   | ✓   | 安泰                          |
| 822  | `ctbc`              | 中國信託   | ✓   | 中信、ctbc                    |
| 823  | `nextbank`          | 將來銀行   | ✗   | 將來、next bank               |
| 824  | `linebank`          | 連線銀行   | ✗   | line bank                     |
| 826  | `rakutenbank`       | 樂天銀行   | ✗   | 樂天、樂天國際銀行            |

華泰銀行（102）不在 advisor 查證的清單裡，是協調者補上的，要特別核對是否仍是本國銀行。

**專營信用卡（2 筆，種類：信用卡，不顯示代碼）**

| 代號          | 名稱       | 別名例                       |
| ------------- | ---------- | ---------------------------- |
| `amex`        | 美國運通   | 運通、american express、amex |
| `rakutencard` | 樂天信用卡 | 樂天、樂天卡、台灣樂天信用卡 |

**電子支付機構（10 筆，種類：電子錢包／票證）**

| 代碼 | 代號           | 名稱           | 別名例                    |
| ---- | -------------- | -------------- | ------------------------- |
| 387  | `linepaymoney` | LINE Pay Money | line pay                  |
| 388  | `fullpay`      | 全盈+PAY       | 全盈、全盈支付            |
| 389  | `pxpay`        | 全支付         | px pay plus               |
| 390  | `easywallet`   | 悠遊付         | easy wallet               |
| 391  | `ipassmoney`   | iPASS MONEY    | 一卡通 money、ipass money |
| 392  | `icashpay`     | icash Pay      | icash pay                 |
| 395  | `gamapay`      | 橘子支付       | gama pay                  |
| 396  | `jkopay`       | 街口支付       | 街口、jko pay             |
| 397  | `opay`         | 歐付寶         | o'pay                     |
| 398  | `ezpay`        | 簡單付         | ezpay                     |

**電子票證（3 筆，種類：電子錢包／票證，不顯示代碼）**

| 代號       | 名稱   | 別名例   |
| ---------- | ------ | -------- |
| `easycard` | 悠遊卡 | easycard |
| `ipass`    | 一卡通 | ipass    |
| `icash`    | icash  | 愛金卡   |

2r 的 `ipass` 與 `icash` 原本也收錢包的別名（「一卡通 money」「icash pay」），現在移到 `ipassmoney`、`icashpay`（開發者 12-02 第 6 項：比照悠遊卡與悠遊付拆成 2 筆）。

### 4.3 API 與資料庫

- **migration**（新檔，名稱例如 `20261203090000_institution_picker`）依序：
  1. 加 `institutionId TEXT`。
  2. 依決策 483 轉換：在 SQL 裡寫一份「種類、處理後的名稱或別名、代號」對照（從 shared 目錄產生，migration 是當下的快照），用 `lower(btrim(translate(...)))` 處理舊值後比對。
  3. 刪除 `Account_institution_allowed_type`、`Account_institution_format` 兩個 CHECK 約束與 `institution` 欄位。
  4. 加 `Account_institution_id_allowed_type`（種類是銀行、信用卡、電子錢包／票證才能有代號）與 `Account_institution_id_format`（`^[a-z0-9]{2,30}$`）。
- `schema.prisma`：`institution String?` 換成 `institutionId String?`。
- `dto/account-details.dto.ts`：`institutionId` 用 `@IsOptional`、`@IsIn(INSTITUTION_IDS)`，允許 null；Swagger 標 `enum`。`dto/account-response.dto.ts` 加 `institutionId`、`institutionName`。
- `accounts.service.ts`：
  - `create`：驗證決策 477、479 後寫入 `institutionId`。
  - `update`：改成 `$transaction` 內先 `SELECT … FOR UPDATE` 鎖帳戶列，再依決策 478 算出結果寫入。名稱重複（P2002）與 CHECK 失敗的錯誤處理照舊。
  - `validateDetails`：機構部分改用 `isInstitutionAllowed`；停用判斷需要目前值，所以放在 update 鎖住之後。
  - `toAccount`：回傳 `institutionId` 與 `institutionName`（`getInstitution(id)?.name ?? null`）。
- `ai/ai-catalog.ts`：依決策 486。
- 錯誤碼：新增 `INSTITUTION_RETIRED`；`INSTITUTION_NOT_ALLOWED` 意義擴大（決策 477）。

### 4.4 Web

- 新元件 `InstitutionCombobox`（`apps/web/src/features/accounts/`）：依 W346～W350。
- `AccountDialog.tsx`：機構欄改用 `InstitutionCombobox`，送出 `institutionId`；刪除「用過的值」按鈕（W352）。種類切換時依 W348 處理。
- `AccountList.tsx`：依 `institutionId` 分組，標題顯示 `institutionName`（W351）。
- `InstitutionBadge.tsx`：輸入改成 `institutionId` 與名稱（決策 485）。
- 測試資料與 fixture（`accounts.test.tsx`、`HomeAccountList.test.tsx`、`DebtHistoryView.test.tsx`、`AccountsPage.test.tsx`、e2e）改用新欄位。

選單的樣子（示意，實際視覺由 Codex 設計）：

```text
新增帳戶                                  ✕
名稱  [ 薪轉戶                          ]
種類  [ 銀行                         ▾ ]
機構  [ 81|                           ✕ ]
      ┌─────────────────────────────────┐
      │ 810 星展銀行                    │
      │ 812 台新銀行                    │  ← 方向鍵移動，Enter 選定
      │ 816 安泰銀行                    │
      └─────────────────────────────────┘

種類是信用卡、輸入「樂天」：
機構  [ 樂天|                         ✕ ]
      ┌─────────────────────────────────┐
      │ 樂天信用卡                      │  ← 專營信用卡不顯示代碼
      └─────────────────────────────────┘
      （樂天銀行是純網銀，信用卡種類不列）

選定後：
機構  [ 812 台新銀行                  ✕ ]

找不到：
機構  [ 星巴克|                       ✕ ]
      ┌─────────────────────────────────┐
      │ 沒有符合的機構                  │
      └─────────────────────────────────┘
```

帳戶頁機構組標題（不顯示代碼）：

```text
銀行
┃ [台] 台新銀行
┃      Richart 活存            12,345
┃      薪轉戶                   8,000
┃ [郵] 中華郵政
┃      郵局存簿                 3,200
```

### 4.5 Web 項目（Codex 設計與實作）

| #    | 項目                                                                                                                                                                                                                                                                                             | 依據               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| W346 | **機構選單**：輸入框加下拉清單。點輸入框或開始打字就展開，打字即時過濾。選定後輸入框顯示「812 台新銀行」或「美國運通」。輸入框右側有清除按鈕（`aria-label="清除機構"`），按了存 null。打了字但沒選就離開欄位時，輸入框恢復原本選定的值，不送出打的文字。介面不加說明段落（記憶「介面文字極簡」） | 決策 473、480      |
| W347 | **選項文字與順序**：依決策 480 的顯示格式與排序。沒有符合項目時清單只顯示「沒有符合的機構」，這一列不能選。清單最多顯示約 8 列高，超過就在清單內捲動                                                                                                                                             | 決策 480           |
| W348 | **依種類過濾與切換**：清單只列目前種類允許、未停用的機構。切換種類時，已選機構在新種類不允許就清空選單；允許就保留（例如台新從銀行改成信用卡）。改成現金時欄位消失。編輯一個機構已停用的帳戶時，輸入框照常顯示目前的機構，但清單不列它                                                           | 決策 478、479、481 |
| W349 | **鍵盤與輔助技術**：↑↓ 移動目前項目，Enter 選定，Esc 依決策 488（清單開著只關清單）。Tab 離開欄位時依 W346 恢復。符合 WAI-ARIA combobox 模式，螢幕報讀器能念出目前項目                                                                                                                           | 決策 488           |
| W350 | **小螢幕**：390px 寬時，清單寬度不超出對話框，不被對話框裁切，能捲動到最後一項；開啟清單不讓頁面跳動                                                                                                                                                                                             | Gemini advisor     |
| W351 | **帳戶頁分組**：依 `institutionId` 分組，標題是「徽章＋標準名稱」，不顯示代碼。2q W333 與 2r W341～W343 的樣式不變                                                                                                                                                                               | 決策 484、485      |
| W352 | **移除「用過的值」按鈕**：2q W334 列出本人用過的機構按鈕刪除，改由選單搜尋                                                                                                                                                                                                                       | 決策 473           |

## 5. 對既有文件的影響

- `docs/specs/phase-2q-account-types.md`：決策 456、457、458、459 與 W334、SC-AT13～SC-AT16 加註「由 2s 決策 473～486 修訂」。原文保留。
- `docs/specs/phase-2r-institution-logos.md`：決策 463、465、466、467 與 SC-IL1、SC-IL2、SC-IL4 加註「由 2s 決策 485、487 修訂」。原文保留。
- `docs/README.md` spec 索引加 2s 一列。
- `docs/handoff.md` 登記下一個編號：決策 493、W356；本工作區寫 `docs/handoff/account-types.md`。
- `docs/operations/dev-deployment.md`：不改。部署照舊從主工作區執行 migration 與重啟 API、Vite。

## 6. 界線

- Always：機構只存 §4.2 的代號；API 依同一份 shared 目錄驗證種類與停用狀態；PATCH 鎖帳戶列後再判斷；清單內容對官方來源核對並記錄；停用代號不刪不重用；改 shared 後先 build；Web 與 API 同一版上線。
- Ask first：清單增加 §4.2 以外的類別（外國銀行分行、信用合作社、農漁會、卡片組織、其他票證）；改成可以輸入清單外的機構；依日期自動停用；把機構做成資料表或 Prisma enum；加 Combobox 套件；在首頁、記帳下拉選單或統計頁顯示機構；改顯示格式或在帳戶頁顯示代碼。
- Never：用使用者打的文字存成機構；信任用戶端判斷種類是否允許；重用已停用的代號；把代號或別名送給 AI；把 logo 檔放進 git（2r 決策 468 不變）；手動改資料庫。

## 7. 成功條件

- **SC-IP1**（決策 474、481、482）：§4.2 每一筆的代碼、名稱、允許種類都對照官方原始檔核對過；plan 記下每個來源的網址與下載日期；「核」欄全部有結論。和 §4.2 初稿不同的地方逐一列出，協調者核可後才寫進程式。
- **SC-IP2**（決策 475、480、481、487）：shared 單元測試檢查目錄本身：代號不重複且符合 `^[a-z0-9]{2,30}$`；有代碼的只有銀行、中華郵政、電子支付，代碼為 3 碼數字且不重複；`amex`、`rakutencard`、3 種票證沒有代碼；每筆至少允許 1 種種類且不含 `CASH`；`post`、`eximbank`、`nextbank`、`linebank`、`rakutenbank` 不允許信用卡；2r 的 31 個代號都還在；每個別名已是處理後的形式；同一種類內同一個名稱或別名只屬於一個代號（migration 轉換因此不會有歧義）。
- **SC-IP3**（決策 479、480）：shared 搜尋測試：銀行種類輸入 `812`、`８１２`、`台新`、`Richart` 第一個結果都是 `taishin`；`81` 只回代碼開頭是 81 的項目，依代碼排列；信用卡種類輸入 `richart` 沒有結果，輸入 `樂天` 只回 `rakutencard`；銀行種類輸入 `樂天` 回 `rakutenbank`；信用卡種類輸入 `960`、`975` 沒有結果；空字串回該種類全部項目；用含停用項目的假目錄驗證停用項目不出現；`formatInstitutionLabel` 對銀行回「812 台新銀行」、對美國運通回「美國運通」。
- **SC-IP4**（決策 476、477、479）：API e2e：`POST /accounts` 帶 `taishin` 回 201，回應有 `institutionId: "taishin"`、`institutionName: "台新銀行"`；不在清單的代號、數字型別回 400；`STORED_VALUE`＋`taishin`、`CREDIT_CARD`＋`post`、`CASH`＋`taishin` 回 400 `INSTITUTION_NOT_ALLOWED`；帶舊欄位 `institution` 回 400；以上失敗都沒有新增帳戶。直接用 SQL 寫入「現金有代號」「代號含大寫或空白」都被 CHECK 拒絕。
- **SC-IP5**（決策 478）：API e2e 逐列驗 PATCH：銀行（`taishin`）改信用卡，機構保留；銀行（`post`）改信用卡，機構清空；銀行（`linebank`）改電子錢包，機構清空；改信用卡同時帶 `post` 回 400，讀回種類與機構都沒變；改現金，機構清空；帶 null，機構清空；只改名稱，機構不變。並行測試：同一帳戶同時送「改成信用卡」與「機構改成 `post`」，重複 20 次，最後讀回的種類與機構都相容。
- **SC-IP6**（決策 479）：API 單元測試用含停用項目的假目錄：新建帶停用代號回 400 `INSTITUTION_RETIRED`；PATCH 改成另一個停用代號回 400；PATCH 帶目前的停用代號照常成功；讀取時照常有 `institutionName`。
- **SC-IP7**（決策 483）：本機驗 migration：建一個只套到前一個 migration 的暫時資料庫，寫入以下舊資料後再套新 migration。結果：銀行「台新」→ `taishin`；信用卡「ＣＴＢＣ」→ `ctbc`；銀行「richart」→ `taishin`；信用卡「richart」→ null；銀行「樂天」→ `rakutenbank`；信用卡「樂天」→ `rakutencard`；電子錢包「一卡通 MONEY」→ `ipassmoney`；銀行「台新銀行信用卡」→ null；銀行「某某商店」→ null；現金與臨時帳戶仍是 null。帳戶數、交易數、每個帳戶的餘額前後相同；舊欄位與舊 CHECK 已刪除，新 CHECK 存在。驗完刪除暫時資料庫，證據寫進 PR，不加進 CI。
- **SC-IP8**（決策 486）：`ai-catalog.spec.ts`：有機構的帳戶投影為 `{code, name, institution: "台新銀行"}`，不含 `taishin`；沒有機構的只有 `{code, name}`；其餘 SC-AT16 的斷言照舊。
- **SC-IP9**（W346～W349、決策 488）：Web 元件測試：銀行種類輸入 `812` 後第一個選項是「812 台新銀行」，按 Enter 選定，送出的請求是 `institutionId: "taishin"`；輸入「我的銀行」後離開欄位，輸入框恢復原值，送出的請求不含該文字；按清除按鈕送出 `institutionId: null`；清單開著按 Esc 只關清單、對話框仍開著，再按一次 Esc 關對話框；信用卡種類的清單沒有「700 中華郵政」，有「美國運通」；選了 `post` 後改成信用卡，選單清空；選了 `taishin` 後改成信用卡，仍是台新；輸入框有 `role="combobox"`，清單有 `role="listbox"`。
- **SC-IP10**（W351、決策 484、485）：Web 元件測試：兩個 `taishin` 帳戶與一個 `post` 帳戶在銀行段分成 2 組，標題是「台新銀行」「中華郵政」，不含代碼；用假圖檔對照時 `taishin` 組顯示圖、`scsb` 組顯示文字頭像「上」；首頁帳戶列、記帳下拉選單照舊沒有機構。
- **SC-IP11**：Web e2e：新增銀行帳戶時在機構欄輸入 `812`、選定、儲存，帳戶頁出現「台新銀行」組；編輯時把種類改成電子錢包，機構清空。
- **SC-IP12**（W346～W351）：附淺色、深色 × 1280、390 的截圖（不進版控）：選單展開、輸入 `81` 的狀態，以及帳戶頁分組。合併前開發者在本工作區的 dev 預覽選單操作。
- **SC-IP13**：`pnpm format:check`（本次檔案）、`lint`、`typecheck`、`test`、build、API e2e、Web e2e 全部通過。

## 8. 測試策略

- **shared 單元**（Node 測試，受測檔只用 `import type`）：SC-IP2、SC-IP3。
- **API 單元**：service 的 PATCH 判斷與停用規則（SC-IP6）；`ai-catalog.spec.ts`（SC-IP8）；DTO 驗證。
- **API e2e**：SC-IP4、SC-IP5；改寫 `account-types.e2e-spec.ts` 裡機構相關的既有案例。並行測試用既有的 `concurrency-utils.ts`。
- **migration**：本機手動驗 SC-IP7。
- **Web 元件測試**：`InstitutionCombobox`、`AccountDialog`、`AccountList`（SC-IP9、SC-IP10）。Web 單元測試用 `--maxWorkers=4`（2r 記錄的不穩定）。
- **Web e2e**：SC-IP11；既有帳戶頁 e2e 改用新欄位。

## 9. 待決

無。帳戶頁標題不顯示代碼（決策 484）隨 spec 一併核可。

## 10. 核可紀錄

- 開發者 2026-12-02 看完 2r 後提出需求：機構欄改成選項，可以輸入銀行代碼找到銀行。
- 兩位 advisor（Codex、Gemini）各自建議。一致：存代號、回應附名稱、清單放 shared、不用 Prisma enum、停用代號不刪不重用、AI 送標準名稱。Codex 補充：PATCH 要鎖帳戶列、不相容時清空或回 400、卡片組織不收、純網銀只限銀行、樂天卡 960 不能誤當 008。Gemini 補充：自建 Combobox 與 Esc 處理、390px 裁切、搜尋排序、中華郵政與純網銀不發信用卡。欄位命名兩位不同（Codex `institutionId`、Gemini `institutionCode`），協調者選 `institutionId`（決策 475）。
- 開發者 2026-12-02 回覆 6 項：（1）本國銀行全收（追問後選定，含輸出入銀行、農業金庫、花旗）；（2）同意清單外留空；（3）可以改存代號、刪舊欄位，API 附標準名稱；（4）同意顯示格式、搜尋方式與依種類過濾；（5）同意轉換規則，「並且把非現存機構的名稱給刪除」；（6）同意合併中的銀行用停用機制、一卡通與 icash 拆成票證與錢包。
- 開發者 2026-12-02 核可本 spec，並確認「選單的部分應該是搜尋代號跟名稱都可以選擇」。協調者回覆：決策 480 已涵蓋，代碼、名稱、別名都能搜尋，結果都能直接選；沒有代碼的機構只能用名稱或別名搜尋；960、975 這類監理代號不顯示也搜不到。
- 開發者 2026-12-02 預覽選單後回覆「還不錯」，同意合併，並要求補齊機構 logo。後續指定 6 個圖案，確認目前沒有要修改的地方（決策 489）；驗收結果記在歸檔計畫。

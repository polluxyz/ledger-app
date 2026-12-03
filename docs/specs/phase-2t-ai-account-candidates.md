# Spec：2t — AI 帳戶候選＋銀行／信用卡機構必填

> 狀態：**已完成**（開發者 2026-12-03 核可；PR #263 合併為 `df684d1`，同日已部署 dev）。計畫見 [`tasks/archive/ai-account-candidates-plan.md`](../../tasks/archive/ai-account-candidates-plan.md)。
> 依據：
>
> - 需求 A，開發者 2026-12-02：「聽到刷卡但不確定適用哪張，就把所有符合的信用卡跳出來讓使用者選；聽到國泰信用卡，如果有兩張就跳出選擇。」
> - 需求 B，開發者 2026-12-02：「如果要創建信用卡或銀行，機構是必填的。」
> - 兩題各有兩位 advisor（Codex、Gemini）獨立建議並交流分歧。開發者 12-02 拍板（§10）。
>
> 前置：2q、2r、2s 已合併部署。本 spec **改 schema 與 API**（開發者 12-02 同意），不加相依套件，不改 CI。
> 編號：main 2026-12-02 分配決策 493～512、W356～W365、前綴 `SC-AC`。本 spec 用到決策 493～510、W356～W362、SC-AC1～SC-AC14。

## 1. 目標

**A**：使用者對 AI 記帳只說付款方式（「刷卡」）或只說機構（「國泰信用卡」），而符合的帳戶不只一個時，草稿列出符合的帳戶讓使用者點選。只符合 1 個就直接帶入。

**B**：新增或編輯銀行、信用卡帳戶時，機構必填。清單裡找不到的機構選「其他」。資料庫加約束，保證每個銀行、信用卡帳戶都有機構。需求 A 的機構篩選因此能涵蓋所有銀行與信用卡帳戶。

### 範圍外

- 把帳戶種類送給 AI（開發者 12-02：先不送，真實模型實測不過再問，決策 500）。
- 依帳戶名稱猜機構（開發者 12-02：沒填機構就不符合機構條件，決策 502）。
- 候選帳戶的排序偏好、記住上次選擇、依消費習慣推薦。
- 電子錢包／票證機構必填（開發者沒提，維持選填）。
- 手機 app（日後照同一契約與規則）。
- 語音記帳的流程不變；語音轉成文字後走同一個 AI 解析，自動得到候選。

## 2. 過去決策的延續與調整

| 過去決策                                                                        | 本次處理                                                                                          |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 4a 決策 242：沒提帳戶用預設帳戶；提了但對不到就留空                             | 延續；「提了但對不到」改成依條件篩候選（決策 496、498）。預設帳戶仍只用於完全沒提帳戶             |
| 4a 決策 245：模型輸出一律不信任，不合格欄位改 null                              | 延續；候選 ID 只來自本次合法清單，條件不合格得 0 個候選（決策 495、497）                          |
| 4a 決策 253：送給模型的資料                                                     | 不變；本次不多送任何資料，種類只在後端用（決策 494）                                              |
| 4a W210～W212：✓、全部確認、點草稿開表單                                        | 延續；草稿列多一個「選擇帳戶」按鈕（W356～W358）。有候選但未選定的草稿仍不完整，✓ 停用            |
| 2q 決策 449：先買後付等業者歸信用卡                                             | 延續；這類業者不在目錄，機構選「其他」（決策 507）                                                |
| 2q 決策 459、2s 決策 486：AI 只收帳戶名稱與非空機構標準名稱；機構歧義時回 `"?"` | 延續投影；「其他」不送（決策 508）。歧義規則改成回 `"?"`＋條件欄位（決策 494、500）               |
| 2q 決策 456（經 2s 修訂）：機構選填                                             | 修訂：銀行、信用卡必填；電子錢包／票證仍選填（決策 503）                                          |
| 2s 決策 473、474：只能選清單裡的機構；清單外留空；不設「其他」                  | 修訂：目錄加「其他」，銀行、信用卡可選（決策 507）                                                |
| 2s 決策 478：PATCH 只改種類時，新種類不允許原機構就清空                         | 修訂：新種類是銀行、信用卡時改回 400 `INSTITUTION_REQUIRED`；改成現金、電子錢包仍清空（決策 505） |
| 2s 決策 479：停用代號照常保留                                                   | 延續；必填判斷時，停用但相同的代號算有填（決策 505）                                              |
| 2s 決策 484、485：帳戶頁依代號分組、logo 依代號挑                               | 延續；「其他」不分組、不顯示徽章（決策 508、W362）                                                |
| 2s 決策 460、461：銀行末碼                                                      | 不變                                                                                              |

## 3. 決策

| #   | 決策                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 來源                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 493 | **AI 回帳戶候選**：句子提到帳戶，但只給了條件（種類、機構）時，草稿回傳符合條件的帳戶 ID 清單，由使用者在草稿上點選。適用支出、收入的帳戶，以及轉帳的轉出、轉入兩端                                                                                                                                                                                                                                                                                                                                                                                                 | 開發者 12-02 需求 A                             |
| 494 | **模型輸出格式**：模型對明確點名的帳戶仍回代號。只給條件時，`account` 回 `"?"`，另填 `accountType`（`CASH`／`BANK`／`CREDIT_CARD`／`STORED_VALUE` 或 null）與 `accountInstitution`（句中的機構字樣或 null）；轉入端對應 `toAccountType`、`toAccountInstitution`。種類由模型依句意判斷（「刷卡」→ 信用卡、「付現」→ 現金），**不把帳戶種類送給模型**（決策 253 不變）。給 Vertex 的 schema 用固定列舉，不用 `anyOf`，也不產生空的 `enum`                                                                                                                             | 開發者 12-02（1）；兩位 advisor 交流後定案      |
| 495 | **後端篩選**：只從本次 AI 清單的帳戶（本人非臨時帳戶）篩，依 `Account.type` 與 `institutionId`。種類條件必須是 4 種之一。機構字樣經 2r 決策 466 的處理後，只跟 shared 目錄的標準名稱或別名**完全相等**才算對到，不用搜尋排名第一的結果。只限銀行的別名（`richart`、`大戶`）只對到銀行帳戶。一個字樣可對到多家機構（「樂天」對到樂天銀行與樂天信用卡），帳戶的機構屬於其中任一家就符合。「其他」不參與比對。停用的機構照常參與，因為既有帳戶仍可能用它                                                                                                               | 兩位 advisor 交流後定案                         |
| 496 | **代號與條件的組合**：（1）有效代號、沒有條件 → 選定該帳戶（照舊）。（2）有效代號＋條件 → 帳戶符合條件就選定，不符合就留空且沒有候選。（3）`"?"`、無效代號或 `null`，只要有任一條件 → 依條件篩選，忽略代號。（4）`"?"` 或無效代號、沒有條件 → 留空且沒有候選（照舊）。（5）`null`、沒有條件 → 支出、收入、轉出端用預設帳戶（決策 242），轉入端留空（照舊）                                                                                                                                                                                                          | 兩位 advisor 交流後定案；協調者整理成表         |
| 497 | **API 契約**：`TransactionDraft` 加兩個必填欄位 `accountCandidateIds: string[]`、`toAccountCandidateIds: string[]`。有候選時對應的 `accountId`／`toAccountId` 是 null；沒有候選或已選定時是 `[]`；支出、收入的 `toAccountCandidateIds` 恆為 `[]`。候選只含本次清單的真實帳戶 ID，不重複，至少 2 個。補 `POST /ai/parse-transaction` 的 OpenAPI 回應 DTO（目前沒有）。舊用戶端不認得新欄位只會忽略，但 Web 與 API 仍同版上線                                                                                                                                         | 開發者 12-02（3）同意改 API                     |
| 498 | **邊界**：篩完只剩 1 個就直接選定，候選 `[]`，使用者仍要按 ✓ 才寫入。0 個就留空，草稿顯示「帳戶未提供」（照舊）。條件不明或互相矛盾（例如現金＋台新）得 0 個，不放寬條件、不退回預設帳戶。預設帳戶在候選中不排前面，也不自動選定                                                                                                                                                                                                                                                                                                                                    | 兩位 advisor 交流後定案                         |
| 499 | **轉帳兩端獨立**：轉出、轉入各自依決策 496 處理，不互相排除。同一帳戶可同時出現在兩端的候選。轉入端沒提帳戶不給預設                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 兩位 advisor 交流後定案                         |
| 500 | **提示規則與真實模型驗收**：prompt 新增規則：使用者只說付款方式（刷卡、付現）時一律回 `"?"`＋種類條件，即使某帳戶名稱含該字也不能猜；只說機構或機構＋種類時回 `"?"`＋對應條件；名稱足以選定唯一帳戶時回代號。轉帳不代表銀行帳戶：兩端都只提機構時各回 `"?"`＋機構、種類填 null，即使只有一個帳戶符合也交給後端篩選；明確點名帳戶仍回代號（12-03 加入）。改寫 2q 決策 459 的機構歧義規則。合併前用 dev 的真實模型驗 SC-AC8 的句子。反例「台新信用卡、國泰 Cube 兩張卡，說刷卡」必須兩張都是候選；不過就停下來問開發者是否改送種類（會修訂 2q 決策 459、2s 決策 486） | 開發者 12-02（1）、12-03 轉帳規則；兩位 advisor |
| 501 | **Web 選擇只改畫面狀態**：使用者在草稿上選候選帳戶，只改 AI 草稿的 session 狀態，不寫資料庫。選定後照舊按 ✓ 或「全部確認」才寫入。有候選但未選定的草稿不完整，「全部確認」照舊略過。點草稿開完整記帳表單的流程不變，表單仍列全部帳戶                                                                                                                                                                                                                                                                                                                                | 兩位 advisor；4a 決策 238 不變                  |
| 502 | **沒填機構的帳戶不符合機構條件**：機構條件只看 `institutionId`，不從帳戶名稱猜。需求 B 讓銀行、信用卡都有機構；電子錢包／票證沒填機構時，要靠使用者自己補                                                                                                                                                                                                                                                                                                                                                                                                           | 開發者 12-02（2）                               |
| 503 | **銀行、信用卡機構必填**：種類是 `BANK` 或 `CREDIT_CARD` 的帳戶，`institutionId` 不可為 null。電子錢包／票證仍選填；現金、臨時帳戶仍沒有機構                                                                                                                                                                                                                                                                                                                                                                                                                        | 開發者 12-02 需求 B                             |
| 504 | **必填由 service 依更新後狀態判斷**：DTO 只驗格式與目錄（照 2s）。`create` 依請求判斷；`update` 在既有的 `SELECT … FOR UPDATE` 鎖列之後，依「更新後的種類＋更新後的機構」判斷。缺機構回 400 `INSTITUTION_REQUIRED`（新錯誤碼）。明確帶了不相容的機構仍回 `INSTITUTION_NOT_ALLOWED`（先判斷）                                                                                                                                                                                                                                                                        | 開發者 12-02（4）；兩位 advisor 一致            |
| 505 | **PATCH 改種類**：（1）改成銀行或信用卡、沒帶 `institutionId`：原機構與新種類相容就保留（含停用但相同的代號，2s 決策 479）；不相容或原本沒有 → 400 `INSTITUTION_REQUIRED`，整筆不寫入，要求同一次帶新機構。（2）改成現金、電子錢包／票證：照 2s 決策 478 自動清空不相容的機構。（3）銀行、信用卡帶 `institutionId: null` → 400 `INSTITUTION_REQUIRED`。修訂 2s 決策 478                                                                                                                                                                                             | 開發者 12-02（4）                               |
| 506 | **資料庫約束**：新 migration 加 CHECK `Account_institution_required`：`type` 是 `BANK` 或 `CREDIT_CARD` 時 `institutionId` 不可為 null。migration 只加約束，不改資料；有違規列時 migration 失敗、不套用。dev 目前唯一違規是 BANK「備用帳戶」（0 筆交易）：部署前由協調者經 dev API 幫它補機構（補哪家由開發者決定，§9），部署前再查違規列為 0。直接用 Prisma 或 API 建銀行、信用卡帳戶的測試要補機構                                                                                                                                                                | 開發者 12-02（1）                               |
| 507 | **目錄加「其他」**：shared 目錄最後加一筆 `{ id: 'other', code: null, name: '其他' }`，允許種類：銀行、信用卡；電子錢包／票證不列（§9 第 2 項）。選單裡永遠排最後，不論搜尋排名；輸入「其他」搜得到。不顯示代碼。修訂 2s 決策 473、474                                                                                                                                                                                                                                                                                                                              | 開發者 12-02（2）                               |
| 508 | **「其他」的呈現**：API 回應照常帶 `institutionId: "other"`、`institutionName: "其他"`，編輯表單顯示「其他」。帳戶頁不把不同的「其他」帳戶併成一組，排法和未填機構的帳戶相同，不顯示徽章。AI 清單投影不帶「其他」（帳戶只有 `{code, name}`），篩選時機構條件不會對到它；帳戶仍可靠名稱與種類被辨識                                                                                                                                                                                                                                                                  | 開發者 12-02（2）                               |
| 509 | **OpenAPI 與上線**：`institutionId` 的 `description` 寫明「銀行、信用卡必填」，不用 `oneOf`。錯誤碼 `INSTITUTION_REQUIRED` 加進 shared 與 Web 錯誤訊息表（「請選擇機構。」）。Web 與 API 同一個 PR、同一次部署；手機日後照同規則                                                                                                                                                                                                                                                                                                                                    | 開發者 12-02（4）                               |
| 510 | **一個 PR 交付 A 與 B**：B 讓 A 的機構篩選有完整資料，兩者共用 `institutions.ts` 與帳戶測試資料，分開交付要改兩次同樣的檔案。migration 只加約束，風險集中在部署前的違規檢查                                                                                                                                                                                                                                                                                                                                                                                         | 協調者                                          |

## 4. 結構影響

### 4.1 shared

- `types/ai.ts`：`TransactionDraft` 加 `accountCandidateIds: string[]`、`toAccountCandidateIds: string[]`，註解寫決策 497 的規則。`isDraftComplete` 不變（有候選時帳戶是 null，本來就不完整）。
- `constants/institutions.ts`：
  - 目錄最後加 `other`（決策 507）。
  - `OTHER_INSTITUTION_ID = 'other'`；`INSTITUTION_REQUIRED_TYPES = ['BANK', 'CREDIT_CARD']`；`isInstitutionRequired(type)`。
  - `searchInstitutions`：`other` 永遠排最後（決策 507）。
  - 新函式 `matchesInstitutionText(institutionId, text, accountType)`：依決策 495 判斷帳戶的機構是否對到 AI 給的字樣；`other` 恆為 false。用既有的 `normalizeInstitution`。
- `constants/error-codes.ts`：加 `INSTITUTION_REQUIRED`。
- 受測檔只用 `import type`；改完先跑 `pnpm --filter @ledger/shared build`。

### 4.2 API

**需求 A（`apps/api/src/ai/`）**

- `ai-wire-format.ts`：`AiWireDraft` 與 `AI_WIRE_JSON_SCHEMA` 加 `accountType`、`accountInstitution`、`toAccountType`、`toAccountInstitution`，都必填、可 null。種類用 `enum`，機構字樣限 50 字。
- `anthropic-output-schema.ts`：兩個種類欄位加進固定列舉（4 種加 null），照決策 398 移除 `type`。不產生 `anyOf`、不產生空 `enum`。
- `ai-catalog.ts`：`loadAiCatalog` 多查 `type`，`CatalogAccount` 多 `type`；`buildAiCatalog` 投影仍只送 `{code, name, institution?}`，`other` 不送（決策 508）。prompt 依決策 500 改寫帳戶規則。
- `ai-draft-validation.ts`：抽出純函式（例如 `resolveAccountSlot`）處理決策 496 的 5 種情況與決策 498 的邊界，轉出、轉入各呼叫一次。
- `fake-llm.provider.ts`：假模型能回條件欄位，供 e2e 用。
- 新增 `dto/parse-transaction-response.dto.ts`：`ParseTransactionResponseDto`、`TransactionDraftDto`，完整標註 `@ApiProperty`；controller 加 `@ApiOkResponse`。

**需求 B（`apps/api/src/accounts/`、`prisma/`）**

- 新 migration（例如 `20261204090000_institution_required`）：只有一句 `ALTER TABLE "Account" ADD CONSTRAINT "Account_institution_required" CHECK ("type" IS NULL OR "type" NOT IN ('BANK', 'CREDIT_CARD') OR "institutionId" IS NOT NULL);`。
- `accounts.service.ts`：`create` 與 `update` 依決策 504、505 判斷；`rethrowConstraint` 把新約束的違反對應成 400 `INSTITUTION_REQUIRED`（交錯更新的保險）。
- `dto/account-details.dto.ts`：`institutionId` 的 Swagger `description` 依決策 509。
- 測試資料：直接用 Prisma 建銀行帳戶的 7 個檔（`account-delete-race`、`balance-trend`、`every-entry-account-defaults`、`ledger-merged-transactions`、`ledger-splits`、`statistics-fixtures`、`stats-perf`）與用 API 建銀行、信用卡帳戶的 e2e（`accounts`、`ai-parse`、`balance-trend`、`debt-entry-edit`、`ledger-delete-archive`、`ledger-leave-merge`、`statistics-isolation`、`transactions-new-category`、`transactions` 等）補 `institutionId`。實作時以 grep 列出完整清單，不靠本表。

### 4.3 Web

**需求 A（`apps/web/src/features/ai/`）**

- `ai-session.tsx`：加 `updateDraftAccount(key, field, accountId)`，`field` 是 `accountId` 或 `toAccountId`。只改 session 狀態。
- `AiDraftList.tsx`、`AiDraftList.module.css`：候選按鈕與選擇對話框（W356～W360）。
- `AiDraftSection.tsx`：把 `updateDraftAccount` 接到清單。
- 測試：`AiDraftList.test`、`AiDraftSection.test`、`ai-session.test`、`AiEntry*.test`、`TransactionForm.test`、`TransactionsPage.ai.test` 的草稿 fixture 補兩個新欄位；`e2e/ai-icon-entry.spec.ts` 加候選流程。

**需求 B（`apps/web/src/features/accounts/`）**

- `AccountDialog.tsx`、`InstitutionCombobox.tsx`：必填呈現（W361）、「其他」（W362）。
- `AccountList.tsx`：`other` 不分組、不顯示徽章（W362）。
- `lib/error-messages.ts`：`INSTITUTION_REQUIRED: '請選擇機構。'`。
- 測試與 e2e 建銀行、信用卡帳戶時選機構。

草稿列的樣子（示意，實際視覺由 Codex 設計）：

```text
草稿                                         [全部確認]
┌──────────────────────────────────────────┐
│ 支出  午餐            120                │ ✓(停用) ×
│ 2026-12-02  餐飲  帳戶未提供             │
│ [選擇帳戶]                               │
└──────────────────────────────────────────┘

按「選擇帳戶」：
┌ 選擇帳戶 ──────────────── ✕ ┐
│ 台新 @GoGo 卡                │
│ 國泰 Cube                    │
└──────────────────────────────┘

選定後：
│ 2026-12-02  餐飲  國泰 Cube              │ ✓ ×
│ [選擇帳戶]                               │  ← 仍可改選

轉帳：
│ 轉出帳戶未提供 → 轉入帳戶未提供          │
│ [轉出帳戶] [轉入帳戶]                    │
```

機構欄（銀行、信用卡）：

```text
種類  [ 信用卡                      ▾ ]
機構  [ 請選擇                        ]      ← 未選時「新增」停用
      ┌─────────────────────────────────┐
      │ 004 臺灣銀行                    │
      │ …                               │
      │ 美國運通                        │
      │ 樂天信用卡                      │
      │ 其他                            │  ← 永遠最後
      └─────────────────────────────────┘
```

### 4.4 Web 項目（Codex 設計與實作）

| #    | 項目                                                                                                                                                                                                                                                      | 依據          |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| W356 | **候選按鈕**：草稿有 `accountCandidateIds` 時，在 `button.draft` 外加「選擇帳戶」按鈕；轉帳兩端分別是「轉出帳戶」「轉入帳戶」，只顯示有候選的那端。選定後按鈕仍在，可以改選。介面不加說明文字（記憶「介面文字極簡」）                                     | 決策 493、501 |
| W357 | **選擇對話框**：用既有 `Dialog`，標題同按鈕文字，只列候選帳戶名稱，依 `useAccounts()` 的順序。點一個就選定並關閉對話框。候選 ID 在 `useAccounts()` 對不到名稱就不列；全部對不到就不顯示按鈕                                                               | 決策 497、501 |
| W358 | **轉帳另一端**：轉帳的選擇對話框中，另一端已選的帳戶顯示為停用，不刪除。選一端不自動填另一端                                                                                                                                                              | 決策 499      |
| W359 | **停用時機**：草稿忙碌、正在用表單編輯、被封鎖（`blockedReasons`）、「全部確認」進行中時，候選按鈕停用                                                                                                                                                    | 4a W210～W212 |
| W360 | **小螢幕與鍵盤**：390px 寬時按鈕與對話框不超出畫面；對話框可用鍵盤選擇、Esc 關閉                                                                                                                                                                          | 2s W350       |
| W361 | **機構必填呈現**：種類是銀行、信用卡時，機構輸入框加 `required`、`aria-required="true"`，未選時 placeholder「請選擇」；標籤不加星號或「必填」。未選機構時「新增」「儲存」停用。電子錢包／票證照舊選填。切換到銀行、信用卡時，原機構不相容就清空並停用儲存 | 決策 503、505 |
| W362 | **「其他」**：銀行、信用卡的選單最後一列是「其他」，不顯示代碼。帳戶頁中機構是「其他」的帳戶排法同未填機構的帳戶，不分組、不顯示徽章                                                                                                                      | 決策 507、508 |

## 5. 對既有文件的影響

- `docs/specs/phase-4a-ai-text.md`：決策 242、245、253 與 W210～W212 加註「2t 決策 493～501 延伸」。原文保留。
- `docs/specs/phase-2q-account-types.md`：決策 456、459 與 SC-AT16 加註「由 2t 決策 494、500、503 修訂」。決策 460、461 不變。
- `docs/specs/phase-2s-institution-picker.md`：決策 473、474、478、486 與 SC-IP8 加註「由 2t 決策 505、507、508 修訂」。
- `docs/README.md` spec 索引加 2t 一列。
- `docs/handoff.md` 登記 2t 保留編號與下一個編號（決策 513、W366）。
- `docs/operations/dev-deployment.md`：不改。部署前的違規檢查寫在 plan。

## 6. 界線

- Always：候選只從本次 AI 清單篩；機構比對只用目錄的標準名稱與別名完全相等；條件不合格就 0 個候選；選擇候選只改畫面狀態；必填由 service 在鎖列後判斷；部署前確認違規列為 0；改 shared 後先 build；Web 與 API 同一版上線。
- Ask first：把帳戶種類送給模型；依帳戶名稱猜機構；條件不符時放寬或退回預設帳戶；電子錢包／票證機構必填；「其他」改成可自由輸入名稱；dev 以外的資料修正。
- Never：未經確認就寫入草稿；把帳戶 ID、餘額、種類送給模型；把「其他」送給模型；手動改資料庫補機構（一律經 API）；用 `NOT VALID` 或其他方式略過既有違規列。

## 7. 成功條件

- **SC-AC1**（決策 495、507）：shared 單元測試：`matchesInstitutionText` 對 `cathay` 帳戶：「國泰」「國泰世華」「 國泰世華銀行 」（前後空白）回 true，「國泰人壽」「國」回 false（不做部分比對）；`richart` 對銀行 `taishin` 帳戶 true、信用卡 `taishin` false；「樂天」對 `rakutenbank`（銀行）與 `rakutencard`（信用卡）都 true；`other` 對「其他」回 false；停用項目照常比對（假目錄）。`searchInstitutions` 銀行、信用卡的空字串結果最後一筆是 `other`，輸入「其」時 `other` 仍排在其他符合項目之後；電子錢包／票證不含 `other`。`isInstitutionRequired` 只對 `BANK`、`CREDIT_CARD` 回 true。
- **SC-AC2**（決策 496、498、499）：API 單元測試逐列驗決策 496 的 5 種情況，轉出、轉入各一組；另驗：篩出 1 個直接選定且候選 `[]`；篩出 0 個留空；現金＋台新得 0 個；種類條件不是 4 種之一得 0 個；預設帳戶在候選中不在第一位時順序不變、也不自動選定；轉入端 `null` 不給預設；兩端可篩出同一帳戶。
- **SC-AC3**（決策 495、497、502、508）：API 單元測試：候選不含臨時帳戶、他人帳戶、沒有機構的帳戶（機構條件時）、`other` 帳戶（機構條件時）；只有種類條件時 `other` 帳戶照常列入；候選 ID 不重複；支出、收入的 `toAccountCandidateIds` 恆為 `[]`；模型多帶的欄位不出現在回應。
- **SC-AC4**（決策 494、508）：`ai-catalog.spec.ts`：投影不含種類；`other` 帳戶只有 `{code, name}`；prompt 含決策 500 的付款方式規則。`anthropic-output-schema.spec.ts`：兩個種類欄位是 4 種加 null 的列舉、沒有 `type`；整份 schema 沒有 `anyOf` 與空 `enum`。
- **SC-AC5**（決策 497）：API e2e（`ai-parse`、`ai-parse-isolation`、`ai-haiku-isolation`）：假模型回「`"?"`＋信用卡」時，回應的 `accountCandidateIds` 正好是本人兩張信用卡，不含共用帳本其他成員的信用卡；每筆草稿都有兩個新欄位；OpenAPI 文件含回應 DTO 的兩個欄位。既有斷言照舊。
- **SC-AC6**（決策 503、504、505、509）：API e2e：`POST /accounts` 銀行、信用卡不帶機構或帶 null 回 400 `INSTITUTION_REQUIRED`，沒有新增帳戶；電子錢包不帶機構回 201；銀行帶 `other` 回 201，回應 `institutionName: "其他"`；電子錢包帶 `other` 回 400 `INSTITUTION_NOT_ALLOWED`；信用卡帶 `post` 仍回 `INSTITUTION_NOT_ALLOWED`。PATCH 逐列：電子錢包（無機構）改銀行回 400、讀回不變；同次帶 `taishin` 成功；銀行（`post`）改信用卡回 400；銀行（`taishin`）改信用卡保留；銀行改電子錢包清空；銀行帶 null 回 400；只改名稱成功。
- **SC-AC7**（決策 506）：本機驗 migration：暫時資料庫套到前一個 migration，放入 1 個沒有機構的銀行帳戶，套新 migration 失敗且約束不存在；補上機構後再套成功。直接用 SQL 寫入「銀行沒有機構」「信用卡沒有機構」被 CHECK 拒絕；「電子錢包沒有機構」「臨時帳戶」通過。驗完刪除暫時資料庫，證據寫進 PR，不加進 CI。
- **SC-AC8**（決策 500）：真實模型驗收（協調者，合併前）：用 dev 的模型設定，在暫時埠以暫時資料庫啟動分支 API，以測試帳號只呼叫 parse，不寫交易，驗完刪除暫時資料庫。帳戶：台新信用卡（`taishin`）、國泰 Cube（`cathay`，信用卡）、國泰活存（`cathay`，銀行）、現金。句子與預期：「刷卡 120 午餐」→ 兩張信用卡是候選；「國泰信用卡 300 晚餐」→ 直接選定國泰 Cube；「用國泰付 300」→ 國泰 Cube、國泰活存是候選；「Cube 刷 200」→ 選定國泰 Cube；「付現 50 早餐」→ 選定現金；「從國泰轉 1000 到台新」→ 轉出候選是兩個國泰帳戶，轉入選定台新信用卡；「從台新轉 1000 到國泰」→ 轉出選定台新信用卡，轉入候選是兩個國泰帳戶；「從國泰活存轉 500 到現金」→ 轉出選定國泰活存，轉入選定現金（後兩句 12-03 加入，確認模型不是只照範例回答）。每句跑 3 次，記錄每次結果。反例（第 1 句）任何一次不符就停下來問開發者。結果寫進 plan，不含金鑰。
- **SC-AC9**（W356～W359、決策 501）：Web 元件測試：有候選時出現「選擇帳戶」，對話框只列候選名稱；點選後草稿顯示該帳戶、✓ 可按，沒有發出任何 API 寫入；轉帳兩端按鈕分開，另一端已選的帳戶停用；對不到名稱的候選不列；忙碌、編輯中、封鎖時按鈕停用；「全部確認」略過未選定的草稿。
- **SC-AC10**（W361、W362）：Web 元件測試：銀行、信用卡未選機構時「新增」停用，輸入框有 `required` 與 `aria-required="true"`；電子錢包未選時可新增；選單最後一列是「其他」；帳戶頁兩個 `other` 銀行帳戶不併組、不顯示徽章；錯誤碼 `INSTITUTION_REQUIRED` 顯示「請選擇機構。」。
- **SC-AC11**：Web e2e：（1）AI 記帳：假模型回兩個信用卡候選，選其中一張後按 ✓，交易寫入該帳戶。（2）新增銀行帳戶不選機構時無法新增，選「其他」後新增成功。
- **SC-AC12**（W356～W362）：附淺色、深色 × 1280、390 截圖（不進版控）：草稿列候選按鈕與選擇對話框、銀行機構欄未選狀態。合併前開發者在預覽環境操作。
- **SC-AC13**（決策 506）：部署前在 `ledger_dev` 唯讀查銀行、信用卡沒有機構的帳戶數為 0；「備用帳戶」已經由 API 補上開發者指定的機構。
- **SC-AC14**：`pnpm format:check`（本次檔案）、`lint`、`typecheck`、`test`、build、API e2e、Web e2e 全部通過。

## 8. 測試策略

- **shared 單元**（Node 測試，受測檔只用 `import type`）：SC-AC1。
- **API 單元**：`ai-draft-validation.spec.ts`（SC-AC2、SC-AC3）；`ai-catalog.spec.ts`、`anthropic-output-schema.spec.ts`（SC-AC4）；`accounts.service.spec.ts` 的必填判斷。
- **API e2e**：SC-AC5、SC-AC6；補既有測試資料的機構。
- **migration**：本機手動驗 SC-AC7。
- **真實模型**：協調者手動驗 SC-AC8。不加進 CI，因為 CI 用假模型。
- **Web 元件測試**：SC-AC9、SC-AC10。Web 單元測試用 `--maxWorkers=4`。
- **Web e2e**：SC-AC11。

## 9. 待決

1. **「備用帳戶」補哪家機構**：已定案，國泰世華（開發者 12-03 選定，並在 dev 網頁自己改好）。
2. **「其他」是否也列在電子錢包／票證**：已定案，不列（開發者 12-03 核可 spec 原寫法）。理由：電子錢包／票證機構選填，清單外直接留空即可，不必有兩種「沒有對應機構」的寫法。

## 10. 核可紀錄

- 開發者 2026-12-02 提出需求 A、B（原話見開頭）。
- 需求 A：開發者 12-02 拍板 3 項：（1）先不把帳戶種類送給 AI，真實模型實測不過再問；（2）沒填機構的帳戶不符合機構條件，靠設定機構解決，不用名稱猜；（3）同意改 API。advisor run `run_b871f6e0b19d`（Codex、Gemini）交流後定案決策 494～501 的設計。
- 需求 B：advisor（Codex `task_d3c955a8777f`、Gemini `task_a885e5067e32`）各自建議；CHECK 時機、清單外機構、必填呈現 3 點分歧交流後仍不一致，交開發者。開發者 12-02 拍板 4 項：（1）這次就加 CHECK，「備用帳戶」部署前補機構；（2）目錄加「其他」；（3）標籤不加標記、`required`＋placeholder「請選擇」、未選停用儲存；（4）同意 API 變更與新錯誤碼。
- 開發者 2026-12-03 核可 spec、plan、todo。§9 第 2 項照原寫法定案（電子錢包／票證不列「其他」）；第 1 項在 T6 部署前問。
- 開發者 2026-12-03 選定「備用帳戶」機構為國泰世華，並在 dev 網頁改好；部署前唯讀查違規 0 筆（SC-AC13）。
- 開發者 2026-12-03 選擇不預覽，直接合併部署。SC-AC12 的「合併前開發者在預覽環境操作」沒有執行；截圖已由協調者逐張看過。驗收結果記在歸檔計畫。

# 2q 帳戶種類、機構、銀行帳號末碼與信用卡結帳日、繳款日：todo

依據 [spec 2q](../docs/specs/phase-2q-account-types.md) 與 [plan](account-types-plan.md)。每項完成後勾選並填驗收證據。

- [x] **T0 文件（協調者）**：spec、plan、todo；`docs/README.md` 規格表加 2q；2c 決策 5 與 §8 加註；4a 決策 253 加註；`docs/operations/test-environment.md` 登記 `account-types` → `ledger_account_types_test`；`docs/handoff/account-types.md`。
  - 驗收：diff 只含 `docs/`、`tasks/`；本次檔案 `prettier --check` 通過。
- [x] **T1 shared 契約（協調者）**：`AccountType`、`ACCOUNT_TYPES`、`CreditCardDetails`；`Account`、`CreateAccountRequest`、`UpdateAccountRequest` 新欄位 `type`、`creditCard`、`institution`、`bankAccountLastDigits`（spec §4.3）；末碼格式常數；錯誤碼 `CREDIT_CARD_DETAILS_NOT_ALLOWED`、`INSTITUTION_NOT_ALLOWED`、`BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`；`DEFAULT_ACCOUNTS` 帶種類。
  - 驗收：`pnpm --filter @ledger/shared build`、shared 測試通過；在 shared 測試檔只用 `import type`。
  - 證據（11-30）：shared build 成功；shared 測試 161 個全過。API typecheck 在 T3 前會因 `DEFAULT_ACCOUNTS` 改成物件而失敗，由 T3 修正。
- [x] **T2 先寫失敗的 API e2e（協調者）**：SC-AT1～AT7、AT13、AT14、AT17 每條路徑，含 8 個 CHECK 約束的 `$executeRaw`、臨時帳戶 409、他人帳戶 404。
  - 驗收：在 T3 之前對 `ledger_account_types_test` 執行，記錄失敗的測試數與原因（缺欄位或缺約束，而不是測試本身寫錯）。
  - 證據（2026-11-30）：`apps/api/test/account-types.e2e-spec.ts` 共 92 個測試，72 個失敗、20 個通過。連線目標印出為 `ledger_account_types_test`（第一次執行時由 `migrate deploy` 建立）。
  - 前提：T1 把 `DEFAULT_ACCOUNTS` 改成物件後，`auth.service.ts:84` 在執行時把物件當名稱，註冊失敗，全套 69 個檔案都紅。為了看到真正的失敗原因，跑測試時暫時把該行改成 `({ name }) =>`，跑完已還原、沒有提交；正式修正屬 T3。
  - 失敗原因：15 個 CHECK 測試回 `42703 column "type"／"institution"／"bankAccountLastDigits"／"paymentDueDay" does not exist`，或建立帳戶前置步驟失敗；其餘是帶 `type` 等新欄位的請求被 `forbidNonWhitelisted` 回 400、缺 `type` 仍回 201、新錯誤碼不存在、臨時帳戶 PATCH 新欄位回 400 而非 409。沒有發現測試本身寫錯。
  - 現在就通過的 20 個是「拒絕」類測試：無效種類 2、無效信用卡日期 7、無效機構 4、無效末碼 7。它們現在通過只因為未知欄位一律被擋；T3 後必須仍然通過，且原因變成格式驗證。
  - 同一次全套執行另有 `accounts.e2e-spec.ts` SC-C1 失敗（用 `DEFAULT_ACCOUNTS` 比名稱），屬 T3「既有測試補 `type`」範圍。
- [ ] **T3 後端實作（backend worker）**：schema 與 migration（spec §4.1、§4.2）；`CreateAccountDto`、`UpdateAccountDto` 與巢狀 DTO；`AccountsService` 的 create、update 規則與 CHECK 違反轉換；`auth.service.ts` 註冊種子；既有 API 測試補 `type`；SC-AT8 migration 驗證；OpenAPI 註解；`ai-catalog.ts` 依決策 459 投影機構並加 prompt 規則、依決策 461 不選末碼，`ai-catalog.spec.ts` 涵蓋 SC-AT16 與 AT17 的 AI 部分；末碼驗證訊息不回顯輸入值。
  - 驗收：T2 測試全部通過且斷言未改；`pnpm --filter @ledger/api test`、API e2e 全綠；SC-AT9 既有餘額與轉帳測試的數值斷言未改；回報實際連線的測試資料庫名稱。
- [ ] **T4 後端驗收（協調者）**：逐行讀 migration SQL、DTO、service、種子；自己重跑 API 單元、隔離測試、API e2e；確認 OpenAPI 含 enum、`institution`、`bankAccountLastDigits` 與巢狀 schema；讀 `ai-catalog.ts` 確認只投影 `{code, name, institution}`；搜尋 log 與錯誤訊息沒有帶出末碼。
  - 驗收：記錄重跑的 commit、測試數；列出審查發現與修正。
- [ ] **T5 Web 實作（Codex）**：先交 W333 分段、分組 2～3 個方案的截圖給開發者選；選定後實作 W331～W335；元件測試（含 SC-AT15、AT18）；`apps/web/e2e/api.ts` 的 `createAccount` 與所有呼叫補 `type`；新增 SC-AT10 的帳戶頁 e2e。
  - 驗收：開發者選定方案的紀錄；首頁帳戶列、記帳下拉選單的既有測試未改且通過（SC-AT11）。
- [ ] **T6 全套驗證與截圖（Codex）**：`pnpm format:check`（本次檔案）、`lint`、`typecheck`、`test`、build、API e2e、Web e2e；淺深 × 1280／390 共 4 張帳戶頁截圖（含同一機構 2 個銀行帳戶與 1 張信用卡），放 `docs/artifacts/account-types/`（不進版控）。
  - 驗收：各指令的通過數；4 張截圖路徑。
- [ ] **T7 協調者驗收與 PR**：讀完整 `git status`、`git diff`；自己重跑 typecheck、lint、單元、隔離測試、API e2e、Web e2e；逐張看截圖；用 pr skill 開 PR；CI 全綠。
  - 驗收：PR 連結、重跑的 commit 與測試數、CI run 編號。
- [ ] **T8 收尾**：開發者看截圖後 squash merge；plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫；通知 main API 契約已變更。
  - 驗收：合併 commit、清理清單。
- [ ] **T9 部署 dev**：取得開發者明確授權、先通知 main 後，清空 `ledger_dev`，依部署手冊從 main 工作區部署。
  - 驗收：授權紀錄；部署後新註冊帳號只有「現金（現金、機構空白）」與臨時帳戶。

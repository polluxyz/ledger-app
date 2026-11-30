# account-types 工作區交接

## 2026-11-30 協調者交接（2q 帳戶種類：已核可，實作中）

### 現況

- 分支 `feature/account-types`，起點 `d35fc13`。
- [spec 2q](../specs/phase-2q-account-types.md)、[plan](../../tasks/account-types-plan.md)、[todo](../../tasks/account-types-todo.md) 開發者 11-30 核可（含 schema、API 改動、機構欄位與銀行帳號末碼）。
- 編號：main 分配決策 443～462、W331～W340、前綴 `SC-AT`。spec 用到決策 443～461、W331～W335、SC-AT1～AT18。下一個可用：決策 462、W336、SC-AT19。
- 測試資料庫：`ledger_account_types_test`（見 `docs/operations/test-environment.md`）。

### 下一步

1. T1、T2 已完成（兩個 env 檔已指 `ledger_account_types_test`；T2 的 92 個 e2e 有 72 個失敗，原因記在 todo）。
2. 派 T3 給 backend Codex worker，在本工作區作業；完成後協調者做 T4 驗收。

### 開發者決定紀錄

- 11-30：4 種種類（現金、銀行、信用卡、電子錢包／票證，enum `STORED_VALUE`），不設「其他」；只有臨時帳戶沒有種類。
- 11-30：結帳日、繳款日為每月固定日；只存、只顯示；帳單提醒與自動扣款不做。
- 11-30：電子錢包／票證指有自己預存餘額的錢包或卡片（街口、悠遊付錢包、悠遊卡、一卡通）；綁卡付款記在那張卡上。實體悠遊卡屬電子票證、不算行動支付，因此不用「行動支付」。
- 11-30：首頁不變，種類只在帳戶頁與表單顯示；註冊的「現金」種類為現金。
- 11-30：綁在電子錢包上的銀行子帳戶（街口綁的台新街利存）歸銀行，建議命名「街口（街利存）」讓 AI 對得到（決策 449）。
- 11-30：銀行、信用卡、電子錢包／票證可選填機構；帳戶頁依「種類 → 機構」分組，不顯示小計；AI 多送非空機構名稱，多個候選時回 `?`（決策 456～459）。
- 11-30：銀行帳戶可選填帳號末 5～6 碼（`bankAccountLastDigits`），只存、只在帳戶頁與表單顯示，不送 AI、不進 log；Web 不設 `maxLength`，超長提示不截斷（決策 460、461）。
- 11-30：dev 資料全是測試資料，部署時可以清空 `ledger_dev`；清空前再問一次並先通知 main。

### 已清理

- 11-30：advisor dispatch Codex `ctx_64cd30e92b56`、Gemini `ctx_97d1e49592a8`（run `run_254989f4a256`）已釋放，逐字稿已保存。
- 11-30：名稱徵詢 run `run_73d76e424513` 的 Codex `ctx_6f4cd1e008ed`／`ctx_c81847469eee`、Gemini `ctx_ad1df1345303`／`ctx_3d48ca658356` 已釋放（`ctx_ad1df1345303` 回報 retained，原因是擁有權移轉給後續 dispatch，後續已釋放）。
- 11-30：機構徵詢 run `run_5b0dfbc3b990` 的 Codex `ctx_fef164a304d8`／`ctx_0e1b055f16c9`／`ctx_cc8f6d4e80ad`、Gemini `ctx_a8b6f8e0d746`／`ctx_437164f6ff8e` 已釋放（前段回報 retained 均因擁有權移轉，最後一段已釋放）。
- 11-30：末碼徵詢 run `run_b3c4cc9603f6` 的 Codex `ctx_cbe8aa191464`／`ctx_b3811c6cff9c`、Gemini `ctx_8c7c88b8d7ed`／`ctx_9fb7e818fd9f` 已釋放（第 2 輪是同一終端機的 follow-up，釋放後終端機已關閉）。

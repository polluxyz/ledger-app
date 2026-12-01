# account-types 工作區交接

## 2026-12-01 協調者交接（2q 帳戶種類：PR #255 CI 全綠，待開發者看截圖後合併）

### 現況

- 分支 `feature/account-types`，起點 `d35fc13`。[PR #255](https://github.com/polluxyz/ledger-app/pull/255) 已開；head `df3c97b`（含 main `9d3ea2f` 的 update-branch）CI 3 項全過（run `46544054443`）。本交接 commit 推上後會重跑 CI，合併前確認最新 head 全綠。
- 沒有執行中的 worker、沒有未讀訊息。最後綁定的 Run 是 `run_e63e285e90f4`（task `task_5627ebd006ec` 已完成，worker 已釋放）。
- [spec 2q](../specs/phase-2q-account-types.md)、[plan](../../tasks/account-types-plan.md)、[todo](../../tasks/account-types-todo.md) 開發者 11-30 核可（含 schema、API 改動、機構欄位與銀行帳號末碼）。
- 編號：main 分配決策 443～462、W331～W340、前綴 `SC-AT`。spec 用到決策 443～461、W331～W335、SC-AT1～AT18。下一個可用：決策 462、W336、SC-AT19。
- 測試資料庫：`ledger_account_types_test`（見 `docs/operations/test-environment.md`）。

### 下一步

1. T1～T4 已完成（後端 commit `a560537` 與 T4 修正；證據記在 todo）。
2. T5a 已完成（Codex 交 A、B 兩案截圖）；開發者 12-01 選 A＋修正（spec W333）。
3. T5b＋T6 已完成（Codex commit `64a7819`）；T7 協調者驗收完成：重跑全綠、4 張截圖看過、PR 已開、CI 全綠（證據在 todo T5～T7）。
4. **待開發者**：看 `docs/artifacts/account-types/final/{light,dark}-{1280,390}.png`（本機、不進版控），同意後才 squash merge。
5. 合併後做 T8：todo T7 補 PR 與 CI run 編號；plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；`docs/handoff.md` 索引列更新；清測試資料庫 `ledger_account_types_test`；通知 main「API 契約已變更（`POST /accounts` 必填 `type`）」。歸檔可照 3l 的做法另開收尾 PR。
6. T9 部署 dev：需開發者另外明確同意清空 `ledger_dev`，並先通知 main；再依部署手冊從 main 工作區部署。

### 未驗證與已知問題

- 手機 390px 帳戶名稱與信用卡日期會在詞中換行（「繳／款日」）。手機版面暫定，記在 plan「未處理」，不擋合併。
- 部署後的實際畫面尚未驗證（T9 後確認新註冊只有「現金（現金、機構空白）」與臨時帳戶）。

### 開發者決定紀錄

- 11-30：4 種種類（現金、銀行、信用卡、電子錢包／票證，enum `STORED_VALUE`），不設「其他」；只有臨時帳戶沒有種類。
- 11-30：結帳日、繳款日為每月固定日；只存、只顯示；帳單提醒與自動扣款不做。
- 11-30：電子錢包／票證指有自己預存餘額的錢包或卡片（街口、悠遊付錢包、悠遊卡、一卡通）；綁卡付款記在那張卡上。實體悠遊卡屬電子票證、不算行動支付，因此不用「行動支付」。
- 11-30：首頁不變，種類只在帳戶頁與表單顯示；註冊的「現金」種類為現金。
- 11-30：綁在電子錢包上的銀行子帳戶（街口綁的台新街利存）歸銀行，建議命名「街口（街利存）」讓 AI 對得到（決策 449）。
- 11-30：銀行、信用卡、電子錢包／票證可選填機構；帳戶頁依「種類 → 機構」分組，不顯示小計；AI 多送非空機構名稱，多個候選時回 `?`（決策 456～459）。
- 11-30：銀行帳戶可選填帳號末 5～6 碼（`bankAccountLastDigits`），只存、只在帳戶頁與表單顯示，不送 AI、不進 log；Web 不設 `maxLength`，超長提示不截斷（決策 460、461）。
- 12-01：帳戶頁選方案 A（種類卡片），卡內各組 8px 無陰影間隔、有機構的組加中性色左線、未填機構的帳戶不加線（advisor run `run_ac42efec9010` 3 輪一致）。
- 11-30：dev 資料全是測試資料，部署時可以清空 `ledger_dev`；清空前再問一次並先通知 main。

### 已清理

- 11-30：advisor dispatch Codex `ctx_64cd30e92b56`、Gemini `ctx_97d1e49592a8`（run `run_254989f4a256`）已釋放，逐字稿已保存。
- 11-30：名稱徵詢 run `run_73d76e424513` 的 Codex `ctx_6f4cd1e008ed`／`ctx_c81847469eee`、Gemini `ctx_ad1df1345303`／`ctx_3d48ca658356` 已釋放（`ctx_ad1df1345303` 回報 retained，原因是擁有權移轉給後續 dispatch，後續已釋放）。
- 11-30：機構徵詢 run `run_5b0dfbc3b990` 的 Codex `ctx_fef164a304d8`／`ctx_0e1b055f16c9`／`ctx_cc8f6d4e80ad`、Gemini `ctx_a8b6f8e0d746`／`ctx_437164f6ff8e` 已釋放（前段回報 retained 均因擁有權移轉，最後一段已釋放）。
- 11-30：末碼徵詢 run `run_b3c4cc9603f6` 的 Codex `ctx_cbe8aa191464`／`ctx_b3811c6cff9c`、Gemini `ctx_8c7c88b8d7ed`／`ctx_9fb7e818fd9f` 已釋放（第 2 輪是同一終端機的 follow-up，釋放後終端機已關閉）。
- 11-30：T3 backend worker `ctx_1b0544d1b5e9`（run `run_9456ac414a8b`）已釋放，逐字稿已保存。
- 12-01：T5a worker `ctx_07be3c632425`（run `run_81aa94e0d55c`）、W333 advisor Codex `ctx_3403bbc00434`／`ctx_72fbf5e5727e`／`ctx_153da2c35dfd`、Gemini `ctx_23d3ca23211c`／`ctx_f62013f7a81e`／`ctx_2c2bd095aa15`（run `run_ac42efec9010`）已釋放（同一終端機的 follow-up，最後一段釋放後終端機已關閉）。
- 12-01：T5b＋T6 worker `ctx_27460fb71e77`（run `run_e63e285e90f4`）已釋放，逐字稿已保存。

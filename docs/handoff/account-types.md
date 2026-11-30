# account-types 工作區交接

## 2026-11-30 協調者交接（2q 帳戶種類：規劃中）

### 現況

- 分支 `feature/account-types`，起點 `d35fc13`。
- [spec 2q](../specs/phase-2q-account-types.md)、[plan](../../tasks/account-types-plan.md)、[todo](../../tasks/account-types-todo.md) 已寫好，待開發者核可。
- 編號：main 分配決策 443～462、W331～W340、前綴 `SC-AT`。spec 用到決策 443～455、W331～W333、SC-AT1～AT12。下一個可用：決策 456、W334。
- 測試資料庫：`ledger_account_types_test`（見 `docs/operations/test-environment.md`）。

### 下一步

1. 開發者核可 spec、plan、todo，並回覆 spec §9 的名稱問題。
2. 依 todo 從 T1 開始執行。

### 開發者決定紀錄

- 11-30：4 種種類（現金、銀行、信用卡、行動支付），不設「其他」；只有臨時帳戶沒有種類。
- 11-30：結帳日、繳款日為每月固定日；只存、只顯示；帳單提醒與自動扣款不做。
- 11-30：行動支付指有餘額的錢包；綁卡付款記在那張卡上；悠遊卡、一卡通也歸行動支付。
- 11-30：首頁不變，種類只在帳戶頁與表單顯示；註冊的「現金」種類為現金。
- 11-30：dev 資料全是測試資料，部署時可以清空 `ledger_dev`；清空前再問一次並先通知 main。

### 已清理

- 11-30：advisor dispatch Codex `ctx_64cd30e92b56`、Gemini `ctx_97d1e49592a8`（run `run_254989f4a256`）已釋放，逐字稿已保存。

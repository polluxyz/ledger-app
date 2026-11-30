# account-types 工作區交接

## 2026-11-30 協調者交接（2q 帳戶種類：規劃中）

### 現況

- 分支 `feature/account-types`，起點 `d35fc13`。
- [spec 2q](../specs/phase-2q-account-types.md)、[plan](../../tasks/account-types-plan.md)、[todo](../../tasks/account-types-todo.md) 已寫好，待開發者核可。
- 編號：main 分配決策 443～462、W331～W340、前綴 `SC-AT`。spec 用到決策 443～455、W331～W333、SC-AT1～AT12。下一個可用：決策 456、W334。
- 測試資料庫：`ledger_account_types_test`（見 `docs/operations/test-environment.md`）。

### 下一步

1. 「同一家銀行多個子帳戶」：advisor 3 輪後一致（run `run_5b0dfbc3b990`）——2q 加選填 `institution`、帳戶頁「種類 → 機構」分組、只列本人用過的機構值、不顯示小計、AI catalog 投影非空機構並在多個候選時回 `?`、CHECK 寫成 `("type" IS NOT NULL AND "type" <> 'CASH') OR "institution" IS NULL`、空字串回 400。等開發者核可（會改決策 452、W333、§6 與 4a 決策 253 的外送資料邊界）；核可後新增決策 456 起、W334 起。
2. 開發者核可 spec、plan、todo。
3. 依 todo 從 T1 開始執行。

### 開發者決定紀錄

- 11-30：4 種種類（現金、銀行、信用卡、電子錢包／票證，enum `STORED_VALUE`），不設「其他」；只有臨時帳戶沒有種類。
- 11-30：結帳日、繳款日為每月固定日；只存、只顯示；帳單提醒與自動扣款不做。
- 11-30：電子錢包／票證指有自己預存餘額的錢包或卡片（街口、悠遊付錢包、悠遊卡、一卡通）；綁卡付款記在那張卡上。實體悠遊卡屬電子票證、不算行動支付，因此不用「行動支付」。
- 11-30：首頁不變，種類只在帳戶頁與表單顯示；註冊的「現金」種類為現金。
- 11-30：綁在電子錢包上的銀行子帳戶（街口綁的台新街利存）歸銀行，建議命名「街口（街利存）」讓 AI 對得到（決策 449）。
- 11-30：dev 資料全是測試資料，部署時可以清空 `ledger_dev`；清空前再問一次並先通知 main。

### 已清理

- 11-30：advisor dispatch Codex `ctx_64cd30e92b56`、Gemini `ctx_97d1e49592a8`（run `run_254989f4a256`）已釋放，逐字稿已保存。
- 11-30：名稱徵詢 run `run_73d76e424513` 的 Codex `ctx_6f4cd1e008ed`／`ctx_c81847469eee`、Gemini `ctx_ad1df1345303`／`ctx_3d48ca658356` 已釋放（`ctx_ad1df1345303` 回報 retained，原因是擁有權移轉給後續 dispatch，後續已釋放）。
- 11-30：機構徵詢 run `run_5b0dfbc3b990` 的 Codex `ctx_fef164a304d8`／`ctx_0e1b055f16c9`／`ctx_cc8f6d4e80ad`、Gemini `ctx_a8b6f8e0d746`／`ctx_437164f6ff8e` 已釋放（前段回報 retained 均因擁有權移轉，最後一段已釋放）。

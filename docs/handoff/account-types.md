# account-types 工作區交接

## 2026-12-01 協調者交接（2q 已合併並部署 dev；2r PR #259 預覽後待改 logo）

### 現況

- 2q [PR #255](https://github.com/polluxyz/ledger-app/pull/255) 已 squash merge 為 `544cf3f`；最終 head `5da4c7d` CI 3 項全過（run `46559455450`）。收尾 PR #256 合併為 `f7cb7db`。
- [spec 2q](../specs/phase-2q-account-types.md) 狀態「已完成」；[plan](../../tasks/archive/account-types-plan.md)、[todo](../../tasks/archive/account-types-todo.md) 已歸檔。T9 部署 dev 已完成（`ledger_dev` 已清空重建，證據見 todo T9）。
- 開發者在 dev 看過帳戶頁後，要求帳戶頁不顯示信用卡結帳日、繳款日（PR #257，`956c0de`）與銀行末碼（PR #258，`df422ec`）。兩者都只在表單看得到。
- 本工作區沒有執行中的 worker。
- main 現在的位址是 `orca_session_id:5472af3a-e8b1-4b4a-b175-d7d0a3ebcd61`。main 以 `msg_90936c85deaf` 分配 logo 編號：決策 463～472、W341～W345、前綴 `SC-IL`（已登記在 `docs/handoff.md`）。
- 編號：2q 用到決策 443～461、W331～W335、SC-AT1～AT18，剩決策 462、W336～W340。2r spec 草稿用到決策 463～470、W341～W342、SC-IL1～IL9。
- 測試資料庫 `ledger_account_types_test`：PR #258 合併後刪除；2r 的 e2e 已重建，T7 再刪。
- dev 測試資料（12-01，開發者要求）：經 API 寫進 `ledger_dev`，不進 repo。test@a.com 有銀行、信用卡、電子錢包各數個帳戶，個人帳本 103 筆（09-03～12-01，含 4 筆借貸）；與 test2 共用「家庭」帳本 25 筆含分帳。腳本在本機 `%TEMP%/ledger-seed/`；dev 清空後要重跑。

### 2r 現況（12-01 晚）

- 分支 `feature/institution-logos`，[PR #259](https://github.com/polluxyz/ledger-app/pull/259) 未合併。程式 commit `e47811b`（shared）、`b11a3f8`（Web）；`88e938d` CI 3 項全過（run `46642759443`）。
- T1～T4 完成，證據在 [todo](../../tasks/institution-logos-todo.md)；偏離記在 [plan](../../tasks/institution-logos-plan.md)「實作紀錄」。
- T5 預覽已做：開發者在本工作區用 `dev:family` 看帳戶頁，判定「超怪」，不能合併。
- 本工作區 `apps/web/src/features/accounts/institution-logos/local/`（被 git 忽略）有 26 個圖檔與 `SOURCES.md`，缺 esun、bot、chb、ubot、rakutencard。換 session 不會遺失，但不在 PR 裡。
- 主工作區 Vite 已重開（`pnpm --filter @ledger/web dev`，PowerShell 另開最小化視窗）；dev API 3000 沒動。
- Orca run `run_5325b15904d0` 的 worker 全部 exited、terminal 已 released；沒有待回覆訊息。

### 預覽問題（開發者 12-01 回饋）

- 台新徽章幾乎空白：`taishin.png`（672×80）是白色文字 logo，淺底上看不見。協調者驗收 T2 時只抓到 jkopay 白色版，漏了台新。
- 國泰顯示整條「樹＋國泰世華」橫式 logo，縮到 24px 只剩小綠點與看不清的字。第一銀行、兆豐、新光、星展等橫式 logo 也一樣。
- 開發者要的是**圖形標誌**：台新是紅色 S 形符號，國泰是一棵綠樹。原話：「這才叫 logo」。
- 開發者附的台新圖來自 Wikipedia。spec 決策 468 禁用 Wikipedia；改來源規則前要先問。

### 下一步

1. 先和開發者確認做法，再改 spec 2r（決策 468、470、§4.5、SC-IL7）：
   - 「logo」改定義為機構的圖形標誌（symbol），不用含文字的橫式 logo。
   - 來源：維持只用官網與官方品牌頁，或放寬（例如官方 App 圖示）。放寬到 Wikipedia 要開發者明說。
   - 官方只有橫式 SVG 時，可否只改 `viewBox` 裁出符號部分。決策 470 只禁改顏色，沒定義裁切。
   - 白色版一律不收；官方只有白色版時記為缺少。
2. 照新規則派 worker 重抓 31 個代號到 `local/`，先清掉舊檔。協調者用 Read 逐張看圖再驗收，不只看尺寸與安全檢查。
3. 程式預期不用改（徽章已是 24px 等比例置中）。spec 改了徽章規則才動程式。
4. 再預覽：停主工作區 Vite（`taskkill /T /F` 該 pnpm 程序樹）→ 本工作區 `pnpm --filter @ledger/web dev:family --port 5173 --strictPort` → 開發者看 → 停掉並重開主工作區 Vite。API 的 `CORS_ORIGIN` 只允許 5173，預覽必須用 5173。
5. 通過後照 todo T5～T7：squash merge、`local/` 搬到主工作區、歸檔、刪測試資料庫 `ledger_account_types_test`。

### 未驗證與已知問題

- 手機 390px 帳戶名稱會在詞中換行（例如「儲蓄／帳戶」）。信用卡日期已不顯示。手機版面暫定，記在 plan「未處理」。
- 部署後已用 API 確認新註冊只有「現金」與臨時帳戶；開發者已在 dev 看過帳戶頁。

### 開發者決定紀錄

- 11-30：4 種種類（現金、銀行、信用卡、電子錢包／票證，enum `STORED_VALUE`），不設「其他」；只有臨時帳戶沒有種類。
- 11-30：結帳日、繳款日為每月固定日；只存、只顯示；帳單提醒與自動扣款不做。
- 11-30：電子錢包／票證指有自己預存餘額的錢包或卡片（街口、悠遊付錢包、悠遊卡、一卡通）；綁卡付款記在那張卡上。實體悠遊卡屬電子票證、不算行動支付，因此不用「行動支付」。
- 11-30：首頁不變，種類只在帳戶頁與表單顯示；註冊的「現金」種類為現金。
- 11-30：綁在電子錢包上的銀行子帳戶（街口綁的台新街利存）歸銀行，建議命名「街口（街利存）」讓 AI 對得到（決策 449）。
- 11-30：銀行、信用卡、電子錢包／票證可選填機構；帳戶頁依「種類 → 機構」分組，不顯示小計；AI 多送非空機構名稱，多個候選時回 `?`（決策 456～459）。
- 11-30：銀行帳戶可選填帳號末 5～6 碼（`bankAccountLastDigits`），只存、只在表單顯示（12-01 起帳戶頁不顯示），不送 AI、不進 log；Web 不設 `maxLength`，超長提示不截斷（決策 460、461）。
- 12-01：帳戶頁選方案 A（種類卡片），卡內各組 8px 無陰影間隔、有機構的組加中性色左線、未填機構的帳戶不加線（advisor run `run_ac42efec9010` 3 輪一致）。
- 11-30：dev 資料全是測試資料，部署時可以清空 `ledger_dev`；清空前再問一次並先通知 main。
- 12-01：看 PR 截圖後要求移除機構組左側縮排（commit `dc33564`，spec W333 已改）；帳戶頁照此版合併。
- 12-01 logo：選「做法 2」，內建常見銀行與電子錢包 logo 加名稱對照，對不到退回首字頭像；不在執行時向外部抓圖。
- 12-01 logo：logo 放在機構組標題的名稱左側。Codex advisor 建議放右側以保留 W333 左緣對齊，開發者選左側。
- 12-01 logo：新增、編輯表單第一版不做 logo 預覽。
- 12-01：在 dev 看過帳戶頁後，信用卡列不顯示結帳日、繳款日；表單欄位與儲存不變（spec 決策 447、W333、SC-AT11）。
- 12-01：同意帳戶頁銀行列也不顯示末碼；表單欄位、驗證與儲存不變（spec 決策 460、W335、SC-AT18）。
- 12-01 logo：repo 公開，logo 檔不進 git。由 worker 從官網下載到本機被 git 忽略的資料夾，並記下每個檔的來源網址。沒有圖時顯示文字頭像，CI 不需要圖檔。
- 12-01 logo 預覽：橫式文字 logo 與白色 logo 放在 24px 徽章「超怪」；要的是圖形標誌（台新紅色 S、國泰綠樹）。來源規則與裁切做法待確認，見「下一步」1。

### 已清理

- 11-30：advisor dispatch Codex `ctx_64cd30e92b56`、Gemini `ctx_97d1e49592a8`（run `run_254989f4a256`）已釋放，逐字稿已保存。
- 11-30：名稱徵詢 run `run_73d76e424513` 的 Codex `ctx_6f4cd1e008ed`／`ctx_c81847469eee`、Gemini `ctx_ad1df1345303`／`ctx_3d48ca658356` 已釋放（`ctx_ad1df1345303` 回報 retained，原因是擁有權移轉給後續 dispatch，後續已釋放）。
- 11-30：機構徵詢 run `run_5b0dfbc3b990` 的 Codex `ctx_fef164a304d8`／`ctx_0e1b055f16c9`／`ctx_cc8f6d4e80ad`、Gemini `ctx_a8b6f8e0d746`／`ctx_437164f6ff8e` 已釋放（前段回報 retained 均因擁有權移轉，最後一段已釋放）。
- 11-30：末碼徵詢 run `run_b3c4cc9603f6` 的 Codex `ctx_cbe8aa191464`／`ctx_b3811c6cff9c`、Gemini `ctx_8c7c88b8d7ed`／`ctx_9fb7e818fd9f` 已釋放（第 2 輪是同一終端機的 follow-up，釋放後終端機已關閉）。
- 11-30：T3 backend worker `ctx_1b0544d1b5e9`（run `run_9456ac414a8b`）已釋放，逐字稿已保存。
- 12-01：T5a worker `ctx_07be3c632425`（run `run_81aa94e0d55c`）、W333 advisor Codex `ctx_3403bbc00434`／`ctx_72fbf5e5727e`／`ctx_153da2c35dfd`、Gemini `ctx_23d3ca23211c`／`ctx_f62013f7a81e`／`ctx_2c2bd095aa15`（run `run_ac42efec9010`）已釋放（同一終端機的 follow-up，最後一段釋放後終端機已關閉）。
- 12-01：T5b＋T6 worker `ctx_27460fb71e77`（run `run_e63e285e90f4`）已釋放，逐字稿已保存。
- 12-01：W333 修正 worker `ctx_257cc6c1999a`（run `run_ad182489d926`）、logo advisor 4 個 dispatch（run `run_64a814f4e10d`）都已 exited、released。測試資料庫 `ledger_account_types_test` 已刪除。
- 12-01：隱藏卡片日期 worker `ctx_8ebe632eae72`（run `run_a2ae3ba73c0c`）已釋放，逐字稿已保存。
- 12-01：隱藏末碼 worker `ctx_d5149e923fb5`（run `run_ddae128eb261`）已釋放，逐字稿已保存。
- 12-01：測試資料 worker `ctx_c4d714cfe4e8`、`ctx_40a7020fc5a2`（run `run_03776c8469c8`）已釋放。分支 `fix/account-list-hide-bank-digits` 已刪除。
- 12-01：2r worker（run `run_5325b15904d0`）A `ctx_cc43be4e4d4f`（T3 未動手，已 stop）、B `ctx_0aa306b754b2`／`ctx_ba1e87632e57`／`ctx_be50698b15fe`（T2 三輪）、C `ctx_2479d213515e`（T3）、`ctx_9b2d8cb2f042` 都已 exited、terminal released，逐字稿已保存。

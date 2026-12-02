# account-types 工作區交接

## 2026-12-02 協調者交接（2q、2r 都已合併；下一個需求：機構改成選單加代碼搜尋）

### 現況

- 2q [PR #255](https://github.com/polluxyz/ledger-app/pull/255) 已 squash merge 為 `544cf3f`，收尾 PR #256 為 `f7cb7db`。[spec 2q](../specs/phase-2q-account-types.md) 已完成，plan、todo 已歸檔，已部署 dev。
- 開發者看過 dev 後，帳戶頁不顯示信用卡結帳日、繳款日（PR #257，`956c0de`）與銀行末碼（PR #258，`df422ec`）。
- 2r [PR #259](https://github.com/polluxyz/ledger-app/pull/259) 已 squash merge 為 `eaf34d5`（最終 head `940522d`，CI run `46664994001`）。[spec 2r](../specs/phase-2r-institution-logos.md) 已完成；[plan](../../tasks/archive/institution-logos-plan.md)、[todo](../../tasks/archive/institution-logos-todo.md) 已歸檔。
- 2r logo：25/31 有圖，缺 ctbc、bot、chb、ipass、rakutencard、linepaymoney（顯示文字頭像）。圖檔與 `SOURCES.md` 已搬到主工作區被 git 忽略的 `apps/web/src/features/accounts/institution-logos/local/`；本工作區不再有 `local/`。
- 主工作區 Vite 改用 `pnpm --filter @ledger/web dev:family` 啟動（PowerShell 另開最小化視窗，5173）；dev API 3000 沒動。dev 網頁由主工作區 Vite 直接提供，合併並 pull 後已生效。
- 本工作區沒有執行中的 worker。測試資料庫 `ledger_account_types_test` 已刪除；下次 e2e 會由 `migrate deploy` 重建。
- main 的位址是 `orca_session_id:5472af3a-e8b1-4b4a-b175-d7d0a3ebcd61`；12-02 以 `msg_7b46ea33b454` 通知 2r 合併與 logo 搬移。
- 編號：2q 用到決策 443～461、W331～W335、SC-AT1～AT18，剩決策 462、W336～W340。2r 用到決策 463～472、W341～W343、SC-IL1～IL9，剩 W344～W345。
- dev 測試資料（12-01，開發者要求）：經 API 寫進 `ledger_dev`，不進 repo。test@a.com 有銀行、信用卡、電子錢包各數個帳戶，個人帳本 103 筆（09-03～12-01，含 4 筆借貸）；與 test2 共用「家庭」帳本 25 筆含分帳。腳本在本機 `%TEMP%/ledger-seed/`；dev 清空後要重跑。

### 2s 機構選單（spec、plan 已核可，實作中）

- 需求：建立帳戶挑選機構時，要像銀行轉帳一樣，輸入銀行代碼（例如 812）就找到對應銀行；機構欄只能從清單選。
- [spec 2s](../specs/phase-2s-institution-picker.md) 在分支 `feature/institution-picker`。改 schema 與 API（開發者 12-02 同意）：存 `institutionId`、回應附 `institutionName`、舊文字欄位轉換後刪除。
- 編號：main 12-02 分配決策 473～492、W346～W355、`SC-IP`（`msg_795a8ba1eba4`）；spec 用到決策 473～488、W346～W352、SC-IP1～IP13。
- 開發者 12-02 核可 spec，並確認代碼與名稱都能搜尋、選擇（決策 480 已涵蓋）。
- [plan](../../tasks/institution-picker-plan.md)、[todo](../../tasks/institution-picker-todo.md) 開發者 12-02 核可。派 Codex worker A（T2～T4）與 worker B（T1 官方來源核對）。
- 預覽用 `ledger_dev` 的複本 `ledger_account_types_preview`，合併後才從主工作區正式部署；兩者都先通知 main。

### 未驗證與已知問題

- Web 單元測試以預設並行數（24 核心）跑會有幾個 5 秒逾時，`--maxWorkers=4` 全過；記在 [2r plan](../../tasks/archive/institution-logos-plan.md)「未處理」。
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
- 12-01 logo 預覽：橫式文字 logo 與白色 logo 放在 24px 徽章「超怪」；要的是圖形標誌（台新紅色 S、國泰綠樹）。
- 12-01 logo 修訂：只用圖形標誌；來源可加 Wikipedia 與官方 App 圖示，圖可裁切；只有橫式 SVG 時可改 `viewBox`；台新用 Wikipedia 紅色 S；方形圖示看對照圖選滿版（B）。第一輪不做點陣去背（advisor 結論，已向開發者提出）。
- 12-02 logo 第 2 次預覽：「還不錯」「這樣沒問題」，通過；同意不做點陣去背，缺少的 6 個機構顯示文字頭像。
- 12-02：建立帳戶挑選機構要像銀行轉帳，輸入銀行代碼就找到對應銀行；機構欄改成選項，不讓使用者自行輸入。
- 12-02 2s 6 項：本國銀行全收（加郵局、2 家專營信用卡、電子支付與票證）；清單外留空；改存代號、刪舊欄位；「812 台新銀行」格式、代碼名稱別名都能搜尋、依種類過濾；對得上的舊值轉代號、對不上的清空；合併中的銀行用停用機制，一卡通與 icash 拆成票證與錢包。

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
- 12-01：logo 顏色 advisor run `run_5b6f03ac2198` 的 4 個 dispatch 都已 exited、released。
- 12-01：2r worker（run `run_5325b15904d0`）A `ctx_cc43be4e4d4f`（T3 未動手，已 stop）、B `ctx_0aa306b754b2`／`ctx_ba1e87632e57`／`ctx_be50698b15fe`（T2 三輪）、C `ctx_2479d213515e`（T3）、`ctx_9b2d8cb2f042` 都已 exited、terminal released，逐字稿已保存。
- 12-02：2r T3b＋T2b Codex worker `ctx_311fb0abd2a2`（run `run_a8259cc2e6c0`）回報 `already_released`，逐字稿已保存。測試資料庫 `ledger_account_types_test` 已刪除。分支 `feature/institution-logos` 遠端隨合併刪除，本機分支已刪。
- 12-02：2s 規格徵詢 run `run_cd90eb5decdd` 的 `ctx_c224452f1686`、`ctx_077812e2d721` 都已 exited、released。

# 2s 機構選單：todo

依據 [spec 2s](../../docs/specs/phase-2s-institution-picker.md) 與 [plan](institution-picker-plan.md)。每項完成後勾選並填驗收證據。

- [x] **T0 文件（協調者）**：spec 標成已核可並補 §10；plan、todo；`docs/README.md` 狀態；`docs/handoff/account-types.md`、`docs/handoff.md` 索引列。確認兩個 env 檔連 `ledger_account_types_test`。
  - 驗收：本次檔案 `prettier --check` 通過；env 檔實際連線的資料庫名稱。
  - 證據：本次檔案 `prettier --check` 通過；`apps/api/.env`、`.env.test` 的資料庫名稱都是 `ledger_account_types_test`（只查名稱）。commit `5433c9c`、`e120263`。
- [x] **T1 官方來源核對（worker B）**：依決策 482 下載官方原始檔，逐筆核對 spec §4.2 的代碼、名稱、允許種類；「核」欄依信用卡發卡機構名單下結論；特別核對華泰銀行 102；回報來源網址、下載日期與差異清單。不改 repo 檔案、不執行 git 寫入。
  - 驗收：SC-IP1。每個來源都是官方網域；每一筆都有結論；差異逐條列出並附原始檔中的對應文字。協調者把結果寫進 plan「官方來源核對」；增刪機構或改名稱、代碼先問開發者並改 spec。
  - 證據：worker B（`ctx_958cc2249883`）回報 55 筆代碼與名稱都對得上官方來源，無漏收；華泰、京城、新光仍營業。卡欄：bok、hwatai、cotabank ✓；agribank、obank、kingstown、taipeistar、bop ✗。協調者解壓發卡機構名單附件 5 抽查（30 家銀行＋樂天、美國運通）。結論寫進 plan「官方來源核對」（`42d3041`），沒有增刪機構或改名稱、代碼。
- [x] **T2 shared 目錄（worker A）**：新增 `packages/shared/src/constants/institutions.ts`（§4.1 介面、§4.2 目錄、搜尋與驗證函式可注入目錄）；`types/account.ts` 改 `institutionId`、`institutionName`，刪 `ACCOUNT_INSTITUTION_MAX_LENGTH`；`index.ts` 匯出；刪 `institution-brands.ts` 與其測試並把測試內容併入新檔；受測檔只用 `import type`；shared build。T1 收斂後套用差異。
  - 驗收：協調者逐列對照 spec §4.2 與 plan「官方來源核對」；SC-IP2、SC-IP3 測試通過；`pnpm --filter @ledger/shared build` 成功；shared 全部測試數。
  - 證據：`09a4499`、T1 修正 `f0db0e2`。協調者讀完整 diff：介面、排序、正規化照 spec；bok、hwatai、cotabank 允許信用卡，agribank、obank、kingstown、taipeistar、bop 只限銀行；3 個票證公司全名不在任何別名。可選數：銀行 40、信用卡 32、電子錢包／票證 13。worker 回報 shared 223/223、build、lint、prettier 通過。
- [x] **T3 API 與 migration（worker A）**：migration（§4.3 四個步驟，對照表從 shared 目錄產生）；`schema.prisma`；DTO（`@IsIn(INSTITUTION_IDS)`、Swagger `enum`）；`accounts.service.ts`（create 驗證、update 以 `$transaction` 加 `SELECT … FOR UPDATE`、`toAccount` 回名稱）；`ai-catalog.ts`；錯誤碼 `INSTITUTION_RETIRED`；改寫既有 API 單元與 e2e 的機構案例；spec §5 對 2q、2r 的加註。
  - 驗收：SC-IP4、SC-IP5（含並行 20 次）、SC-IP6、SC-IP8 通過；SC-IP7 在暫時資料庫逐列驗證，並比對帳戶數、交易數、餘額，驗完刪除暫時資料庫；`prisma generate` 後 API typecheck 通過；migrate 前印出的實際連線資料庫名稱。
  - 證據：`ea078a8`。migration 照 §4.3 四步驟；協調者用 node 比對 SQL 快照與 shared 目錄：474 列完全一致、無歧義。worker 回報 API 單元 1301/1301、e2e 875/875；SC-IP4 19/19、SC-IP5 16/16（含並行 20 次）、SC-IP6 4/4、SC-IP8 3/3。SC-IP7 在 `ledger_account_types_mig` 驗 15/15 列，帳戶 15→15、交易 4→4、餘額相同，驗完刪除（`pg_database` 0 列）。migrate 前印出的資料庫：`ledger_account_types_mig`、`ledger_account_types_test`。
- [x] **T4 Web（worker A）**：`InstitutionCombobox`（W346～W350、決策 488）；`AccountDialog` 改用選單並刪除「用過的值」按鈕（W352）；`AccountList` 依 `institutionId` 分組（W351）；`InstitutionBadge` 改吃代號與名稱（決策 485）；fixture 與既有測試改新欄位；元件測試與 e2e（SC-IP9～SC-IP11）；全套驗證（SC-IP13）；淺深色 × 1280／390，選單展開輸入 `81` 與帳戶頁分組共 8 張截圖放 `docs/artifacts/institution-picker/`（不進版控，SC-IP12）。
  - 驗收：完整 diff；首頁帳戶列、記帳下拉選單的既有斷言未改；Web 單元測試以 `--maxWorkers=4` 執行的數字；各指令通過數；兩個 env 檔實際連線的資料庫名稱；8 張截圖路徑。
  - 證據：`f38bfc6`。協調者讀完整 diff：`HomeAccountList`、`TransactionForm`、`DebtHistoryView`、`AccountsPage` 測試只把 fixture 的 `institution` 換成 `institutionId`、`institutionName`，既有斷言未改，另加 SC-IP10 測試。worker 回報 Web 單元 1374/1374（`--maxWorkers=4`）、Web e2e 149/149、API 單元 1301/1301、API e2e 875/875、shared 223/223；SC-IP9 14/14、SC-IP10 5/5、SC-IP11 1/1。兩個 env 檔連 `ledger_account_types_test`。8 張截圖在 `docs/artifacts/institution-picker/{light,dark}-{1280,390}-{picker,groups}.png`，協調者逐張看過。
- [x] **T5 協調者驗收與 PR**：讀完整 `git status`、`git diff`；自己重跑 typecheck、lint、format:check、單元、build、API e2e、Web e2e；自己再驗 SC-IP7；逐張看截圖；用 pr skill 開 PR；CI 全綠。
  - 驗收：PR 連結、重跑的 commit 與測試數、CI run 編號；`git ls-files` 沒有 logo 圖檔與截圖。
  - 證據：協調者在 `f38bfc6` 重跑，9 個指令結束碼都是 0：lint、typecheck、format:check、build；shared 223/223、API 單元 1301/1301（76 套件）、Web 單元 1374/1374（144 檔，`--maxWorkers=4`）、API e2e 875/875（69 套件）、Web e2e 149/149。協調者自己在 `ledger_account_types_mig2` 重驗 SC-IP7：21 個帳戶逐列轉換符合 spec（含 `812`→NULL、`愛金卡股份有限公司`→NULL），其他欄位不變，`institution` 欄已刪除，驗完刪除資料庫（`pg_database` 0 列）。spec §5 對 2q、2r 的註記齊全。`git ls-files` 沒有 png、jpg、svg、webp、gif、ico，`docs/artifacts/` 沒有追蹤的檔案。[PR #261](https://github.com/polluxyz/ledger-app/pull/261)：第一次 CI（run `46807312219`）SC-IP12 因量測時機失敗，worker A 只修測試（`efbeb16`，見 plan「實作紀錄」）；`efbeb16` 的 CI run `46812415998` 全部通過，CodeQL run `46812416004` 通過。
- [x] **T6 開發者預覽與合併**：通知 main；停主工作區 API 與 Vite；建立 `ledger_dev` 的複本 `ledger_account_types_preview`；在複本列出舊機構值的轉換結果給開發者看；對複本套 migration；本工作區以 3000、5173 啟動 API 與 Vite；開發者預覽；停掉並重開主工作區；滿意後 squash merge。
  - 驗收：轉換清單與開發者的同意；預覽 API 實際連線的資料庫名稱；開發者的預覽回饋；合併 commit。
  - 證據（12-02，前協調者交接紀錄）：開發者同意舊機構值轉換清單，API 實際連 `ledger_account_types_preview`；複本 migration 成功，預覽網頁 HTTP 200。開發者回覆「還不錯」，同意合併；另要求補 logo。主工作區通知 `msg_1fabf6105492`、`msg_c056a9236e9d`。PR #261 最終 head `9b2e0a6` 的 CI run `46815454124`、CodeQL run `46815454101` 全過，squash merge 為 `a972596`。
- [x] **T7 部署 dev（協調者，主工作區）**：通知 main；`git pull --ff-only`；`pg_dump` 備份 `ledger_dev`；`prisma generate`、`prisma migrate deploy`；重啟 API 與 Vite（`dev:family`）；抽查轉換結果；刪除 `ledger_account_types_preview`。
  - 驗收：備份檔位置；`migrate deploy` 輸出；API 抽查結果與 T6 清單一致；複本已刪除（`pg_database` 查詢 0 列）；主工作區 `git status` 空白。
  - 證據（12-02，前協調者回報 main `msg_d8f15e236d95`）：主工作區在 `a972596`；備份 `C:\Users\Administrator\ledger-backups\ledger_dev-before-2s-20261202-133901.dump`（接手時確認檔案存在，123018 bytes）；`20261203090000_institution_picker` 成功套用。依帳戶種類與機構代號比對 dev 與預覽複本一致（複本另有 5 個預覽新增帳戶），API、Vite 已重啟，實際 API 連 `ledger_dev`，預覽複本已刪除。偏差：前協調者未登入 API 核對機構名稱；接手時測試登入回 401，未重設憑證。唯讀核對 `ledger_dev` 的 migration 成功紀錄 1 筆、舊欄位 0、非空機構代號 8 筆且不明代號 0；Web HTTP 200，主工作區 git 無修改。API 回應名稱由 SC-IP4、SC-IP6 與全套 API e2e 驗證。
- [x] **T8 收尾**：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫 `ledger_account_types_test`；收尾 PR。
  - 驗收：收尾 PR 連結；清理清單。
  - 證據（12-02，接手協調者）：55 個機構的 logo 皆已補齊；56/56 個本機檔案複製至主工作區並比對 SHA-256，全部被 git 忽略；family 模組 55/55 個圖檔，逐檔 HTTP 200。本工作區的 `local/` 副本已移除；對照表仍可用。Run `run_c69cfa88f964` 的 8 項 Task 全部完成、8 個 Dispatch 已退出（6 個資源已釋放，2 個交由後續 Dispatch 釋放）；無待收訊息。確認兩份 env 指向 `ledger_account_types_test`，且資料庫無連線後刪除；查詢測試及預覽資料庫皆為 0 列。文件歸檔、spec 與交接索引已更新；收尾 PR 見 [收尾分支](https://github.com/polluxyz/ledger-app/pulls?q=is%3Apr+head%3Adocs%2Fclose-institution-picker)。

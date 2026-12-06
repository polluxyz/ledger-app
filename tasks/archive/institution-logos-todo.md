# 2r 帳戶頁機構 logo：todo

依據 [spec 2r](../../docs/specs/phase-2r-institution-logos.md) 與 [plan](institution-logos-plan.md)。每項完成後勾選並填驗收證據。

- [x] **T0 文件與忽略規則（協調者）**：spec 依「合併前預覽」修改；plan、todo；`docs/README.md` 狀態；`.gitignore` 加 `apps/web/src/features/accounts/institution-logos/local/`；`docs/handoff/account-types.md`、`docs/handoff.md` 索引列。
  - 驗收：本次檔案 `prettier --check` 通過；`git check-ignore` 確認 `local/x.svg` 被忽略。
  - 證據（12-01）：本次檔案 `prettier --check` 通過；`git check-ignore -v` 確認 `local/x.svg`、`local/SOURCES.md` 由 `.gitignore:162` 忽略。
- [x] **T1 文件加註與 shared 對照表（worker A）**：spec §5 的 2q 加註與 `docs/operations/dev-deployment.md`；`packages/shared/src/constants/institution-brands.ts`（`INSTITUTION_BRANDS`、`InstitutionBrandCode`、`matchInstitutionBrand`）；§4.2 的 31 個代號與別名；`index.ts` 匯出；受測檔只用 `import type`。
  - 驗收：協調者逐列對照 spec §4.2；SC-IL1、SC-IL2 測試通過；`pnpm --filter @ledger/shared build` 成功；shared 全部測試數。
  - 證據（12-01）：31 個代號；SC-IL1、SC-IL2 新增 40 個測試，shared 共 201 個全通過；shared build、lint、typecheck 通過；2q 的 3 處加註已存在，保留原文；部署文件補上 dev:family 與 logo 存放說明。
- [x] **T2 下載 logo（worker B）**：依 §4.2 的 31 個代號，從機構官網或官方品牌頁下載到本工作區 `local/`，逐檔寫 `SOURCES.md`；不執行 git 寫入、不上傳。
  - 驗收：SC-IL7（下載數量、缺少的代號、來源網域逐列核對、SVG 檢查結果）；`git status` 沒有新的未追蹤檔。
  - 證據（協調者，2026-12-01）：3 輪後 26/31（14 SVG、12 PNG，PNG 寬度最小 114px）。缺少 esun、bot、chb、ubot、rakutencard，`SOURCES.md` 逐一記錄試過的網址與結果。第 1 輪 jkopay 白色版改用官方紅色版；tcb、tbb 本機只加 `viewBox`；第 2 輪 `fullpay.svg` 實為全支付，第 3 輪原樣改名 `pxpay.svg`，fullpay 改用 pluspay.com.tw 官方品牌頁 PNG。協調者重跑 SVG 檢查：無 `<script`、`<foreignObject`、`javascript:`、事件屬性、外部 `href`、`url(`、`<image`。`git status --short --ignored` 顯示 `local/` 只出現為 `!!`。
- [x] **T3 Web 實作與驗證（worker A 接續）**：`institution-logo-assets.ts`（空對照）與 `.family.ts`；`vite.config.ts` 在 `family` mode 換模組；`package.json` 加 `dev:family`；`InstitutionBadge`；`AccountList.tsx` 機構組標題（W341、W342）；元件測試（SC-IL3、SC-IL4）；帳戶頁 e2e 加文字頭像斷言；本機驗 SC-IL5、SC-IL6；全套驗證（SC-IL9）；淺深 × 1280／390 共 4 張沒有 logo 的截圖放 `docs/artifacts/institution-logos/`（不進版控，SC-IL8）。
  - 驗收：首頁、表單、記帳下拉選單的既有測試斷言未改；SC-IL5 兩種建置的雜湊比對結果；假圖檔已刪；各指令通過數；兩個 env 檔實際連線的資料庫名稱；4 張截圖路徑。
  - 證據（12-01，實作 commit `b11a3f8`）：lint、typecheck、format:check、Target 檔案 Prettier、Web build 通過；單元測試 shared 201、API 1280、Web 1357 全通過（新增斷言後帳戶與徽章元件 25/25）；API e2e 863/863，Web e2e 147/147；截圖時暫加電子錢包測試資料，移除暫時資料程式後重跑帳戶頁 e2e 1/1 通過。兩個 env 連線資料庫均為 `ledger_account_types_test`。
  - SC-IL5：5101 bytes 的 `zz-sc-il5-probe.svg`，SHA-256 `DC0DAF8D476B30760268DFDD5C46D18503737E36C906B5063B667FCD9D848269`；一般建置找不到，family 建置找到同雜湊的 `zz-sc-il5-probe-Bp5JsZrU.svg`。最終一般 `dist/` 逐一比對 26 個真 logo 的 SHA-256 與 JS 內嵌 Base64，命中 0；兩個驗證用建置目錄及假圖檔已刪除。
  - SC-IL6：`git check-ignore -v` 對 `local/x.svg`、`local/x.png`、`local/SOURCES.md` 均命中 `.gitignore:162`；`git ls-files -- apps/web/src/features/accounts/institution-logos` 只有 5 個程式檔，`.worktreeinclude` 不含 `local/`。
  - SC-IL8：`docs/artifacts/institution-logos/` 內 `light-1280.png`、`dark-1280.png`、`light-390.png`、`dark-390.png`；逐張檢視確認 5 類所需帳戶完整呈現，沒有真 logo。
- [x] **T4 協調者驗收與 PR**：讀完整 `git status`、`git diff`；自己重跑 typecheck、lint、format:check、單元、API e2e、Web e2e；自己再驗 SC-IL5、SC-IL6、SC-IL7；逐張看截圖；用 pr skill 開 PR；CI 全綠。
  - 驗收：PR 連結、重跑的 commit 與測試數、CI run 編號；`git ls-files` 沒有機構 logo 檔。
  - 本機重跑（協調者，`73cd369`）：lint、typecheck、format:check 通過；shared 201/201、API 1280/1280、Web 1357/1357；API e2e 863/863、Web e2e 147/147；兩個 env 均為 `ledger_account_types_test`。SC-IL5：7682 bytes 假圖檔一般建置 0 命中、family 建置 1 命中；最終一般 `dist/` 對 26 個真 logo 的雜湊與 base64 皆 0 命中；假圖檔已刪。SC-IL6：3 個路徑均命中 `.gitignore:162`，`.worktreeinclude` 無 `local/`，`git ls-files` 無 logo 圖檔。4 張截圖逐張看過：只有文字頭像，徽章左緣與帳戶名稱左緣對齊。
  - 第 2 次重跑（協調者，`661fab2`）：lint、typecheck、format:check 通過；shared 201/201、API 1280/1280、Web 1358/1358（`--maxWorkers=4`，預設並行數的不穩定記在 plan）；Web e2e 147/147。API 程式自 `73cd369` 起沒有改動，API e2e 沿用 863/863。e2e 前確認 `apps/api/.env`、`apps/api/.env.test` 都連 `ledger_account_types_test`。SC-IL6：`local/x.svg`、`local/x.tile.png`、`local/SOURCES.md` 均命中 `.gitignore:162`；`git ls-files` 只有 5 個程式檔；`.worktreeinclude` 無 `local/`。
  - PR：[#259](https://github.com/polluxyz/ledger-app/pull/259)。最終 head `940522d` CI 3 項全過（Lint, typecheck, test, build run `46664994001`；CodeQL 2 項）。
- [x] **T5 開發者預覽與合併**：停掉主工作區 Vite；在本工作區執行 `pnpm --filter @ledger/web dev:family`；看完停掉並重開主工作區 Vite；滿意後 squash merge。
  - 驗收：開發者的預覽回饋；合併 commit。
  - 第 1 次預覽（12-01）：不通過。台新白色 logo 看不見；橫式文字 logo 在 24px 看不清。開發者要圖形標誌（台新紅 S、國泰綠樹）。spec 已修訂（決策 471、472、W343），改做 T3b、T2b 後第 2 次預覽。
  - 第 2 次預覽（12-01 晚～12-02）：開發者回覆「還不錯」「這樣沒問題」，通過；同時同意不做點陣去背，缺少的 6 個代號顯示文字頭像。PR #259 squash merge 為 `eaf34d5`。
- [x] **T3b Web 方形圖示樣式（Codex worker）**：`institution-logo-assets.family.ts` 收 `<代號>.tile.*`，對照值改成「網址＋是否為方形圖示」，兩種都有時取透明圖形；預設模組仍是空對照；`InstitutionBadge` 依決策 470、472 套兩種樣式；CSS 加圓角裁切、透明圖 2px 內距、方形圖示滿版與極淡內描邊（W343）；元件測試補 SC-IL3 的兩種樣式。
  - 驗收：完整 diff；SC-IL3 新案例；lint、typecheck、format:check、單元測試、Web build、Web e2e 通過；SC-IL5 重驗（`.tile` 假圖檔一般建置 0 命中、family 建置 1 命中）。
  - 證據（協調者，實作 commit `661fab2`）：6 個檔，完整 diff 已讀，符合決策 470、472；預設模組仍是空物件。元件測試新增 tile 與透明圖兩種 class 案例。worker 回報 lint、typecheck、format:check、build 通過，Web 1358 全通過；SC-IL5 以 `.tile` 假圖檔驗證，一般建置 0 命中、family 建置 1 命中，假圖檔已刪。
- [x] **T2b 重抓圖形 logo（同一個 Codex worker，T3b 之後）**：清空 `local/`；依決策 468 的來源順序與決策 471 的取得順序重抓 31 家；台新用 Wikipedia 紅色 S；逐檔寫 `SOURCES.md`（含本機加工、換色的色碼來源）；不執行 git 寫入。
  - 驗收：SC-IL7（合格數、缺少的代號、每代號最多 1 個檔、SVG 檢查、協調者淺深色實際 24px 逐張看過）。
  - 證據（協調者，2026-12-01）：25/31，每個代號最多 1 個檔。透明圖形 16 張（14 SVG、2 PNG），方形圖示 9 張（amex SVG、8 張官方 App 圖示 PNG）。缺少 ctbc、bot、chb、ipass、rakutencard、linepaymoney，`SOURCES.md` 逐一記錄試過的網址與不合格原因。未換色、未去背。SVG 檢查無 `<script`、`foreignObject`、`javascript:`、事件屬性、外部 `href`、`url(http`、`<image`。協調者把 25 張排成淺色、深色 × 24px、96px 的對照圖逐張看過：沒有白邊，也沒有橫式文字 logo；amex、fullpay、icash、pxpay、rakutenbank 的方形圖示含品牌字樣，因為品牌本身是文字標誌，符合決策 471(2)。
- [x] **T6 搬移 logo（協調者）**：通知 main；主工作區 `git pull --ff-only`；確認規則生效後把 `local/` 整個搬到主工作區。
  - 驗收：主工作區 `git check-ignore` 通過、`git status` 沒有新的未追蹤檔；本工作區不再有 `local/`。
  - 證據（12-02）：以 `orca orchestration send` 通知 main（`msg_7b46ea33b454`）；主工作區 `git pull --ff-only` 到 `eaf34d5`，`git check-ignore -v` 命中 `.gitignore:162`。複製 26 個檔後逐檔比對 SHA-256 一致，才刪除本工作區的 `local/`。主工作區 `git status --short` 空白，`local/` 只出現為 `!!`。主工作區 Vite 改用 `pnpm --filter @ledger/web dev:family` 重開，5173 可取得 `taishin.svg`。
- [x] **T7 收尾**：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫 `ledger_account_types_test`；收尾 PR。
  - 驗收：收尾 PR 連結；清理清單。
  - 證據（12-02）：plan、todo 已移到 `tasks/archive/`；spec、`docs/README.md` 改「已完成」；交接檔已更新。Codex worker `ctx_311fb0abd2a2`（run `run_a8259cc2e6c0`）回報 `already_released`。測試資料庫 `ledger_account_types_test` 已刪除（`pg_database` 查詢 0 列）。分支 `feature/institution-logos` 隨合併刪除。收尾 PR [#260](https://github.com/polluxyz/ledger-app/pull/260)。

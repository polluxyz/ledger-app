# 2r 帳戶頁機構 logo：todo

依據 [spec 2r](../docs/specs/phase-2r-institution-logos.md) 與 [plan](institution-logos-plan.md)。每項完成後勾選並填驗收證據。

- [ ] **T0 文件（協調者）**：spec 改已核可；plan、todo；`docs/README.md` 狀態；spec 2q 決策 456、§1 範圍外「內建銀行清單」、W333 加註（spec §5）；`docs/operations/dev-deployment.md` 改用 `pnpm --filter @ledger/web dev:family` 並說明 `local/`；`docs/handoff/account-types.md`、`docs/handoff.md` 索引列。
  - 驗收：diff 只含 `docs/`、`tasks/`；本次檔案 `prettier --check` 通過。
- [ ] **T1 shared 對照表（協調者）**：`packages/shared/src/constants/institution-brands.ts`（`INSTITUTION_BRANDS`、`InstitutionBrandCode`、`matchInstitutionBrand`）；§4.2 的 31 個代號與別名；`index.ts` 匯出；受測檔只用 `import type`。
  - 驗收：SC-IL1、SC-IL2 測試通過；`pnpm --filter @ledger/shared build` 成功；shared 全部測試數。
- [ ] **T2 Web 實作與驗證（Codex）**：`institution-logo-assets.ts`（空對照）與 `.family.ts`；`vite.config.ts` 在 `family` mode 換模組；`package.json` 加 `dev:family`；`.gitignore` 加 `local/`；`InstitutionBadge`；`AccountList.tsx` 機構組標題（W341、W342）；元件測試（SC-IL3、SC-IL4）；帳戶頁 e2e 加文字頭像斷言；本機驗 SC-IL5、SC-IL6；全套驗證（SC-IL9）；淺深 × 1280／390 共 4 張沒有 logo 的截圖放 `docs/artifacts/institution-logos/`（不進版控，SC-IL8）。
  - 驗收：首頁、表單、記帳下拉選單的既有測試斷言未改；SC-IL5 兩種建置的雜湊比對結果；驗完 `local/` 為空；各指令通過數；兩個 env 檔實際連線的資料庫名稱；4 張截圖路徑。
- [ ] **T3 協調者驗收與 PR**：讀完整 `git status`、`git diff`；自己重跑 typecheck、lint、format:check、單元、API e2e、Web e2e；自己再驗 SC-IL5、SC-IL6；逐張看截圖；用 pr skill 開 PR；CI 全綠。
  - 驗收：PR 連結、重跑的 commit 與測試數、CI run 編號；`git ls-files` 沒有機構 logo 檔。
- [ ] **T4 合併（開發者）**：看截圖後 squash merge；主工作區 `git pull --ff-only`。
  - 驗收：合併 commit；主工作區 `git check-ignore` 確認 `local/` 規則生效。
- [ ] **T5 下載 logo（Codex，主工作區）**：先通知 main；依 §4.2 的 31 個代號從官網下載到 `apps/web/src/features/accounts/institution-logos/local/`，逐檔寫 `SOURCES.md`；不 commit、不上傳。
  - 驗收：SC-IL7（下載數量、缺少的代號、來源網域逐列核對、SVG 檢查結果）；主工作區 `git status` 沒有新的未追蹤檔；開發者以 `dev:family` 看過有 logo 的帳戶頁。
- [ ] **T6 收尾**：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫 `ledger_account_types_test`；收尾 PR。
  - 驗收：收尾 PR 連結；清理清單。

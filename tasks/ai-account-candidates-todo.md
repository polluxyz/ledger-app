# 2t AI 帳戶候選＋機構必填：todo

依據 [spec 2t](../docs/specs/phase-2t-ai-account-candidates.md) 與 [plan](ai-account-candidates-plan.md)。每項完成後勾選並填驗收證據。

- [x] **T0 文件（協調者）**：依開發者對 spec §9 的回覆改決策 506、507 與 SC-AC1、SC-AC6；spec 標成已核可並補 §10；`docs/README.md` 狀態；`docs/handoff/account-types.md`、`docs/handoff.md` 索引列；確認兩個 env 檔連 `ledger_account_types_test`；從 `main` 開 `feature/ai-account-candidates`。
  - 驗收：本次檔案 `prettier --check` 通過；env 檔實際連線的資料庫名稱（只查名稱）。
  - 證據：本次 5 個文件 `prettier --check` 通過；`apps/api/.env`、`.env.test` 實際連線 `SELECT current_database()` 都是 `ledger_account_types_test`（資料庫 12-03 重建，只查名稱）。§9 第 2 項定案不列；第 1 項延到 T6。分支 `feature/ai-account-candidates`。
- [x] **T1 shared（worker A）**：`institutions.ts` 加 `other`、`OTHER_INSTITUTION_ID`、`INSTITUTION_REQUIRED_TYPES`、`isInstitutionRequired`、`matchesInstitutionText`，`searchInstitutions` 讓 `other` 排最後；`types/ai.ts` 加兩個候選欄位；`error-codes.ts` 加 `INSTITUTION_REQUIRED`；受測檔只用 `import type`；shared build。
  - 驗收：SC-AC1 通過；`pnpm --filter @ledger/shared build` 成功；shared 全部測試數；協調者讀完整 diff。
  - 證據：commit `aae5c74`。協調者重跑 `pnpm --filter @ledger/shared build` 成功；shared 測試 225 通過、0 失敗（含 SC-AC1）。讀完整 diff：既有測試只改 `other` 帶來的兩處（無代號清單多 `other`、信用卡數 32→33）。
- [x] **T2 API 與 migration（worker A）**：需求 B 先做：migration `Account_institution_required`、`accounts.service.ts`（create、update 鎖列後判斷，`rethrowConstraint`）、DTO 說明、補所有建銀行、信用卡帳戶的測試資料。再做需求 A：`ai-wire-format.ts`、`anthropic-output-schema.ts`、`ai-catalog.ts`（查 `type`、投影不送 `other`、prompt）、`ai-draft-validation.ts`（決策 496 純函式）、`fake-llm.provider.ts`、回應 DTO 與 `@ApiOkResponse`。spec §5 加註。
  - 驗收：SC-AC2～SC-AC6 通過；SC-AC7 在暫時資料庫驗完並刪除；`prisma generate` 後 API typecheck 通過；API 單元與 e2e 測試數；測試資料的修改只加 `institutionId`；既有斷言只改被決策 503～505 取代的部分，逐條對照 worker 清單（協調者讀完整 diff，見 plan 實作紀錄 12-03 T2）；migrate 前印出的實際連線資料庫名稱。
  - 證據：commit `d7c17e6`、`a1a8d75`、`1091640`，加協調者 BOM 修正。協調者在 `1091640` 重跑：API 單元 76 檔 1319 通過；API e2e 69 檔 879 通過（兩個 env 檔實際連線 `ledger_account_types_test`）；API typecheck、lint、format:check 通過。SC-AC2～SC-AC6 在 `ai-draft-validation.spec.ts`、`ai-catalog.spec.ts`、`anthropic-output-schema.spec.ts`、三個 AI e2e、`account-types.e2e-spec.ts`。SC-AC7 由 worker 在暫時資料庫驗完；協調者查 `ledger_account_types_*` 暫時資料庫 0 列，T5 再自己驗。測試資料只加 `institutionId`；`account-types.e2e-spec.ts` 只改決策 503～505 取代的斷言，逐條對照 worker 清單。spec §5 加註 2q 3 處、2s 5 處、4a 6 處，與 §5 一致。全套 `pnpm typecheck` 只剩 Web 草稿 fixture 缺兩個新欄位，屬 T4。
- [x] **T3 真實模型驗收（協調者）**：用 dev 的模型設定，在暫時埠以暫時資料庫 `ledger_account_types_ai` 啟動分支 API；建 SC-AC8 的 4 個帳戶；6 句各跑 3 次，只呼叫 parse；結果寫進 plan「真實模型驗收」；刪除暫時資料庫。
  - 驗收：SC-AC8。反例（「刷卡 120 午餐」）3 次都是兩張信用卡候選；其他句不符時記錄並判斷是 prompt 問題還是別名缺漏，要改目錄或 prompt 先問開發者。報告不含金鑰；`pg_database` 查暫時資料庫 0 列。
  - 證據：plan「真實模型驗收」。18 次呼叫：反例 3/3 符合；第 2～5 句 12/12 符合；第 6 句（轉帳）1/3 符合，2 次轉出直接選國泰活存、轉入留空，判斷為模型沒照 prompt。開發者選選項 2：加轉帳規則後重驗 8 句各 3 次，24/24 符合（plan「12-03 轉帳規則重驗」）。報告不含金鑰；兩次的 `ledger_account_types_ai` 都已刪除，`pg_database` 0 列。
- [x] **T4 Web（worker B）**：`ai-session.tsx` 的 `updateDraftAccount`；`AiDraftList` 候選按鈕與對話框（W356～W360）；`AiDraftSection` 接線；`AccountDialog`、`InstitutionCombobox` 必填呈現與「其他」（W361、W362）；`AccountList` 的 `other` 不分組；`error-messages.ts`；草稿 fixture 補兩個新欄位；元件測試與 e2e（SC-AC9～SC-AC11）；全套驗證（SC-AC14）；淺深色 × 1280／390 的草稿候選、選擇對話框、銀行機構欄未選狀態截圖放 `docs/artifacts/ai-account-candidates/`（不進版控，SC-AC12）。
  - 驗收：完整 diff；既有草稿、帳戶頁斷言未改；Web 單元測試以 `--maxWorkers=4` 執行的數字；各指令通過數；截圖路徑，協調者逐張看過。
  - 證據：commit `f427452`、`f4c1a31`。協調者讀完整 diff（24 檔，只動 `apps/web/**`）：實作對照 W356～W362；既有斷言只改核准的 4 處（`accounts.test.tsx` 舊 233、280、372 行，`institution-picker.spec.ts` 舊 162 行，見 plan 實作紀錄 12-03 T4），分組順序斷言保留；其餘只補兩個候選欄位、機構 fixture 或選機構步驟。協調者在 `f4c1a31` 重跑：lint、typecheck、format:check、build 通過；shared 225；API 單元 76 檔 1319；Web 單元 144 檔 1386（`--maxWorkers=4`）；API e2e 69 檔 879；Web e2e 151；全數通過、0 失敗（兩個 env 檔實際連線 `ledger_account_types_test`）。12 張截圖逐張看過（`docs/artifacts/ai-account-candidates/{light,dark}-{1280,390}-{candidate,dialog,bank}.png`），候選按鈕、對話框、銀行機構欄「請選擇」與「新增」停用都正確；`git ls-files docs/artifacts` 0 列。390 寬的對話框遮罩右側留約 15px 未覆蓋，原有帳戶面板相同，屬既有 Dialog 行為，手機版面暫定，不在本次處理。
- [ ] **T5 協調者驗收與 PR**：讀完整 `git status`、`git diff`；自己重跑 typecheck、lint、format:check、單元、build、API e2e、Web e2e；自己再驗 SC-AC7；逐張看截圖；用 pr skill 開 PR；CI 全綠。
  - 驗收：PR 連結、重跑的 commit 與測試數、CI run 編號；`git ls-files` 沒有截圖。
  - 證據：PR [#263](https://github.com/polluxyz/ledger-app/pull/263)。協調者在 `6c78ba1`（含轉帳 prompt）重跑：lint、typecheck、format:check、build 通過；shared 225；API 單元 76 檔 1319；API e2e 69 檔 879；Web 單元 144 檔 1386（`--maxWorkers=4`）；Web e2e 151；全數通過（兩個 env 檔實際連線 `ledger_account_types_test`）。SC-AC7 協調者自己在 `ledger_account_types_ac7` 驗：套到第 33 個 migration 後放入沒有機構的銀行帳戶，`migrate deploy` 以 P3018／23514 失敗、約束 0 個；補機構、`migrate resolve --rolled-back` 後再部署成功、約束 1 個；SQL 直接寫入銀行、信用卡沒有機構被拒，電子錢包沒有機構、臨時帳戶通過；資料庫已刪除。截圖已在 T4 逐張看過，`git ls-files docs/artifacts` 0 列。CI run `47014876988`（Lint, typecheck, test, build，17m7s）、`47014876712`（CodeQL）在 `6c78ba1` 全綠。
- [ ] **T6 開發者預覽與合併**：通知 main；「備用帳戶」經 dev 網頁或 API 補上開發者指定的機構；唯讀查違規列為 0（SC-AC13）；停主工作區 API 與 Vite；建立 `ledger_account_types_preview` 並套 migration；本工作區以 3000、5173 啟動；開發者預覽；停掉並重開主工作區；滿意後 squash merge。
  - 驗收：違規列查詢結果；預覽 API 實際連線的資料庫名稱；開發者的預覽回饋；合併 commit。
  - 證據：
- [ ] **T7 部署 dev（協調者，主工作區）**：通知 main；`git pull --ff-only`；`pg_dump` 備份 `ledger_dev`；再查違規列為 0；`prisma generate`、`prisma migrate deploy`；重啟 API 與 Vite（`dev:family`）；刪除預覽複本。
  - 驗收：備份檔位置；`migrate deploy` 輸出；`ledger_dev` 有 `Account_institution_required` 約束；複本已刪除（`pg_database` 0 列）；主工作區 `git status` 空白。
  - 證據：
- [ ] **T8 收尾**：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫 `ledger_account_types_test`；收尾 PR。
  - 驗收：收尾 PR 連結；清理清單。
  - 證據：

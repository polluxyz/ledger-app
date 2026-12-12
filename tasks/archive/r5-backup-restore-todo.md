# R5 任務清單：資料庫備份與還原

plan：`tasks/archive/r5-backup-restore-plan.md`；spec：`docs/specs/r5-backup-restore.md`。全部由本 worker 在 `review-specs` worktree 執行。

- [x] **D docs PR**：spec、plan、todo、`docs/README.md` 索引、`docs/handoff.md`、`docs/handoff/review-specs.md`、審查報告進度。
      驗收：format:check 綠；CI 全綠、squash merge；主工作區 `git pull` 完成。
- [x] **T0 VM 上的驗證環境**（依賴 D、部署 spec 的 A 與 B0 段）：plan §0。
      驗收：
  - `feature/r5-backup-restore` 從合併後的 `main` 開好，`pnpm install` 完成。
  - 部署 spec 的 `SC-VM1`～`SC-VM8` 已通過，記錄在部署 plan。
  - VM 上 `age`、`rclone`、`shellcheck` 可執行。版本記在 plan §7。
  - 開發者建好測試 cluster（plan §3），只聽本機；`pg_lsclusters` 顯示正式與測試 2 個 cluster。
  - 測試 cluster 裡的 `ledger_bk_test` 不是 superuser。
  - `ledger_bk_src` 用 B0 發布目錄的 `prisma migrate deploy` 建表，`migrate status` 沒有待執行項目。
- [x] **T1 本機備份**（依賴 T0）：plan §2.1、§2.2 第 1～8 步。
      驗收：
  - `backup.conf.example` 只有預留位置；缺必要欄位時腳本回傳非 0。
  - SC-BK1 的本機部分、SC-BK2、SC-BK3、SC-BK7 通過。
  - 說明檔的筆數與 `pg_dump` 同一個快照：備份進行中另開連線新增 1 筆，說明檔與還原結果都不含這筆。
  - NAS 保留的部分 SC-BK6 第 1、3、4 項通過。
  - `shellcheck` 沒有警告。
- [x] **T2 異地副本**（依賴 T1）：plan §2.2 第 9～13 步。
      驗收：
  - SC-BK1 的異地部分、SC-BK4、SC-BK5 通過。
  - 異地保留的部分 SC-BK6 第 2、3、4 項通過。
  - 上傳失敗時本機狀態更新、異地狀態不變（決策 388 (b)）。
  - `fake-drive` 上沒有未加密的檔。
- [x] **T3 檢查指令、每月演練、systemd**（依賴 T1）：plan §2.3～§2.5。
      驗收：
  - SC-BK8、SC-BK9 通過。
  - 演練腳本刪除的資料庫名稱寫死，無法用參數或環境變數改。
  - 用測試設定在 VM 裝好單元後，`systemctl start` 跑 1 次備份成功；執行中再 `start` 1 次不會啟動第 2 次。
  - `systemd-analyze verify` 沒有錯誤。
- [x] **T4 文件與還原**（依賴 T2、T3）：plan §2.6、§3 的 SC-BK10。
      驗收：
  - `docs/operations/backup-restore.md` 有安裝、日常檢查、`migrate deploy` 前備份、還原 7 步、更換 `JWT_SECRET`、演練紀錄表、開始使用前的檢查清單（SC-BK13、SC-BK14）。
  - 照文件在測試 cluster 還原（含建角色），SC-BK10 的 3 項都通過，指令與輸出記在 plan §7。
  - 測試用的 API 程序啟動前已確認連到的資料庫、角色、發布 commit；正式的 API 設定檔與「目前版本」連結沒有改。
  - `security-baseline.md` SEC-6、`dev-deployment.md` 的連結已加。
- [x] **T5 驗證、PR、收尾**（依賴 T4）：plan §3、§6。
      驗收：
  - `test/local-check.sh` 一次跑完 SC-BK1～SC-BK9 全部通過；SC-BK11 通過。
  - SC-BK12：在開發者電腦跑 lint、typecheck、test、format:check 綠；API e2e 用自己的 `*_test` 資料庫全綠。
  - 只新增或修改 `ops/backup/`、`docs/`、`tasks/`；沒有改 `apps/`、`packages/`、CI；沒有新增 npm 套件。
  - CI 全綠、squash merge。
  - 先列出 VM 上的測試物清單（測試 cluster、測試目錄、`bk-test/`、`fake-drive`、測試金鑰、測試用 timer），開發者確認後清掉；分支清掉。
- [x] **T6 正式排程**（依賴 T5）：plan §6。2026-12-13 完成。SC-BK13-4 要在第 1 次 `migrate deploy` 前做，列在 `backup-restore.md` §1.7。
      驗收：
  - 開發者照 `backup-restore.md` 在正式 cluster 安裝設定檔與排程；`/etc/ledger-backup/backup.conf` 是正式值，權限 600。
  - SC-BK13 的 5 項通過，記在 plan §7。真的 Google Drive 照 R5 spec §10 第 2 項，由開發者建資料夾並授權。
  - spec 與審查報告標「已實作，待開始使用前驗證（SC-BK14）」；`docs/README.md`、`docs/handoff.md`、`docs/handoff/review-specs.md` 更新；plan 與 todo 移到 `tasks/archive/`（另開 docs PR）。

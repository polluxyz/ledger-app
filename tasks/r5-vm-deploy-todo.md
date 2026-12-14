# 記帳 VM 部署任務清單

plan：`tasks/r5-vm-deploy-plan.md`；spec：`docs/specs/r5-vm-deploy.md`。repo 的工作由本 worker 在 `review-specs` worktree 做；VM 上要 sudo 的步驟由開發者執行（決策 544）。

- [ ] **D docs PR**：部署 spec、plan、todo，改過的 R5 spec、plan、todo，`docs/README.md`、`docs/handoff.md`、`docs/handoff/review-specs.md`。與 R5 todo 的 D 是同一個 PR。
      驗收：format:check 綠；CI 全綠、squash merge；主工作區 `git pull` 完成。
- [x] **P1 範本與文件**（依賴 D，PR 272）：plan §1、§2.1～§2.3。
      驗收：
  - `ops/deploy/` 有 plan §1 列的 A、B0 範本與 `build-release.sh`；nginx 範本可以留到 VB。
  - `build-release.sh` 通過 `shellcheck`；CI 結果不是成功時中止（用假的 commit 測 1 次）；加 `--web` 但 `VITE_API_BASE_URL` 是空值時中止。
  - `production.md` 有 A、B0 的安裝步驟、部署新版（分有無 migration）、切回前一版、人工檢查、Node 與 pnpm 升級步驟。
  - SC-VM15 第 1 項：`git grep` 查不到內網 IP、網段、網域、主機名、帳號名、email。
  - 只改 `ops/`、`docs/`、`tasks/`；CI 全綠、squash merge。
- [x] **VA A 段**（依賴 P1）：plan §2.1。
      驗收：SC-VM1～SC-VM5 通過，輸出摘要記在 plan §7。
- [x] **VB0 B0 段**（依賴 VA）：plan §2.2。
      驗收：SC-VM6～SC-VM8 通過（SC-VM6 用 2 個不同的 commit），輸出摘要記在 plan §7。實際的 systemd 沙箱選項寫回範本。
- [x] **R5 備份還原**（依賴 VB0）：2026-12-13 完成，見 R5 plan §7。SC-BK13-4 留到第 1 次 `migrate deploy` 前（`backup-restore.md` §1.7）。`tasks/archive/r5-backup-restore-todo.md` 的 T0～T6。
      驗收：R5 的 SC-BK1～SC-BK13 通過，記在 R5 plan §7。測試 cluster 已刪，正式 cluster 的備份排程已啟用。
- [ ] **VB B 段**（依賴 R5、開發者租好網域）：plan §2.4、§2.6。
      驗收：
  - [x] 開發者選定的 DNS 服務商符合決策 539 (b)、(c) 與 spec §10 第 5 項的決定；不符合時先問開發者。2026-12-12 選 deSEC，見 plan §7。
  - [ ] SC-VM9～SC-VM13 通過，輸出摘要記在 plan §7。2026-12-13：SC-VM10～SC-VM13 通過；SC-VM9 剩家中 IP 改變後重連。記帳改用中性子網域、DDNS 改用 No-IP，見 plan §2.7、§7。
  - [x] nginx 範本與 `production.md` 的 B 章節另開 PR，CI 全綠、squash merge（#278；VM 實測後的修正隨 B 段結果的 docs PR）。
- [ ] **VC C 段**（依賴 VB）：plan §2.5。
      驗收：
  - 演練用 VM 照決策 542 (e) 隔開：沒有寫入正式 NAS 與 Drive、沒有啟用備份排程、沒有改家中 DNS、憑證用 staging。
  - SC-VM14 與 R5 的 SC-BK14 通過；紀錄表有 API 恢復時刻、完整服務恢復時刻、文件修正處。
  - 文件修正另開 PR 合併，也套回原本的 VM。
  - 開發者已撤銷演練用的暫時授權，並刪掉演練用 VM。
- [ ] **VS 開始使用與收尾**（依賴 VC）：plan §6。
      驗收：
  - SC-VM15 第 2 項：日誌查不到 `JWT_SECRET`、資料庫密碼、DNS token。
  - SC-VM16：CI 全綠。
  - SC-VM17：正式資料庫 `DROP DATABASE` 後重建（刪前列清單給開發者確認），重跑 `prisma migrate deploy`，開發者記第 1 筆真實資料。
  - plan §6 的文件收尾完成，plan 與 todo 移到 `tasks/archive/`。

# review-specs 交接

R6 已合併並部署 dev。登出後使用舊憑證，dev 回應 401。[部署紀錄 #229](https://github.com/polluxyz/ledger-app/pull/229)

R5 正式環境採家用 Proxmox 上的專用 VM（尚未建立）。[spec](../specs/r5-backup-restore.md) 開發者 2026-11-25 核可：每日備份到 NAS，加密副本上傳開發者的 Google Drive，每月自動還原演練。下一步照 [plan](../../tasks/r5-backup-restore-plan.md) 實作，本機 WSL2 驗證。上線前驗證（SC-BK13、SC-BK14）等 VM 建好。

- 開發者知情後接受 Google Drive 沒有鎖定的風險。服務對外開放前要重新評估（決策 390 (g)）。
- 先不用外部告警，開發者每 2～3 天人工檢查（決策 392）。
- 建 Google Cloud 專案或 OAuth 用戶端前要另外核可，命名去識別化。

## 操作限制

- R5 保留的編號見[交接入口](../handoff.md)。 Start only after approval of the spec, then the plan and task list.
- Run this workspace’s two e2e suites separately. Both use `ledger_review_test`.
- For local Web unit tests use `pnpm --filter @ledger/web exec vitest run --maxWorkers=6`. 預設並行數曾使不同測試逾時。[歷史交接](https://github.com/polluxyz/ledger-app/blob/d190f4fd76c6f261e0bd84ff68d43eb46b2c4f25/docs/handoff/review-specs.md)

# review-specs 交接

## 2026-12-20 每週補查

審查線協調者保留本區及 `debt-f12-close`。R5 的 #277 與部署紀錄 #280 均已合併，各有 3 項檢查通過。部署仍待換 IP 後重連驗收。本區有 2 個已結束回合的聊天。部署驗收後重查。

借還派工 `ctx_ef4d1992db6b` 成功回報，session 已釋放。唯一的獨有提交 `54f62e2` 在已合併的 #246。子區有 12 張驗收圖片，主區同位置沒有相同副本。審查線協調者在 F12 現場驗收或確認圖片另有保存時重查。

R6 已合併並部署 dev。登出後使用舊憑證，dev 回應 401。[部署紀錄 #229](https://github.com/polluxyz/ledger-app/pull/229)

R5 規格 11-25 核可：家用 Proxmox 上的專用 VM、每 24 小時備份、Google Drive 異地副本。11-29 開發者改為先建 VM，再在 VM 上驗證 R5。12-07 開發者同意 9 項部署假設（第 2 版）：第一階段只有開發者本人用、走區網與 WireGuard、網域由開發者之後自租。同日開發者核可部署規格與 R5 改在 VM 上驗證的規格、計畫、待辦；DNS token 規則照 Codex（只能改驗證紀錄）。下一步：docs PR 合併後做 P1 範本與文件。派工 `ctx_1cf49c673b35`。[審查報告](../reports/2026-11-11-project-review.md)

借還補驗由本線追蹤，`debt-f12-close` 是專用 worker 工作區。補驗已合併，worker 對話已釋放。F12 待開發者現場驗收，誤建成員清理另待授權。有結果時重查工作區與本機驗收資料。[補驗紀錄](../../tasks/phase-3f-plan.md#2026-11-21-f12-補驗)

## 2026-11-22 每週補查

審查線協調者保留 `review-specs` 與直屬的 `debt-f12-close`。R5 派工 `ctx_1cf49c673b35` 尚無完成回報。收到上述 3 項回答時重查。舊 F12 聊天的保留原因待確認，協調者下次週查核對。

借還派工 `ctx_ef4d1992db6b` 已回報成功，對話已釋放。獨有提交 `54f62e2` 列於已合併的 [#246](https://github.com/polluxyz/ledger-app/pull/246)，3 項檢查通過。子區仍有本機驗收成果。F12 現場驗收或開發者授權處理誤建成員時，由審查線協調者重查。

## 操作限制

- R5 保留的編號見[交接入口](../handoff.md)。 Start only after approval of the spec, then the plan and task list.
- Run this workspace’s two e2e suites separately. Both use `ledger_review_test`.
- For local Web unit tests use `pnpm --filter @ledger/web exec vitest run --maxWorkers=6`. 預設並行數曾使不同測試逾時。[歷史交接](https://github.com/polluxyz/ledger-app/blob/d190f4fd76c6f261e0bd84ff68d43eb46b2c4f25/docs/handoff/review-specs.md)

## 2026-11-29 每週補查

審查區的本機交接已記錄開發者於 11-25 核可 R5 規格。本區有 4 個已追蹤變更與 3 個未追蹤檔。R5 派工 `ctx_1cf49c673b35` 仍在進行。顧問派工 `ctx_1cebcc1e3bfd` 已回報成功，已核對對話釋放。盤點時另一顧問派工 `ctx_d94df83ae26b` 仍在進行。審查線協調者在審閱完成、計畫定案時重查。歷史聊天若無明確保留理由，原因待確認。

直屬的 `debt-f12-close` 沒有聊天、終端或子區。派工 `ctx_ef4d1992db6b` 已回報成功並釋放對話。獨有提交 `54f62e2` 列於 [#246](https://github.com/polluxyz/ledger-app/pull/246)，3 項檢查通過。本機驗收成果仍需保留。審查線協調者於 F12 現場驗收或取得誤建成員清理授權時重查。

## 2026-12-11 R5 T6 交接

分支 `docs/r5-t6-closeout`，PR 已開、先不合併。R5 T0～T5 已合併（#275、#276）。T6 正式排程已啟用：每天 01:30 備份、每月第 3 個週三 02:30 還原演練。SC-BK13-1、13-3、13-5 通過。12-11 開發者核可換成後量子金鑰、VM 改用官方 age 1.4.0。舊的合成備份、舊 X25519 私鑰、沒用到的 GCP 專案都已刪除。文件與 spec 已改，plan 與 todo 已封存。細節與後續項目見[計畫 §7 最後幾段](../../tasks/archive/r5-backup-restore-plan.md)。

12-13 SC-BK13-2 通過，R5 完成，隨 #277 合併。開始使用前另有 3 件事：SC-BK13-4（第 1 次 `migrate deploy` 前）、開發者把後量子私鑰從密碼管理器複製到離線隨身碟並試解 1 次、SC-BK14 空機演練。

## 2026-12-13 VB 段

- #278 合併：nginx 範本與 `production.md` §6 B 段。#279 合併：DNS 服務就緒紀錄（deSEC，token 只能寫 `_acme-challenge` 的 TXT）。
- 12-11 開了「租網域顧問」聊天，負責註冊網域與 DNS token，已完成交接，待釋放。網域只寫在 VM 上。
- repo 的 `user.email` 12-13 改成 GitHub noreply。舊 commit 有私人信箱，開發者 2026-12-26 決定維持現狀。
- VB 進度：certbot 4.0.0 與 deSEC 外掛已裝，支援 `--run-deploy-hooks`。DNS 傳播等 80 秒會失敗，改 180 秒後測試與正式憑證都成功，續期設定已記 180 秒。`web-build.env` 與 `CORS_ORIGIN` 已設，含 Web 的新版已建置、尚未切換。
- （12-13 上午）下一步：發布目錄權限、§3 切換新版、§6.4 nginx、§6.5 防火牆與家中 DNS、§6.6 驗收。手冊要補 `--dns-desec-propagation-seconds 180`，以及首次取憑證時 nginx 還沒裝、deploy hook 會報錯但憑證照存。
- 12-13 晚：SC-VM10～SC-VM13 通過，SC-VM9 剩家中 IP 改變後重連。開發者同意記帳搬到中性子網域、主網域留給首頁；DDNS 改用 No-IP 免費版。決策 538 (d)、539 (g)(h)、540 已改，結果與 advisor 意見見[計畫 §7](../../tasks/r5-vm-deploy-plan.md)。「租網域顧問」聊天仍待釋放。
- 開發者待做：刪 Cloud Shell 掃描結果檔、確認 deSEC 只剩記帳用 token、No-IP 開 2FA、每 25 天確認 No-IP 的提醒。
- 下一步：等 HiNet 換 IP 後驗 SC-VM9 重連；API 服務加 `InaccessiblePaths=/srv/backup`；之後做 VC 空機重建。

開發者偏好：

- 一步一步帶，指令填好實際值、不放佔位符，貼回輸出才給下一步。指令都由開發者自己執行。
- 家用伺服器的 IP、帳號、主機名、公鑰、email、GCP 專案 ID 等只在對話中用，不寫進 repo（repo 公開）。
- 不要請開發者貼資料庫密碼、`JWT_SECRET`、age 私鑰、rclone token、OAuth client 資訊或後量子公鑰；驗證指令不印出祕密。
- 12-11 開發者核可刪除沒用到的第 1 個 GCP 專案，結果記在計畫 §7。Run `run_6ce9b650773c`。

## 2026-12-06 每週補查

審查線協調者保留本區與借還子區。本區有 4 項已追蹤變更及 3 個未追蹤檔。R5 派工 `ctx_1cf49c673b35` 尚無完成回報。2 位顧問都已回報成功並釋放 session。R5 計畫確認或本機成果提交時重查本區。

借還派工 `ctx_ef4d1992db6b` 已回報成功並釋放 session。獨有提交 `54f62e2` 列於已合併的 [#246](https://github.com/polluxyz/ledger-app/pull/246)。3 項檢查通過。工作區沒有聊天或終端。本機驗收成果仍須保留，審查線協調者於 F12 現場驗收或取得誤建成員清理授權時重查。

## 2026-12-13 每週補查

審查線協調者保留本區。R5 已由 #277 結案，3 項檢查通過。派工 `ctx_1cf49c673b35` 有成功完成回報，終端已釋放。最新 main 與審查區均在 `3843999`。部署 B 階段仍在進行。盤點時有 2 個聊天，其中 1 個正在工作，另有 1 個終端。部署驗收完成並結束活動後重查。

直屬借還子區的派工 `ctx_ef4d1992db6b` 有成功完成回報，終端已釋放。獨有提交 `54f62e2` 列於已合併的 #246，3 項檢查通過。子區有 12 張忽略圖片，主區同一路徑皆無副本。審查線協調者保留子區及其分支。F12 現場驗收或取得誤建成員清理授權時重查。

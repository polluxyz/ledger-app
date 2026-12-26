# 主工作區交接

## 現況與下一步

- 版本（2026-12-26 查證）：GitHub main 在 `b42e377`（[#343](https://github.com/polluxyz/ledger-app/pull/343)），整理交接前沒有開啟的 PR。[#329](https://github.com/polluxyz/ledger-app/pull/329)（撤銷的匯入列顯示「已撤銷」）與 [#331](https://github.com/polluxyz/ledger-app/pull/331)（匯入請求上限 1 MB）已合併。
- 助手（2026-12-26 查證）：面板由 [#334](https://github.com/polluxyz/ledger-app/pull/334) 合併，開發者 12-25 試用後核可。意圖判讀端點由 [#335](https://github.com/polluxyz/ledger-app/pull/335) 合併，查詢、使用說明與對話畫面由 [#339](https://github.com/polluxyz/ledger-app/pull/339) 合併。分類調整 [#341](https://github.com/polluxyz/ledger-app/pull/341) 與新分類命名 [#342](https://github.com/polluxyz/ledger-app/pull/342) 也已合併。SC-P80 已於 12-26 通過。螢幕報讀（SC-P79）未驗證。
- 匯入（2026-12-26 查證）：匯入維持停用。T15a、T15b 已合併。T15c 實作中。T15d、T15e 尚未核可，T15f 是開放前必過項目。[任務清單](../../tasks/phase-4d-transaction-import-todo.md)
- 開發環境設定：文字記帳自 2026-12-25 起使用 `LLM_PROVIDER=claude-cli`，啟動與退回方式見[部署手冊](../operations/dev-deployment.md#替開發者部署)。本次沒有讀取 `apps/api/.env`。
- 開發環境版本（間接證據）：主工作區 12-26 11:34 拉到 `437f49d`（#341），API 建置檔時間 11:35，3000 埠程序 11:36 啟動，推定是跑這一版的 API。之後的 #342 只改網頁、#343 只改文件。5173 埠也有程序監聽，推定是 Vite，它直接讀主工作區目前的檔案（`b42e377`）。`76d12a4` 之後沒有新 migration。未確認：沒有部署紀錄，沒有向執行中的服務驗證版本，也沒有用畫面確認。
- 工作區（2026-12-26 查證）：`orca worktree list` 列出 11 區（含 main，不含整理本批交接的臨時區）。其中 `import-recognizer-format`、`import-recognizer-service` 是匯入線的臨時子區，驗收合併後移除。12-20 紀錄中的 `import-t06`、`import-t09-web` 已不在清單，本機分支仍保留。
- 臨時派工方式已結束（2026-12-26 查證）。結束條件是 Codex 每週額度重置。12-26 晚上查用量，每週視窗的下次重置是 2027-01-02 06:51（臺北時間），原定 12-27 06:52 的重置已提前發生。新派工回到[角色表](../multi-agent-roles.md)原順序。

### 2026-12-25 以前的紀錄

以下保留當時寫法。「未部署」「進行中」「待試用」與開發環境版本是當時狀態，現況看上方。

- 臨時派工方式（已結束；開發者 2026-12-23 決定，經 scout 以 `msg_6ace0351739d` 轉達）：Codex 仍是首選。Codex 額度用完後，`default` 跳過 `fallback-1`，直接用 `fallback-2`（`claude-sonnet-5-6`，`high`）。`backend` 順序不變。有效到 Codex 每週額度重置，目前為 2026-12-27 06:52（臺北時間）。Codex 提早恢復也回到[角色表](../multi-agent-roles.md)原順序，角色表不改。只影響新派的 worker，進行中的不重派。顧問、審查與自審規則不變。派工前照常查額度。協調者與 worker 共用 Claude 額度，接近用完前先把狀態寫進交接。
- 2026-12-22 全專案審視第一批已合併：[#298](https://github.com/polluxyz/ledger-app/pull/298) 套件升級、[#297](https://github.com/polluxyz/ledger-app/pull/297) CI 平行化與漏洞檢查、[#299](https://github.com/polluxyz/ledger-app/pull/299) 網頁 8 項修正。`main` 的 `76d12a4` 已於同日部署到開發環境：先備份 `ledger_dev`，再套用 `20261218100000_add_transaction_import`，資料表 28 變 38，既有筆數不變。3200 暫時服務回 401 且安全標頭齊全，已停止。匯入功能仍停用。正式相依套件剩 11 個 high，critical 為 0。
- 文件辨識的 6 項啟用前修正已委派[匯入線](transaction-import.md)，第 1 項已由 [#300](https://github.com/polluxyz/ledger-app/pull/300) 合併（`76d12a4`）。第 3、5 項由 [#301](https://github.com/polluxyz/ledger-app/pull/301)、第 6 項由 [#302](https://github.com/polluxyz/ledger-app/pull/302) 合併（`2b54caa`），尚未部署到開發環境。第 2、4 項與交易標題的決定見匯入線。匯入測試已由 [#307](https://github.com/polluxyz/ledger-app/pull/307) 加入 CI（`021052f`），整合 70 項、網頁 18 項，彙總工作要求兩者成功。`ci.yml` 已不再獨占。T14k 兩輪真實辨識已完成，虛構卡單 1,286/1,286、頁界 32/32，由 [#305](https://github.com/polluxyz/ledger-app/pull/305) 記錄（`1a1d4b1`，只改文件）。`main` 的 `940fad7` 與 `1464c8e` CI 失敗，都是 `apps/api/src/imports/import-review-staging.spec.ts:341` 超過 30 秒上限，後續版本通過。根因是審核程式在 1,286 筆時運算過慢。[#306](https://github.com/polluxyz/ledger-app/pull/306) 已合併（`e2ebe55`），重用查詢並快取幣別位數。本機單一測試 7.4 降到 5.3 秒，PR 的 CI 整檔 23.5 秒，只量 1 次。CI 主機較慢時仍可能逾時。[#308](https://github.com/polluxyz/ledger-app/pull/308) 改為整頁批次查來源（`01f8e0a`），沒有新增索引。[#309](https://github.com/polluxyz/ledger-app/pull/309) 擴充重複提示（`35fb6a7`），提示會變多。[#310](https://github.com/polluxyz/ledger-app/pull/310) 縮小歷史查詢範圍（`d964454`），修正約 33,500 筆以上時匯入失敗，50,000 筆全在同一天時確認要 9.4 秒。#301 起的版本都未部署。[#311](https://github.com/polluxyz/ledger-app/pull/311) 讓入帳自動填交易名稱（`f463d68`），開發者已在匯入線核可。該 PR 記錄：33,500 筆同日交易的入帳案例在本機超過 5 秒交易上限，#310 的程式重跑 2 次也逾時，逾時會整組取消；此測試不在 CI。後續進度見下方 12-24 紀錄與[匯入線交接](transaction-import.md)。
- 2026-12-23 匯入 T15a 已合併：[#316](https://github.com/polluxyz/ledger-app/pull/316)（`b22b811`），未部署。正式啟動會載入匯入路由，`IMPORT_ENABLED` 預設關閉，未開放時回 403 `IMPORT_NOT_OPEN`。新增 4 個可不設定的 `IMPORT_*` 變數，沒有 migration 或套件改動。拉取後先執行 `pnpm --filter @ledger/shared build`，否則 Web 型別檢查會失敗。真實主機、磁碟掛載、重開機、nginx、systemd 與 Linux 權限未驗證，留到 T15e 另審。同批合併的 [#312](https://github.com/polluxyz/ledger-app/pull/312)、[#313](https://github.com/polluxyz/ledger-app/pull/313)、[#314](https://github.com/polluxyz/ledger-app/pull/314) 只有文件與測試。
- 2026-12-24 匯入線（`msg_521e0f965b85`）：[#317](https://github.com/polluxyz/ledger-app/pull/317) 離線還原檢查（`e81546f`）、[#318](https://github.com/polluxyz/ledger-app/pull/318) 批次辨識與每日頁數上限（`7e16a85`）、[#319](https://github.com/polluxyz/ledger-app/pull/319) AI 交易名稱改短（`8912590`）、[#320](https://github.com/polluxyz/ledger-app/pull/320) 解析接受指定類型（`9acb970`）已合併，都未部署，匯入維持停用。main 沒有審查這 4 個 PR 的差異。開發環境仍是 `76d12a4`，部署時機待開發者決定。
- 2026-12-24 匯入線轉達開發者核可 3 件事。(1) 助手面板第 1 批在 `feature/assistant-panel`：移除 `/imports` 與 `/transactions/:transactionId` 頁，功能移入面板，開發者看過才合併。(2) 第 2 批對話式記帳只寫規格，核可後才改程式。(3) 文字記帳改走 Claude Code CLI 與訂閱，在 `docs/ai-text-claude-cli`，真實呼叫上限 44 次。main 已分配決策 547～556 與 `SC-P53`～`SC-P62`。切換開發環境（C4）前匯入線會通知，由主工作區重啟。
- `e81546f` 與 `7e16a85` 的 CI 失敗已處理。前者由 [#322](https://github.com/polluxyz/ledger-app/pull/322) 修正：匯入頁的帳本選單會在服務檢查完成時收起，屬產品缺陷。後者由 [#324](https://github.com/polluxyz/ledger-app/pull/324) 增加時間餘裕，CI 當次停頓的來源沒有查到。另有匯入辨識測試逾時，由 [#325](https://github.com/polluxyz/ledger-app/pull/325) 把該檔上限改為 30 秒。
- 2026-12-25 匯入線（`msg_602af75cacd0`、`msg_a63ff07a21d2`）：[#323](https://github.com/polluxyz/ledger-app/pull/323)、[#326](https://github.com/polluxyz/ledger-app/pull/326)、[#327](https://github.com/polluxyz/ledger-app/pull/327)、[#328](https://github.com/polluxyz/ledger-app/pull/328) 也已合併，`main` 為 `8b6e2bb`，沒有 migration、套件或 CI 改動，都未部署。[#326](https://github.com/polluxyz/ledger-app/pull/326) 起 `LLM_PROVIDER` 留空會停用文字解析。主工作區 `apps/api/.env` 已明確設為 `vertex-anthropic`，部署不受影響。[#329](https://github.com/polluxyz/ledger-app/pull/329) 與匯入請求上限 1 MB 進行中。
- 4e 助手對話規格已分配決策 557～574 與 `SC-P63`～`SC-P80`。助手面板第 1 批仍待開發者試用。C4 重啟開發環境前，匯入線會先通知。
- R1、R6 已部署。主工作區已在 `5b82e4d` 建置共用程式與 API，並切換開發環境的 2 個模型設定。3200 暫時服務的第 81 次請求在 4,237 ms 回 200，取得 1 筆日期與金額正確的支出草稿。驗證未寫入交易，已登出並停止暫時服務。[Haiku 交接](ai-4a.md)
- R11 已啟用優雅關機，API 安全標頭已合併。[PR #245](https://github.com/polluxyz/ledger-app/pull/245)
- 主工作區在 `7e986d6` 以鎖定版本安裝套件，並建置共用程式與 API。3200 暫時服務的 `GET /api/users/me` 回 401，帶 `nosniff` 與 `no-referrer`。在 `5b82e4d` 的 3200 暫時服務再次確認 401 回應具備 R11 標頭。其後已在 3000 埠實測同一路徑，回 401 且兩個標頭齊全。
- 10 月 L5 已完成 7 天觀察。平均 context 降至 85,352。快取讀取總量高於舊基準上限。[L5 實作紀錄](../../tasks/token-saving-plan.md#l5-觀察結果)

## 工作區追蹤

- [Web 規劃者](web-unslop.md) 已在原工作區接手。R5 已選自管 Linux。[審查線](review-specs.md) 和 [AI 線](ai-4a.md) 分別追蹤借還與語音驗收。
- 文件用量、安全標頭、Haiku 工作用 [#243](https://github.com/polluxyz/ledger-app/pull/243)、[#245](https://github.com/polluxyz/ledger-app/pull/245)、[#247](https://github.com/polluxyz/ledger-app/pull/247) 保存。本輪已釋放對應工作區，保留分支。

### 2026-11-21 整理紀錄

已從 5 個保留工作區的兩份 API 設定實際連線，10 次均回傳各區專屬測試庫。資料庫分配見[測試環境](../operations/test-environment.md)。

開始時共 10 個工作區。核對 Git、派工與對話後，未發現同一份交付物有 2 個執行中的寫入者。首頁的問題是對話角色錯置。借還先核對歷史證據，再做隔離補驗。語音也沿用原任務。工作區上下層調整不會轉移進行中的派工。

| 工作區           | 整理前上層 | 整理前分支                | 任務與對話狀態                                              | 負責人與處置或重查時機                            |
| ---------------- | ---------- | ------------------------- | ----------------------------------------------------------- | ------------------------------------------------- |
| main             | 無         | main                      | 跨線協調，對話執行中                                        | 主區協調者，每週日補查                            |
| web-unslop       | main       | feature/web-unslop        | 舊規劃回合結束，已交給新規劃者                              | Web 規劃者，首頁規格送審時                        |
| ai-4a            | main       | docs/ai-haiku-t3          | AI 線，無開啟對話                                           | 主區聯絡 AI 線，語音現場與匯入規劃銜接時          |
| voice-acceptance | main       | polluxyz/voice-acceptance | 語音 worker 回合結束，派工等開發者；有未提交記錄表          | 移至 ai-4a，語音負責人約到現場時                  |
| review-specs     | main       | docs/r5-backup-restore    | R5 規劃等 3 項回答；舊 F12 唯讀對話已結束，仍保留原因待確認 | 審查線協調者，收到 R5 回答或週日                  |
| debt-f12-close   | main       | polluxyz/debt-f12-close   | F12 補驗已保存於 #246，worker 已釋放                        | 移至 review-specs，人工驗收及誤建處理有結果時重查 |
| docs-usage-close | main       | polluxyz/docs-usage-close | #243 結案，worker 由 Orca 保留                              | 主區已釋放對話並移除工作區                        |
| r11-headers      | main       | fix/r11-headers           | #245 結案，worker 由 Orca 保留                              | 主區已釋放對話並移除工作區                        |
| ai-4a-haiku-t3   | ai-4a      | docs/close-haiku-t3       | #247 結案，對話已釋放，工作區仍在的原因待確認               | 主區已移除工作區                                  |
| agent-input      | main       | docs/agent-input          | #241 結案，無開啟對話，原保留原因待確認                     | 主區沿用本區修改派工文件；本次合併後移除          |

### 2026-11-22 每週補查

主區協調者從既有主工作區核對專案 `f96e827f-4140-47e3-b7f6-6712056fd649`。盤點基準是當時的遠端 main `7f76b4c`。6 區均在本機。3 條工作線直屬 main，2 個 worker 各在所屬工作線下。保留 6 區，移除 0 區，搬移 0 區。

下表統計寫入本次紀錄前的檔案。獨有提交按 Git 歷史計數。逐區檢查了 Git 忽略項目，包括本機設定、建置與測試輸出。各工作線的本機成果見對應交接。

| 工作區           | 獨有提交 | 已追蹤變更 | 未追蹤檔 | 保留原因、負責人與重查時機                                                   |
| ---------------- | -------: | ---------: | -------: | ---------------------------------------------------------------------------- |
| main             |        0 |          0 |        0 | 主區協調者保留主區與 3 條工作線。每週日 10:00（臺北時間）補查。              |
| ai-4a            |        2 |          0 |        0 | 2 個提交均列於已合併的 #244。AI 線協調者於語音現場驗收時重查子區。           |
| voice-acceptance |        0 |          1 |        0 | 語音負責人保留未提交的驗收表與使用者指定保留的對話。約到現場時重查。         |
| review-specs     |        0 |          0 |        0 | 審查線協調者等待 R5 的 3 項回答，並保留借還子區。收到回答時重查。            |
| debt-f12-close   |        1 |          0 |        0 | 補驗提交列於已合併的 #246。審查線協調者於 F12 現場驗收或取得清理授權時重查。 |
| web-unslop       |        0 |          0 |       17 | Web 規劃者保留規格草稿、截圖與工具。開發者審閱首頁草稿時重查。               |

盤點時主區有 1 個連線中的終端。依程序路徑可歸屬主區的對外連線有 2 條。其餘 5 區均無列出的終端或可按路徑歸屬的對外連線。Orca 本次未列出遺漏的主機。主區歷史派工有 2 筆外部終端紀錄，保留原因待確認，由主區協調者在下次週查核對。

## 替開發者部署

For deployment read [部署手冊](../operations/dev-deployment.md#替開發者部署)。

## 2026-11-29 每週補查

主區協調者以本機專案 `f96e827f-4140-47e3-b7f6-6712056fd649` 核對 6 區。基準為遠端 main `9774e55`。盤點時沒有開啟的 PR。3 條工作線直屬 main，2 個 worker 各在所屬工作線下。收起 0 區，搬移 0 區。既有排程下次於 12-06 10:00（臺北時間）執行。

下表記錄寫入本週交接前的數量。獨有提交按 Git 歷史計。忽略項將整個忽略目錄計為 1 項。已連線終端含一般終端。聊天只計 Orca 列出的聊天。審查區的聊天數隨派工釋放而變動。

| 工作區           | 上層         | 獨有提交 | 已追蹤變更 | 未追蹤檔 | 忽略項 | 已連線終端 | 原因、負責人與重查時機                                                                      |
| ---------------- | ------------ | -------: | ---------: | -------: | -----: | ---------: | ------------------------------------------------------------------------------------------- |
| main             | 無           |        0 |          0 |        0 |     15 |          4 | 主區協調者保留 3 條工作線。下次週查再核對 2 筆歷史外部終端，保留原因待確認。                |
| ai-4a            | main         |        2 |          0 |        0 |     14 |          1 | AI 線協調者仍有進行中的聊天與語音子區。語音現場驗收時重查。                                 |
| voice-acceptance | ai-4a        |        0 |          1 |        0 |     11 |          1 | 語音負責人保留驗收表與使用者指定保留的對話。現場驗收並回報後重查。                          |
| review-specs     | main         |        0 |          4 |        3 |     15 |          0 | 審查線協調者正在處理 R5，並保留借還子區。審閱結果回收、計畫定案時重查。                     |
| debt-f12-close   | review-specs |        1 |          0 |        0 |     15 |          0 | 借還補驗已合併，本機仍有驗收成果。審查線協調者於 F12 現場驗收或取得誤建成員清理授權時重查。 |
| web-unslop       | main         |        0 |          0 |       16 |     15 |          1 | Web 規劃者保留本機工具與截圖。網頁定案，或確認工具與截圖的保存位置並釋出終端時重查。        |

已比對 PR 的提交清單。AI 線 2 個獨有提交列於 [#244](https://github.com/polluxyz/ledger-app/pull/244)。借還區 1 個列於 [#246](https://github.com/polluxyz/ledger-app/pull/246)。兩個 PR 均已合併，各有 3 項檢查通過。Web 區停在 [#252](https://github.com/polluxyz/ledger-app/pull/252) 的合併提交，當下未指向分支。

派工、驗收與對話釋放見 [AI 線](ai-4a.md)、[審查線](review-specs.md) 與 [Web 線](web-unslop.md)。主區另有 1 個聊天。Orca 列出的主機只有本機，沒有遺漏主機。按本機程序路徑可歸屬到主區的對外連線有 3 條，其餘 5 區為 0。無法依路徑歸屬的連線未計入。6 區均有 Git 忽略項，涵蓋本機設定、建置、測試或本機成果。

## 2026-12-06 每週補查

本機專案 `f96e827f-4140-47e3-b7f6-6712056fd649` 有 7 區。遠端 main 與主區同在 `9edf507`。當時開啟的 PR 有 0 個。4 條工作線直屬 main。2 個 worker 各在所屬工作線下。收起 0 區，搬移 0 區，釋放 0 個 session。

下表記錄寫入交接前的數量。「獨有」按提交歷史計數。忽略目錄各計 1 項。聊天包括回合已結束的分頁。

| 工作區           | 父區         | 獨有 | 已追蹤變更 | 未追蹤檔 | 忽略項 | 聊天 | 終端 |
| ---------------- | ------------ | ---: | ---------: | -------: | -----: | ---: | ---: |
| main             | 無           |    0 |          0 |        0 |     16 |    1 |    1 |
| ai-4a            | main         |    2 |          0 |        0 |     14 |    1 |    0 |
| review-specs     | main         |    0 |          4 |        3 |     15 |    1 |    0 |
| account-types    | main         |    0 |          0 |        0 |     15 |    2 |    0 |
| web-unslop       | main         |    0 |          0 |       16 |     15 |    1 |    0 |
| voice-acceptance | ai-4a        |    0 |          1 |        0 |     14 |    1 |    0 |
| debt-f12-close   | review-specs |    1 |          0 |        0 |     15 |    0 |    0 |

主區協調者保留主區與 4 條工作線。Orca 只列本機，未列遺漏主機。按程序路徑可歸屬主區的對外連線有 3 條，其餘各區為 0。無法歸屬的連線未計入。寫入交接後重讀清單，仍為同一批 7 區。主區的連線終端由 1 個增至 4 個，其餘各區仍為 0 個。

主區歷史派工有 2 筆外部終端保留紀錄。`ctx_bd6c0dade6bd` 已退出。`ctx_7c9eb6414242` 的活動狀態不明。兩筆均標記「原因待確認」。主區協調者於下次週查核對。既有排程在本主區執行，下次為 12-13 10:00（臺北時間）。

各區的保留原因、負責人與重查時機見 [AI 線](ai-4a.md)、[審查線](review-specs.md)、[Web 線](web-unslop.md) 與[帳戶線](account-types.md)。

## 2026-12-13 每週補查

本機 Orca 專案為 `f96e827f-4140-47e3-b7f6-6712056fd649`。主區為 `D:/Projects/ledger-app`。以 GitHub 的 main `3843999` 為準。本機 main 在 `9edf507`，落後 9 個提交。寫入前已有 6 份未提交的交接。專案開啟的 PR 為 0 個。

| 工作區           | 父區         | 獨有提交 | 已追蹤變更 | 未追蹤檔 | 忽略項 | 聊天 | 終端 |
| ---------------- | ------------ | -------: | ---------: | -------: | -----: | ---: | ---: |
| main             | 無           |        0 |          6 |        0 |     16 |    1 |    1 |
| ai-4a            | main         |        2 |          0 |        0 |     14 |    1 |    0 |
| voice-acceptance | ai-4a        |        0 |          1 |        0 |     14 |    1 |    0 |
| review-specs     | main         |        0 |          0 |        0 |     15 |    2 |    1 |
| debt-f12-close   | review-specs |        1 |          0 |        0 |     15 |    0 |    0 |
| web-unslop       | main         |        0 |          0 |       16 |     15 |    1 |    0 |
| account-types    | main         |        0 |          0 |        0 |     15 |    2 |    0 |

獨有提交按 Git 歷史計算。忽略目錄各計 1 項。聊天包含已結束回合的分頁。Orca 主機清單只列本機，沒有遺漏主機。7 區均未列出監聽埠。本機有 1 條使用中的 SSH（遠端登入）連線，來自 Orca 終端程序。無法從程序路徑確認所屬工作區，原因待確認。

收起 0 區，搬移 0 區，釋放 0 個 session。主區協調者保留主區及 4 條直屬工作線。2 個 worker 均在所屬工作線下。主區的歷史外部終端中，`ctx_bd6c0dade6bd` 已退出，`ctx_7c9eb6414242` 的活動無法驗證。兩筆的保留原因待確認。主區協調者在連線歸屬明確或下次週查時重查。

各線交接記錄驗收、保留原因、負責人與重查時機。既有排程使用本主區，下次為 2026-12-20 10:00（臺北時間）。本輪紀錄留在主區，與上週未提交的交接一併保存。

## 2026-12-20 每週補查

本機主區為 `D:/Projects/ledger-app`。Orca 專案 ID 為 `f96e827f-4140-47e3-b7f6-6712056fd649`。GitHub main 與主區皆在 `b3505b2`，開啟的 PR 為 0 個。依舊規則 §2、§7.2 與現行清理規則核對 12 區。主區下有 6 條工作線，5 個 worker 均在所屬工作線下。

下表是寫入本輪交接前的數量。獨有提交與最新遠端 main 比較。忽略目錄各計 1 項。聊天包括回合已結束的分頁。

| 工作區             | 父區               | 獨有提交 | 已追蹤變更 | 未追蹤檔 | 忽略項 | 聊天 | 終端 |
| ------------------ | ------------------ | -------: | ---------: | -------: | -----: | ---: | ---: |
| main               | 無                 |        0 |          6 |        0 |     16 |    1 |    1 |
| ai-4a              | main               |        2 |          0 |        0 |     14 |    1 |    0 |
| voice-acceptance   | ai-4a              |        0 |          1 |        0 |     14 |    1 |    0 |
| review-specs       | main               |        0 |          0 |        0 |     15 |    2 |    0 |
| debt-f12-close     | review-specs       |        1 |          0 |        0 |     15 |    0 |    0 |
| web-unslop         | main               |        0 |          0 |       16 |     15 |    1 |    0 |
| account-types      | main               |        0 |          0 |        0 |     15 |    2 |    0 |
| web-ai-assistant   | main               |        0 |          1 |        1 |     11 |    1 |    0 |
| transaction-import | main               |        0 |          1 |        1 |     13 |    1 |    0 |
| import-t05         | transaction-import |       56 |          0 |        0 |     11 |    0 |    0 |
| import-t06         | transaction-import |        0 |          0 |        0 |     14 |    0 |    0 |
| import-t09-web     | transaction-import |       56 |          0 |        0 |     12 |    1 |    0 |

收起 1 區，搬移 0 區。本輪新釋放的 session 為 0 個。`import-t05` 的 9 筆完成回報、驗收及釋放均已核實。關閉後以 `orca worktree ps --json` 按同一專案 ID 核對，剩 11 區。分支 `polluxyz/import-t05` 仍指向 `cad2c07`。驗收及處置紀錄見[匯入線交接](transaction-import.md#2026-12-20-每週補查)。

主區協調者保留主區與 6 條工作線。Orca 只列本機，未列遺漏主機。12 區均無 Orca 列出的監聽埠。按程序及其上層可歸屬到主區的對外連線有 3 條，其餘各區均為 0。當時未發現已連線的 SSH 22 埠。主區有 2 筆歷史外部終端紀錄。`ctx_bd6c0dade6bd` 已退出。`ctx_7c9eb6414242` 的活動無法驗證，兩筆保留原因待確認。主區協調者下週重查。

各區的保留原因、負責人與重查時機見 [AI 與語音](ai-4a.md#2026-12-20-每週補查)、[審查與借還](review-specs.md#2026-12-20-每週補查)、[Web](web-unslop.md#2026-12-20-每週補查)、[帳戶](account-types.md#2026-12-20-每週補查)與[匯入及網頁助手](transaction-import.md#2026-12-20-每週補查)。既有排程綁定本主區，每週日臺北時間 10:00 執行。下次為 2026-12-27。

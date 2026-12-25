# 實作計畫：對話式助手第 1 段

> 狀態：**2026-12-24 開發者核可開始實作**，不含真實呼叫與合併面板。規格：[`phase-4e-assistant-chat.md`](../docs/specs/phase-4e-assistant-chat.md)。任務：[`phase-4e-assistant-chat-todo.md`](phase-4e-assistant-chat-todo.md)。

## 元件

- **明細端點**：`GET /ledgers/{ledgerId}/statistics/entries`。沿用統計的歸屬查詢，按交易加總。不碰 AI。
- **第 2 種固定請求**：文字服務目前只接受記帳草稿的 1 種輸出格式。新增「判斷種類」的格式，其他格式照樣拒絕。
- **判斷端點**：`POST /ai/assistant-turns`。檢查順序、固定說法、名單、額度與輸出檢查都在後端。
- **共用限流**：新舊 2 個 AI 端點用同一個每分鐘計數。每日計數已在同一處，直接沿用。
- **面板畫面**：回覆泡泡、查詢卡、明細、說明清單與快速按鈕。

## 順序與相依

1. **S1 明細端點**。從 `main` 開始，不相依面板與 C2，所以先做。
2. **S2 判斷端點**。相依 C2 合併，因為要改同一份文字服務格式。
3. **S3 面板畫面**。相依 S1、S2，並疊在面板分支上。面板是否合併由開發者試用後決定。
4. **S4 真實試驗**（SC-P80，82 次）。另行核可，核可前不執行。

每個任務各開 1 個 PR。S1 的 PR 一併帶入規格、本計畫與任務清單。

## 會改的主要檔案

- S1：`apps/api/src/statistics/`、`packages/shared/src/types/statistics.ts`、`apps/api/test/`。
- S2：`apps/api/src/ai/`、`apps/api/src/claude-cli/claude-text-wire.ts`、`packages/shared/src/types/`。
- S3：`apps/web/src/features/ai/`、`apps/web/src/api/`、`apps/web/e2e/`。

## 風險

| 風險                                       | 處理                                                     |
| ------------------------------------------ | -------------------------------------------------------- |
| 明細與統計各寫一套算法，日後不一致         | 共用同一個歸屬查詢與篩選函式。測試逐項和現有統計端點比對 |
| 明細洩漏他人的往來                         | 回應欄位逐一列出，不直接轉出資料列。測試用另一位成員讀取 |
| 1 萬筆算雜湊太慢                           | 沿用 SC-R13 的門檻量測。未達門檻不合併，先回報           |
| 放寬固定格式後，文字服務變成任意提示的入口 | 只接受 2 種完全相同的格式。其他值照樣拒絕並有測試        |
| 提示變長使記帳準確度下降                   | S4 重跑原有句子。退步時不上線                            |
| S3 與面板的圖示、動畫修改衝突              | 面板的 T17h 驗收後才派 S3                                |

## 評估過的其他做法

- **先只連到統計頁，不做明細**：不採用。開發者已核可可點開的明細。
- **直接用現有交易清單加總**：不採用。分帳與結清差額的算法不同，總額會對不上。
- **對話端點直接回查詢結果**：不採用。讀取失敗時要重問 AI，會多扣次數。
- **等面板合併後才開始**：不採用。S1 不相依面板，可以先完成。

## 驗證點

- S1 後：SC-P66、SC-P67、SC-P68、SC-P78，以及 SC-P69 的權限部分。
- S2 後：SC-P64、SC-P65、SC-P69 至 SC-P75、SC-P77 的後端部分。
- S3 後：SC-P63、SC-P76、SC-P79，並提供試用。
- 每個 `backend` 任務都要有獨立審查。協調者逐行讀差異，並自己重跑資料庫測試。

## S1 實作與驗證紀錄（2026-12-25）

- **實作**：在同一份 `RepeatableRead` 快照內複查成員資格，並執行 1 次歸屬查詢。先按交易加總份額，再算兩種口徑的總額、筆數、版本與當頁明細。資料庫用排序後的 JSON 陣列記錄每筆交易和每人的份額，再算 SHA-256。版本綁定讀取者、帳本與查詢條件，換每頁筆數仍能接續。
- **評估的做法**：直接加總交易清單會讓分帳與結清差額的金額偏離統計。把全部明細傳到應用程式算版本，需要傳送本頁以外的資料。採用共用的統計歸屬查詢，並在資料庫內完成版本計算。
- **SC-P66 至 SC-P69**：見 [明細端點測試](../apps/api/test/statistics-entries.e2e-spec.ts)。實作前 14 項皆因路由回 404 失敗。實作後 14 項全通過，統計端到端測試共 4 組 60 項通過。退出案例最初用了有帳目的成員，退出回 400。改以無帳目的檢視者透過正式端點退出。
- **本機檢查**：API 單元測試 106 組，2,186 項通過，15 項既有案例略過。共用套件 225 項、Web 單元測試 1,444 項通過。型別、程式碼規則、格式與建置都通過。

### SC-P78 效能

- 量測提交：`e449076f6341e23e6e7ef79e311b0ee9db35c7fb`。
- 環境：Node v24.22.1、PostgreSQL 18.4（x86_64 Windows）。Windows 11，Intel Core i9-12900F（24 個邏輯處理器）、63.8 GiB 記憶體。
- 方法：沿用 SC-R13 固定種子的 10,000 筆交易，含 1,500 筆多人分帳、100 筆差額分支及 30 筆軟刪除。查 2026 曆年，使用 `LEDGER`、每頁 5 筆。含驗證、授權、SQL、版本計算及回應。暖身 5 次，再依序量 100 次。
- 結果：最短 194.8 毫秒，中位數 224.2 毫秒，p95 234.1 毫秒，最長 239.4 毫秒。通過 p95 小於 500 毫秒的門檻。見 [效能測試](../apps/api/test/stats-perf.perf-spec.ts)。

全套 API 端到端測試與獨立審查由協調者驗收。

## S2 實作與驗證紀錄（2026-12-25）

- **實作**：新增 `POST /ai/assistant-turns`。期限、名額、扣次數與錯誤轉換沿用文字服務。新端點只多自己的清單、輸出格式與檢查。
- **模型格式**：單一扁平物件，以 `kind` 區分。記帳句子省略 `kind`，只寫 `drafts`，草稿輸出不比舊格式長。
- **評估的做法**：
  - 每種 `kind` 各一個分支：需要 `oneOf`，結構化輸出不支援。不採用。
  - 草稿外層一定寫 `kind`：增加輸出長度。不採用。
  - 在舊服務加分支判斷：兩種清單與檢查混在一起。改為獨立的服務。
  - 在控制器處理固定說法：業務邏輯要放服務。不採用。
- **大小**：格式 1,144 → 1,945 位元組。轉換後（代號清單為空）999 → 1,699 位元組。提示詞 4,399 → 6,758 位元組。提示詞量測用 2 個帳本、30 個分類、1 個帳戶。同一組樣本填入代號後，助手格式是 2,071 位元組，低於 12 KiB 上限。
- **驗收測試**：見 [端到端](../apps/api/test/ai-assistant-turns.e2e-spec.ts) 與 `apps/api/src/ai/` 的單元測試。
- **協調者驗收**（`ae1c3350`）：逐行審過差異，2 輪修正後接受。API 單元 2,446 項通過，15 項既有案例略過。端對端 72 組 1,011 項通過。格式、程式碼規則、型別與建置都通過。
- **未驗證**：沒有做真實呼叫。服務端是否接受新格式、小模型是否照提示詞回答，由 S4 驗證。

## S3 實作與驗證紀錄（2026-12-25）

- **實作**：桌機助手面板改呼叫 `POST /ai/assistant-turns`（保留舊端點給 900 像素以下入口與「重新檢整」）。新增 `use-assistant-turn.ts`、`use-statistics-entries.ts`、`assistant-help.ts`、`AssistantHelpList.tsx`、`AssistantQueryCard.tsx`、`AssistantQueryEntryDetail.tsx`、`AssistantTurnCards.tsx` 與 `AssistantChat.module.css`。`StatisticsFilter` 增加選填 `visibleGroups`，查詢卡只顯示分類篩選。同步修訂面板規格 PD1、AP-01 與對話規格 §3。
- **捨棄的做法**：
  - 保留桌機輸入框 `aria-label="用一句話記帳"`：檢視者與封存帳本不能記帳，改為依權限區分「記帳或查詢」／「查詢帳本」。
  - 在空面板開啟時就讀取含封存的帳本清單：會多送請求並影響匯入測試，改為有草稿或查詢回合時才讀取。
  - 在查詢明細沿用 `TransactionDetail`（含匯入來源探測）：查詢為唯讀功能，獨立成 `AssistantQueryEntryDetail.tsx` 以避免依賴匯入能力。
  - 用 `useEffect` 同步期間編輯草稿欄位：改於打開期間編輯器時初始化，符合 React lint 規則。
- **驗收測試**：見 `apps/web/src/features/ai/assistant-help.test.ts`、`AssistantQueryCard.test.tsx`、`AssistantChat.test.tsx` 與 `apps/web/e2e/assistant-chat.spec.ts`。
- **截圖**：1024 與 1440 像素淺／深色截圖（查詢卡、明細、說明清單、錯誤）存放於未追蹤的 `docs/artifacts/s3/`。
- **未驗證**：螢幕報讀由人操作確認（SC-P79）；真實 LLM 呼叫由 S4（SC-P80）驗證；全套 Web e2e（含非 AI 規格）未在本次重跑。

### S3 複查修正紀錄（2026-12-25）

- **修正**：
  1. `AssistantQueryCard.tsx` 以 `signature` 綁定查詢結果狀態：改條件立刻清除舊金額／舊列／舊錯誤並顯示「載入中…」；拆分首次讀取 `error` 與 `loadMoreError`；改條件同時重設 `loadingMore`。
  2. 切換方向時過濾型別不符的分類（清單未載入時清空）；`StatisticsFilterTags` 新增選填 `fallbackLabel`，查詢卡傳入「已選分類」避免顯示分類編號。
  3. 方向為「全部」時，每列顯示「收入」或「支出」標籤。
  4. `e2e/assistant-chat.spec.ts` 擴充 SC-P64 涵蓋記帳草稿與固定說法（「全部入帳」「撤銷上次匯入」「全部刪除」），並補上同意／外傳／上傳路徑攔截；截圖測試改由 `ASSISTANT_CHAT_SCREENSHOT_DIR` 控制。
  5. `AssistantChat.test.tsx` 補齊 SC-P76 切換帳本與登出丟棄晚到 `QUERY`／`DRAFTS` 回應的測試。
  6. `assistant-help.ts` 修正「分帳與結清」（勾選「分帳」、按旁側「›」、前往「交易」的「借還」與「共享」分頁）與「修改或刪除交易」（分開「儲存」與「刪除」）。
  7. `AiAssistant.tsx` 移除多餘的 `canOpen = true` 與不可達分支。
  8. `e2e/import-production.isolated.mts` 更新為「記帳或查詢」與 `/api/ai/assistant-turns`（保留全部草稿與 0 筆交易斷言）。
- **備註**：`stats.spec.ts:514` 偶發失敗不在本次範圍，未修改。55432 專庫維持開啟，未停止或刪除。

### S3 修正 2 紀錄（2026-12-25）

- **修正**：
  1. `AssistantQueryCard.tsx` 新增選填 `onInitialSettled`，首次讀取完成（成功或失敗）後在 `useLayoutEffect` 通知一次。`AssistantTurnCards.tsx` 與 `AiDraftList.tsx` 加上 `data-turn-id` 與轉傳回呼。`AiAssistant.tsx` 在使用者停在底部且該輪仍為最新一輪時捲動到該輪：整張放得下時顯示整張，放不下時從使用者句子開始顯示並確認金額在可見範圍內；等待期間往上捲、較舊卡片更新與「顯示更多」皆不捲動。
  2. `e2e/assistant-chat.spec.ts` 新增連問 3 句查詢卡可見範圍、等待時往上捲不強制捲動與按「顯示更多」捲動位置不變的測試；截圖測試改在調整視窗寬度與主題後等待有限動畫結束再拍（解決 `1440-light-query.png` 右側被切掉的問題）。
  3. `AiAssistant.tsx` 移除 `const active = isAssistantOpen;` 別名，改用解構重新命名並將決策 567 註解移到 `writable` 判斷處；`AssistantPanel.module.css` 移除已無人使用的 `.tooltip` 與 `.launcher:is(:hover, :focus-visible) .tooltip`（`AiEntry.tsx` 使用的是 `AiEntry.module.css` 自己的 `.tooltip`）。
- **重現證據**：新測試在 `9a85e80a` 上於第 2 張查詢卡（「那上個月呢」）失敗：`amountBottom` 為 `743`，超過對話區底端 `735.5`。
- **未驗證**：螢幕報讀人工確認（SC-P79）、S4 真實模型呼叫（SC-P80）、其他非 AI 端對端測試本次未重跑。

### S3 修正 3 紀錄（2026-12-25）

- **修正**：
  1. `AiAssistant.tsx` 新增 `programmaticScrollTop` 與 `applyScrollTop`，將 `chat.current.scrollTop` 的程式寫入統一經過 `applyScrollTop`（`useLayoutEffect` 捲底、`scrollQueryTurnIntoView`、`overlayRestore`）。只在 `scrollTop` 實際移動超過 `0.5px` 時記錄目標位置；`onScroll` 若收到與目標誤差 `<= 2px` 的事件就略過，避免程式捲動把 `atBottom` 誤設成 `false`。
  2. `submit()` 在送出文字與附件時重設 `atBottom.current = true`，確保新問題與新回答進入畫面；送出後等待期間使用者自行往上捲時仍由 `onScroll` 解除跟隨。`clearConversation()` 一併重設 `programmaticScrollTop.current = null`。未新增任何 `setTimeout`。
  3. `e2e/assistant-chat.spec.ts` 新增 2 個案例：`1440x620` 連問 3 句再送「午餐 120」、`1440x900` 按「顯示更多」後滾輪捲 `5px` 再連問 3 句與「午餐 120」，驗證每張金額與「確認入帳：午餐」都在對話區可見範圍內。既有「等待時往上捲」與「顯示更多」捲動測試未放寬。
- **重現證據**（起點 `13aa0507`，對照 `55445` 暫存庫）：
  - `1440x620` 案例失敗：`targetBottom` 期望 `<= 472.5`，實際 `977`（`e2e/assistant-chat.spec.ts:398`）。
  - `1440x900` 案例失敗：`targetBottom` 期望 `<= 735.5`，實際 `1072.5`（`e2e/assistant-chat.spec.ts:458`）。
- **驗證**：`pnpm format:check`、`pnpm lint`、`pnpm typecheck`、`pnpm build` 通過；`e2e/assistant-chat.spec.ts` 與 `e2e/ai-draft.spec.ts` 23 項通過、1 項略過（截圖需環境變數啟用）；Web 單元測試 156 檔 2,101 項通過；暫存資料庫 55445 已停止並刪除。
- **未驗證**：螢幕報讀人工確認（SC-P79）、S4 真實模型呼叫（SC-P80）、其他非 AI 端對端測試本次未重跑。

### S3 收尾紀錄（2026-12-26）

- **試用後的修改**：助手圖示改回大星、右上十字與左下小圓。按鈕下方的圓點移除。面板開啟時，十字與小圓在同一瞬間逐格換形狀，關閉動畫時停用。規則見 [面板規格](../docs/specs/phase-4d-assistant-panel.md) 的 PD13 與 AP-21。
- **捨棄的做法**：一次性旋轉（開發者試用時看不出來）；十字與小圓輪流閃爍（開發者要求同時變化）。
- **驗證**：
  - `1881bc46`：API 單元 2,463 項、Web 單元 2,101 項、匯入核對 14 項、匯入流程 4 項通過。一般瀏覽器測試 176 項通過、1 項失敗。失敗的是 `stats.spec.ts:514`，原因是首頁右側欄的寬度動畫，已由 #337 修正。
  - `70ac52e2`：格式、程式碼規則與型別檢查通過，相關網頁測試 31 檔 664 項通過。整套瀏覽器測試沒有在本機重跑，由 PR 的 CI 執行。
- **開發者核可**：2026-12-26 試用圖示與對話介面後同意合併。
- **未驗證**：螢幕報讀（SC-P79）改列獨立任務。真實模型對查詢句子的判斷由 S4 驗證。`import-production.isolated.mts:125` 在 `13aa0507` 失敗過 1 次，原因不明，之後沒有再出現。

### S3 的 CI 失敗與修正（2026-12-26）

- **現象**：PR #339 第 1 次 CI 有 1 項失敗：`AssistantAttachment.test.tsx` 的「同意／批次 404」。請求紀錄多出 1 筆 `GET`。
- **原因**：測試在替換 `fetch` 之前就畫出畫面，`GET /users/me` 因此送到真的網路。CI 沒有伺服器，請求失敗後約 1 秒自動重試。案例執行超過 1 秒時，重試就混進請求紀錄。這個寫法在 `main` 已存在，與 S3 的功能無關。
- **重現**：讓第 1 次請求失敗並把案例拉長到 1 秒，6 個「批次 404」案例有 5 個失敗，錯誤訊息與 CI 相同。
- **修正**：該測試檔替換 `useCurrentUser`，與其他助手測試一致。同樣的重現條件下 6 個都通過。斷言沒有放寬。

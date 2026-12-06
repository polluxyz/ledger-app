# 2t AI 帳戶候選＋機構必填：計畫

依據 [spec 2t](../../docs/specs/phase-2t-ai-account-candidates.md)（開發者 2026-12-03 核可）。開發者同日核可本計畫。工作區 `account-types`。spec、plan、todo 在分支 `docs/ai-account-candidates` 送審；核可後從 `main` 開 `feature/ai-account-candidates` 實作，一個實作 PR。Web 與 API 同一個 PR、同一次部署（決策 509、510）。2026-12-03 完成並歸檔。

## 分工

- 協調者（Claude，account-types）：spec、plan、todo；派工；逐項驗收；真實模型驗收（SC-AC8）；自己重跑全套與 migration 驗證；開 PR；部署前處理 dev 違規列；收尾。
- worker A（Codex `backend`）：T1 shared、T2 API 與 migration，同一個 dispatch 依序執行。
- worker B（Codex）：T4 Web。網頁設計與實作由 Codex 負責（記憶「網頁設計與實作交給 Codex」）。
- 兩個 worker 都在本工作區作業，不另開工作區、不開 PR、不合併。兩者不同時作業：T4 在 T2 驗收後才派。
- 開發者：審 spec、plan、todo 並回答 spec §9；預覽並決定合併；SC-AC8 反例失敗時決定是否改送種類。

## 順序與相依

1. T0 協調者：依開發者回覆改 spec §9 與相關決策、SC；spec 標成已核可並補 §10；`docs/README.md`、交接檔。確認兩個 env 檔連 `ledger_account_types_test`。從 `main` 開 `feature/ai-account-candidates`。
2. T1 worker A：shared 目錄加 `other`、必填判斷、`matchesInstitutionText`、`searchInstitutions` 排序；`TransactionDraft` 兩個新欄位；錯誤碼；SC-AC1；shared build。依賴 T0。
3. T2 worker A：
   - 需求 B：migration、`accounts.service.ts`、DTO 說明、補測試資料的機構（SC-AC6、SC-AC7）。
   - 需求 A：wire format、Vertex schema、`ai-catalog.ts` 與 prompt、`ai-draft-validation.ts`、假模型、回應 DTO（SC-AC2～SC-AC5）。
   - spec §5 對 4a、2q、2s 的加註。
   - 依賴 T1。先做需求 B，因為補測試資料會動到 A 也用的 e2e。
4. T3 協調者真實模型驗收（SC-AC8）：依賴 T2 驗收。結果寫進本計畫「真實模型驗收」。反例任何一次不符就停下來問開發者，T4 暫緩。
5. T4 worker B：Web 需求 A（W356～W360）與需求 B（W361、W362）；元件測試與 e2e（SC-AC9～SC-AC11）；全套驗證（SC-AC14）；截圖（SC-AC12）。依賴 T3。
6. T5 協調者驗收與 PR：讀完整 diff；自己重跑全套；自己再驗 SC-AC7；逐張看截圖；用 pr skill 開 PR；CI 全綠。依賴 T4。
7. T6 開發者預覽與合併：
   1. 通知 main。
   2. 開發者在 dev 網頁把「備用帳戶」補上指定機構（或協調者用開發者提供的登入經 API 補）。不直接改資料庫。
   3. 唯讀查 `ledger_dev`：銀行、信用卡沒有機構的帳戶數為 0（SC-AC13）。
   4. 停主工作區 API 與 Vite；以 `ledger_dev` 為範本建立 `ledger_account_types_preview`；對複本套 migration。
   5. 本工作區以 3000、5173 啟動 API（`DATABASE_URL` 指向複本，AI 用 dev 的模型設定）與 Vite。
   6. 開發者預覽 AI 記帳候選與新增帳戶；看完停掉，重開主工作區的 API 與 Vite。滿意後 squash merge。
   - 依賴 T5。
8. T7 部署 dev：通知 main；主工作區 `git pull --ff-only`；`pg_dump` 備份 `ledger_dev`；部署前再查違規列為 0；`prisma generate`、`prisma migrate deploy`；重啟 API 與 Vite（`dev:family`）；刪除預覽複本。依賴 T6。
9. T8 收尾：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫；收尾 PR。依賴 T7。

## 風險與對策

| 風險                                                                | 對策                                                                                                                                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 真實模型對「刷卡」仍回某張卡的代號，候選不出現                      | prompt 明寫付款方式規則與反例（決策 500）；SC-AC8 每句跑 3 次；反例失敗就停下來問開發者，不自行改送種類                                                                                                 |
| 真實模型把機構寫成目錄沒有的字樣（例如「國泰世華卡」），得 0 個候選 | 決策 495 刻意只做完全比對，0 個候選時草稿顯示「帳戶未提供」，使用者仍可點草稿開表單選。SC-AC8 記下模型實際給的字樣；常見字樣對不到時，協調者提議補別名，經開發者同意再改目錄                            |
| 新增 4 個條件欄位讓 Vertex schema 超出限制或出現 `anyOf`            | 種類用固定列舉；機構用字串加長度限制；SC-AC4 檢查整份 schema；T3 用真實模型實際呼叫一次                                                                                                                 |
| migration 在有違規列的資料庫失敗                                    | migration 只加約束；部署前查違規列為 0（T6、T7 各一次）；失敗時 Prisma 記錄失敗的 migration，要先補資料，再用 `prisma migrate resolve --rolled-back` 標記後重新部署。回滾寫在 PR：另寫 migration 刪約束 |
| 測試資料大量補機構，漏改導致 e2e 失敗或改壞既有斷言                 | worker A 以 grep 列出所有建銀行、信用卡帳戶的位置；協調者讀完整 diff，確認只加 `institutionId`、斷言未改                                                                                                |
| PATCH 改種類與另一個請求交錯，寫出沒有機構的銀行帳戶                | 必填判斷在既有的 `SELECT … FOR UPDATE` 之後；資料庫 CHECK 兜底，`rethrowConstraint` 對應成 400 `INSTITUTION_REQUIRED`                                                                                   |
| 候選 ID 在 Web 的 `useAccounts()` 對不到名稱（帳戶剛被刪）          | W357：對不到的不列，全部對不到就不顯示按鈕；草稿仍不完整，使用者可開表單                                                                                                                                |
| 舊用戶端或快取的 Web 收不到必填提示，送出後才看到 400               | Web 與 API 同版部署；錯誤訊息表有「請選擇機構。」；行動版尚未開發                                                                                                                                       |
| 預覽 API 誤連 `ledger_dev` 或測試資料庫                             | 啟動前印出實際連線的資料庫名稱；以環境變數覆寫 `DATABASE_URL`，不改 `.env` 檔                                                                                                                           |
| 真實模型驗收用到金鑰，結果外洩                                      | 金鑰只從主工作區既有的環境變數讀入程序，不寫進檔案、指令列或報告；結果只記句子、草稿欄位與候選帳戶名稱                                                                                                  |
| 真實模型驗收的測試帳號混進 dev 正式資料                             | 驗收 API 連預覽複本以外的暫時資料庫（`ledger_account_types_ai`，從 test 的 migration 建），只呼叫 parse；驗完刪除                                                                                       |
| Web 單元測試以預設並行數執行不穩定                                  | 一律 `--maxWorkers=4`                                                                                                                                                                                   |
| e2e 與其他工作區同時跑，固定連接埠衝突                              | 依 `docs/operations/test-environment.md` 一台主機一套 Web e2e；worker 執行 migrate 前印一次實際連線目標                                                                                                 |

## 替代方案與取捨

- 需求 A、B 分兩個 PR：每個 PR 較小。但兩者都改 `institutions.ts` 與帳戶測試資料，而且 A 的機構篩選要 B 保證銀行、信用卡都有機構才完整。分開要改兩次同樣的檔案，不採用（決策 510）。
- 一個 worker 從 T1 做到 T4：少一個 dispatch。但開發者要求網頁設計交給 Codex 的 Web 角色，而且 T3 真實模型驗收可能改變 A 的設計，Web 等 T3 通過再做比較穩，不採用。
- Web 與 API 同時開工：較快。但兩個 worker 在同一個工作區同時 commit 容易衝突，而且 T3 可能推翻契約，不採用。
- 用 `NOT VALID` 加約束，先不管既有違規列：部署不會失敗。但 dev 會留下違規資料，AI 篩選也不完整，開發者已選擇這次修正資料後加約束，不採用（spec §6 Never）。
- 在 migration 裡自動幫違規帳戶補「其他」：部署一步完成。但這是替使用者選機構，開發者要求補哪家先問，不採用。
- 真實模型驗收直接用 dev API：不用另開程序。但 dev API 是 main 的版本，沒有本次的條件欄位，不採用。

## 真實模型驗收

2026-12-03，協調者執行。模型設定：`LLM_PROVIDER=vertex-anthropic`、`VERTEX_MODEL=claude-haiku-5-5`、`VERTEX_LOCATION=global`（與 dev 相同）。分支 `ade06a8` 建置後在埠 3310 啟動，連暫時資料庫 `ledger_account_types_ai`（34 個 migration，含 `Account_institution_required`）。測試帳號只呼叫 register、建帳戶、parse，沒有寫交易。驗完刪除資料庫，`pg_database` 查 0 列。

帳戶：台新信用卡（`taishin`）、國泰 Cube（`cathay`，信用卡）、國泰活存（`cathay`，銀行）、註冊預設的現金。

| 句子                 | 預期                                   | 第 1 次                    | 第 2 次 | 第 3 次                    |
| -------------------- | -------------------------------------- | -------------------------- | ------- | -------------------------- |
| 刷卡 120 午餐        | 候選：兩張信用卡                       | 符合                       | 符合    | 符合                       |
| 國泰信用卡 300 晚餐  | 選定國泰 Cube                          | 符合                       | 符合    | 符合                       |
| 用國泰付 300         | 候選：國泰 Cube、國泰活存              | 符合                       | 符合    | 符合                       |
| Cube 刷 200          | 選定國泰 Cube                          | 符合                       | 符合    | 符合                       |
| 付現 50 早餐         | 選定現金                               | 符合                       | 符合    | 符合                       |
| 從國泰轉 1000 到台新 | 轉出候選：兩個國泰；轉入選定台新信用卡 | 轉出選定國泰活存；轉入留空 | 符合    | 轉出選定國泰活存；轉入留空 |

- 反例（第 1 句）3 次都符合，T4 照計畫進行。
- 第 6 句 3 次中 2 次不符。判斷是模型沒照 prompt，不是別名缺漏：「國泰」「台新」都是目錄別名，第 2 次也證明兩端都對得到；prompt 已寫「轉帳兩端分別判斷」。不符時轉出端可能是模型直接回國泰活存的代號，也可能是回 `"?"`＋`BANK`＋國泰，後端依決策 498 篩出唯一的活存而直接選定；轉入端若回 `BANK`＋台新會篩出 0 個。API 回應看不到模型原始輸出，兩端的實際回法都無法區分（兩位 advisor 交流時指出，12-03 修正原本「模型直接回代號」的推斷）。另一個可能的因素：wire format 把 `account`、`toAccount` 排在條件欄前面，Vertex 關閉 thinking 時模型可能先寫代號再補條件；本次不處理，若日後要查，單獨比較欄位順序，不和 prompt 同時改。
- 不符時的使用者影響：轉出端被預選國泰活存，使用者可在草稿改；轉入端留空，草稿不完整，要開表單選。沒有寫錯資料。
- 模型給的機構字樣：API 回應不含模型原始輸出，無法記錄。

### 12-03 轉帳規則重驗（開發者選項 2）

開發者選選項 2：照兩位 advisor 的共識，在 `ai-catalog.ts` 的帳戶規則後加轉帳規則（「轉帳不代表銀行帳戶。兩端都只提機構時，各回 "?"。即使只有一個帳戶符合，也要回 "?"，交給後端篩選。」加上用「甲」「乙」的範例，明確點名帳戶仍回代號）。只試 1 輪，任何 1 次不符就還原 prompt、記成已知限制。欄位順序不動。

同樣的模型設定與帳戶；分支加上新 prompt 建置後在埠 3310 啟動，連新建的 `ledger_account_types_ai`（34 個 migration，含 `Account_institution_required`）。只呼叫 register、建帳戶、parse。驗完停 API、刪除資料庫，`pg_database` 查 0 列。

| 句子                    | 預期                                   | 第 1 次 | 第 2 次 | 第 3 次 |
| ----------------------- | -------------------------------------- | ------- | ------- | ------- |
| 刷卡 120 午餐           | 候選：兩張信用卡                       | 符合    | 符合    | 符合    |
| 國泰信用卡 300 晚餐     | 選定國泰 Cube                          | 符合    | 符合    | 符合    |
| 用國泰付 300            | 候選：國泰 Cube、國泰活存              | 符合    | 符合    | 符合    |
| Cube 刷 200             | 選定國泰 Cube                          | 符合    | 符合    | 符合    |
| 付現 50 早餐            | 選定現金                               | 符合    | 符合    | 符合    |
| 從國泰轉 1000 到台新    | 轉出候選：兩個國泰；轉入選定台新信用卡 | 符合    | 符合    | 符合    |
| 從台新轉 1000 到國泰    | 轉出選定台新信用卡；轉入候選：兩個國泰 | 符合    | 符合    | 符合    |
| 從國泰活存轉 500 到現金 | 轉出選定國泰活存；轉入選定現金         | 符合    | 符合    | 符合    |

- 24 次全部符合，保留新 prompt。前 5 句沒有退步；反向轉帳與明確點名的轉帳也符合，排除模型只背範例。
- 只改 prompt 就 24 次都符合，欄位順序不另外處理。

## 實作紀錄

- 12-03 T0：`feature/ai-account-candidates` 從 `docs/ai-account-candidates`（`c21a10d`）開，不是直接從 `main`。`main` 仍在 `3fe603d`，只差送審的 3 個文件 commit；spec 與程式一起提交，`docs/ai-account-candidates` 不另開 PR。
- 12-03 T2：worker A 發現 `account-types.e2e-spec.ts` 有斷言直接驗「銀行、信用卡可不帶機構」與「`post` 銀行改信用卡成功並清空」，和決策 503～505 衝突，只補測試資料無法通過。協調者准許只修訂被決策 503～505 取代的斷言，電子錢包等其他斷言不動；worker 逐條列出改動，協調者讀 diff 對照。todo T2 的「既有斷言未改」改以此清單驗收。
- 12-03 T4：worker B 回報 4 處 Web 斷言和決策 503～507 衝突：`accounts.test.tsx:233`（郵局切信用卡後不再送出 null，改成「新增」停用）、`:280`（信用卡改選台新後送出）、`:372`（清除銀行機構後「儲存」停用，分組順序斷言保留），以及 `institution-picker.spec.ts:162`（選單 40 筆改 41 筆，最後一列是「其他」）。未分組銀行的 fixture 改成 `other`（決策 508）。協調者核准，條件是無關的斷言不改，worker 逐條列出舊斷言、新斷言、決策號。
- 12-03 SC-AC8 第 6 句：開發者選選項 2，協調者改 `apps/api/src/ai/ai-catalog.ts` 的轉帳規則，`ai-catalog.spec.ts` 加 2 個斷言。spec 決策 500 補轉帳規則，SC-AC8 加反向轉帳與明確點名轉帳兩句，與程式同一個 commit。真實模型 24/24 符合，見「12-03 轉帳規則重驗」。
- 12-03 T6：開發者在 dev 網頁把「備用帳戶」改成國泰世華；唯讀查 `ledger_dev` 違規 0 筆（SC-AC13）。協調者建好預覽複本 `ledger_account_types_preview` 並套好 migration，分支 API 實際連到複本。預覽服務開滿背景工作 2 小時上限自動結束，開發者選擇不預覽。PR [#263](https://github.com/polluxyz/ledger-app/pull/263) 最終 head `f1a21d3` 的 CI run `47017337703`、CodeQL run `47017337728` 通過，squash merge 為 `df684d1`。
- 12-03 T7：主工作區快轉到 `df684d1`，備份後部署 migration，重開 dev API 與 Vite。dev 服務改用獨立程序啟動，不受背景工作時間上限影響。細節見 [todo](ai-account-candidates-todo.md) T7。
- 12-03 T8：6 個 Dispatch 都已退出、終端機已釋放，信箱無待收訊息。預覽複本、測試資料庫 `ledger_account_types_test` 已刪除；為預覽複製的 logo 已從本工作區移除。

## 未處理

（實作中發現範圍外的可修處，記在這裡，不擴大本次改動。）

- 390px 寬時對話框遮罩右側約 15px 沒覆蓋，原有帳戶面板相同，屬既有 Dialog 行為；手機版面暫定。
- SC-AC12 的開發者預覽沒有執行（開發者 12-03 選擇不預覽）。如果在 dev 實際使用發現問題，另開修正。

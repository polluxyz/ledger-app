# 2s 機構選單：計畫

依據 [spec 2s](../../docs/specs/phase-2s-institution-picker.md)（開發者 2026-12-02 核可）。工作區 `account-types`，分支 `feature/institution-picker`，一個實作 PR。Web 與 API 同一個 PR、同一次部署（決策 476）。開發者 2026-12-02 核可本計畫；同日完成並歸檔。

## 分工

- 協調者（Claude，account-types）：spec、plan、todo；派工；核可官方核對的差異；逐項驗收；自己重跑全套與 migration 驗證；開 PR；部署前預查 dev 舊值；收尾。
- `default` worker A（Codex）：T2 shared 目錄、T3 API 與 migration、T4 Web，同一個 dispatch 依序執行。在本工作區作業，不另開工作區、不開 PR、不合併。
- `default` worker B（Codex）：T1 對官方來源核對 §4.2 清單。只上網查證、回報結果，不改 repo 任何檔案，不執行 git 寫入。
- 開發者：核可 T1 的差異（只有和 spec 不同時才問）；在本工作區的 dev 預覽選單操作；決定合併。

## 順序與相依

1. T0 協調者：spec 標成已核可；plan、todo；`docs/README.md`、交接檔。一個 commit。兩個 env 檔已確認連 `ledger_account_types_test`。
2. T1 worker B：依決策 482 下載官方原始檔，逐筆核對 §4.2 的代碼、名稱、允許種類與「核」欄，回報來源網址、下載日期與差異清單。依賴 T0。
3. T2 worker A：`packages/shared/src/constants/institutions.ts`、測試（SC-IP2、SC-IP3）、`types/account.ts`、`index.ts`；刪除 `institution-brands.ts` 與其測試；shared build。依賴 T0，與 T1 同時進行，先用 §4.2 初稿。
4. T1 收斂：協調者核對 T1 回報，差異寫進本計畫「官方來源核對」。差異只是別名補齊或「核」欄結論，協調者直接核可；要增刪機構或改名稱、代碼，先問開發者並改 spec。核可後交 worker A 套用到 T2。依賴 T1、T2。
5. T3 worker A：migration、`schema.prisma`、DTO、`accounts.service.ts`（PATCH 鎖列）、`ai-catalog.ts`、錯誤碼；API 單元與 e2e（SC-IP4～SC-IP6、SC-IP8）；本機驗 migration（SC-IP7）；spec §5 對 2q、2r 的加註。依賴 T1 收斂。
6. T4 worker A：`InstitutionCombobox`、`AccountDialog`、`AccountList`、`InstitutionBadge`、fixture；元件測試與 e2e（SC-IP9～SC-IP11）；全套驗證（SC-IP13）；8 張截圖（SC-IP12）。依賴 T3 驗收（Web 要用 API 的新欄位跑 e2e）。
7. T5 協調者驗收與 PR：讀完整 diff；自己重跑全套；自己再驗 SC-IP7；逐張看截圖；用 pr skill 開 PR；CI 全綠。依賴 T4。
8. T6 開發者預覽與合併：先通知 main。協調者停掉主工作區的 dev API 與 Vite，以 `ledger_dev` 為範本建立暫時資料庫 `ledger_account_types_preview`（`CREATE DATABASE … TEMPLATE`，完整複製一份）。在複本唯讀查出所有非空的舊機構值，列出「轉成哪個代號」「會被清空」給開發者看。之後對複本套 migration，在本工作區以 3000、5173 啟動 API（`DATABASE_URL` 指向複本）與 Vite。開發者用自己的測試帳號預覽。看完停掉，重開主工作區的 API 與 Vite。滿意後 squash merge。依賴 T5。
9. T7 部署 dev：先通知 main。依 [部署手冊](../../docs/operations/dev-deployment.md) 在主工作區 `git pull --ff-only`；先用 `pg_dump` 備份 `ledger_dev`；`prisma generate`、`prisma migrate deploy`；重啟 API 與 Vite（`dev:family`）。以 API 抽查轉換結果與 T6 列給開發者的清單一致。刪除 `ledger_account_types_preview`。依賴 T6。
10. T8 收尾：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker、測試資料庫；收尾 PR。依賴 T7。

## 風險與對策

| 風險                                                                                                  | 對策                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 清單憑記憶整理，代碼或名稱錯誤，或漏收、多收機構（例如華泰銀行 102）                                  | T1 只用官方原始檔（中央銀行、財金公司、金管會）；記下網址與下載日期；差異逐筆列出，協調者核可後才進程式；SC-IP1                                                                      |
| T2 先用初稿寫，T1 回報後要改目錄                                                                      | 目錄集中在 `institutions.ts` 一個陣列，測試檢查結構而不是逐筆寫死；T1 收斂後只改資料列；T3 開始前目錄必須已套用 T1 結果                                                              |
| migration 把對得上的舊值轉錯代號，或清掉不該清的值                                                    | 對照表從 shared 目錄產生成 SQL 快照；SC-IP2 保證同一種類內名稱與別名不重複；SC-IP7 在暫時資料庫逐列驗證，並比對帳戶數、交易數、餘額；部署前協調者預查 `ledger_dev` 的舊值給開發者看  |
| migration 刪掉舊欄位後無法還原                                                                        | 開發者 12-02 第 5 項已同意清空對不上的值；dev 資料全是測試資料；部署前仍先列出會被清空的值並取得同意。回滾方式寫在 PR：還原 commit 並另寫 migration 加回欄位（被清空的文字無法復原） |
| PATCH 同時改種類與機構時，兩個請求交錯寫出不相容的組合                                                | `$transaction` 內 `SELECT … FOR UPDATE` 鎖帳戶列，照 `accounts.service.ts` 既有的 `remove` 寫法；資料庫 CHECK 只擋「種類不允許機構」；SC-IP5 並行 20 次                              |
| 舊用戶端仍送 `institution`，全域 ValidationPipe 回 400                                                | Web 與 API 同一個 PR、同一次部署；行動版尚未開發；SC-IP4 驗舊欄位回 400                                                                                                              |
| 自寫 Combobox 的 Esc 同時關掉外層對話框，或在 390px 被對話框裁切                                      | 決策 488：`Dialog.tsx` 的 Esc 監聽與原生 `<dialog>` cancel 事件都處理；SC-IP9 驗 Esc 兩段行為；W350 與 SC-IP12 的 390px 截圖                                                         |
| 搜尋排序或全形數字處理和規格不同                                                                      | 正規化沿用 2r 決策 466 的處理；SC-IP3 逐條驗 `812`、`８１２`、`81`、`richart`、`樂天`、`960`                                                                                         |
| 預覽時對 `ledger_dev` 套了分支的 migration，之後 PR 修改 migration，`ledger_dev` 的紀錄和最終版不一致 | 預覽只用 `ledger_dev` 的複本 `ledger_account_types_preview`；`ledger_dev` 合併後才由主工作區正式部署                                                                                 |
| 預覽用的 API 誤連 `ledger_dev` 或測試資料庫                                                           | 啟動前印出實際連線的資料庫名稱；以環境變數覆寫 `DATABASE_URL`，不改 `.env` 檔；啟動後以 API 讀帳戶確認看得到開發者的測試資料                                                         |
| 建立複本需要 `ledger_dev` 沒有其他連線                                                                | 先停主工作區的 dev API；建立失敗就回報，不強制中斷其他連線                                                                                                                           |
| migration 失敗或轉換結果不對，dev 資料受損                                                            | 部署手冊要求改 schema 前先 `pg_dump` 備份 `ledger_dev`；T6 已在複本跑過同一個 migration                                                                                              |
| Web 單元測試以預設並行數執行不穩定                                                                    | 一律 `--maxWorkers=4`（2r 記錄）                                                                                                                                                     |
| e2e 與其他工作區同時跑，固定連接埠衝突                                                                | 依 `docs/operations/test-environment.md` 一台主機一套 Web e2e；兩個 env 檔已指向 `ledger_account_types_test`，worker 執行 migrate 前印一次實際連線目標                               |
| 兩個 worker 同時在本工作區作業                                                                        | worker B 不改任何檔案、不跑測試、不執行 git 寫入；只有 worker A 會 commit                                                                                                            |
| 2r 的 logo 在本工作區不存在，預覽看不到圖                                                             | 預覽用 `pnpm --filter @ledger/web dev`；沒有圖時顯示文字頭像（決策 485）。要看圖時，協調者把主工作區 `local/` 複製一份到本工作區，預覽完刪除                                         |

## 替代方案與取捨

- 一個 worker 從 T1 做到 T4：少一個 dispatch。但查證要大量上網，和寫程式同時做會拉長 T2 的開始時間。改由 worker B 專做查證，與 T2 同時進行。
- T1 由協調者自己查：協調者已整理初稿，自己核對容易放過自己的錯。改由另一個 worker 獨立核對。
- 預覽時只換 Vite、API 留在主工作區：主工作區的 API 沒有 `institutionId`，選單無法儲存，不採用。
- 預覽直接對 `ledger_dev` 套分支的 migration：少一個資料庫。但合併前 migration 還可能修改，`ledger_dev` 會留下和最終版不同的紀錄，不採用。改用複本預覽，合併後才正式部署。
- 預覽用空的資料庫：開發者看不到自己的測試資料轉換後的樣子，不採用。
- 對照表在 migration 內用程式（TypeScript）跑，不寫成 SQL：Prisma migration 只執行 SQL；另寫腳本要在部署流程加步驟，不採用。對照表以 SQL VALUES 寫死，是當下目錄的快照（spec §4.3）。

## 官方來源核對

T1 由 Codex worker B（`ctx_958cc2249883`）於 2026-12-02 完成，原始檔下載到本機 `%TEMP%\2s-t1-sources\`（不進 repo）。協調者解開附表 5 抽驗信用卡發卡名單，結果和回報一致。

| 代號 | 來源                                                | 網址                                                                        | 用途                                       |
| ---- | --------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------ |
| C    | 中央銀行「金融機構一覽表」（115 年 10 月底）        | https://www.cbc.gov.tw/public/data/EBOOKXLS/WLIST.pdf                       | 本國銀行 39 家加中華郵政儲匯處；確認仍營業 |
| F    | 財金公司「跨行業務參加單位金融機構一覽表」          | https://www.fisc.com.tw/TC/OPENDATA/Comm1_MEMBER.pdf                        | 3 碼代碼（015 未列，以 B、C 確認）         |
| B    | 金管會銀行局「基本金融資料」115 年第 3 季           | https://www.banking.gov.tw/webdowndoc?file=%2Fstat%2Fbas%2F11509.pdf        | 表十三機構代碼與名稱、表六信用卡           |
| K    | 金管會附表 5「115 年 9 月信用卡重要資訊揭露」       | https://www.fsc.gov.tw/uploaddowndoc?file=news/202611101447411.zip&flag=doc | 發卡機構：30 家銀行＋樂天信用卡、美國運通  |
| T    | 金管會附表 7「115 年 9 月儲值卡重要資訊揭露」       | https://www.fsc.gov.tw/uploaddowndoc?file=news/202611101448240.zip&flag=doc | 儲值卡（原電子票證）發行機構               |
| E    | 金管會附表 8「115 年 9 月電子支付帳戶重要資訊揭露」 | https://www.fsc.gov.tw/uploaddowndoc?file=news/202611101448241.zip&flag=doc | 專營電子支付 10 家                         |

下載日期都是 2026-12-02。輔助來源：央行舊版代碼表（109 年，只交叉核對）、金管會 2024 年機構基本資料 CSV（只補公司全名與 960、975）、銀行局本國銀行排名、永豐與台新的官方合併公告。

結論（協調者 2026-12-02 核可；都在 plan 授權範圍內，不必問開發者）：

- 55 筆的代碼、名稱全部相符；沒有漏收的本國銀行、專營信用卡、專營電子支付。華泰（102）、京城（054）、新光（103）仍營業。
- 「核」欄：高雄銀行、華泰銀行、三信銀行 → ✓（在 K 名單）；農業金庫、王道銀行、京城銀行、瑞興銀行、板信銀行 → ✗（不在 K 名單）。
- 名稱維持 §4.2；官方全名（例如「台新國際商業銀行」「花旗(台灣)商業銀行」）只當別名補上。
- 悠遊卡與悠遊付、一卡通與 iPASS MONEY、icash 與 icash Pay 各是同一家公司，種類都是電子錢包／票證。公司全名（悠遊卡股份有限公司、一卡通票證股份有限公司、愛金卡股份有限公司）不加進任何一方的別名，避免 migration 轉換有歧義。
- T 名單另有永豐銀行發行儲值卡（流通 948 張）。spec 決策 474 的票證只收 3 家，這次不加，記在「未處理」。

## 實作紀錄

- 2026-12-02：開發者核可 spec 時確認代碼與名稱都能搜尋並選擇；決策 480 已涵蓋，記在 spec §10。
- 2026-12-02：PR #261 第一次 CI（run `46807312219`）只有 SC-IP12 失敗，1280 深色那一輪 `window.scrollY` 為 7，預期 0。worker A 解析 trace 確認不是選單造成：側欄展開動畫還沒停時就讀了基準值，之後 Playwright 點擊前自動捲動。修正只改測試（`efbeb16`）：每輪先捲回頂端，先做不點擊的試按，等穩定再取基準。原本斷言不放寬，開選單後與按方向鍵後各加一次同樣檢查。
- 2026-12-02：開發者預覽通過。PR [#261](https://github.com/polluxyz/ledger-app/pull/261) 最終 head `9b2e0a6` 的 CI run `46815454124` 與 CodeQL run `46815454101` 通過，合併為 `a972596`。主工作區已完成 dev 部署，備份、資料轉換核對見 [todo](institution-picker-todo.md) T6、T7。
- 2026-12-02：開發者要求補齊 30 個缺少的 logo（決策 489）。worker `ctx_cfe76e63164a` 新增 24 個合格圖案，協調者逐張驗收 24px 淺色、深色徽章。原 25 個圖檔雜湊不變。之後依開發者回饋置中 8 個 SVG（`ctx_65a66358991e`）：實測偏移均為 0px，另 26 張透明圖的量測不變。
- 2026-12-02：開發者指定最後 6 個圖案（`ctx_89cc83ee0189`）：彰化銀行、輸出入銀行、三信銀行、中國信託、LINE Pay Money、簡單付。只對這 6 張放寬圖形標誌、白底方形圖示規則。4 張透明圖形偏移在 0.13px 以內，2 張方形圖示目視滿版，原 49 張圖檔雜湊不變。中國信託細字在 24px 不全清楚，紅球仍可辨認。每張來源與例外記在被忽略的 `SOURCES.md`。開發者確認不再修改。
- 2026-12-02：接手協調者（Codex）比對 55 個目錄代號與 55 個圖檔，無缺漏與重複。將 56 個檔（含 `SOURCES.md`）複製到主工作區 `local/`，逐檔 SHA-256 相同、全部被 git 忽略。主工作區 Vite family 模組包含 55/55 個圖檔，逐檔 HTTP 200。刪除本工作區的 `local/` 副本，保留內嵌 165 張預覽圖的本機 HTML 對照表。沒有改程式碼、樣式或資料模型。
- 2026-12-02：收尾分支從 `a972596` 建立，只有文件差異。主工作區合併後 CI run `46818578633`、CodeQL run `46818578602` 通過。接手重跑 shared build、lint、typecheck、format:check，皆成功。`pnpm test` 的 shared 223/223、API 1301/1301 通過；Web 3 個案例在預設並行數下逾時，依既定做法以 `--maxWorkers=4` 重跑全套，1374/1374 通過。兩套 e2e 沿用相同程式碼的 PR #261 與主工作區 CI 證據。

## 未處理

（實作中發現範圍外的可修處，記在這裡，不擴大本次改動。）

- 永豐銀行也發行儲值卡（金管會附表 7），2s 票證只收悠遊卡、一卡通、icash。要收要另開需求。
- 手機 390px 帳戶名稱在詞中換行（2r 已記錄）；手機版面暫定。
- T7 轉換結果改以資料庫比對，沒有取得 dev API 回應的機構名稱。接手時使用既有測試憑證登入回 401，未重設帳號或密碼；唯讀確認 migration 已完成、舊欄位不存在、所有非空代號都在目錄內。API 回應的機構名稱已由 SC-IP4、SC-IP6 與完整 API e2e 驗證。沒有待修的產品問題。

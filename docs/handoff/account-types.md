# account-types 工作區交接

## 2026-12-20 每週補查

帳戶線協調者保留本區。2t 的 #263 已合併，3 項檢查通過。2t 的 6 筆派工已成功回報並釋放。指定保留的圖案預覽仍在本區。60 個忽略成果在主區同位置沒有相同副本。2 個聊天均已結束回合，保留聊天的原因待確認。確認預覽保存位置及聊天用途後重查。

## 2026-12-03 已完成：2t AI 帳戶候選＋銀行／信用卡機構必填

- 實作 [PR #263](https://github.com/polluxyz/ledger-app/pull/263) squash merge 為 `df684d1`（最終 head `f1a21d3`，CI run `47017337703`、CodeQL `47017337728` 全綠）。[spec 2t](../specs/phase-2t-ai-account-candidates.md) 已完成；[plan](../../tasks/archive/ai-account-candidates-plan.md)、[todo](../../tasks/archive/ai-account-candidates-todo.md) 已歸檔。開發者選擇不預覽，SC-AC12 的預覽操作沒有執行。
- 已部署 dev：備份 `D:Projectsledger-app-backupsledger_dev_before_2t_20261203_1710.dump`；migration `20261204090000_institution_required` 已套用，`ledger_dev` 有 `Account_institution_required` 約束；API（3000）與 Vite `dev:family`（5173）以獨立程序重開。通知 main `msg_f4920871bc13`。Claude Code 舊 session 逐字稿：`6c6daa28-0530-40e6-b0c0-6edbb16ec9b5`、`ac7f5a70-e993-47b3-a130-ccae0dd72ed3`。
- 編號：main 12-02 分配決策 493～512、W356～W365、`SC-AC`（`msg_b14474a76791`）；spec 用到決策 493～510、W356～W362、SC-AC1～AC14，剩決策 511～512、W363～W365。
- spec §9 都已定案：（1）「備用帳戶」補國泰世華，開發者 12-03 在 dev 網頁自己改好；（2）電子錢包／票證不列「其他」。
- 未處理：390px 對話框遮罩右側約 15px 未覆蓋（既有 Dialog 行為，手機版面暫定）；開發者沒有預覽，dev 使用發現問題另開修正。
- 本工作區沒有執行中的 worker，也沒有 `local/` logo 副本。
- 下方是寫 spec 前的設計紀錄，已全部寫進 spec。

### 需求 A：AI 條件不足時讓使用者從候選選帳戶

- 開發者原話：「聽到刷卡但不確定適用哪張，就把所有符合的信用卡跳出來讓使用者選；聽到國泰信用卡，如果有兩張就跳出選擇。」
- 開發者 12-02 拍板 3 項：（1）先不把帳戶種類送給 AI，真實模型實測不過再問；（2）沒填機構的帳戶不符合機構條件，靠設定機構解決，不用名稱猜；（3）同意改 API：`TransactionDraft` 加 `accountCandidateIds`、`toAccountCandidateIds`。
- advisor run `run_b871f6e0b19d`（Codex `ctx_42afe5e443e8`→`ctx_07710c8946bf`、Gemini `ctx_067796fc988b`→`ctx_7ce820313b50`，都已 exited、released）交流後定案的設計：
  - 模型對明確點名的帳戶仍回代號；只給條件時回 `"?"` 加條件欄位：種類列舉（可 null）與機構字串（可 null）。
  - 後端從本人非臨時帳戶依 `Account.type`、`institutionId` 篩選。機構字串只跟 shared 目錄的標準名稱或別名完全比對，不取搜尋排名第一。只給條件時忽略模型附帶的代號；代號＋條件時代號必須符合條件，否則留空。條件不明或矛盾得 0 個候選，不放寬、不退回預設帳戶。
  - 提示規則：使用者只說付款方式（刷卡、付現）時一律回 `"?"`＋種類條件，即使某帳戶名稱含該字。真實模型驗收必含反例「台新信用卡＋國泰 Cube，說刷卡 → 兩張都是候選」；失敗就再問開發者是否送種類（會修訂 2q 決策 459、2s 決策 486）。
  - 契約：兩個欄位必填，沒有候選或已選定時是 `[]`；有候選時對應 ID 為 null；非轉帳的 `toAccountCandidateIds` 為 `[]`；候選只含本次合法清單的真實 ID；補 OpenAPI 回應 DTO；Web 同版上線，手機日後照同一契約。
  - 邊界：篩完只剩 1 個就自動選定（仍要按 ✓）；0 個顯示「帳戶未提供」；預設帳戶在候選中不優先，預設只用於完全沒提帳戶；轉入端沒提不給預設；轉帳兩端獨立篩選、不互相排除，選單把另一端已選的帳戶停用但不刪，選一端不自動填另一端；「全部確認」照舊略過未選定的草稿。
  - Web：草稿列在 `button.draft` 外加「選擇帳戶」（轉帳是「轉出帳戶」「轉入帳戶」）按鈕，開 `Dialog` 只列候選帳戶名稱；選定只改 session 狀態（例如 `ai-session.tsx` 的 `updateDraftAccount(key, field, accountId)`），不寫資料庫；忙碌、編輯中、封鎖時停用；ID 經 `useAccounts()` 對名稱，對不到就隱藏；完整表單照舊可用。
  - 要改：`ai-catalog.ts`（查詢加 `type` 但不送模型）、`ai-wire-format.ts`、`anthropic-output-schema.ts`（避免 `anyOf` 與空 `enum`）、`ai-draft-validation.ts`、`fake-llm.provider.ts` 與各自測試；API e2e `ai-parse`、`ai-parse-isolation`、`ai-haiku-isolation`；shared `types/ai.ts`、`ai.test.ts`；Web `AiDraftList`、`AiDraftSection`、`ai-session`、CSS 與 `AiEntry*.test`、`TransactionForm.test`、`TransactionsPage.ai.test`、`e2e/ai-icon-entry.spec.ts`。
  - 要加註：4a 決策 242、245、253 與 W210～W212；2q 決策 459、SC-AT16；2s 決策 486、SC-IP8。決策 460、461 不變。

### 需求 B：建立信用卡或銀行帳戶時機構必填

- 開發者 12-02 原話：「如果要創建信用卡或銀行，機構是必填的。」電子錢包／票證沒提，維持選填。
- dev 現況（12-02 唯讀查 `ledger_dev`）：BANK 5 個中 1 個沒有機構；CREDIT_CARD 3 個全有；STORED_VALUE 3 個中 1 個沒有。
- advisor 題目：chat-scratch `advisor-institution-required.md`（Q1 必填範圍 A／B／C、Q2 改種類不相容、Q3 清單外機構、Q4 錯誤碼與 OpenAPI、Q5 Web 呈現）。Task `task_d3c955a8777f`（Codex `ctx_8ea1790fd8e3`，已回報）、`task_a885e5067e32`（Gemini `ctx_9912e0619aad`，已回報）。
- Codex 建議：Q1 選 A（看更新後狀態，舊的缺值帳戶下次編輯要補選；C 的 CHECK 約束等那 1 筆處理後再加）；Q2 原機構相容就保留，不相容且新種類必填就 400，要求同次帶新機構；Q3 首選擴充目錄（照 2s 決策 482 核對官方來源），次選接受限制，不建議通用「其他」；Q4 新錯誤碼 `INSTITUTION_REQUIRED`（400），DTO 仍只驗格式；Q5 標籤標「必填」、`aria-required`，選定才能儲存。要開發者拍板：A／B、是否加 C 與那 1 筆怎麼處理、清單外怎麼辦、新錯誤碼與 API 文件。
- Gemini 建議：Q1 選 C（這次就加 CHECK，先處理那 1 筆；7 支直接用 Prisma 建帳戶的測試要補機構）；Q2、Q4 與 Codex 一致（Q4 不用 `oneOf`，在 `description` 寫條件必填）；Q3 接受限制，需要時加單一哨兵值 `other`（排最後、帳戶頁不併組、不送 AI），不收約 300 家農漁會；指出 2q 決策 449「先買後付 → 信用卡」的業者也不在目錄；Q5 標籤不加標記，輸入框 `required`＋placeholder「請選擇」，未選停用儲存，`error-messages.ts` 加「請選擇機構。」。
- 分歧 3 點（CHECK 時機、清單外機構、必填呈現）已送交流：Codex follow-up `ctx_796e04fd7877`、Gemini follow-up `ctx_b5f8c06c248c`，題目在 chat-scratch `exchange2-to-*.md`。
- 第 2 輪兩位互換立場（Codex 改成 C、`other`、不加標記；Gemini 改成先 A、接受限制、加星號），沒有新證據，保留分歧交開發者。advisor 全部已釋放（`ctx_796e04fd7877`、`ctx_b5f8c06c248c` 回報 released，終端機已關）。
- **開發者 12-02 拍板 4 項**：
  1. 資料庫 CHECK 約束這次一起加（`BANK`／`CREDIT_CARD` 的 `institutionId` 不可為 null）。dev 唯一違規的是 BANK「備用帳戶」（0 筆交易）：部署前由協調者在 dev 幫它補機構，**補哪家要先問開發者**；部署前確認違規 0 筆。7 支直接用 Prisma 建帳戶的測試要補機構。
  2. 清單外機構：目錄加一個「其他」項目（代號例如 `other`）。排在最後；帳戶頁不把不同「其他」帳戶併成同一組；不送 AI 當機構（AI 篩選時機構條件不會對到它，帳戶仍可靠名稱與種類被辨識）；銀行、信用卡可選（照顧 2q 決策 449 的先買後付）；電子錢包／票證是否列出待 spec 定。修訂 2s 決策 473、474。
  3. Web 必填呈現：標籤不加標記；輸入框 `required`、`aria-required`、placeholder「請選擇」；銀行、信用卡未選時停用新增／儲存；`error-messages.ts` 加 `INSTITUTION_REQUIRED: '請選擇機構。'`。
  4. 同意 API 變更：改成銀行／信用卡且原機構不相容時，同次沒帶新機構回 400（修訂 2s 決策 478；改成現金、電子錢包仍自動清空）；新錯誤碼 `INSTITUTION_REQUIRED`（400，service 在 create、update 依更新後狀態判斷）；OpenAPI 在 `description` 寫條件必填，不用 `oneOf`；Web 與 API 同版上線，手機日後照同規則。
- 兩位一致、照此寫 spec：DTO 只驗格式與目錄；必填由 service 在 `SELECT … FOR UPDATE` 鎖列後依更新後狀態判斷；原機構與新種類相容就保留（含停用但相同的代號，決策 479）。

## 2026-12-02 協調者交接（2q、2r、2s 均已完成）

- Codex 接手 Claude Code：舊 session `4b992745-fdc7-4afe-8dd1-b7576b2243dc`；新 session `b3da2659-2cfc-4852-bad4-fd0189a518e6`。開發者確認目前沒有要修改的地方。
- 2s 已合併、部署；本機 55 個機構 logo 已補齊並搬到主工作區。沒有待實作的需求。

### 現況

- 2q [PR #255](https://github.com/polluxyz/ledger-app/pull/255) 已 squash merge 為 `544cf3f`，收尾 PR #256 為 `f7cb7db`。[spec 2q](../specs/phase-2q-account-types.md) 已完成，plan、todo 已歸檔，已部署 dev。
- 開發者看過 dev 後，帳戶頁不顯示信用卡結帳日、繳款日（PR #257，`956c0de`）與銀行末碼（PR #258，`df422ec`）。
- 2r [PR #259](https://github.com/polluxyz/ledger-app/pull/259) 已 squash merge 為 `eaf34d5`（最終 head `940522d`，CI run `46664994001`）。[spec 2r](../specs/phase-2r-institution-logos.md) 已完成；[plan](../../tasks/archive/institution-logos-plan.md)、[todo](../../tasks/archive/institution-logos-todo.md) 已歸檔。
- 2r 合併時 logo 為 25/31；2s 收尾已補到 55/55（含新增機構），圖檔與 `SOURCES.md` 位於主工作區被 git 忽略的 `apps/web/src/features/accounts/institution-logos/local/`；本工作區不再有 `local/`。
- 主工作區 Vite 改用 `pnpm --filter @ledger/web dev:family` 啟動（PowerShell 另開最小化視窗，5173）；dev API 3000 沒動。dev 網頁由主工作區 Vite 直接提供，合併並 pull 後已生效。
- 本工作區沒有執行中的 worker。測試資料庫 `ledger_account_types_test` 已刪除；下次 e2e 會由 `migrate deploy` 重建。
- main 的位址是 `orca_session_id:5472af3a-e8b1-4b4a-b175-d7d0a3ebcd61`；12-02 以 `msg_7b46ea33b454` 通知 2r 合併與 logo 搬移。
- 編號：2q 用到決策 443～461、W331～W335、SC-AT1～AT18，剩決策 462、W336～W340。2r 用到決策 463～472、W341～W343、SC-IL1～IL9，剩 W344～W345。
- dev 測試資料（12-01，開發者要求）：經 API 寫進 `ledger_dev`，不進 repo。test@a.com 有銀行、信用卡、電子錢包各數個帳戶，個人帳本 103 筆（09-03～12-01，含 4 筆借貸）；與 test2 共用「家庭」帳本 25 筆含分帳。腳本在本機 `%TEMP%/ledger-seed/`；dev 清空後要重跑。

### 2s 機構選單（已完成）

- 需求：建立帳戶挑選機構時，要像銀行轉帳一樣，輸入銀行代碼（例如 812）就找到對應銀行；機構欄只能從清單選。
- [spec 2s](../specs/phase-2s-institution-picker.md) 已完成。實作 [PR #261](https://github.com/polluxyz/ledger-app/pull/261) 合併為 `a972596`（最終 head `9b2e0a6`，CI run `46815454124` 全綠）。改 schema 與 API（開發者 12-02 同意）：存 `institutionId`、回應附 `institutionName`、舊文字欄位轉換後刪除。
- 編號：main 12-02 分配決策 473～492、W346～W355、`SC-IP`（`msg_795a8ba1eba4`）；spec 用到決策 473～489、W346～W352、SC-IP1～IP13，剩決策 490～492、W353～W355。
- 開發者 12-02 核可 spec，並確認代碼與名稱都能搜尋、選擇（決策 480 已涵蓋）。
- [plan](../../tasks/archive/institution-picker-plan.md)、[todo](../../tasks/archive/institution-picker-todo.md) 已歸檔。前協調者重跑 shared 223、API 單元 1301、Web 單元 1374、API e2e 875、Web e2e 149，全部通過。SC-IP7 另驗 21 個帳戶轉換，全部符合規格。
- 開發者預覽通過；主工作區已正式部署。部署前備份 `C:\Users\Administrator\ledger-backups\ledger_dev-before-2s-20261202-133901.dump`；migration `20261203090000_institution_picker` 完成，轉換與預覽複本一致，通知 main `msg_d8f15e236d95`。接手後核對 migration 紀錄 1 筆、舊欄位 0、不明機構代號 0。
- 開發者要求補齊 logo 並指定最後 6 個圖案（決策 489）。共 55/55 個圖檔；8 個 SVG 重新置中後偏移為 0px。56 個檔（含 `SOURCES.md`）搬到主工作區，逐檔 SHA-256 一致且 git 忽略。Vite family 模組包含 55 個圖檔，逐檔 HTTP 200。已通知 main（`msg_676708051db1`）。保留本工作區 `docs/artifacts/institution-logos-table.html`（圖案內嵌，不依賴本機圖檔副本）。

### 未驗證與已知問題

- Web 單元測試以預設並行數（24 核心）跑會有幾個 5 秒逾時，`--maxWorkers=4` 全過；記在 [2r plan](../../tasks/archive/institution-logos-plan.md)「未處理」。
- 手機 390px 帳戶名稱會在詞中換行（例如「儲蓄／帳戶」）。信用卡日期已不顯示。手機版面暫定，記在 plan「未處理」。
- 部署後已用 API 確認新註冊只有「現金」與臨時帳戶；開發者已在 dev 看過帳戶頁。
- 2s T7 前協調者以資料庫比對轉換結果，未從 dev API 核對機構名稱；接手時既有測試憑證登入回 401，未重設。API 回應名稱已由 SC-IP4、SC-IP6 與完整 API e2e 驗證。其餘 2s 範圍已驗收。

### 開發者決定紀錄

- 11-30：4 種種類（現金、銀行、信用卡、電子錢包／票證，enum `STORED_VALUE`），不設「其他」；只有臨時帳戶沒有種類。
- 11-30：結帳日、繳款日為每月固定日；只存、只顯示；帳單提醒與自動扣款不做。
- 11-30：電子錢包／票證指有自己預存餘額的錢包或卡片（街口、悠遊付錢包、悠遊卡、一卡通）；綁卡付款記在那張卡上。實體悠遊卡屬電子票證、不算行動支付，因此不用「行動支付」。
- 11-30：首頁不變，種類只在帳戶頁與表單顯示；註冊的「現金」種類為現金。
- 11-30：綁在電子錢包上的銀行子帳戶（街口綁的台新街利存）歸銀行，建議命名「街口（街利存）」讓 AI 對得到（決策 449）。
- 11-30：銀行、信用卡、電子錢包／票證可選填機構；帳戶頁依「種類 → 機構」分組，不顯示小計；AI 多送非空機構名稱，多個候選時回 `?`（決策 456～459）。
- 11-30：銀行帳戶可選填帳號末 5～6 碼（`bankAccountLastDigits`），只存、只在表單顯示（12-01 起帳戶頁不顯示），不送 AI、不進 log；Web 不設 `maxLength`，超長提示不截斷（決策 460、461）。
- 12-01：帳戶頁選方案 A（種類卡片），卡內各組 8px 無陰影間隔、有機構的組加中性色左線、未填機構的帳戶不加線（advisor run `run_ac42efec9010` 3 輪一致）。
- 11-30：dev 資料全是測試資料，部署時可以清空 `ledger_dev`；清空前再問一次並先通知 main。
- 12-01：看 PR 截圖後要求移除機構組左側縮排（commit `dc33564`，spec W333 已改）；帳戶頁照此版合併。
- 12-01 logo：選「做法 2」，內建常見銀行與電子錢包 logo 加名稱對照，對不到退回首字頭像；不在執行時向外部抓圖。
- 12-01 logo：logo 放在機構組標題的名稱左側。Codex advisor 建議放右側以保留 W333 左緣對齊，開發者選左側。
- 12-01 logo：新增、編輯表單第一版不做 logo 預覽。
- 12-01：在 dev 看過帳戶頁後，信用卡列不顯示結帳日、繳款日；表單欄位與儲存不變（spec 決策 447、W333、SC-AT11）。
- 12-01：同意帳戶頁銀行列也不顯示末碼；表單欄位、驗證與儲存不變（spec 決策 460、W335、SC-AT18）。
- 12-01 logo：repo 公開，logo 檔不進 git。由 worker 從官網下載到本機被 git 忽略的資料夾，並記下每個檔的來源網址。沒有圖時顯示文字頭像，CI 不需要圖檔。
- 12-01 logo 預覽：橫式文字 logo 與白色 logo 放在 24px 徽章「超怪」；要的是圖形標誌（台新紅色 S、國泰綠樹）。
- 12-01 logo 修訂：只用圖形標誌；來源可加 Wikipedia 與官方 App 圖示，圖可裁切；只有橫式 SVG 時可改 `viewBox`；台新用 Wikipedia 紅色 S；方形圖示看對照圖選滿版（B）。第一輪不做點陣去背（advisor 結論，已向開發者提出）。
- 12-02 logo 第 2 次預覽：「還不錯」「這樣沒問題」，通過；同意不做點陣去背，缺少的 6 個機構顯示文字頭像。
- 12-02：建立帳戶挑選機構要像銀行轉帳，輸入銀行代碼就找到對應銀行；機構欄改成選項，不讓使用者自行輸入。
- 12-02 2s 6 項：本國銀行全收（加郵局、2 家專營信用卡、電子支付與票證）；清單外留空；改存代號、刪舊欄位；「812 台新銀行」格式、代碼名稱別名都能搜尋、依種類過濾；對得上的舊值轉代號、對不上的清空；合併中的銀行用停用機制，一卡通與 icash 拆成票證與錢包。
- 12-02 2s 預覽「還不錯」，要求補齊圖檔；指定最後 6 個圖案可例外放寬 2r 圖形規則，仍不進 git。接手時確認不再修改（決策 489）。

### 已清理

- 11-30：advisor dispatch Codex `ctx_64cd30e92b56`、Gemini `ctx_97d1e49592a8`（run `run_254989f4a256`）已釋放，逐字稿已保存。
- 11-30：名稱徵詢 run `run_73d76e424513` 的 Codex `ctx_6f4cd1e008ed`／`ctx_c81847469eee`、Gemini `ctx_ad1df1345303`／`ctx_3d48ca658356` 已釋放（`ctx_ad1df1345303` 回報 retained，原因是擁有權移轉給後續 dispatch，後續已釋放）。
- 11-30：機構徵詢 run `run_5b0dfbc3b990` 的 Codex `ctx_fef164a304d8`／`ctx_0e1b055f16c9`／`ctx_cc8f6d4e80ad`、Gemini `ctx_a8b6f8e0d746`／`ctx_437164f6ff8e` 已釋放（前段回報 retained 均因擁有權移轉，最後一段已釋放）。
- 11-30：末碼徵詢 run `run_b3c4cc9603f6` 的 Codex `ctx_cbe8aa191464`／`ctx_b3811c6cff9c`、Gemini `ctx_8c7c88b8d7ed`／`ctx_9fb7e818fd9f` 已釋放（第 2 輪是同一終端機的 follow-up，釋放後終端機已關閉）。
- 11-30：T3 backend worker `ctx_1b0544d1b5e9`（run `run_9456ac414a8b`）已釋放，逐字稿已保存。
- 12-01：T5a worker `ctx_07be3c632425`（run `run_81aa94e0d55c`）、W333 advisor Codex `ctx_3403bbc00434`／`ctx_72fbf5e5727e`／`ctx_153da2c35dfd`、Gemini `ctx_23d3ca23211c`／`ctx_f62013f7a81e`／`ctx_2c2bd095aa15`（run `run_ac42efec9010`）已釋放（同一終端機的 follow-up，最後一段釋放後終端機已關閉）。
- 12-01：T5b＋T6 worker `ctx_27460fb71e77`（run `run_e63e285e90f4`）已釋放，逐字稿已保存。
- 12-01：W333 修正 worker `ctx_257cc6c1999a`（run `run_ad182489d926`）、logo advisor 4 個 dispatch（run `run_64a814f4e10d`）都已 exited、released。測試資料庫 `ledger_account_types_test` 已刪除。
- 12-01：隱藏卡片日期 worker `ctx_8ebe632eae72`（run `run_a2ae3ba73c0c`）已釋放，逐字稿已保存。
- 12-01：隱藏末碼 worker `ctx_d5149e923fb5`（run `run_ddae128eb261`）已釋放，逐字稿已保存。
- 12-01：測試資料 worker `ctx_c4d714cfe4e8`、`ctx_40a7020fc5a2`（run `run_03776c8469c8`）已釋放。分支 `fix/account-list-hide-bank-digits` 已刪除。
- 12-01：logo 顏色 advisor run `run_5b6f03ac2198` 的 4 個 dispatch 都已 exited、released。
- 12-01：2r worker（run `run_5325b15904d0`）A `ctx_cc43be4e4d4f`（T3 未動手，已 stop）、B `ctx_0aa306b754b2`／`ctx_ba1e87632e57`／`ctx_be50698b15fe`（T2 三輪）、C `ctx_2479d213515e`（T3）、`ctx_9b2d8cb2f042` 都已 exited、terminal released，逐字稿已保存。
- 12-02：2r T3b＋T2b Codex worker `ctx_311fb0abd2a2`（run `run_a8259cc2e6c0`）回報 `already_released`，逐字稿已保存。測試資料庫 `ledger_account_types_test` 已刪除。分支 `feature/institution-logos` 遠端隨合併刪除，本機分支已刪。
- 12-02：2s 規格徵詢 run `run_cd90eb5decdd` 的 `ctx_c224452f1686`、`ctx_077812e2d721` 都已 exited、released。
- 12-02：2s 實作與 logo run `run_c69cfa88f964` 共 8 項 Task 完成、8 個 Dispatch 已退出。`ctx_958cc2249883`、`ctx_19d119ed839c`、`ctx_8316883af220`、`ctx_cfe76e63164a`、`ctx_65a66358991e`、`ctx_89cc83ee0189` 已釋放；`ctx_e94beff239e6`、`ctx_e612ee181344` 資源交接給後續 Dispatch，已隨後續釋放。接手後綁定 Run，無待收訊息。預覽複本及測試資料庫 `ledger_account_types_test` 已刪除，`pg_database` 查詢 0 列。
- 12-03：2t run `run_5aae942c51e6` 6 項 Task 完成、6 個 Dispatch（`ctx_1beaa4373124`、`ctx_4bebf6218b05`、`ctx_0f799653cc07`、`ctx_64e4be555ca8`、`ctx_1c3c2ddc4efa`、`ctx_887c71bcac0e`）都已退出，有終端機的都已釋放；無待收訊息。預覽複本 `ledger_account_types_preview` 與測試資料庫 `ledger_account_types_test` 已刪除，`pg_database` 查詢 0 列。分支 `feature/ai-account-candidates` 已刪除。

## 2026-12-06 每週補查

帳戶線協調者保留本區。2t 已合併至 [#263](https://github.com/polluxyz/ledger-app/pull/263)，3 項檢查通過。6 筆派工都有成功回報。對應的終端資源均已釋放，其中 1 筆由接手的派工釋放。

本區仍有 2 個已結束回合的聊天。保留聊天的原因待確認。交接指定保留的機構圖案預覽仍在本區，主區相同位置沒有副本。帳戶線協調者在核實預覽的保存位置與聊天用途後重查。

## 2026-12-13 每週補查

帳戶線協調者保留本區。2t 的 #263 已合併，3 項檢查通過。6 筆派工都有成功完成回報。5 筆直接釋放終端，1 筆移交後已釋放。指定保留的圖案預覽在主區同一路徑沒有副本。2 個聊天均已結束回合，保留聊天的原因待確認。協調者於確認預覽副本與聊天用途後重查。

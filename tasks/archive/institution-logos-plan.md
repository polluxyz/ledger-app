# 2r 帳戶頁機構 logo：計畫

依據 [spec 2r](../../docs/specs/phase-2r-institution-logos.md)（開發者 2026-12-01 核可）。工作區 `account-types`，分支 `feature/institution-logos`，一個 PR。開發者 12-01 核可本計畫，並要求：盡量由 worker 實作、協調者負責驗收；合併前先預覽有 logo 的畫面。

## 分工

- 協調者（Claude，account-types）：spec、plan、todo；`.gitignore` 先加 `local/` 規則，讓下載可以和實作同時進行；派工；逐項驗收；自己重跑全套與建置隔離檢查；開 PR；合併後把 `local/` 搬到主工作區；收尾。
- `default` worker A（Codex）：T1 文件加註與 shared 對照表；驗收後以同一個 dispatch 接 T3 Web 實作。在本工作區作業，不另開工作區、不開 PR、不合併。
- `default` worker B（Codex）：T2 從官網下載 logo 到本工作區的 `local/`、寫 `SOURCES.md`。只寫被忽略的資料夾，不執行任何 git 寫入指令。
- 開發者：在本工作區以 `dev:family` 預覽有 logo 的帳戶頁；看截圖與預覽後決定合併。

## 順序與相依

1. T0 協調者：spec 依「合併前預覽」改決策 468、§4.5、SC-IL5、SC-IL7、SC-IL8；plan、todo；`.gitignore` 加 `apps/web/src/features/accounts/institution-logos/local/`；交接檔。一個 commit。
2. T1 worker A：spec §5 的既有文件加註（2q 決策 456、§1 範圍外、W333；`docs/operations/dev-deployment.md` 說明 `dev:family` 與 `local/`）；`packages/shared/src/constants/institution-brands.ts` 與 Node 單元測試（SC-IL1、SC-IL2）；`index.ts` 匯出；shared build。依賴 T0。
3. T2 worker B：依 §4.2 的 31 個代號下載 logo 到本工作區 `local/`，逐檔寫 `SOURCES.md`。與 T1 同時進行。依賴 T0（`.gitignore` 規則已提交）。
4. T3 worker A：Web 全部項目（spec §4.3）、元件測試（SC-IL3、SC-IL4）、e2e 文字頭像斷言、本機驗 SC-IL5、SC-IL6、全套驗證（SC-IL9）、4 張沒有 logo 的截圖（SC-IL8）。依賴 T1 驗收。
5. T4 協調者驗收與 PR：讀完整 diff；自己重跑全套；自己再驗 SC-IL5、SC-IL6；驗 T2 的 SC-IL7；逐張看截圖；用 pr skill 開 PR；CI 全綠。依賴 T2、T3。
6. T5 開發者預覽與合併：開發者停掉主工作區的 Vite，在本工作區執行 `pnpm --filter @ledger/web dev:family`。這個 Vite 用同一個 5173 連接埠，接主工作區的 dev API 與 `ledger_dev`，所以 CORS（跨來源存取規則）不必改。看完後停掉，再回主工作區重開 Vite。滿意後 squash merge。依賴 T4。
7. T6 協調者搬移 logo：先通知 main；主工作區 `git pull --ff-only`，確認 `.gitignore` 規則生效後，把本工作區的 `local/` 整個搬過去（搬移，不留副本）。確認主工作區 `git status` 沒有新的未追蹤檔。開發者之後在主工作區改用 `dev:family` 啟動 Vite。依賴 T5。
8. T7 收尾：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker 與測試資料庫；收尾 PR 只寫下載數量與缺少的代號，不附圖檔。依賴 T6。

## 風險與對策

| 風險                                                                                                  | 對策                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| logo 檔被 commit 或被打包進公開建置，公開散布他人商標                                                 | T0 先提交 `.gitignore` 規則，T2 才開始下載；worker B 不執行 git 寫入；SC-IL5 以檔案雜湊驗一般建置不含圖檔；SC-IL6 驗 `git check-ignore`、`git ls-files`；PR 截圖一律用沒有 logo 的畫面 |
| 兩個 worker 同時在本工作區作業，互相干擾                                                              | worker B 只寫被忽略的 `local/`，不碰追蹤中的檔案、不跑 git 寫入、不跑測試；只有 worker A 會 commit；兩邊的 Target 不重疊                                                               |
| `resolve.alias` 只比對 import 的原始字串，相對路徑 import 換不到 family 版本，或換到不該換的地方      | worker A 選擇 alias 正規表示式或小型 `resolveId` 插件（以解析後的絕對路徑判斷）；SC-IL5 以實際建置產物驗兩種模式，而不是看設定檔                                                       |
| `import.meta.glob` 的型別或 Vitest 的 mode 不同，造成 typecheck 或元件測試讀到 family 版本            | Vitest 使用 `test` mode，不會切換；元件測試一律 `vi.mock` 預設模組；全套 typecheck 與 Web 單元測試必須通過。`local/` 已有真的 logo 時更能驗證這點                                      |
| 小於 4KB 的圖檔會被 Vite 內嵌成 `data:` 網址，可能被 CSP 擋                                           | 既有 CSP 已允許 `img-src 'self' data:`，而且公開建置不含 logo；dev server 沒有 CSP。開發者在 T5 預覽時確認                                                                             |
| 下載的圖不是官方來源，或 SVG 夾帶 `<script>`、外部連結                                                | 派工明定只用機構官網或官方品牌頁；協調者逐列核對 `SOURCES.md` 的網域是否為該機構；以搜尋確認 SVG 沒有 `<script>`、`<foreignObject>`、外部 `href`                                       |
| 預覽時開發者忘了切回主工作區的 Vite，之後看到的是分支版本                                             | T5 的步驟寫明停掉與重開；合併後 T6 搬完 logo，主工作區改用 `dev:family`，兩邊畫面一致                                                                                                  |
| T6 在主工作區寫檔，影響 main 協調者                                                                   | 先通知 main；只搬被忽略的 `local/`；完成後確認主工作區 `git status` 沒有新的未追蹤檔                                                                                                   |
| SC-IL5 放的假圖檔或 family 建置產物留在工作區                                                         | 假圖檔用不在代號清單裡的檔名；T3、T4 驗完都要刪；協調者以 `git status --ignored` 與檔名清單確認 `local/` 只剩代號檔與 `SOURCES.md`                                                     |
| 別名對錯機構或同一種類內重複                                                                          | SC-IL1 逐一檢查每個別名；SC-IL2 檢查同一種類內唯一；日後增減要在 PR 列出異動（決策 467）                                                                                               |
| Web e2e 與其他工作區同時跑，固定連接埠衝突；測試資料庫 `ledger_account_types_test` 已在 2q 收尾時刪除 | 依 `docs/operations/test-environment.md` 一台主機一套；資料庫由 e2e 的 `migrate deploy` 重建；兩個 env 檔已指向該資料庫，worker 執行前印一次實際連線目標                               |

## 替代方案與取捨

- logo 檔進 git：最簡單，CI 也能驗有圖的畫面。repo 公開，散布他人商標有風險，開發者否決（決策 468）。
- 預設模組直接 `import.meta.glob` 讀 `local/`，資料夾空就沒圖：少一個模組與一段設定。但本機有圖時，一般 `vite build` 也會打包 logo，不採用（決策 469）。
- 用環境變數（例如 `VITE_INSTITUTION_LOGOS=1`）代替 `--mode family`：效果相同，但環境變數容易被留在 `.env` 裡，讓一般建置也帶圖。`--mode` 只在指令上出現，較不會誤用。
- 合併前把 logo 下載到主工作區，靠 `.git/info/exclude` 暫時忽略：主工作區跑的是 `main` 的程式，沒有徽章功能，無法預覽，不採用。改為下載到本工作區預覽，合併後搬過去。
- 預覽用另一個連接埠（例如 5174）同時開兩個 Vite：主工作區的 Vite 不必停。但 dev API 的 CORS 只允許 5173，要改 API 設定並重啟，不採用。
- 協調者自己寫 shared 對照表：2q 是這樣做。開發者這次要求盡量派 worker，改由 worker A 寫，協調者逐條對 spec §4.2 驗收。

## 實作紀錄

- 2026-12-01：開發者核可計畫時要求合併前先預覽 logo。spec 決策 468、§4.5、SC-IL5、SC-IL7、SC-IL8 隨之修改，記在 spec §10。
- 2026-12-01：T3 原定由 worker A 接續。worker A 收到 T3 兩次都沒有修改任何檔案就結束，改建新 Task 派給 worker C 完成。只換執行者，範圍與驗收不變。
- 2026-12-01：T2 共 3 輪。第 1 輪 11/31，jkopay 為白色版、tcb 與 tbb 缺 `viewBox`；第 2 輪 25/31，`fullpay.svg` 實為全支付；第 3 輪改名為 `pxpay.svg` 並補上全盈官方 PNG，最終 26/31。缺少的 5 個代號照 spec 顯示文字頭像。
- 2026-12-01：T4 協調者重跑單元測試時與 e2e 同時執行，`ledgers.test.tsx` 1 個案例逾時 5 秒；單獨重跑 Web 單元測試 1357/1357 通過，與本次改動無關。
- 2026-12-01：T5 第 1 次預覽不通過。開發者要圖形標誌，不要橫式文字 logo；`taishin.png` 是白色版。要先改 spec 的 logo 定義與來源規則，再重做 T2。
- 2026-12-01：開發者就 logo 做了 4 項決定，並看對照圖選方形圖示滿版（B）；兩位 advisor（run `run_5b6f03ac2198`）經 2 輪交流。spec 修訂決策 468、470、§4.3、§4.5、SC-IL3、SC-IL7，新增決策 471、472、W343（記在 spec §10）。新增 T3b（Web 方形圖示樣式）與 T2b（清空 `local/` 依新規則重抓），兩項由同一個 Codex worker 依序執行：先 T3b 再 T2b，避免兩個 worker 同時在本工作區跑測試。之後協調者重做 T4 驗收，再請開發者第 2 次預覽（T5）。

- 2026-12-01：T3b、T2b 由同一個 Codex worker 在 1 個 commit（`661fab2`）與 `local/` 完成。T2b 結果 25/31，缺 6 個代號照 spec 顯示文字頭像。協調者重驗時，Web 單元測試以預設並行數（24 個）跑了 2 次，各有 8～10 個案例逾時或找不到元素，每次失敗的案例都不同。失敗的都是交易、帳本、AI 草稿頁的測試，和本次改動無關。把其中 2 個檔案單獨跑，31/31 通過；以 `--maxWorkers=4` 重跑全部，1358/1358 通過。

## 未處理

（實作中發現範圍外的可修處，記在這裡，不擴大本次改動。）

- Web 單元測試在 24 核心機器以預設並行數執行時不穩定（幾個 5 秒逾時）。可考慮在 `vitest.config` 限制 `maxWorkers`，或拉長個別測試的逾時時間。CI 不受影響。

# 2r 帳戶頁機構 logo：計畫

依據 [spec 2r](../docs/specs/phase-2r-institution-logos.md)（開發者 2026-12-01 核可）。工作區 `account-types`，分支 `feature/institution-logos`，一個 PR。logo 下載不進 PR，在合併後另做。

## 分工

- 協調者（Claude，account-types）：spec、plan、todo；shared 對照表與測試；派工；驗收 Web；自己重跑全套與建置隔離檢查；開 PR；收尾。
- `default` worker（Codex）：Web 實作 W341、W342、建置隔離（決策 469）、元件測試、e2e 斷言、截圖。在本工作區作業，不另開工作區、不開 PR、不合併。
- `default` worker（Codex，另一次 dispatch）：PR 合併後在主工作區下載 logo 到 `local/`、寫 `SOURCES.md`。只寫被忽略的資料夾，不 commit。
- 開發者：核可本計畫；看沒有 logo 的截圖後決定合併；合併後以 `dev:family` 在本機看有 logo 的畫面。

## 順序與相依

1. T0 協調者：spec 改已核可；plan、todo；spec 2q 決策 456、§1 範圍外、W333 加註（spec §5）；`docs/operations/dev-deployment.md` 改用 `dev:family` 啟動 Vite 並說明 `local/`；交接檔。同一個 docs commit。
2. T1 協調者：`packages/shared/src/constants/institution-brands.ts`（spec §4.1、§4.2、決策 466）與 Node 單元測試（SC-IL1、SC-IL2）；`index.ts` 匯出；`pnpm --filter @ledger/shared build`。依賴 T0。
3. T2 Codex：Web 全部項目（spec §4.3）、元件測試（SC-IL3、SC-IL4）、e2e 加文字頭像斷言、本機驗 SC-IL5、SC-IL6、全套驗證（SC-IL9）、4 張沒有 logo 的截圖（SC-IL8）。依賴 T1。
4. T3 協調者驗收與 PR：讀完整 diff；自己重跑全套；自己再驗一次 SC-IL5、SC-IL6；逐張看截圖；用 pr skill 開 PR；CI 全綠。依賴 T2。
5. T4 開發者看截圖後 squash merge。主工作區 `git pull --ff-only`，讓 `.gitignore` 的 `local/` 規則先生效。依賴 T3。
6. T5 下載 logo：先通知 main 要在主工作區寫入被忽略的資料夾，再派 Codex。協調者驗 SC-IL7 與主工作區 `git status` 乾淨。開發者重開 Vite 改用 `dev:family` 看畫面。依賴 T4。
7. T6 收尾：plan、todo 移到 `tasks/archive/`；spec 與 `docs/README.md` 改「已完成」；交接檔更新；清 worker 與測試資料庫。收尾 PR 只寫 T5 的下載數量與缺少的代號，不附圖檔。依賴 T5。

## 風險與對策

| 風險                                                                                                  | 對策                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| logo 檔被 commit 或被打包進公開建置，公開散布他人商標                                                 | `.gitignore` 在 T2 同一個 PR 加入；T5 等合併後才下載；SC-IL5 以檔案雜湊驗一般建置不含圖檔；SC-IL6 驗 `git check-ignore`、`git ls-files`；PR 截圖一律用沒有 logo 的畫面 |
| `resolve.alias` 只比對 import 的原始字串，相對路徑 import 換不到 family 版本，或換到不該換的地方      | T2 由 Codex 選擇 alias 正規表示式或小型 `resolveId` 插件（以解析後的絕對路徑判斷）；SC-IL5 以實際建置產物驗兩種模式，而不是看設定檔                                    |
| `import.meta.glob` 的型別或 Vitest 的 mode 不同，造成 typecheck 或元件測試讀到 family 版本            | Vitest 使用 `test` mode，不會切換；元件測試一律 `vi.mock` 預設模組；全套 typecheck 與 Web 單元測試必須通過                                                             |
| 小於 4KB 的圖檔會被 Vite 內嵌成 `data:` 網址，可能被 CSP 擋                                           | 既有 CSP 已允許 `img-src 'self' data:`；而且公開建置不含 logo。開發者在 T5 用 `dev:family` 看畫面時確認                                                                |
| 下載的圖不是官方來源，或 SVG 夾帶 `<script>`、外部連結                                                | 派工明定只用機構官網或官方品牌頁；協調者逐列核對 `SOURCES.md` 的網域是否為該機構；以搜尋確認 SVG 沒有 `<script>`、`<foreignObject>`、外部 `href`                       |
| T5 在主工作區寫檔，影響 main 協調者                                                                   | 派工前通知 main；worker 只寫 `local/`；完成後協調者確認主工作區 `git status` 沒有新的未追蹤檔                                                                          |
| SC-IL5 放的假圖檔或 family 建置產物留在工作區                                                         | T2、T3 驗完都要刪；協調者在 T3 以 `git status --ignored` 確認 `local/` 是空的                                                                                          |
| 別名對錯機構或同一種類內重複                                                                          | SC-IL1 逐一檢查每個別名；SC-IL2 檢查同一種類內唯一；日後增減要在 PR 列出異動（決策 467）                                                                               |
| Web e2e 與其他工作區同時跑，固定連接埠衝突；測試資料庫 `ledger_account_types_test` 已在 2q 收尾時刪除 | 依 `docs/operations/test-environment.md` 一台主機一套；資料庫由 e2e 的 `migrate deploy` 重建；兩個 env 檔已指向該資料庫，派工前再印一次實際連線目標                    |

## 替代方案與取捨

- logo 檔進 git：最簡單，CI 也能驗有圖的畫面。repo 公開，散布他人商標有風險，開發者否決（決策 468）。
- 預設模組直接 `import.meta.glob` 讀 `local/`，資料夾空就沒圖：少一個模組與一段設定。但本機有圖時，一般 `vite build` 也會打包 logo，不採用（決策 469）。
- 用環境變數（例如 `VITE_INSTITUTION_LOGOS=1`）代替 `--mode family`：效果相同，但環境變數容易被留在 `.env` 裡，讓一般建置也帶圖。`--mode` 只在指令上出現，較不會誤用。
- T5 在合併前下載，靠主工作區的 `.git/info/exclude` 暫時忽略：開發者可以在合併前看到有 logo 的畫面。代價是主工作區多一個要記得清的設定，且 main 協調者看得到未追蹤檔前要先知道這條規則。採合併後下載；若開發者想先看 logo 再合併，改用這個做法。
- shared 對照表交給 Codex：只是一個常數檔與純函式。由協調者先寫，Web 就有固定的契約可以用，與 2q T1 相同。

## 實作紀錄

（實作中的偏離與發現記在這裡。）

## 未處理

（實作中發現範圍外的可修處，記在這裡，不擴大本次改動。）

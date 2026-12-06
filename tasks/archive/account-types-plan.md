# 2q 帳戶種類、機構、銀行帳號末碼與信用卡結帳日、繳款日：計畫

依據 [spec 2q](../../docs/specs/phase-2q-account-types.md)（開發者 2026-11-30 核可）。工作區 `account-types`，分支 `feature/account-types`，一個 PR。

## 分工

- 協調者（Claude，account-types）：spec、plan、todo；shared 型別與錯誤碼；先寫授權與隔離測試並確認失敗；派工；逐行審 schema、API 與授權；自己重跑隔離測試與兩套 e2e；開 PR。
- `backend` worker（Codex）：migration、DTO、service、註冊種子、既有 API 測試補 `type`。在本工作區作業，不另開工作區、不開 PR、不合併。
- `default` worker（Codex）：Web 表單與帳戶頁（W331～W335）、Web 測試、截圖。依賴 backend 完成。
- 開發者：核可 spec 與本計畫；選帳戶頁分段、分組的呈現方式；看截圖後決定合併；另外授權清空 `ledger_dev`。

## 順序與相依

1. T0 協調者：spec、plan、todo；`docs/README.md` 規格表加 2q；2c 決策 5 與 §8 加註；`docs/operations/test-environment.md` 登記 `ledger_account_types_test`；`docs/handoff/account-types.md` 交接檔。同一個 docs commit。
2. T1 協調者：`packages/shared` 加 `AccountType`、`CreditCardDetails`、`Account` 與請求型別的新欄位（`type`、`creditCard`、`institution`、`bankAccountLastDigits`）、末碼格式常數、錯誤碼 `CREDIT_CARD_DETAILS_NOT_ALLOWED`、`INSTITUTION_NOT_ALLOWED`、`BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED`、預設帳戶種類。執行 `pnpm --filter @ledger/shared build`。依賴 T0。
3. T2 協調者：先寫 SC-AT1～AT7、AT13、AT14、AT17 的 API e2e（含 8 個 CHECK 約束、臨時帳戶 409、他人帳戶 404），在現行程式上執行並記錄失敗。依賴 T1。
4. T3 backend：schema、migration（§4.2）、DTO、`AccountsService` 規則（§4.3）、註冊種子、既有測試補 `type`、migration 驗證（SC-AT8）；`ai-catalog.ts` 投影機構與 prompt 規則、不選末碼、`ai-catalog.spec.ts`（SC-AT16、AT17）。T2 測試必須轉為通過，且不得修改 T2 的斷言。依賴 T2。
5. T4 協調者驗收後端：逐行讀 migration SQL、DTO、service；自己重跑 API 單元與 API e2e；確認 OpenAPI。依賴 T3。
6. T5 default（Codex）：先交帳戶頁分段、分組的 2～3 個方案截圖（W333），開發者選定後實作 W331～W335、元件測試（含 SC-AT15、AT18）、Web e2e、`apps/web/e2e/api.ts` 的 `createAccount` 補 `type`。依賴 T4。
7. T6 Codex：全套驗證與淺深 × 1280／390 共 4 張截圖。依賴 T5。
8. T7 協調者驗收與 PR：讀完整 diff；自己重跑 typecheck、lint、單元、隔離測試、API e2e、Web e2e；開 PR、CI 全綠。依賴 T6。
9. T8 開發者看截圖後合併；plan、todo 移到 `tasks/archive/`；交接檔更新；清 worker 與測試資料庫；通知 main（API 契約變更）。
10. T9 部署 dev：取得開發者明確授權並先通知 main 後，清空 `ledger_dev`，從 main 工作區部署。依賴 T8。

## 風險與對策

| 風險                                                                         | 對策                                                                                                                    |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| CHECK 約束寫成 `"type" = 'CREDIT_CARD'`，臨時帳戶的 NULL 讓約束失效          | spec §4.2 指定 `IS NOT DISTINCT FROM`；SC-AT4 以 SQL 對臨時帳戶寫入日期，必須被拒絕                                     |
| `.env` 指向 `ledger_dev`，migration 在 merge 前跑進 dev（3c、3e 發生過）     | 派工前協調者把兩個 env 檔改指 `ledger_account_types_test`；worker 執行 `migrate` 前印出實際連線目標；協調者驗收時再核對 |
| 既有 24 處 `POST /api/accounts` 與 7 個直接建帳戶的測試檔漏補 `type`         | 型別必填讓 typecheck 抓到 shared 型別的呼叫；Prisma 直接建立會被 CHECK 擋下而失敗；全套 API e2e 必須全綠                |
| PATCH 跨欄位規則與部分更新互相影響，出現「改種類失敗卻寫入一半」             | 規則在 service 寫入前一次判斷；只發一次 `update`；SC-AT5 驗失敗後讀回不變                                               |
| 改離信用卡與同時送 `creditCard` 物件的競態，兩個請求交錯造成非信用卡留下日期 | CHECK 約束是最後防線，違反時回 409 或 400 而非 500；service 把 CHECK 違反轉成明確錯誤，並加一個單元測試                 |
| 修改 `Account` 型別後，Web 測試裡大量手寫的 `Account` 假資料 typecheck 失敗  | Codex 在 T5 補齊；不放寬型別（不把欄位改成選填）                                                                        |
| 清空 `ledger_dev` 影響其他工作區正在用的 dev 資料                            | T9 另行取得開發者授權並先通知 main；本 PR 合併本身不清資料                                                              |
| 與其他工作區同時跑 Web e2e，固定連接埠衝突                                   | 依 `docs/operations/test-environment.md` 一台主機一套；衝突時回報 main                                                  |
| 機構 CHECK 只寫 `"type" IN (...)`，臨時帳戶得到 NULL 而放行                  | spec §4.2 指定先判斷 `"type" IS NOT NULL`；SC-AT13 以 SQL 對臨時帳戶寫入機構，必須被拒絕                                |
| `TrimName()` 只去空白、不轉 null，空字串或純空白被存成 `""`                  | DTO 驗去空白後 1～50 字；CHECK `Account_institution_format` 是最後防線；Web 空欄送 null；SC-AT13 涵蓋                   |
| AI 遇到只提機構（例如「台新」）時，模型猜其中一個帳戶                        | prompt 規則要求多個候選回 `"?"`；`?` 讓帳戶欄留空；SC-AT16 只驗投影與流程，真實模型判斷另由開發者試用觀察               |
| Web 輸入框設 `maxLength`，貼上的完整帳號被瀏覽器截成前 6 碼，存錯且看不出來  | W335 不設 `maxLength`，超長提示並擋送出；SC-AT18 驗貼上 14 碼不送請求                                                   |
| 末碼被回顯在錯誤訊息、寫進 log 或送給 AI                                     | 自訂驗證訊息、不記 log；`ai-catalog.ts` 明確 `select`；SC-AT17 驗 400 回應不含輸入值、AI 資料不含末碼                   |

## 替代方案與取捨

- 另一張一對一的 `CreditCardDetail` 表：結構乾淨，但每次讀帳戶多一個 join，目前只有 2 個欄位，不值得。API 已用 `creditCard` 物件包起來，日後要拆不必改 API（決策 455）。
- JSON 欄位存種類專屬設定：資料庫無法驗 1～31 與「只有信用卡可以有」，不採用。
- API 允許省略 `type`（存 null）以相容舊請求：系統未上線、沒有舊客戶端，兩位 advisor 第 2 輪一致改為必填（決策 444）。
- 設「其他」種類：開發者否決，每個帳戶都是付款或收款的管道（決策 443）。
- 依名稱把「現金」回填為 `CASH`、其餘留給使用者：開發者選擇測試資料全刪重建，migration 只需一個能成功的技術預設（決策 454）。
- Web 新增表單預選「現金」：少點一下，但容易選錯且不會被發現；採用不預選、必選（W331）。
- 機構：只靠命名、父子帳戶（`parentId`）、獨立機構資料表三案都不採用。命名無法分組；父子帳戶影響轉帳與刪除；資料表對目前需求太重。採用選填自由文字 `institution`（決策 456，advisor 3 輪一致）。
- 末碼：`bank: {…} | null` 物件、存成數字、設唯一性都不採用。物件對單一欄位太重；數字會丟前導 0；同一帳號可能在不同帳戶重建。採用扁平字串 `bankAccountLastDigits`（決策 460，advisor 2 輪一致）。

## 實作紀錄

- 2026-11-30：開發者核可時把機構欄位併入 2q（決策 456～459、W334、SC-AT13～AT16），T1、T2、T3、T5 範圍隨之擴充。
- 2026-11-30：開發者同意銀行帳號末碼 2q 一併做（決策 460、461、W335、SC-AT17、AT18），T1、T2、T3、T5 範圍再擴充；CHECK 約束由 6 個增為 8 個。
- 2026-11-30：T3 發現 Prisma 7 pg adapter 的 CHECK 違反是 `DriverAdapterError`（PostgreSQL 23514）而不是 P2004，service 兩者都轉 409 `VALIDATION_FAILED`。T4 發現預期外的寫入錯誤回 500 但不記 log，改成只記錯誤名稱與 Prisma 代碼，避免末碼進 log。
- 2026-12-01：T5b（實作 W331～W335）與 T6（全套驗證與截圖）合併成一次 Codex dispatch。截圖要等實作完成，分開派只多一次交接。驗收標準不變，協調者在 T7 自己重跑全部指令。
- 2026-12-01：e2e 舊呼叫補 `type` 時，AI 相關測試裡名為「信用卡」的帳戶用 `CASH`。AI 目錄不送種類（決策 459 只投影機構），所以不影響這些測試的意圖。
- 2026-12-01：開發者看 PR 截圖後要求移除機構組左側縮排。Codex `ctx_257cc6c1999a`（run `run_ad182489d926`）commit `dc33564` 只改 `AccountList.module.css` 3 行；spec W333 同步改寫。開發者確認帳戶頁照此版合併。

## 未處理

（實作中發現範圍外的可修處，記在這裡，不擴大本次改動。）

- 手機 390px：帳戶名稱與信用卡日期會在詞中換行（例如「繳／款日」）。手機版面暫定，等網頁定案後一併處理；可在每段日期加 `white-space: nowrap`。

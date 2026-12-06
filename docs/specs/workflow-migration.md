# Spec：把專案設定檔遷到 polluxyz-workflow

> 狀態：**已完成**（PR #265，`216ef50`，2026-12-04；開發者同日核可）。實際安裝的工作流版本是 `bc4801b`，執行記錄見 [計畫 §6](../../tasks/archive/workflow-migration-plan.md)。同時決定：子目錄規則檔改名（決策 514）、額度門檻填 `none`（決策 527）。
> 依據：
>
> - 開發者 2026-12-03 要求依 `https://github.com/polluxyz/polluxyz-workflow` 重新規劃本專案的所有設定檔。看過遷移規劃後回「核可」，並說明「目前已經沒有再用 glm 了」。
> - 工作流版本：commit `2cf658c`（2026-12-04，已包含本專案申請的 3 項修改與額度門檻的定案）。草稿最初依 `58a63dd` 撰寫，advisor 也是依 `58a63dd` 審查；改版後受影響的地方見 §12。
> - 遷移清單：對遷移工作區執行工作流的 `plan` 模式（唯讀），結果是新增 18、內容不同 14、保留 3、禁用規則檔 1、缺少的忽略規則 1。
> - 實測方法：對本專案執行工作流的唯讀檢查；把範本安裝到空的暫存資料夾，再與本專案逐檔比對。
>
> 徵詢：Codex `gpt-6.2-sol` xhigh 與 Antigravity `gemini-4-hydrogen-xhigh`，題目相同、互不知道對方與規劃者的立場。結果見 §11。
>
> 編號：決策 513～527，成功條件 `SC-WF1`～`SC-WF20`。合併時在 `docs/handoff.md` 登記，下一個決策號改為 528。

---

## 0. 假設

1. **範圍**：只動規則檔、agent 設定、skill、hook、多代理文件與它們的引用。不動 `apps/`、`packages/` 的程式行為，不動資料庫、API、相依套件、CI 流程。
2. **版本**：照工作流 `2cf658c` 遷移。實作時若工作流有更新的版本，先重跑 `plan` 模式確認差異再決定。之後用更新指令跟進。
3. **角色表**：新版把角色表放在本專案擁有的 `docs/multi-agent-roles.md`，更新指令不覆寫。內容先採用範本的預設值。本專案現行的 `planner` 角色與 Pi GLM 那一層不保留。
4. **規則不變**：本專案現行的資料模型、安全、API、測試規則，內容照搬到 `AGENTS.md` 的標記外，不趁機改寫規則本身。
5. **一個 PR**：遷移是不可分割的一步。只遷一半時，工作流檢查不會通過，agent 也會同時讀到新舊兩套規則。

---

## 1. 目標與成功樣貌

現在本專案的規則寫在根目錄 `CLAUDE.md`。Codex 靠個人設定的備用檔名才讀得到它，Antigravity 與 Pi 另外處理。多代理流程寫在本專案自己的 `docs/orca-multi-agent.md`，Pollux 那邊改了流程，這裡要手動跟。

遷移後：

1. 4 個工具都原生讀 `AGENTS.md`。它是唯一固定載入的規則檔。
2. 工作流的共用規則放在 `<!-- workflow:begin N -->` 標記內，由更新指令維護。本專案的規則放在標記外，優先於標記內。
3. 工作流改版時，在本專案執行更新指令就能跟進，不用手抄。
4. 工作流檢查通過，原有的 `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm format:check` 也通過。

### 範圍外

- 修改工作流 repo 本身。本專案申請的 3 項修改已由 Pollux 主工作區合併（`04d7855`）。
- 電腦層設定（個人規則檔、MCP 註冊、Codex 個人設定）。只在 §2 決策 520 說明保留哪一項。
- 改寫已結案的規格、`tasks/archive/`、`docs/reports/`。

---

## 2. 決策

| 編號 | 決策                                                                                                                                                                                                                                                                                                                                             | 理由                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 513  | 刪除根目錄 `CLAUDE.md`。內容搬到 `AGENTS.md` 的標記外，依 15 節重新歸位。                                                                                                                                                                                                                                                                        | 工作流檢查禁止根目錄有 `CLAUDE.md`。舊 §1～§7 對應新 §1～§7，舊 §8～§14 對應新 §9～§15。新 §8 沒有工作流區塊，標題保留，寫「本專案不適用」。                                                                                                                                                                                          |
| 514  | `apps/api/CLAUDE.md`、`apps/web/CLAUDE.md` 改名為同目錄的 `AGENTS.md`。根目錄 §3 保留明確連結與「編輯前先讀」的指示，派工的 Task 也照舊指定。`.prettierignore` 寫 `/AGENTS.md`（只排除根目錄那一份）。                                                                                                                                           | 實測（2026-12-03，Claude Code 2.1.332，暫存 repo）：從根目錄啟動、只讀 `apps/api/dummy.ts` 1 次，模型就讀到 `apps/api/AGENTS.md` 的識別字串。Claude Code 會在讀到子目錄檔案時自動載入該目錄的 `AGENTS.md`。Codex 與 Pi 從根目錄啟動不會自動載入，Antigravity 未實測，所以明確連結不能省。改名後目錄深度不變，檔案內的相對連結不用改。 |
| 515  | `專案決策脈絡.md` 用 `git mv` 搬到 `docs/decisions.md`，內容不改。                                                                                                                                                                                                                                                                               | 範本的固定位置是 `docs/decisions.md`，區塊 2 的文字指向它。用搬移保留歷史。                                                                                                                                                                                                                                                           |
| 516  | `docs/orca-multi-agent.md` 刪除，由受管理的 `docs/multi-agent.md` 取代。本專案專屬的內容搬到 `docs/multi-agent-local.md`。                                                                                                                                                                                                                       | 專屬內容包括：資源量測與換 session 門檻、worktree 位置、每週清理、dev 與 e2e 共用資源的限制、有日期的裁定（例如「Codex 用到報額度錯誤才換層」「網頁設計與實作交給 Codex」）。                                                                                                                                                         |
| 517  | skill、回答風格、`settings.local.json.example`、PR 範本、`.githooks/pre-push`、`docs/multi-agent.md` 用範本版。只有 `.claude/hooks/compact-status.mjs` 設 `override`，保留本專案版。換掉的 skill 與 PR 範本裡屬於本專案的規則，搬到 §3.4 列的位置。                                                                                              | 本專案版的 hook 在 `main` 上會列出所有未合併的 PR，範本版在 `main` 上不查。總控在 `main` 工作，換成範本版會失去這項功能，而且這是程式邏輯，規則文字補不回來。其餘檔案用範本版才收得到更新。已請工作流 repo 補上這項功能（2026-12-04 送出）；補上後移除 `override`。                                                                   |
| 518  | 只在首次安裝建立的檔案，保留本專案現有版本：`docs/handoff.md`、`.worktreeinclude`、`.claude/settings.json`。`.claude/settings.json` 手動補上 `"outputStyle": "白話技術"`。`.worktreeinclude` 維持現有 4 行，並在 §12 標記外寫例外。                                                                                                              | 工具不覆寫這 3 個檔案，也不會替既有的 `.claude/settings.json` 補設定。區塊 12 寫複製清單要排除 `.env`，本專案現行清單會複製 `apps/api/.env` 與 `apps/api/.env.test`（測試手冊的既有做法）。本規格不改這個做法，只寫明例外；要不要改成只給測試憑證，另案決定。                                                                         |
| 519  | 範本區塊內與本專案不合的句子，在標記外寫例外，不改標記內文字。對外開放的規則由本專案自己寫在 §9 標記外。                                                                                                                                                                                                                                         | 見 §3.2。新版範本只剩 2 句需要例外。標記內文字由工作流管理，本專案不能改。                                                                                                                                                                                                                                                            |
| 520  | Codex 個人設定的 `project_doc_fallback_filenames = ["CLAUDE.md"]` 保留不動。                                                                                                                                                                                                                                                                     | 這是電腦層設定。同一台電腦的其他專案可能還在用 `CLAUDE.md`。本專案遷移後沒有根目錄 `CLAUDE.md`，這行設定對本專案不再生效。                                                                                                                                                                                                            |
| 521  | 引用舊檔名與舊節號的檔案分 2 類處理。**現行檔案**全部改成新檔名與新節號。**已結案的規格**不改，在 `docs/README.md` 加 1 張對照表，並附 `7d9bf45` 的固定連結。對照表涵蓋 3 組：`CLAUDE.md` §N → `AGENTS.md` §N、`docs/orca-multi-agent.md` 各節 → `docs/multi-agent.md` 或 `docs/multi-agent-local.md`、`專案決策脈絡.md` → `docs/decisions.md`。 | 現行檔案見 §4.3。已結案規格引用的是當時的依據，改寫會讓歷史失真。多代理文件不只改名，節號也變了（例如舊 §1.1 變成新 §2.1），舊 §4.1、§7.1、§7.2 在範本版已移除，要指到 `docs/multi-agent-local.md`。                                                                                                                                  |
| 522  | `.prettierignore` 加入 `AGENTS.md` 與鎖定檔列出的受管理檔案，逐檔列出，不排除整個 `.agents/skills/`。`docs/handoff.md` 不加入。改好 `.prettierignore` 之前不得執行 `pnpm format`。                                                                                                                                                               | advisor 實測：範本檔案有 17 個不符合本專案的 Prettier 設定，不排除的話 CI 的格式檢查會失敗。Prettier 重排後雜湊與鎖定檔不符，工作流檢查也會失敗。逐檔列出是為了讓本專案自建的 skill 仍受格式檢查。代價：之後更新若新增受管理檔案，要同步加進 `.prettierignore`。                                                                      |
| 523  | `core.hooksPath` 的處理：安裝工具一執行就寫入共用的 Git 設定，所有 worktree 立刻生效。`.githooks/pre-push` 用 `git add --chmod=+x` 提交，確認 index 記為 `100755`。回復時要手動 `git config --local --unset core.hooksPath`。                                                                                                                    | 已核對：本 repo 的 `core.hooksPath` 目前未設、`core.filemode=false`、未啟用每個 worktree 各自的設定。還沒合併遷移的 worktree 沒有 `.githooks/pre-push`，Git 會略過 hook，不報錯也沒有保護；GitHub 上的 `protect-main` 仍然擋得住。`core.filemode=false` 時，Windows 上新增的檔案預設記為 `100644`，在 Linux 與 macOS 沒有執行權限。   |
| 524  | `AGENTS.md` 的目標大小是不超過 20,000 bytes。與區塊重複的句子不搬，細節放到 `docs/operations/*`、`docs/multi-agent-local.md` 與子目錄規則檔。                                                                                                                                                                                                    | 上限是 23,000 bytes。現行 `CLAUDE.md` 9,925 bytes，原樣搬過去只剩約 1,630 bytes，工作流一改版就可能超限。留 3,000 bytes 給之後的區塊更新。                                                                                                                                                                                            |
| 525  | 刪除 `.claude/skills/systematic-debugging/` 下的 3 個輔助檔（`condition-based-waiting.md`、`defense-in-depth.md`、`root-cause-tracing.md`）。                                                                                                                                                                                                    | 範本把這 3 個檔案放在 `.agents/skills/systematic-debugging/`，`.claude/skills/` 只留入口。不刪會有 2 份正文。                                                                                                                                                                                                                         |
| 526  | 執行順序：先 `git mv 專案決策脈絡.md docs/decisions.md`，再執行安裝。搬移時不改內容。                                                                                                                                                                                                                                                            | 安裝工具發現沒有 `docs/decisions.md` 時會建立空白範本檔。內容不改，squash merge 後 Git 才認得出這是改名，歷史才接得上。                                                                                                                                                                                                               |
| 527  | `docs/multi-agent-roles.md` 的「Shared-quota dispatch limits」段落，3 層都填 `none`。其餘角色、模型、強度用範本的預設值。                                                                                                                                                                                                                        | 開發者 2026-10-19 指示「Codex 用到報額度錯誤才換層」，2026-12-04 確認維持。範本預設的 80% 門檻會提早換層。這個檔案由本專案擁有，更新指令不覆寫。                                                                                                                                                                                      |
| 528  | 2026-12-04 取代決策 517 的 override：`.claude/hooks/compact-status.mjs` 改用範本版，鎖定檔的 `override` 清空。原因：範本 `e92d178` 起在 `main` 也列出開啟中的 PR，本專案版沒有範本版缺少的功能。SC-WF14 與下文提到保留本專案版的句子記錄的是遷移當時的狀態。                                                                                     |

---

## 3. `AGENTS.md` 的內容

### 3.1 大小

- 上限 23,000 bytes。範本區塊合計 11,444 bytes（13 個區塊），標記外可用 11,556 bytes（`plan` 模式的輸出）。
- 現行 `CLAUDE.md` 是 9,925 bytes。其中工作流程、Git、Orca、程式碼檢索、HTML 產出的通用部分已在區塊內，搬移時只留本專案專屬的句子。目標是整份不超過 20,000 bytes（決策 524）。
- Codex 把個人規則檔與專案規則檔合計，上限 32,768 bytes。目前個人規則檔 5,795 bytes，合計不超過上限。

### 3.2 標記外要寫的例外（決策 519）

| 區塊       | 區塊內的句子                                | 標記外的寫法                                                                                     |
| ---------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 10 Testing | 測試用的真實回應存放在 `tests/fixtures/`    | 各 app 的測試位置見子目錄的 `AGENTS.md`。                                                        |
| 12 Orca    | 複製清單要排除 `.env`，只給 worker 測試憑證 | 本專案的 `.worktreeinclude` 依測試手冊複製 `apps/api/.env` 與 `apps/api/.env.test`（決策 518）。 |

新版範本已移除採集規則（原區塊 8）、交易帳戶、VPN、simulated time 等句子，Python 用語也改成並列的例子。原本要寫的 5 列例外只剩上面 2 列。

**對外開放的規則（本專案自己的規則，寫在 §9 標記外）**：dev 只在開發者本機執行，dev 服務與資料庫不得對公網開放。正式環境的對外方式由之後的部署規格決定（R5 只管備份與還原，已把對外連線排除在範圍外）。部署規格核可、且 `security-baseline.md` 的上線前必達條件與 R10 完成之前，任何服務不得對公網開放。資料庫、內部埠與 `/docs` 一律不對外。

這一條在現行 `CLAUDE.md` 沒有明文，是把 `security-baseline.md` 與 R5 的既有結論寫成 1 條規則。範本不再有 VPN 那一句，所以需要本專案自己寫。

### 3.3 `FILL IN`

範本有 17 個 `FILL IN`。全部填入本專案內容，或註明不適用。合併時不得留下任何 `FILL IN`。工作流檢查對標記外的 `FILL IN` 只印提醒、仍回傳成功（已核對 `tools/workflow_sync.py:372`），所以要另外搜尋（SC-WF4）。

### 3.4 換成範本版時要保留的本專案規則（決策 517）

| 來源                        | 內容                                                                                                                                                                                                    | 去處                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `implement-spec`            | 每個 worker 用獨立的測試資料庫、不得碰 `ledger_dev`；Web e2e 固定埠 3100／5273，每台主機同時只能跑 1 組；dev 埠 3000／5173；worker 預設不跑 e2e；付費的 LLM 呼叫要授權；刪測試資料庫前先列清單確認      | §10、§12 標記外各 1 句，細節留在 `docs/operations/test-environment.md` |
| `implement-spec`            | 協調者重跑 typecheck、test 與 2 套 e2e；schema、API、授權的改動逐行審查；收尾更新 `docs/README.md`、計畫歸檔到 `tasks/archive/`；每週清理                                                               | `docs/multi-agent-local.md`                                            |
| `pr` 與 PR 範本             | 5 個欄位（Prisma migration、API 介面含 DTO 與 OpenAPI、Web／App 影響、環境變數與 `.worktreeinclude`、相依套件）；金錢與帳本隔離的驗收證據；遮掉 `JWT_SECRET` 與 email；「還原資料」與「回復程式」分開寫 | §11 標記外                                                             |
| `plan-map`、`step-proposal` | 設計 token 的位置（`apps/web/src/styles/global.css`）、範例用虛構的記帳資料、金額用 `formatMoney`                                                                                                       | §14 標記外                                                             |
| `docs/orca-multi-agent.md`  | Orca 的現行指令優先於範本裡較舊的輪詢例子                                                                                                                                                               | `docs/multi-agent-local.md`                                            |

代價：GitHub 網頁上手動開 PR 時，表單不再預填 5 個欄位，改由 agent 自檢與 PR 審查把關。

---

## 4. 檔案變動清單

### 4.1 新增

`AGENTS.md`、`.agents/workflow.lock`、`.agents/skills/{plan-map,step-proposal,systematic-debugging,workflow-setup}`、`.claude/skills/workflow-setup`、`.claude/output-styles/plain-tech.md`、`.claude/settings.local.json.example`、`.githooks/pre-push`、`docs/decisions.md`（由 `專案決策脈絡.md` 搬來）、`docs/multi-agent.md`、`docs/multi-agent-local.md`、`docs/multi-agent-roles.md`。

### 4.2 取代或刪除

- 刪除：`CLAUDE.md`、`docs/orca-multi-agent.md`。
- 改名：`apps/api/CLAUDE.md`、`apps/web/CLAUDE.md`、`專案決策脈絡.md`。
- 刪除：`.claude/skills/systematic-debugging/` 的 3 個輔助檔（決策 525）。
- 換成範本版：`.agents/skills/{implement-spec,pr,retro}`、`.claude/skills/*` 的入口檔、`.github/pull_request_template.md`。
- 保留本專案版並設 `override`：`.claude/hooks/compact-status.mjs`（決策 517）。
- 修改：`.claude/settings.json`、`.gitignore`（尾端加工作流那一段，並改掉第 148 行的舊節號）、`.prettierignore`。

換成範本版之前，逐一比對本專案版多出來的內容。屬於本專案的規則搬到 `AGENTS.md` 標記外或 `docs/multi-agent-local.md`，其餘捨棄。捨棄的項目列在實作計畫裡。

### 4.3 改引用的現行檔案（決策 521）

`README.md`、`docs/README.md`、`docs/artifact-prompts.md`、`docs/operations/import-planning.md`、`docs/operations/test-environment.md`、`docs/operations/dev-deployment.md`、`docs/handoff.md` 與 `docs/handoff/*.md`、`docs/specs/security-baseline.md`、`packages/shared/src/ledger-debts.ts` 與 `money.ts`（註解）、未結案的 `tasks/*.md`、未結案的規格。

「未結案」的判定以 `docs/README.md` 的狀態欄與 `docs/specs/archive/` 為準，不看規格檔頭的狀態列（有 20 份以上已完成的規格，檔頭仍寫「已核可」或「已實作」）。目前未結案或長期有效的規格是 `phase-4a-voice.md` 與 `security-baseline.md`。`tasks/` 下不在 `archive/` 的檔案算現行。

搜尋時不能只找 `CLAUDE.md`。還要找沒帶檔名的引用：`root §`、`Root §`、`根目錄`、`多代理指南`。

`tasks/ai-voice-plan.md` 在 `voice-acceptance` 工作區有未提交的修改。這個檔案的引用留到該工作區合併後再改，避免衝突。

### 4.4 本機設定

工具會在 clone 上設定 `git config --local core.hooksPath .githooks`。`pre-push` hook 會擋掉直接 push `main`。這與 GitHub 上已生效的 `protect-main` 規則重複，但在本機提早擋下。所有 worktree 共用這個設定，安裝當下就生效，不等 PR 合併（決策 523）。本專案目前沒有其他 Git hook，不會被蓋掉。

---

## 5. 成功條件

| 編號    | 條件                                                                                                                             | 驗證方式                                                                                                                                                          |
| ------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-WF1  | 工作流檢查通過，0 個錯誤。                                                                                                       | 在遷移分支執行工作流的 `--check`。                                                                                                                                |
| SC-WF2  | 更新指令沒有待處理的差異。                                                                                                       | 執行 `--update --dry-run`，輸出沒有要寫入或刪除的檔案。另外逐項比對鎖定檔列出的檔案都存在（工作流檢查對缺檔不報錯）。                                             |
| SC-WF3  | 根目錄沒有 `CLAUDE.md`、`CLAUDE.local.md`、`GEMINI.md`、`AGENTS.override.md`。                                                   | `git ls-files` 與目錄列表。                                                                                                                                       |
| SC-WF4  | `AGENTS.md` 不超過 20,000 bytes，沒有 `FILL IN`。                                                                                | `wc -c` 與搜尋。工作流檢查不會擋標記外的 `FILL IN`。                                                                                                              |
| SC-WF5  | 現行 `CLAUDE.md` 的每一條規則，在遷移後都找得到去處。                                                                            | 逐條對照表（舊條文 → 新位置或「區塊已涵蓋」），附在 PR。                                                                                                          |
| SC-WF6  | `docs/orca-multi-agent.md` 的本專案專屬內容，都在 `docs/multi-agent-local.md` 找得到。                                           | 逐節對照表，附在 PR。                                                                                                                                             |
| SC-WF7  | 現行檔案沒有殘留的舊檔名與舊節號引用。                                                                                           | 搜尋 `CLAUDE.md`、`orca-multi-agent`、`專案決策脈絡`、`root §`、`Root §`、`多代理指南`，排除決策 521 的已結案檔案與 `tasks/ai-voice-plan.md` 後為 0 筆。          |
| SC-WF8  | Markdown 連結都有效。                                                                                                            | 對改過的檔案檢查相對連結的目標與 `#` 錨點都存在。                                                                                                                 |
| SC-WF9  | `pnpm --filter @ledger/shared build`、`pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm format:check`、`git diff --check` 通過。 | 在遷移分支執行，回報數字。                                                                                                                                        |
| SC-WF10 | CI 全部通過。                                                                                                                    | PR 的檢查結果。                                                                                                                                                   |
| SC-WF11 | 4 個工具在新的 session 讀得到完整的 `AGENTS.md`。                                                                                | 各開 1 個唯讀 session，請它說出 §15（最後一節）的 1 條本專案規則，確認沒有被截斷。Claude Code（含 subagent）與 Codex 必驗；Antigravity 與 Pi 驗不到時在 PR 註明。 |
| SC-WF12 | 直接 push `main` 在本機被擋下。                                                                                                  | 用 `git push --dry-run origin HEAD:main` 確認 hook 拒絕。不真的 push。                                                                                            |
| SC-WF13 | `.githooks/pre-push` 有執行權限。                                                                                                | `git ls-files --stage .githooks/pre-push` 顯示 `100755`。                                                                                                         |
| SC-WF14 | 只有 1 個 `override`。                                                                                                           | 鎖定檔的 `override` 只列 `.claude/hooks/compact-status.mjs`；在 `main` 上執行這個 hook，輸出有未合併的 PR 清單。                                                  |
| SC-WF15 | `.claude/skills/systematic-debugging/` 只剩入口檔。                                                                              | 目錄列表。                                                                                                                                                        |
| SC-WF16 | §3.4 的每一列都在指定位置找得到。                                                                                                | 逐列對照，附在 PR。                                                                                                                                               |
| SC-WF17 | Codex 的規則檔合計小於 32,768 bytes。                                                                                            | 個人規則檔加根 `AGENTS.md` 的 bytes 相加。                                                                                                                        |
| SC-WF19 | 標記內、`docs/multi-agent.md` 與 skill 沒有只適用於資料採集、交易帳戶或回測的句子。                                              | 安裝後通讀，列出 `檔案:行號`，回報給 Pollux 主工作區（它的 SC-3）。預期 0 句。                                                                                    |
| SC-WF20 | `plan` 模式列出的項目與實際寫入的項目一致。                                                                                      | 安裝前存下 `plan` 的輸出，安裝後與 `git status` 比對，回報不一致的筆數與結束碼（Pollux 的 SC-9）。預期 0 筆。                                                     |
| SC-WF18 | 電腦層體檢通過。                                                                                                                 | 執行工作流的唯讀體檢（`-Doctor`），程式碼索引的專案名 `D-Projects-ledger-app` 通過。                                                                              |

---

## 6. 測試策略

- 這次沒有程式行為的改動，不新增單元測試。`packages/shared` 只改註解，仍執行 build 與測試確認。
- 驗證以工作流自己的檢查為主（SC-WF1、SC-WF2），加上 2 張對照表（SC-WF5、SC-WF6）防止搬移時漏掉規則。
- 對照表由協調者逐條核對，不交給 worker 自己驗自己。

---

## 7. 界線

- 不改標記內的文字。
- 不改任何規則的內容，只改位置與節號。發現規則互相衝突時，停下來回報。
- 不改 CI 流程檔。若 CI 的格式檢查因受管理檔案失敗，只改 `.prettierignore`。
- 不執行電腦層的補齊指令。唯讀體檢可以執行。
- 不讀任何憑證檔與 `.env`。

---

## 8. 對其他工作區的影響

除了 `main` 與本次的 `workflow-migration`，還有 6 個工作區（2026-12-03 查）：

| 工作區             | 分支                        | 與遷移的關係                                                                                                      |
| ------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `review-specs`     | `docs/r5-backup-restore`    | 有未提交的修改：`docs/README.md`、`docs/handoff.md` 等，另有未追蹤的 R5 規格與計畫。遷移也改這 2 個檔案，會衝突。 |
| `voice-acceptance` | `polluxyz/voice-acceptance` | 有未提交的 `tasks/ai-voice-plan.md`。遷移不動這個檔案（§4.3）。                                                   |
| `ai-4a`            | `docs/ai-haiku-t3`          | 對應的 PR 已合併，本地分支還沒清。                                                                                |
| `debt-f12-close`   | `polluxyz/debt-f12-close`   | 同上。                                                                                                            |
| `web-unslop`       | detached                    | 有未追蹤的 `.agents/skills/unslop/`。工作流工具不會刪它。                                                         |
| `account-types`    | detached                    | 沒有改動。                                                                                                        |

遷移合併前，其他工作區不要再改規則檔。

- 遷移合併後，這些分支更新到 `main` 時，改過 `CLAUDE.md` 或 `docs/orca-multi-agent.md` 的會衝突。依現行規則，後合併的工作區負責解衝突。
- 合併後由 main 通知各工作區：規則檔改名、節號對照、要重新開 session 才會載入新規則。
- 每個 worktree 的 `.claude/settings.local.json` 不受影響。
- 這些工作區全部合併或收掉之前，不移除 Codex 個人設定的備用檔名（決策 520）。它們的分支上還有 `CLAUDE.md`。
- 還沒合併遷移的 worktree 沒有 `.githooks/pre-push`，本機不擋 push `main`，由 GitHub 的 `protect-main` 擋（決策 523）。

---

## 9. 回復

這個 PR 只改文件與設定。回復方式是 revert 這個 squash commit，再執行 `git config --local --unset core.hooksPath`。沒有資料變動。

---

## 10. 核可時確認的項目（開發者 2026-12-04 全部核可）

1. 決策 514：子目錄規則檔改名為 `AGENTS.md`。2 位 advisor 意見不同，見 §11。
2. 決策 517：只有 `compact-status.mjs` 保留本專案版；PR 範本改用範本版，5 個欄位改成 §11 的規則。
3. 決策 518：`.worktreeinclude` 維持複製 `apps/api/.env`，在 §12 寫例外。
4. 決策 519：在 §9 新增 1 條本專案規則，部署規格核可前任何服務不得對公網開放（§3.2）。
5. 決策 523：安裝當下 `core.hooksPath` 就對所有 worktree 生效。

---

## 11. advisor 徵詢結果

| 題目             | Codex                                                                                                     | Gemini                                                                                                   | 本規格                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 子目錄規則檔     | 搬到 `docs/guides/`。交換論據後維持：worker 都從根目錄啟動，自動載入用不到；改名會多佔 Codex 的規則檔額度 | 改名為同目錄的 `AGENTS.md`，保留明確連結。交換論據後維持，並提出判準：Claude Code 實測會自動載入就選改名 | 改名（決策 514）。實測結果符合 Gemini 的判準。開發者 2026-12-04 決定改名 |
| 受管理的檔案     | 逐檔決定，只保留 `compact-status.mjs`                                                                     | 相同；PR 範本可視需要也保留                                                                              | 只保留 `compact-status.mjs`（決策 517）                                  |
| 區塊內不合的句子 | 標記外寫窄例外                                                                                            | 相同，並指出 R5 不管對外連線                                                                             | 採用（決策 519）。工作流改版後只剩 2 句                                  |
| 舊引用           | 只改現行檔案，附對照表                                                                                    | 相同，並指出多代理文件的節號也變了                                                                       | 採用（決策 521）                                                         |
| 整體風險         | `core.hooksPath`、大小、缺檔檢查、`.env` 衝突                                                             | 執行權限、Prettier 17 個檔案、6 個工作區的現況                                                           | 決策 518、522～526，SC-WF13～18                                          |

---

## 12. 工作流改版（`58a63dd` → `2cf658c`）對本規格的影響

| 項目     | `58a63dd`                                        | `2cf658c`                                                                                                                              | 本規格的處理                                              |
| -------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 區塊     | 14 個區塊加前言，12,781 bytes                    | 12 個區塊加前言，11,444 bytes；原區塊 8 移除                                                                                           | §3.1 的數字已更新                                         |
| 領域規則 | 區塊 8、9、15 有採集、交易帳戶、VPN 等句子       | 已移除                                                                                                                                 | §3.2 的例外從 5 列減為 2 列；對外開放改成本專案自己的規則 |
| 角色表   | 在受管理的 `docs/multi-agent.md` §0              | 在本專案擁有的 `docs/multi-agent-roles.md`                                                                                             | 假設 3、§4.1 已更新                                       |
| 遷移清單 | 沒有                                             | `plan` 模式                                                                                                                            | 已執行，結果見檔頭；SC-WF20 驗證它與實際寫入一致          |
| 額度規則 | 只有 `fallback-2` 在 session 用量超過 80% 時跳過 | 與協調者共用額度的層級，超過門檻就不派新工。門檻寫在 `docs/multi-agent-roles.md`，按層設定，預設 80%；不影響 advisor 與已派出的 worker | 3 層都填 `none`（決策 527）                               |

沒有變的：`compact-status.mjs` 在 `main` 上仍不查 PR（決策 517 不變）；區塊 12 仍要求排除 `.env`（決策 518 不變）；`FILL IN` 仍是 17 個。

advisor 沒有重新審查 `2cf658c`。改版只縮小了例外的範圍，沒有推翻任何一項已採用的建議。

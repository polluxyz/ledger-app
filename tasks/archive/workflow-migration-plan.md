# 計畫：把專案設定檔遷到 polluxyz-workflow

規格：[workflow-migration](../../docs/specs/workflow-migration.md)（已核可，決策 513～527，SC-WF1～SC-WF20）。工作流版本：規格寫 `2cf658c`，實際安裝 `bc4801b`（見 §6）。分支 `chore/workflow-migration`，1 個 PR。

## 1. 做法

由協調者（本 session）自己執行，不派 worker。

- 理由：搬規則時每一步都要對照規格的決策，而且 2 張對照表（SC-WF5、SC-WF6）規定由協調者核對。派給 worker 之後還要逐條重驗，省不到工。
- 替代做法：把 W4（改引用）派給 `default`。不採用，因為改的檔案只有 10 多個，而且要依 W2、W3 定下來的新節號才能改。

## 2. 步驟與相依

| 步驟 | 內容                                                                                                                                                                      | 相依   | 驗收                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------- |
| W0   | 存下 `plan` 模式的輸出。確認工作流版本；比 `2cf658c` 新就先看差異。                                                                                                       | —      | 輸出檔存在暫存區，結束碼 0                                |
| W1   | `git mv 專案決策脈絡.md docs/decisions.md`。改 `.prettierignore`（`/AGENTS.md` 與受管理檔案，逐檔）。                                                                     | W0     | `git status` 顯示改名；尚未執行 `pnpm format`             |
| W2   | 在暫存資料夾安裝範本，把 `CLAUDE.md` 的內容填進 `AGENTS.md` 標記外。同時做 SC-WF5 的逐條對照表。                                                                          | W0     | 沒有 `FILL IN`；不超過 20,000 bytes；對照表每一列都有去處 |
| W3   | 寫 `docs/multi-agent-local.md`（`docs/orca-multi-agent.md` 的專屬內容與規格 §3.4 的項目）與 `docs/multi-agent-roles.md`（門檻 3 層 `none`）。同時做 SC-WF6 的對照表。     | W2     | 對照表每一列都有去處；SC-WF16                             |
| W4   | 把 `AGENTS.md` 放回專案。刪 `CLAUDE.md`、`docs/orca-multi-agent.md`。`apps/*/CLAUDE.md` 改名。刪 3 個輔助檔。換掉內容不同的 skill 與 PR 範本，保留 `compact-status.mjs`。 | W1～W3 | `plan` 的「Managed differences」只剩 `compact-status.mjs` |
| W5   | 執行安裝、設 `override`、執行更新。`.claude/settings.json` 補 `outputStyle`。`git add --chmod=+x .githooks/pre-push`。                                                    | W4     | SC-WF1、2、3、13、14、15、20                              |
| W6   | 改現行檔案的引用。在 `docs/README.md` 加對照表。                                                                                                                          | W5     | SC-WF7、8                                                 |
| W7   | 驗證：5 個 pnpm 檢查、`git diff --check`、4 個工具的新 session、`push --dry-run`、唯讀體檢、通讀領域句子。                                                                | W6     | SC-WF4、9、11、12、17、18、19                             |
| W8   | 用 pr skill 開 PR。CI 通過後 squash merge。                                                                                                                               | W7     | SC-WF10                                                   |
| W9   | 合併後：更新主工作區的 `main`；在 `docs/handoff.md` 登記決策號 528；通知 6 個工作區；向 Pollux 主工作區回報 SC-3、SC-9；本計畫與任務清單歸檔。                            | W8     | 各工作區收到通知；回報已送出                              |

W2 與 W3 都在暫存資料夾或新檔案上進行，不影響專案現有的檔案。W4 開始才動到現有的檔案。

## 3. 風險與處理

| 風險                                                                                            | 處理                                                                                                                                             |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| W5 一執行，`core.hooksPath` 就對所有 worktree 生效。其他 worktree 還沒有 `.githooks/pre-push`。 | Git 找不到 hook 檔時會略過，不報錯。push `main` 仍由 GitHub 的 `protect-main` 擋住。中止遷移時執行 `git config --local --unset core.hooksPath`。 |
| `AGENTS.md` 超過 20,000 bytes。                                                                 | 先刪與區塊重複的句子，再把細節移到 `docs/operations/*`、`docs/multi-agent-local.md`、子目錄規則檔。仍超過就停下來回報，不刪規則。                |
| 搬移時漏掉規則。                                                                                | 2 張對照表逐條核對。對照表附在 PR。                                                                                                              |
| 改好 `.prettierignore` 之前執行了 `pnpm format`。                                               | W1 就改 `.prettierignore`，排在安裝之前。全程只對自己改的檔案執行 `prettier --write`。                                                           |
| `review-specs` 工作區有未提交的 `docs/README.md` 與 `docs/handoff.md`。                         | 遷移先合併。合併後通知該工作區，由它在合併 `main` 時解衝突。`docs/handoff.md` 只在 W9 改編號那 1 行。                                            |
| 換成範本版的 skill 之後，專案規則遺失。                                                         | 規格 §3.4 的每一列在 W3 落地，W7 用 SC-WF16 驗。                                                                                                 |
| Antigravity 或 Pi 的 session 開不起來。                                                         | 規格允許在 PR 註明。Claude Code 與 Codex 必驗。                                                                                                  |
| 範本在遷移期間又改版。                                                                          | W0 記下版本。W5 用同一個版本。合併後再用更新指令跟進。                                                                                           |

## 4. 不做的事

- 不改 `tasks/ai-voice-plan.md`（`voice-acceptance` 工作區有未提交的修改）。
- 不改已結案的規格、`tasks/archive/`、`docs/reports/`。
- 不改 CI 流程檔、相依套件、資料庫、API。
- 不執行電腦層的補齊指令，不改 Codex 的個人設定。

## 5. 回復

合併前：刪掉分支，執行 `git config --local --unset core.hooksPath`。合併後：revert 那個 squash commit，再執行同一個指令。沒有資料變動。

## 6. 執行中的問題與處理

| 編號 | 問題                                                                                                                         | 處理                                                                                                                                                                                                                                                                                                               |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | W0 時工作流已到 `bc4801b`，比規格寫的 `2cf658c` 新。                                                                         | 看過差異，範本檔沒變。用 `bc4801b` 安裝，鎖定檔記這個版本。                                                                                                                                                                                                                                                        |
| 2    | 區塊 3 寫「Before commits, run at least all CI checks」，比舊規則嚴（舊規則 commit 前不跑 build 與 e2e）。                   | 在 §3 標記外保留舊規則，並寫明 build 與 e2e 依 §10、§12 才在本機跑。這是規格 §3.2 之外的第 3 個例外，最終報告向開發者說明。                                                                                                                                                                                        |
| 3    | §8（外部整合）沒有對應的舊規則。                                                                                             | 標 N/A，指向 §9 的速率限制與金鑰規則。                                                                                                                                                                                                                                                                             |
| 4    | `AGENTS.md` 為 19,657 bytes，離 20,000 剩 343 bytes。                                                                        | 通過 SC-WF4。之後新增規則要先放 `docs/multi-agent-local.md` 或子目錄規則檔。                                                                                                                                                                                                                                       |
| 5    | 範本的角色表與 `docs/multi-agent.md` 指向「`AGENTS.md` §12 (project text)」的 backend 關鍵邏輯清單，原本沒寫。               | 在 §12 標記外補 1 行：migration SQL、存取與隔離、鎖、金錢與帳戶。內容來自舊多代理文件，不是新規則。                                                                                                                                                                                                                |
| 6    | SC-WF7 搜尋舊名仍有命中。                                                                                                    | 刻意保留：`AGENTS.md` 的禁止清單、`docs/README.md` 的對照表、`docs/multi-agent-local.md` 的 Codex 設定名、`tasks/token-saving-plan.md` 記錄當時做過的事的 4 行、`docs/decisions.md` 全檔（決策 515）。                                                                                                             |
| 7    | 換成範本版後，舊 skill 與舊多代理文件有幾項沒有去處。                                                                        | 捨棄：skill 的中文標題、PR 範本「chat 草稿用 4 個反引號」的說明、「One concern per PR」（§11 區塊已有同義規則）、planner 角色與 Pi GLM 層（假設 3）、planner 的 Codex 額度檢查與 80% 門檻、「Claude 5h 超過 80% 延後 fallback-3」（決策 527）、舊的 Codex `project_doc_fallback_filenames` Task 提示（決策 520）。 |
| 8    | `pnpm format:check` 在 `tasks/token-saving-plan.md` 失敗（改字後表格寬度變了）。                                             | 只對該檔執行 `prettier --write`。                                                                                                                                                                                                                                                                                  |
| 9    | `pnpm test` 整批執行時 Web 有逾時：3 次分別失敗 1、3、3 個，都是逾時。單獨跑那 3 個檔 38 個測試全過。改動沒有碰 Web 程式碼。 | 判定為機器負載造成。以 CI 的結果為準。                                                                                                                                                                                                                                                                             |
| 10   | SC-WF11：Pi 回 429（GLM 餘額不足），開不起 session。                                                                         | 規格允許註明。Claude Code（含 subagent）、Codex、Antigravity 都讀到 §15 的 2 條專案規則。                                                                                                                                                                                                                          |
| 11   | commit 前 `git push --dry-run origin HEAD:main` 沒被擋，因為 HEAD 等於 `origin/main`，Git 沒有東西要推，不會呼叫 hook。      | commit 後重測（SC-WF12）。                                                                                                                                                                                                                                                                                         |
| 12   | 6 個工作區在合併時都沒有執行中的 session，Orca 訊息送不到。                                                                  | 改在 `docs/handoff.md` 的共用限制加 1 行通知，各 session 接手時會讀到。這比計畫「只改編號那 1 行」多 1 行。                                                                                                                                                                                                        |
| 13   | PR #265 合併為 `216ef50`。CI 的 Web 單元測試全過，確認第 9 列是本機負載造成。                                                | —                                                                                                                                                                                                                                                                                                                  |

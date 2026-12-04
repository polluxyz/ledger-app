# 任務清單：把專案設定檔遷到 polluxyz-workflow

計畫：[workflow-migration-plan](workflow-migration-plan.md)。

- [x] W0 存下 `plan` 的輸出，記下工作流版本
- [x] W1 `git mv 專案決策脈絡.md docs/decisions.md`
- [x] W1 `.prettierignore` 加 `/AGENTS.md` 與受管理檔案
- [x] W2 在暫存資料夾填好 `AGENTS.md`（15 節，無 `FILL IN`，不超過 20,000 bytes）
- [x] W2 `CLAUDE.md` 逐條對照表（SC-WF5）
- [x] W3 `docs/multi-agent-local.md`
- [x] W3 `docs/multi-agent-roles.md`，門檻 3 層 `none`（決策 527）
- [x] W3 `docs/orca-multi-agent.md` 逐節對照表（SC-WF6）
- [x] W4 刪 `CLAUDE.md`、`docs/orca-multi-agent.md`
- [x] W4 `apps/api/CLAUDE.md`、`apps/web/CLAUDE.md` 改名為 `AGENTS.md`，改掉檔內的舊節號
- [x] W4 刪 `.claude/skills/systematic-debugging/` 的 3 個輔助檔
- [x] W4 換掉內容不同的 skill 與 PR 範本
- [x] W5 安裝、對 `compact-status.mjs` 設 `override`、更新
- [x] W5 `.claude/settings.json` 補 `outputStyle`
- [x] W5 `.githooks/pre-push` 以 `100755` 加入
- [x] W5 比對 `plan` 的輸出與實際寫入（SC-WF20）
- [x] W6 改現行檔案的引用（清單見規格 §4.3）
- [x] W6 `docs/README.md` 加舊新對照表（3 組）
- [x] W7 工作流檢查與更新預覽（SC-WF1、2）
- [x] W7 `pnpm --filter @ledger/shared build`、`lint`、`typecheck`、`test`、`format:check`、`git diff --check`（SC-WF9）
- [x] W7 4 個工具的新 session 讀得到 §15（SC-WF11）
- [x] W7 `git push --dry-run origin HEAD:main` 被擋（SC-WF12）
- [x] W7 唯讀體檢（SC-WF18）
- [x] W7 通讀領域句子（SC-WF19）
- [x] W7 其餘成功條件逐條記錄證據（SC-WF3、4、7、8、13～17）
- [ ] W8 開 PR，CI 通過，squash merge（SC-WF10）
- [ ] W9 更新主工作區的 `main`，確認 hook 生效
- [ ] W9 `docs/handoff.md` 登記決策號 528
- [ ] W9 通知 6 個工作區：改名、節號對照、重開 session
- [ ] W9 向 Pollux 主工作區回報 SC-3、SC-9
- [ ] W9 計畫與任務清單移到 `tasks/archive/`

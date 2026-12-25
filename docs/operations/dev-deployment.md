# dev 部署

## 替開發者部署

Use for dev deployment from main only. Production runs on the ledger VM per [正式環境](production.md). Back up production per [備份與還原](backup-restore.md).

The developer runs dev in the main workspace (`D:\Projects\ledger-app`, confirmed 2026-10-21). API runs `node dist/main` without watch.

- Frontend only: Vite updates automatically. Ask the developer to press `Ctrl + Shift + R`.
- Backend or `packages/shared` changes:
  1. Run `git pull` in the main workspace on `main` (attached HEAD).
  2. Run `pnpm --filter @ledger/shared build`. Vite refreshes prebundling without deleting `.vite`.
  3. For schema changes, back up `ledger_dev` with `pg_dump` first. In `apps/api` run `prisma generate` manually (`pnpm install --frozen-lockfile` may skip it), then `prisma migrate deploy`.
  4. In `apps/api` run `pnpm build`. Ask the developer to restart API and Vite.
- Before creating synthetic test data isolate the DB per [測試環境](test-environment.md). If the developer’s port 3000 is idle, temporarily use `PORT=3200 node dist/main` and stop it afterward. Log in once per account to respect the rate limit.
- For Chinese queries on an approved DB, write SQL to a UTF-8 file and run `psql` with `PGCLIENTENCODING=UTF8` and `-f` to avoid shell encoding errors.

文字記帳（C4，2026-12-25 起）：`apps/api/.env` 設 `LLM_PROVIDER=claude-cli`，`AI_TEXT_DEV_CLI` 填 `claude.exe` 的絕對路徑，`AI_TEXT_SOCKET` 留空，`AI_TEXT_ALLOWED_USER_IDS` 填使用者 ID。新註冊的帳號要加進名單，再重新啟動 API。

- API 必須從 Orca 終端機啟動。Claude 登入存在 Orca 的設定目錄（`CLAUDE_CONFIG_DIR`），從一般終端機啟動會讀到未登入。
- 退回舊做法時，改回 `LLM_PROVIDER=vertex-anthropic` 並重新啟動 API。

2r：Vite 改用 `pnpm --filter @ledger/web dev:family` 啟動。logo 檔放在主工作區被 git 忽略的 `apps/web/src/features/accounts/institution-logos/local/`，`git pull` 不會動到。

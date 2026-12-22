# 測試環境

Read before DB tests, Prisma DB commands or scheduling concurrent acceptance.

- Run `pnpm test` for unit tests. If local Web concurrency causes timeouts, use `pnpm --filter @ledger/web exec vitest run --maxWorkers=2`.
- API: `pnpm --filter @ledger/api test:e2e`. Web: first run `pnpm --filter @ledger/web exec playwright install chromium`, then `pnpm --filter @ledger/web test:e2e`. Web starts API on 3100, Web on 5273 and `vite preview` on 5274. Both suites use `apps/api/.env.test` and apply test migrations.
- Import suites are separate from both. The posting, undo, intake, accounting and production browser suites accept only `ledger_import_post_empty_test`, with no other client connected, and do not apply migrations. For commands and order see jobs `import-integration` and `import-web-e2e` in `.github/workflows/ci.yml`.
- Both default to `ledger_test` and clear data. Serialize suites sharing a DB. API suites with separate DBs may run concurrently. Web uses fixed ports: one suite per host. Local Playwright reuses servers already listening, so all three ports must be free before a run.
- `.worktreeinclude` copies environment files. The copied `apps/api/.env` may target the developer’s `ledger_dev`. Before dispatch the coordinator points **both** env files in each Prisma worktree to its own `ledger_<名稱>_test`. Before `migrate` or `db` the worker verifies the actual connection targets the test DB specified by `.env.test`. Web may clear only DBs ending in `_test`.
- Use synthetic data. Keep test accounts/passwords in local `docs/handoff/.env.test-accounts`. Never commit them. For e2e credentials follow [API 憑證規則](../../apps/api/AGENTS.md#測試).

| 工作區           | 測試資料庫                        |
| ---------------- | --------------------------------- |
| main             | `ledger_test`                     |
| ai-4a            | `ledger_ai_test`                  |
| review-specs     | `ledger_review_test`              |
| web-unslop       | `ledger_web_unslop_test`          |
| voice-acceptance | `ledger_voice_test`               |
| debt-f12-close   | `ledger_debt_f12_test`            |
| account-types    | `ledger_account_types_test`       |
| import-t06       | `ledger_import_post_empty_test`   |
| import-t05       | `ledger_import_post_upgrade_test` |

The voice worker uses its assigned database for isolated tests. For the developer’s in-person acceptance, use the running main dev service and the designated test ledger.

In 3c and 3e, misdirected env files applied migrations to dev before merge. Verify the actual target at dispatch and acceptance.

## Concurrent-test check

Run both commands from the worktree root before and after shared-DB tests, `prisma migrate`/`db` commands and Web e2e. Hold the coordinator reservation through the second check. The commands only read state. They print derived `Kind` and `Worktree` labels, never raw command lines.

Ports and test processes (PowerShell):

```powershell
Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -in 3100, 5273, 5274 } | Select-Object LocalPort, OwningProcess
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop |
  Where-Object { $_.CommandLine -match 'ledger-app|@ledger/' -and $_.CommandLine -match 'jest-e2e\.json|playwright[/\\](test[/\\])?cli\.js"?\s+test\b|prisma[/\\]build[/\\]index\.js.*\s(migrate|db)\b|\btest:(e2e|perf)\b' } |
  Select-Object ProcessId, CreationDate,
    @{ N = 'Kind'; E = { if ($_.CommandLine -match 'playwright|@ledger/web') { 'web-e2e' } elseif ($_.CommandLine -match 'prisma') { 'prisma-db' } else { 'api-e2e' } } },
    @{ N = 'Worktree'; E = { if ($_.CommandLine -match 'workspaces[/\\]ledger-app[/\\]([^/\\\s"]+)') { $Matches[1] } elseif ($_.CommandLine -match 'ledger-app[/\\](apps|packages|node_modules)') { 'main' } else { 'unknown' } } }
```

Client connections to this worktree’s test DB (PowerShell or Git Bash; needs `pnpm install`). It refuses to connect unless the DB name ends in `_test`:

```sh
node -e "process.loadEnvFile('apps/api/.env.test');const{Client}=require('./apps/web/node_modules/pg');(async()=>{if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL missing');const c=new Client({connectionString:process.env.DATABASE_URL});if(!c.database?.endsWith('_test'))throw new Error('Expected test DB');await c.connect();try{console.log((await c.query('SELECT current_database() AS db')).rows[0].db);const r=await c.query('SELECT pid,state FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type=\'client backend\'');if(r.rows.length)console.table(r.rows)}finally{await c.end()}})()"
```

- The first DB output line must be this worktree’s assigned test DB; otherwise stop.
- Any port row: wait, or have the owner stop the stale server.
- `web-e2e` row: wait. Other process rows: confirm with the coordinator that the run uses a different DB; otherwise wait. Zero DB rows do not clear a process row.
- Any DB row: wait. Proceed past an `idle` row only after identifying it as a non-test client with the coordinator. Treat unknown or null states as conflicts.
- No rows means no current evidence, not a lock. A failed query is not evidence of an idle host.
- Not detected: runs in WSL or containers, and runs that start and finish between the two checks. If a run overlapped, discard the results and rerun.

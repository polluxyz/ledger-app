# Local multi-agent notes

This file is project-owned and is never overwritten by the workflow update. It holds ledger-app rules that add to `docs/multi-agent.md`. Where they differ, this file applies to ledger-app.

## Project manager pilot

**Off by default.** The ledger-app bot’s main chat records the merged rules revision, evidence of a passed task-chat rehearsal, and explicit start and end dates together in the pilot Item (Orca task record). Require all three before activation. Count 14 consecutive calendar days in Asia/Taipei, including both dates. Check this record and today’s date before granting authority. Missing or conflicting evidence grants no authority. At expiry stop granting new authority, report unfinished work to the main chat and retain the PR limit. No automatic extension.

Only new, low-risk ledger-app tasks qualify. Existing workstreams and the [import workstream](handoff/transaction-import.md) keep their original approvals and exceptions. Apply [AGENTS.md](../AGENTS.md) as usual outside the exceptions below.

### Decisions

1. Check the original spec, decisions and prior approvals first. Record the developer’s approval of **goal, scope and acceptance criteria** for each task in its Item. Without all three, do not plan, dispatch or implement under the pilot.
2. The bot chooses the technical plan and task breakdown within those limits. Keep the §5 documents together for review without waiting for a second technical sign-off. Dispatch, verify, commit and open a PR. Resolve in-scope check failures and stop at review. Neither the bot nor workers may merge or deploy on this authority.
3. Pause affected work for the developer on any scope or acceptance change, layout design (even local adjustments), product or business rules, accounting or data risk, database structure, external interfaces, new or changed dependencies, automated check settings, production, costs, permissions or any other §15 boundary. High-risk work leaves the pilot and requires independent review under the normal process.
4. Workers ask the owning chat. It answers authorized questions directly using the verified sources. For a genuine developer decision, follow [§2.1](multi-agent.md#21-independent-advice). Briefly give context, the unresolved problem, why the developer must decide, each option’s effect and the recommendation with reasons. Ask one question last. Record the answer and relay it to the worker.

### Ownership and closeout

- Use one ledger-app bot. Its main chat coordinates shared resources and cross-workstream conflicts with the main workspace. Keep trivial work in the current chat. Allow at most two concurrent new task chats. Each task has one responsible chat and one Item linking its approvals, worker Dispatches, branch, evidence and PR.
- Before opening a chat or dispatching, check authorization and duplicates against Items, chats and the [dispatch inventory](#dispatch-and-acceptance-in-this-project). Resume matching work. Before writing or switching to a fallback, verify authorization, the current owner and that no other writer or duplicate attempt is running. If uncertain, pause and report. Follow the existing [roles](multi-agent-roles.md), [quota rules](multi-agent.md#4-quota-checks-fallback-and-recovery) and [handoff](multi-agent-handoff.md). On handoff the outgoing chat stops writing. Confirm takeover on the same Item before the incoming chat writes.
- Keep task chats and results. Hide temporary workers when supported, overriding the usual visibility preference in [§1](multi-agent.md#1-responsibilities). Preserve traceability through Orca. With or without a hide control, verify each criterion against the diff, tests and PR using the project acceptance checks below. Record the evidence and promptly release finished workers per [Cleanup](#cleanup). Verify automatic release before issuing a manual release. Remove only safe temporary workspaces. Preserve branches, failure evidence and pending previews. Retain open-PR, failed or uncertain workspaces with a reason and recheck event.
- No progress monitoring or new schedules now. Only when requested for a designated long-running or overnight task may monitoring cover progress across all involved models. This grants no new automatic restart or retry authority.
- In each Item count routine technical decisions resolved without the developer versus all routine technical decisions. Record repeat questions, authority violations, duplicate dispatches, omissions, rework and quota interruptions. Main chat totals the counts and reports the decision rate (no decisions means no rate). **Any authority violation, duplicate write or lost result stops the entire pilot immediately.** Preserve evidence and return control to the main chat.

## Project resource measurements

- Context cost measurements: none recorded yet. Add measured figures here with their date.
- Session-switch threshold: no project-specific value. Use `AGENTS.md` §5 (about 120,000 context tokens) and [`docs/multi-agent-handoff.md` §6.3](multi-agent-handoff.md#63-switch-when-a-work-unit-finishes).
- To read Codex usage without printing account details, run this on the planning host. Extract only usage and reset times. Never output the full response or account info. Mark missing or null windows 「未知」.

```bash
orca account list --json | node -e "let input = ''; process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => { const codex = JSON.parse(input).result?.rateLimits?.codex; for (const [label, window, minutes] of [['5h', codex?.session, 300], ['weekly', codex?.weekly, 10080]]) { const percent = window?.windowMinutes === minutes && Number.isFinite(window.usedPercent) ? window.usedPercent : 'unknown'; console.log(label, percent); } });"
```

## Machine environment

- Use `orca` from the environment first. If missing from PATH, check `%LOCALAPPDATA%/Programs/orca/resources/bin/orca.exe`. Read the actual path, branch and parent from the creation receipt.
- The main checkout is the `ledger-app` workspace on `main`. Orca places other workspaces under its own workspace directory; take their paths from `orca worktree ps --json`.
- Worktrees share `.git` storage but have separate working files. `pnpm install` triggers `postinstall: prisma generate`, which generates Prisma Client for that worktree. Branches may have different lockfiles and schemas, so never share `node_modules`.
- `.worktreeinclude` copies `apps/api/.env`, `apps/api/.env.test`, `.claude/settings.local.json` and `docs/handoff/.env.test-accounts`.
- For databases, ports and concurrency see [測試環境](operations/test-environment.md).
- Orca hooks live outside the repo in `~/.claude/settings.json` and `~/.orca/`, skills in `~/.agents/skills/`. CI needs none of them. Skills: `orca-cli` (worktrees, terminals, embedded browser), `orchestration` (multi-agent coordination), `orca-per-workspace-env` (container/VM recipes, currently unused).

## Dispatch and acceptance in this project

- Orca’s current instructions (`orca skills get orchestration`, `orca skills get orca-cli`) take precedence over older command examples in `docs/multi-agent.md`. Dispatch all independent work first. When no local work remains, end the turn and await the Orca wakeup. Follow concrete terminal `check` instructions. Never substitute polling, `check --wait` or watcher scripts for the wakeup.
- Before each dispatch, compare deliverable, branch, owner and status across project-scoped `orca worktree ps --json`, handoffs, PRs and existing Runs, Tasks and Dispatches. Resume a matching task or reuse a suitable workspace. Keep one writer per deliverable.
- Verify workspace, parent, model and effort in the launch receipt, including cross-host placement. Reparenting changes placement only. Preserve active Dispatch ownership until an acknowledged handoff. If a move would interrupt work, record the owner and the safe point to move.
- Assign migration SQL, access and isolation, locks, money and accounts to `backend`.
- Codex owns Web design and implementation. Coordinators may review design and return Web fixes to Codex. Coordinators may write `packages/shared` type contracts, and write authorization or isolation tests first and verify that they fail.
- In each Task spec, tell the worker to read the root `AGENTS.md` and the applicable app `AGENTS.md`. Codex and Pi started from the root do not load the app guide by themselves. Tell workers to format with `pnpm exec prettier --write <檔案>` on Target files only and never to run the root `pnpm format`.
- Before dispatching Prisma work, prepare the worker checkout and its dedicated `ledger_<name>_test`. Connect separately with the effective settings from `apps/api/.env` and `apps/api/.env.test`. Both `SELECT current_database()` results must match the assigned database. Report only the database name and result. Serialize suites that share a database.
- Reserve the fixed Web e2e ports for one suite per host and release the slot after exit. Contact main when two workstreams need Web e2e at the same time.
- Read-only advisors may share the planning workspace. Pass its selector explicitly. Check workspace changes and Dispatch status during the consultation.
- Acceptance: independently inspect the complete `git status` and `git diff`. Rerun `pnpm typecheck` and `pnpm test`. For schema, API and authorization output, review line by line and personally rerun the isolation tests and both e2e suites within the resource limits above.
- Closeout: update `docs/README.md`, archive the plan and task list in `tasks/archive/`, then run the cleanup checks below.
- If the developer wants a worker retained, use `--keep-open` or `worker-keep-open`.
- On launch failure, at the retry limit, or for an unknown outcome, report the evidence and wait for explicit authorization. Preserve resources that may be active or taken over by the developer. Silence, timeout or unverified liveness cannot establish that a worker exited.

## Cleanup

At task closure the dispatching coordinator performs the checks below. Every Sunday **10:00 Asia/Taipei**, main repeats them across ledger-app to catch missed closures and correct misplaced workspaces, including those with an existing parent. Scope each operation by repo ID and execution host.

1. On `worker_done`, verify acceptance evidence, tests, PR and outstanding questions. Record the traceable result before releasing the coordinator-owned worker or advisor session with `orca orchestration worker-release --dispatch <id> --json`. Verify the release in the receipt or worker list. Preserve pending decisions, user-owned sessions and uncertain releases. Recheck immediately before removing the workspace.
2. Check branch-only commits, tracked changes, untracked and ignored files. Verify traceable preservation or merge evidence for branch-only commits. For financial records, imports and credentials report categories only, omitting filenames and contents.
3. Check workers, chats, terminals, children, remote connections and activity. Inspect Orca-visible state, then the relevant hosts. Retain parents needed by active children or remote connections.
4. Retain in-progress work, candidate drafts, unsaved work, connected resources and unknown state. Close only finished, verifiably saved, inactive work. For paused, confirmed saved and inactive work, you may remove just the workspace and retain the branch.
5. Record each retained workspace’s reason, owner and next review event in the workstream handoff. Mark insufficient evidence 「原因待確認」. First confirm that the target host supports branch retention. Use an explicit workspace selector. Retain the workspace if removal could delete a wanted branch or its effect is unclear. Report closed and retained workspaces with reasons.

If a release is unconfirmed, retain the related workspaces. Example for hosts that support branch retention:

```bash
orca worktree rm --worktree <明確的工作區選擇值> --json
orca worktree ps --json
```

Verify that the removed instance is absent from the project-scoped list and that any required branch still exists. Report removals, moves and retained work separately.

## Dated notes

- 2026-12-29 — The owner requested 「幫我統一各個專案的模型分配」 for 「全部 3 個專案」. The [role table](multi-agent-roles.md) sets the current coordinator and worker assignments. It supersedes older entries on their models and fallback order. The independent advisor assignments and scope-specific instructions still apply.
- 2026-12-29: 「然後我發現claude用完 他交接時備援卻是chatgpt sol 6.2 xhigh要改成 astra 6.3 high」. This supersedes only the Codex fallback model and effort for the workspace coordinator.
- 2026-12-24: 「我想把gemini的advisor改成neon high」, given in the scout session. `second advisor` is now Antigravity `gemini-4-neon-high`. This supersedes the 2026-12-21 `second advisor` setting only. The first advisor, worker fallbacks and the §2.1 consultation rule are unchanged.
- 2026-12-23: 「可以幫我把全部的專案 claude上下文都拉到250k嗎」. `autoCompactWindow` in `.claude/settings.json` is now 250000. This supersedes the 2026-10-22 decision 「壓縮值維持 150K」 (`tasks/token-saving-plan.md`). To restore, set it back to 150000.
- 2026-12-23, temporary: 「codex用完了 可以改sonnet 5.6」, with the selected option 「直接用 Sonnet 5.6，到 Codex 重置為止」. The owner decided this in the scout session, which relayed it to the workstreams. Codex stays first. Once its quota is exhausted, newly dispatched `default` work skips `fallback-1` and goes to `fallback-2`. The `backend` order, advisors and review rules are unchanged, and running workers are not redispatched. It ends at the Codex weekly reset (2026-12-27 06:52 Asia/Taipei) or an earlier recovery. Then `docs/multi-agent-roles.md` applies again.
- 2026-12-21: Approved instruction 「把 Gemini 第 2 顧問設為 Gemini Helium xhigh」. This supersedes the 2026-12-20 `second advisor` setting only. The coordinator now requests a second opinion as needed under §2.1 instead of on every decision. The first advisor and worker fallbacks are unchanged.
- 2026-10-19, confirmed 2026-12-04: 「Codex 用到報額度錯誤才換層」. Count Codex quota as exhausted only on an actual quota error. Unknown usage, high usage percentages, transient rate limits, timeouts and other errors do not permit a tier switch. The shared-quota dispatch limits in `docs/multi-agent-roles.md` are therefore `none` (decision 527).
- 2026-10-24: Codex owns Web design and implementation. When Codex quota is exhausted, notify the developer and await the reset instead of falling back.
- High-risk `backend` work is reserved for Codex. When Codex quota is exhausted, wait if the reset is within one hour. Otherwise explain to the developer before using the fallback listed in `docs/multi-agent-roles.md`.
- 2026-12-03: the developer no longer uses GLM. The Pi GLM tier and the separate `planner` role are removed (spec `workflow-migration`, assumption 3). This supersedes the earlier four-tier fallback order.
- Antigravity workers have reported green while type errors and test timeouts remained. Always rerun the checks under “Acceptance” above.
- Codex accounts managed by Orca still set `project_doc_fallback_filenames = ["CLAUDE.md"]` (decision 520). It has no effect in this repo after the migration. Remove it only after every other workspace and project on the machine has left `CLAUDE.md`.
- 2026-12-15: 「幫我把claude主持時的 codex 改成 astra 6.3 推理強度改成 high」. This supersedes the previous model and effort for the first `advisor` in Claude workspaces only.
- 2026-12-15: 「worker的部分可以幫我調整到sol 6.2 high」. This supersedes the previous effort for the primary model of both `default` and `backend`. The model and fallback order are unchanged.
- 2026-12-20: The developer changed the Gemini model and reasoning effort for `second advisor` only. The first `advisor` and worker fallback assignments are unchanged.
- 2026-12-20: Orca's Antigravity catalog no longer lists `gemini-3.8-flash`. The developer approved moving `fallback-1` to Gemini Helium at `high` effort. Other roles and the fallback order are unchanged.

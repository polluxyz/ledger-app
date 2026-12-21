# Orca dispatch and handoff

Use `orca skills get orchestration` for commands for the installed version. For single-agent work, skip dispatch, advisor, and worker quota procedures; use the session handoff and general operating notes. This guide defines roles, acceptance, and handoff. All agents read `AGENTS.md`. See `AGENTS.md` §12 (project text) for project resource limits and `docs/multi-agent-local.md` for project measurements and machine notes.

## 0. Roles

Use role names in guides and Task specs. See [multi-agent-roles.md](multi-agent-roles.md) for responsibilities, agent, model, effort, and fallback order. The developer sets the model order and effort based on cost and availability. Check availability before changing model IDs. When the developer changes the model order or effort, record the date and exact wording in `docs/multi-agent-local.md` and mark earlier decisions as superseded. Specify model and effort separately, except for agents whose model ID includes effort.

Start each new coordinator session with the primary assignment for its role in `docs/multi-agent-roles.md`. If unavailable or its quota is exhausted, use the listed fallback. Check the primary again at the next session start. Keep active sessions on their original settings. See §4 for worker quotas.

Session command formats by agent: Codex: `codex --dangerously-bypass-approvals-and-sandbox -m <model> -c model_reasoning_effort=<effort> -c check_for_update_on_startup=false`. Claude: `claude --dangerously-skip-permissions --model <model> --effort <effort>`. For other agents, use their supported options. Fill in the agent, model, and effort from `docs/multi-agent-roles.md`.

```bash
# From the workstream workspace, start its worker. Fill in agent, model and effort from docs/multi-agent-roles.md.
orca orchestration worker-start --spec "<task spec>" --worktree new-child --name <name> --base-branch origin/main --agent <agent> --model <id> [--effort <level>] --json

# Two-stage launch in an existing workspace: create a terminal, then bind it to the task.
orca terminal create --worktree <selector> --command "<session command>" --json
orca orchestration worker-start --spec "<task spec>" --worktree <selector> --terminal <handle> --json

# For an existing workspace, use the same role assignment. Omit --effort when encoded in the model ID.
orca orchestration worker-start --spec "<task spec>" --worktree <selector> --agent <agent> --model <id> [--effort <level>] --json
```

For one-command dispatch, verify the model and effort in `launch.effective`. Antigravity uses Orca's `agentDefaultArgs`.

<a id="1-分工"></a>

## 1. Responsibilities

- Each workspace splits approved work, dispatches and follows up, verifies, and opens PRs. Workers deliver to their dispatching coordinator. Discuss local issues and approvals with the developer in that workspace.
- Place every workstream directly under the project main workspace, including a workstream split from another. Select main explicitly with `orca worktree create --parent-worktree <main-selector>`. A handoff between workstream coordinators keeps them peers.
- Dispatch workers from their owning workstream with `--worktree new-child`. For a pre-created worker workspace, pass the workstream selector to `--parent-worktree`. Worker workspaces are leaves. A worker needing help asks its coordinator to dispatch a sibling.
- Verify the parent after creation with `orca worktree ps --json`. To correct an existing workspace, use `orca worktree set --worktree <workspace-selector> --parent-worktree <parent-selector>`; this updates Orca's workspace tree in place.
- The main workspace handles cross-workstream dependencies and shared resources. Contact it when workstreams compete for shared resources listed in `AGENTS.md` §12 (project text) or block each other.
- Report to the main workspace only when a completed milestone could affect another branch (e.g., merging a shared interface unblocks integration). Give affected branches, evidence, and next steps. Record strictly local approvals, acceptance, or closeout in the workstream.
- The main workspace periodically inventories workstreams. Before closing, check handoff, activity, PRs, branches, and ignored files. Retain workspaces with active work, pending decisions, or unique data.
- The dispatching coordinator owns worker workspace cleanup, including advisors. After accepting a result and releasing the worker, check whether its dedicated workspace still exists. If no dispatch or preview needs it and its changes are integrated, preserve any needed local evidence in the owning workstream, verify the copies and their references, then run `orca worktree rm --worktree <worker-selector>`. Recheck `orca worktree ps --json` before reporting closeout. Release alone can leave the workspace listed.
- If a worker workspace must stay, record the reason and the event for rechecking it in its Orca comment. Recheck at that event, including acceptance of a preview or integration of a branch. A worker sharing its coordinator's workspace only releases its own session.
- `default` designs and implements frontend pages and HTML mockups. The coordinator advises, each workstream plans frontend and backend together, and the developer approves layout.
- Coordinators personally implement only shared type contracts, critical data-correctness tests (write first and see them fail), or changes too small to justify writing a Task spec.
- For `backend` work, review diffs line by line, including project-critical logic listed in `AGENTS.md` §12 (project text). Rerun DB tests yourself.
- Dispatch through `orca orchestration`. Claude Code's built-in Agent tool can launch only Claude and cannot select other agents.
- Use `orca-cli` for unsupervised handoffs without creating a Run.

## 2. Dispatch loop

When asked to complete an approved spec or slice, read [`implement-spec`](../.agents/skills/implement-spec/SKILL.md). Dispatch independent ready tasks together by dependency and verify on the integration branch, using this guide's roles, resource limits, and recovery rules.

```bash
orca orchestration run-create --objective "<目標>" --json
orca orchestration worker-start ...                      # See docs/multi-agent-roles.md
orca orchestration check --wait --types "worker_done,escalation,question" --timeout-ms 300000 --json
```

- Outside an Orca terminal, `worker-start` returns `requires the coordinator terminal currently bound to the Task Run`. Obtain `coordinator_handle` via `run-current --json` and pass it to `worker-start --from` and `check --terminal`. `worker-release` accepts neither flag.
- Use the same `orca` executable throughout the run. If it fails, report its error without switching executables.
- Run `orca worktree create` in a repository worktree. It identifies the repo from the current directory and can fail silently outside it (e.g., in a scratchpad).
- On `worker_done`: verify → `reply` → `check --ack <delivery_id>` → `worker-release`. Never ack failed acceptance.
- If `worker-start` exits nonzero, inspect the receipt's `failedStage` and `residualResources` before another launch.
- On each five-minute `check` timeout, run the §4 in-flight checks for every worker that has not reported. Keep the timeout short because exhausted workers cannot report.
- After three consecutive empty waits, use `worker-list --include-remote --json` and follow each `projection.nextAction`. A missing worker is not proof of exit.

### 2.1 Independent advice

Consult before asking the developer to decide (including boundary changes, spec deviations and trade-offs). Skip consultation for information or command requests alone and work already approved with no new decision.

The coordinator chooses by risk and complexity per decision without asking the developer for a count. An explicit count overrides these defaults throughout:

- Start with `advisor` alone for a clear, reversible choice without major trade-offs. Approval, multiple options or routine cross-file edits alone do not warrant two.
- Start `advisor` and `second advisor` concurrently for high risk, hard-to-reverse changes, material trade-offs across features or critical uncertainty needing independent checks.
- After starting with one, add only `second advisor` and only if a material disagreement or blind spot persists. Keep the first opinion without requesting it again.

1. Dispatch and review in the workspace raising the decision. Use one spec and Run (`run-create` if needed). Follow §4 and `docs/multi-agent-roles.md`, including coordinator-specific assignments. Treat an `advisor` matching the coordinator's model as absent and report it.
2. Obtain independent first opinions, including late additions. Give relevant spec/plan paths, known facts, the question and options without revealing preferences or prior answers. Ask for a recommendation and reasons, drawbacks of each option, and missing options or risks.
3. Use read-only constraints: no edits, commits, DB tests, migrations, or live requests to external services. Return Traditional Chinese via `worker_done`.
4. On reply, verify clean `git status`, then `worker-release`. For two-stage launches also run `orca terminal close`.
5. Discuss disagreements directly with the advisor until resolved. Skip cross-review with one advisor. With two, forward conflicting arguments to each other without a round limit (developer, 2026-10-23: 「當與advisor有意見分歧時 需要互相交流直到定案」).
   - Send only remaining disagreements, the rebuttal and supporting code or data, and where the prior argument fails. Omit settled points.
   - Adopt the advisor's position if persuaded, or record the new consensus if the advisor agrees.
   - If a round adds no evidence or argument, apply the second-opinion rule above before taking any unresolved difference to the developer.
   - If quota runs out, continue with any remaining advisor. If none remains, stop and report the incomplete discussion.

**Coordinator's report after consultation**

- Lead with the feature, what is changing, your recommendation and why. Keep it short and self-contained. Restate essential context and explain necessary terms and IDs in plain language even if explained earlier. Summarize any remaining disagreement and risk in one sentence. Omit chronology, raw reviews and ID-only references.
- Ask only for outstanding developer decisions, one question per decision. Use choice controls when available. Otherwise number questions and options for direct replies. Mark the recommendation and explain why. For each option name affected features and people or projects, behavior changes and the main cost or risk. Include keeping current behavior where relevant.
- Consensus does not replace required approval. Do not turn agreements, resolved issues, prior approvals or notices into new questions. With nothing pending, report the result directly.

## 3. Task spec

Workers receive only the Task spec. Make it self-contained with five fields: **Target** (in-scope files), **Change** (deliverable), **Constraints** (boundaries), **Ownership** (permitted edits and division from other workers), and **Observable acceptance** (a checklist of tests or outputs proving completion).

Use these constraints:

- No DB schema, migration, or API interface edits except for `backend` tasks. Report if such edits become necessary.
- Skip DB tests unless the spec calls for them. For shared test database access and automatic test runner connections, see `AGENTS.md` §12 (project text).
- Do not run migration commands. See `AGENTS.md` §12 (project text) for whether tests apply upgrades and downgrades, database isolation and credentials.
- No live requests to external services unless specified. Tests use saved responses in the project fixture directory (see `AGENTS.md` §10).
- Format only Target files using project commands (see `AGENTS.md` §3). Repo-wide formatting can change another worker's files.
- Before completion run the full checks required by `AGENTS.md` §3, subject to the DB test restriction. For frontend changes include lint, typecheck, and build.
- For the full offline DB-skipping test run, follow `AGENTS.md` §12 (project text). Restore any temporarily changed test environment configuration even if tests fail.
- When the spec calls for shared DB tests, check other worktrees for concurrent tests before and after, using the project command (see `AGENTS.md` §12, project text). Wait for existing runs. Discard overlapping results and rerun.
- On any provider error, do not retry yourself. Redact secrets (keys, tokens, account identifiers), then return the rest of the error text, code and cause unchanged via escalation or `worker_done --outcome failed`. Do not report only “failed”. The coordinator decides whether to redispatch or fall back (§4). Fully exhausted workers cannot report, so the coordinator must check (§4).

Agent-specific addition:

- **Claude:** Include 「清單還有未完成項目、又沒有東西擋住你時，不要用摘要結束回合，直接做下一項」. On long tasks Claude can stop after a progress report without sending `worker_done`.

Shared rules are in `AGENTS.md`. Do not duplicate them.

## 4. Quota checks, fallback, and recovery

A worker without quota cannot call its model or escalate. The coordinator must check both signals:

- **Usage API:** `result.rateLimits` in `orca account list --json`. Claude (`claude`) reports `usedPercent` and `resetsAt` for `session` (five hours) and `weekly`. Gemini usage is currently unavailable (`status: "unavailable"`). All models under the same agent account share its `session` and `weekly` windows.
- **Worker screen:** use `orca terminal read --terminal <handle> --screen`. Look for quota, usage limit, rate limit, insufficient balance, or Eligibility check failed.

`pi auth check` verifies credentials only. It can return ready with exhausted quota.

### Exhaustion criteria

For Codex workers, keep using Codex until either the session or weekly window reaches 100% used, or Codex explicitly reports that the usage allowance is exhausted. If usage is unknown, try Codex. A generic rate limit or provider error alone does not establish Codex quota exhaustion.

For other providers, treat the provider as exhausted when any condition holds:

- `session` or `weekly` `usedPercent` in `rateLimits` is at least 95.
- The screen or worker report shows a quota error.
- The worker is idle (`orca terminal wait --for tui-idle` returns immediately), no `worker_done` arrived, and the final screen message is a provider error.

If the screen only says rate limit, too many requests, or 「請稍後再試」 and quota remains available or unknown, treat it as transient. Redispatch the same role once and report it.

### Before dispatch

Before each `worker-start`, run `orca account list --json` and choose the highest available tier in the fallback order in `docs/multi-agent-roles.md`.

- For worker roles with a fallback order (`default` and `backend` in the default role table), use each tier until its quota is exhausted, regardless of how little quota remains. If the tier shares quota with the coordinator, also apply the shared-quota dispatch limit below. The coordinator still reviews backend diffs line by line and reruns DB tests.
- Check only advisors selected under §2.1. For `advisor`, follow its listed fallback conditions; other provider errors do not qualify as quota exhaustion. Shared session or weekly exhaustion rules out all models sharing that quota. Skip unavailable advisors and report who was absent and why. If none selected is available, disclose skipped consultation and take the decision to the developer.
- For worker roles with a fallback order (`default` and `backend` in the default role table), skip any tier that shares quota with the coordinator (uses the same agent account) when its session usage exceeds the shared-quota dispatch limit listed for that tier in `docs/multi-agent-roles.md`. A tier listed as `none` has no limit. If the file lists no limit for the tier, use 80%. The limit governs new dispatches only and does not apply to advisors.
- If every tier is skipped or exhausted, do not dispatch that role, including a redispatch after exhaustion; wait for a quota reset or take the decision to the developer.

### While workers run

On every `check --wait` timeout, for each worker that has not reported:

1. Check its provider quota with `orca account list --json`.
2. Read the screen for quota errors.
3. If exhausted, `worker-stop` (also `orca terminal close` for two-stage launches). For roles with a fallback, dispatch the next tier using `--retry-of <dispatch_id> --task <task_id>`. Tell the developer which tier was selected without waiting for approval. `--retry-of` does not inherit placement: specify the worktree and agent again.

### Automatic recovery

Fallback applies only to that dispatch.

- Before the next dispatch, check quota windows again. Return to the highest available tier in `docs/multi-agent-roles.md`. If a tier shares quota with the coordinator, check that `usedPercent` is below 95 or that the recorded `resetsAt` has passed. Apply the shared-quota dispatch limit above.
- For a tier whose usage appears in `rateLimits` from `orca account list --json` (metered), use its reset time after exhaustion to decide when to retry. If no reset time is available, check again on the next dispatch and return when quota is available. For a tier whose usage is unavailable (unmetered, e.g., Gemini), record the exhaustion time and try it once on a dispatch after five hours.
- The advisor rule takes precedence over the tier rule above. When an advisor's primary model exhausts its own quota, wait for the reported reset before trying it again. Without a reset time, use the five-hour rule even if shared usage is below 95%.
- The second advisor rule also takes precedence over the tier rule. When the second advisor exhausts quota, record the reset time on screen. Consult only the first advisor until then. Try once when next selected after reset and clear the record on success. Without a reset time, use the five-hour rule. A developer-supplied date takes precedence.
- Let running fallback workers finish even if the higher tier recovers.
- Tell the developer when returning to the original tier.

## 5. Agent-specific operating notes

**All agents**

- In a two-stage terminal, `worker-stop` cannot close the process; also run `orca terminal close`. `worker-list --terminal-state reclaimable` can be empty, but `worker-release` is still required.
- Read the screen after dispatch. `[Pasted Content N chars]` means the task is in the input box but was not submitted. Send `orca terminal send --terminal <handle> --enter` once.
- Do not accept a worker's “all green” alone. Run the required type checks and tests yourself (§3 for DB handling).
- Workers running without approval prompts can edit without asking. Review the full `git status` and `git diff`. Send out-of-scope changes back.
- Take the actual PR number from `gh pr create`. Before merging, confirm `gh pr view <n> --json headRefName` matches your branch. Never discard `gh pr merge` output to `/dev/null`.
- Verify CI has started before merging. Wait for `gh pr checks <n>` to show `pending`, then `--watch`. Verify checks on the current head per `AGENTS.md` §11.
- Workers that already sent `worker_done` do not process subsequent replies. Dispatch a follow-up task in the same terminal for further fixes.
- For two-stage dispatch, pass both `--worktree <同一個 worktree>` and `--terminal` to `worker-start`. The terminal alone is checked against the coordinator's main workspace and returns `terminal_worktree_mismatch` (2026-10-09). No Task is created. Correct the parameters and resubmit.
- Coordinator terminal handles change across sessions. Get `coordinator_handle` via `run-current --json` before dispatch or omit `--from`.
- Use `run_in_background` for long live runs. Shell `&` sends no completion notification.
- Use an isolated branch for temporary verification (e.g., a deliberately fake password). Close its PR and remove the branch afterwards. Secret scanners may inspect all branches.

**Codex (observed 2026-10-11)**

- Use two-stage launches: one-command `--agent codex` can stall at the startup update menu (`agent_readiness` failure), and Orca cannot send keys to an agent menu (`agent_prompt_blocked`). Add `-c check_for_update_on_startup=false` to startup arguments. Never perform a global `npm install -g` update on the developer's behalf.
- Orca terminals use managed accounts. For an unsupported model, check Orca's `codex.activeAccountId` and CLI version first. `codex debug models` in a regular shell reflects only that shell's account.
- New worktrees may ask “Trust this folder?” and Orca cannot answer via keystrokes. Trust is stored in `~/.codex/config.toml` as `[projects.'<路徑>'] trust_level = "trusted"`. Trusting the repository main checkout path once has also covered later Orca worktrees in testing. If still prompted, get developer approval before adding that worktree path to the config before starting Codex.
- Codex reads `AGENTS.md` by default. Check for higher-priority local instructions such as `AGENTS.override.md`. Orca sets `CODEX_HOME` to `%APPDATA%\orca\codex-accounts\<帳號>\home`. Its Codex does not read `~/.codex/config.toml`; set per-account settings in each account directory. Avoid importing a second copy of the rules. To verify, run `codex exec --json --sandbox read-only` in the repo root and ask it to copy a sentence from the intro block of `AGENTS.md`.
- After a two-stage launch, `draft: "[Pasted Content N chars]"` often means the task was pasted but not submitted. Send `orca terminal send --terminal <handle> --enter` once.
- `orca account list --json` exposes `session` and `weekly` usage in `rateLimits.codex`.

**Antigravity (agy)**

- Skip permission prompts for workers. Otherwise every command, edit, and file creation waits for a human response. Configure unattended work only within the permissions approved for that worker. If the task needs additional permissions, report the blocked action.
- Effort is encoded in the model ID (`-xhigh`, `-high`, `-medium`, `-low`). Do not also pass `--effort`.
- The initial folder trust prompt requires answering, then closing and reopening the terminal. Otherwise Orca reports `agent-trust-workspace`.
- A Google auth 503 at startup can leave the whole session returning `Eligibility check failed: UNAVAILABLE (code 503)`. Close and reopen it. Logs are in `~/.gemini/antigravity-cli/log/`.
- A first `worker-start` sometimes returns `agent_unconfigured`; retry the same command once.
- One-command agy launch is untested; if it fails, use a two-stage launch.
- After worker release, use a fresh agy terminal for follow-up tasks.
- A Gemini worker may commit without sending `worker_done`. Remind it via `orca terminal send`.
- agy reads `AGENTS.md` from version 1.5.18. In tests with agy 1.6.1, `AGENTS.md` could include files with `@[label](path)`. Among the configurations tested, `.agents/rules/*.md` files loaded in full only with `trigger: always_on` in their frontmatter. Files without frontmatter did not load. `contextFileName` in `--settings` is unverified. Use `AGENTS.md` as the single project rule file. Verify the loaded guidance with a read-only session.

**Pi**

- In each directory, Pi uses the first match in this order: `AGENTS.override.md`, `AGENTS.md`, then the legacy Claude Code rule file. Keep `AGENTS.md` authoritative.

**Claude Code**

- Do not ask Claude in the spec to 「想清楚再做」 or disclose reasoning in its reply. Control effort only with `--effort`.
- If it stops early without `worker_done`, name the unfinished items in `orca terminal send` and ask it to continue. Remind it at most 2–3 times per task, then inspect the screen for a real blocker.

## 6. Session handoff

Use §6.3 to decide when to switch, and §§6.0–6.2 for the procedure.

### 6.0 Keep one active session

After the new session takes over, close the old terminal. Otherwise typing into the old tab can cause two agents to edit the same files.

The old session must not close itself by default: closing the terminal ends the conversation before the user receives the explanation.

1. Stop editing immediately after handoff.
2. Report the new handle, your own handle, and `orca terminal close --terminal <舊 handle>`.
3. The user closes the old tab. Close it yourself only if explicitly asked (「你自己關」) and explain first that no reply will follow the command.

Find your handle via `coordinator_handle` from `run-current --json`, or your row in `orca terminal list --json`.

### 6.1 Outgoing session

1. For separate workstreams, update only the workstream's `docs/handoff/<線>.md` and its row in `docs/handoff.md`: status, next step, developer preferences given in-session, known issues. Update only when changed and include in the last PR of the work unit. Open a separate docs PR only if there is no PR to carry it. For a single workstream, update `docs/handoff.md` directly.
2. With a Run, `--ack` handled deliveries, leave a handoff message using `orca orchestration send --to run:<run_id> --subject "handoff" --body "..." --json`, then give the user the `run_id`.
3. Close out as in §6.0.

Include only what Orca cannot retrieve: decisions and rationale, failed attempts, developer preferences, and assumptions absent from Task specs. Omit retrievable task content, worker status, and file changes.

### 6.2 Incoming session

Start in the appropriate coordinator role in `docs/multi-agent-roles.md`. Confirm this is a fresh session independent of the old conversation. Read `docs/handoff.md` and only your own workstream's file, if present. Verify the worktree, branch, HEAD, next step, and pending approvals read-only. If there is a Run:

```bash
orca orchestration run-use     --id <run_id> --json
orca orchestration check       --json
orca orchestration task-list   --run <run_id> --json
orca orchestration worker-list --run <run_id> --json
```

Confirm `run-use` returns your `coordinator_handle` and `consumer_generation` increased by 1. `check` must return `runId`; if absent, binding failed, regardless of inbox contents.

Report the verification. Without newly approved work, wait for instructions.

### 6.3 Switch when a work unit finishes

Long sessions resend the conversation each turn. See `docs/multi-agent-local.md` for measured context costs. Coordinators switch proactively after a work unit rather than waiting for context exhaustion.

**Trigger:** an entire approved unit, such as a slice or requested fix, is merged. A single constituent PR or a handoff-only PR does not trigger the switch.

**All gates must hold:**

- No active workers, pending deliveries or questions, acceptance work, or background jobs (including `run_in_background`).
- All requests already submitted by the developer are handled.
- No operational state exists only in the conversation (such as the current walkthrough step or output pasted by the developer).

**Large context:** at the project threshold (see `docs/multi-agent-local.md`), record key state in the plan and handoff. Switch at the next point satisfying every gate. Never abandon an active Run to change sessions.

**Procedure:**

1. Update the handoff per §6.1 and stop writing.
2. Start the incoming session as a chat and pass the handoff prompt with `--prompt`. Fill in the agent, model, and effort from `docs/multi-agent-roles.md`. Run it from Bash with the prompt in single quotes; Chinese text and nested double quotes arrived intact this way on Windows (tested 2026-11-24). If there is a Run, add its `run_id` and 「依 §6.2 綁定 Run」 to the prompt.
   `orca agent launch --agent <agent> --worktree path:<目前的 worktree> --model <id> [--effort <level>] --surface chat --prompt '讀 docs/handoff.md 與 docs/handoff/<線>.md，接手<工作線>。先唯讀確認 worktree、分支、HEAD 與下一步、待核可事項，回報後等開發者指示。' --json`
3. Check the result. `outcome.kind` must be `structured` and `prompt.outcome` must be `journaled`. If the launch reply is lost, re-issue the same command with `--retry-launch <operationId>`; never launch again from scratch. If `receipt.detail` reports a fallback to a terminal, continue with `orca terminal wait` and `orca terminal read` on the returned handle instead of step 4.
4. Run `orca agent read orca_session_id:<outcome.sessionId> --limit 5`. Confirm the first user entry is the complete prompt and the session started reading the handoff. `state: working` means the reply is not there yet; read again, do not resend.
5. Chats take no follow-up from the CLI. If the prompt was wrong, tell the developer to correct it in the chat window; do not launch a second session.
6. Per §6.0 report the new session ID and your own handle or session ID. The developer closes the old tab. `orca terminal close --terminal <舊 handle>` applies only when the old session is a terminal; a chat tab has no CLI close.

This procedure covers coordinator sessions only. Workers still start in terminals through `worker-start` using assignments in `docs/multi-agent-roles.md`.

Both sessions still exist until the developer closes the old tab. Single-agent operation during this interval depends on the old session staying idle. Without newly approved work, the incoming session confirms handoff and waits.

## 7. Environment

- `orca` may not be on PATH. Sessions outside Orca use `%LOCALAPPDATA%/Programs/orca/resources/bin/orca.exe`.
- After an Orca restart an old `check --wait` may leave `waiter_exists` and keep returning empty results. Poll `projection.outcome` from `worker-list` or wait for the old waiter to time out.
- Create worktrees from `--base-branch origin/main` or an explicit remote branch, never local `main`, so a stale local `main` cannot become their base.
- See `docs/multi-agent-local.md` for workspace locations. Files listed in `.worktreeinclude` are copied. Install dependencies locally using the project setup instructions.
- Orca's default `<github 帳號>/<name>` differs from the `AGENTS.md` §11 prefix convention (e.g., `feature/`). Specify a branch name at creation or rename before the PR.

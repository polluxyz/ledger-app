# Orca dispatch and handoff

Use `orca skills get orchestration` for commands for the installed version. For single-agent work, skip dispatch, advisor, and worker quota procedures; follow §§5–6 for operating notes and session handoff. This guide defines roles, acceptance, and handoff. All agents read `AGENTS.md`. See `AGENTS.md` §12 (project text) for project resource limits and `docs/multi-agent-local.md` for project measurements and machine notes.

## 0. Roles

Use role names in guides and Task specs. See [multi-agent-roles.md](multi-agent-roles.md) for responsibilities, agent, model, effort, and fallback order. The developer sets the model order and effort based on cost and availability. Check availability before changing model IDs. When the developer changes the model order or effort, record the date and exact wording in `docs/multi-agent-local.md` and mark earlier decisions as superseded. Specify model and effort separately, except for agents whose model ID includes effort.

For the bot's home chat and task chats, the main workspace and workstream coordination, allow only Claude `claude-opus-5-6` at `high` or Codex `gpt-6.3-astra` at `high`. Apply this at launch, handoff and fallback, including with a legacy role table. Use exact IDs and levels.

Executing a delegated `default` or `backend` Task uses only Codex `gpt-6.2-sol` or Claude `claude-sonnet-5-6`, with effort from the project table. Independent advisors use their own rows and may use other models only for advice. A worker coordinating a project workstream is acting as a coordinator and must meet the coordinator policy before taking ownership.

Honor any developer instruction disabling a provider or model for the stated scope and duration. Start with the eligible primary for the role. If unavailable, use the listed fallback only when the workflow policy and the developer's instructions allow it. Check the primary again at the next session start. If neither is eligible, preserve the handoff, report the blocker and pause. Keep active sessions on their original settings until a handoff is needed. See §4 for worker quotas.

Pass the exact agent, model ID and effort to `orca agent launch`, or to `orca worktree create` when creating a workstream with its first session. Set all three in Orca's picker for app launches and bot defaults. Check the actual chat settings before beginning or resuming work. If Orca or the provider substitutes an ineligible model or effort, stop and preserve progress. Apply this check to existing bot task chats before resuming them.

Keep in-progress Claude conversations on their original account because [Opus 5.6 thinking blocks](https://platform.claude.com/docs/en/models/opus-5-6/whats-new-opus-5-6) are valid only on the producing account or a linked account.

Session command formats by agent: Codex: `codex --dangerously-bypass-approvals-and-sandbox -m <model> -c model_reasoning_effort=<effort> -c check_for_update_on_startup=false`. Claude: `claude --dangerously-skip-permissions --model <model> --effort <effort>`. For other agents, use their supported options. Fill in the agent, model, and effort from `docs/multi-agent-roles.md`.

```bash
# From the workstream workspace, start its worker. Fill in agent, model and effort from docs/multi-agent-roles.md.
orca orchestration worker-start --environment local --spec "<task spec>" --worktree new-child --name <name> --base-branch origin/main --agent <agent> --model <id> [--effort <level>] --json

# Two-stage launch in an existing workspace: create a terminal, then bind it to the task.
orca terminal create --worktree <selector> --command "<session command>" --json
orca orchestration worker-start --environment local --spec "<task spec>" --worktree <selector> --terminal <handle> --json

# For an existing workspace, use the same role assignment. Omit --effort when encoded in the model ID.
orca orchestration worker-start --environment local --spec "<task spec>" --worktree <selector> --agent <agent> --model <id> [--effort <level>] --json
```

For one-command dispatch, verify the model and effort in `launch.effective`. For two-stage dispatch, verify the session settings before binding it. Antigravity uses Orca's `agentDefaultArgs` for the independent second advisor.

<a id="1-分工"></a>

## 1. Responsibilities

- Each workspace splits approved work, dispatches and follows up, verifies, and opens PRs. Workers deliver to their dispatching coordinator. Discuss local issues and approvals with the developer in that workspace.
- Place every workstream directly under the project main workspace, including a workstream split from another. Select main explicitly with `orca worktree create --parent-worktree <main-selector>`. A handoff between workstream coordinators keeps them peers.
- Dispatch workers from their owning workstream with `--worktree new-child` and a `--name` that describes the task. For a pre-created worker workspace, pass the workstream selector to `--parent-worktree`. Never create workstream or worker workspaces with `git worktree add`: Orca records no parent. For a detached HEAD, create with Orca, then run `git switch --detach` there. Worker workspaces are leaves. A worker needing help asks its coordinator to dispatch a sibling.
- Verify the parent after creation with `orca worktree ps --json`. To correct an existing workspace, including one made with `git worktree add` (no need to recreate it), use `orca worktree set --worktree <workspace-selector> --parent-worktree <parent-selector>`; this updates Orca's workspace tree in place.
- The main workspace handles cross-workstream dependencies and shared resources. Contact it when workstreams compete for shared resources listed in `AGENTS.md` §12 (project text) or block each other.
- Report to the main workspace only when a completed milestone could affect another branch (e.g., merging a shared interface unblocks integration). Give affected branches, evidence, and next steps. Record strictly local approvals, acceptance, or closeout in the workstream.
- The main workspace periodically inventories workstreams. Before closing, check handoff, activity, PRs, branches, and ignored files. Retain workspaces with active work, pending decisions, or unique data.
- The dispatching coordinator keeps each dedicated worker workspace's status current, since Orca does not change it when a worker finishes. Run `orca worktree set --worktree <worker-selector> --workspace-status <id>` with `in-progress` during work or fixes, `in-review` while a result awaits approval, and `completed` only after the result is accepted. While its PR is open, keep the workspace `in-review`, including during fixes, until the PR is merged or closed. Never mark a failed or blocked worker `completed`; record the reason in its workspace comment with `--comment "<reason>"`. A worker sharing an existing workspace does not change that workspace's status.
- The dispatching coordinator owns worker workspace cleanup, including advisors. After accepting a result (for read-only reviewers and advisors, collecting it) and releasing the worker, promptly remove its dedicated workspace once all files are committed, its PR is merged or closed if it has one, and no dispatch or preview uses it. Pending integration keeps the branch, not the workspace. First preserve any needed unique local files in the owning workstream and verify the copies and their references. Create a branch for a detached HEAD with its own commits. Run `orca worktree rm --worktree <worker-selector>`, then confirm its local branch, if any, still exists; never delete a branch during cleanup. Recheck `orca worktree ps --json` before reporting closeout. Release alone can leave the workspace listed. For later fixes, create a workspace from the kept branch through Orca.
- If a worker workspace must stay, record a concrete reason (e.g., an open PR, a running preview, or unpreserved local files) and the event for rechecking it in its Orca comment. Recheck at that event, such as a PR merge or closure or acceptance of a preview. A worker sharing its coordinator's workspace only releases its own session.
- `default` designs and implements frontend pages and HTML mockups. The coordinator advises, each workstream plans frontend and backend together, and the developer approves layout.
- Coordinators personally implement only shared type contracts, critical data-correctness tests (write first and see them fail), or changes too small to justify writing a Task spec.
- For `backend` work, review diffs line by line, including project-critical logic listed in `AGENTS.md` §12 (project text). Rerun DB tests yourself.
- Dispatch independent work through `orca orchestration`, giving each worker its own workspace so the developer can see it in Orca. Do not substitute built-in subagents or other means the developer cannot see, except built-in subagents for small read-only lookups. Advisors (§2.1), reviewers, and follow-up workers may share an existing workspace but still run as Orca workers. Claude Code's built-in Agent tool can launch only Claude and cannot select other agents.
- Use `orca-cli` for unsupervised handoffs without creating a Run.

## 2. Dispatch loop

When asked to complete an approved spec or slice, read [`implement-spec`](../.agents/skills/implement-spec/SKILL.md). Dispatch independent ready tasks together by dependency and verify on the integration branch, using this guide's roles, resource limits, and recovery rules.

Use the current coordinator session identity for dispatch. Omit `--from` when the CLI can infer it. Otherwise get the bound `coordinator_handle` via `run-current --json` for the coordinator session.

Create the Run with `orca orchestration run-create --environment local --objective "<goal>" --json` for local work. Start independent workers in parallel from one shell command, up to about four per group. Use the PowerShell or POSIX recipe in `orca skills get orchestration --reference references/parallel-start.md`. Read each start receipt and follow its `next`. Then end the turn and let Orca wake you. Do not poll or run a mail watcher.

- Use the start receipt to check delivery. Inspect recent output with `worker-read` when delivery is unclear. In terminal output, `[Pasted Content N chars]` in a draft can indicate unsubmitted input. Follow the receipt's recovery instructions before resending anything.
- In an Orca chat, act on the messages Orca delivers directly. If Orca wakes you with a `check` command (in a terminal or for a message too large for chat), run that command once. On every wake, follow the message or receipt's `next` and start newly ready Tasks whose prerequisites passed acceptance and integration.
- A shell outside the coordinator's Orca session has no mailbox of its own for the Run. When running the coordinator's requested check there, target its bound Run and handle with `check --run <run_id> --terminal <coordinator_handle>`. Use the bound handle with `worker-start --from` if the shell cannot infer it. A shell inspecting mail on the coordinator's behalf must use `--peek`. For mail already handled, use `orca orchestration inbox --terminal run:<run_id> --limit 50`.
- Use the same `orca` executable throughout the run. If it fails, report its error without switching executables.
- Run `orca worktree create` in a repository worktree. It identifies the repo from the current directory and can fail silently outside it (e.g., in a scratchpad).
- On a `question`, reply by message ID when the answer is authorized. On an `escalation`, follow §4 and Orca's recovery reference.
- On `worker_done`, verify the result before accepting it. Orca settles the Task on receipt of the worker's report. A consuming `check` marks mail handled automatically. If an older Orca requires `check --ack <delivery_id>`, acknowledge a completion report only after acceptance passes. Keep dependent work blocked if acceptance fails. Update the workspace status and clean up per §1.
- Do not accept a worker's “all green” alone. Run the required type checks and tests yourself (§3 for DB handling).
- Workers running without approval prompts can edit without asking. Review the full `git status` and `git diff`. Send out-of-scope changes back.
- Use `worker-stop` and `worker-release` by Dispatch ID. Follow the receipt's `next`. Orca automatically releases eligible workers after `worker_done` on supported runtimes. A reused terminal may be retained. Check identity and custody before closing a terminal started separately, and do not repeat a close Orca already issued.
- If `worker-start` fails, inspect `failedStage` and `residualResources` and follow the receipt and `references/recovery-and-cleanup.md`. If the receipt is missing or incomplete, inspect `worker-list` before taking any further action.
- When worker state is unclear, inspect `worker-show --dispatch <dispatch_id>` or `worker-list --run <run_id> --include-remote` and follow `next`. Silence, a missing worker, and `unverifiable` liveness never prove exit.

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
- On any provider error, do not retry yourself. Redact secrets (keys, tokens, account identifiers), then return the rest of the error text, code and cause unchanged via escalation or `worker_done --outcome failed`. Do not report only “failed”. The coordinator decides whether to redispatch or fall back (§4). A fully exhausted worker may be unable to report. Use the evidence in §4 to diagnose a stall.

Agent-specific addition:

- **Claude:** Include 「清單還有未完成項目、又沒有東西擋住你時，不要用摘要結束回合，直接做下一項」. On long tasks Claude can stop after a progress report without sending `worker_done`.

Shared rules are in `AGENTS.md`. Do not duplicate them.

## 4. Quota checks, fallback, and recovery

A worker without quota may be unable to send mail. Check the relevant usage windows and worker output:

- **Usage:** Read `result.rateLimits` from `orca account list --json`. Use `usedPercent` and `resetsAt` in the windows that apply to the worker's account and model.
  - Codex uses `codex.session` and `codex.weekly`.
  - Claude reports `claude.session` (five hours), `claude.weekly`, and `claude.fableWeekly`. Fable can exhaust its own weekly window while shared quota remains available. Apply the Fable window only to Fable.
  - Antigravity reports `antigravity.session` and `antigravity.weekly`. For Gemini, read the `gemini-5h` and `gemini-weekly` entries by `id` in `antigravity.buckets`.
- **Worker output:** Use `orca orchestration worker-read --dispatch <dispatch_id>`. Look for quota, usage limit, rate limit, insufficient balance, or Eligibility check failed.

`pi auth check` verifies credentials only. It can return ready with exhausted quota.

### Exhaustion criteria

For Codex workers, keep using Codex until either the session or weekly window reaches 100% used, or Codex explicitly reports that the usage allowance is exhausted. If usage is unknown, try Codex. A generic rate limit or provider error alone does not establish Codex quota exhaustion.

For other providers, treat the provider as exhausted when any condition holds:

- An applicable usage window above has `usedPercent` of at least 95.
- Worker output or the worker report shows a quota error.
- The worker is idle without `worker_done` and its last output is a provider error. Apply the transient-error rule below.

If the output only says rate limit, too many requests, or 「請稍後再試」 and quota remains available or unknown, treat it as transient. Redispatch the same role once after confirming the attempt can be retried safely. Report the retry.

### Before dispatch

Before each `worker-start`, run `orca account list --json` and choose the highest available tier in the fallback order in `docs/multi-agent-roles.md`.

- For `default` and `backend`, skip tiers outside the workflow model policy in §0, including any legacy Gemini implementation fallback. Use each eligible tier until its quota is exhausted, regardless of how little quota remains. If the tier shares quota with the coordinator, also apply the shared-quota dispatch limit below. The coordinator still reviews backend diffs line by line and reruns DB tests.
- Check only advisors selected under §2.1. For `advisor`, follow its listed fallback conditions; other provider errors do not qualify as quota exhaustion. Shared session or weekly exhaustion rules out all models sharing that quota. Skip unavailable advisors and report who was absent and why. If none selected is available, disclose skipped consultation and take the decision to the developer.
- For worker roles with a fallback order (`default` and `backend` in the default role table), skip any tier that shares quota with the coordinator (uses the same agent account) when its session usage exceeds the shared-quota dispatch limit listed for that tier in `docs/multi-agent-roles.md`. A tier listed as `none` has no limit. If the file lists no limit for the tier, use 80%. The limit governs new dispatches only and does not apply to advisors.
- If every tier is skipped or exhausted, preserve the Task and work already produced. Pause dispatch and redispatch for that role until an eligible tier is available or the developer decides how to proceed.

### While workers run

On an Orca wake reporting a worker failure or an `escalation`, inspect the affected Dispatch. An Orca `escalation` with `stopReason` reports a worker that stopped without `worker_done`. A confirmed terminal exit normally triggers this mail, though stop recovery can suppress it. `exited` confirms process exit. With `lost`, inspect `worker-show` before sending mail or retrying. If liveness is `unverifiable`, report it and stop automatic recovery.

Orca's guide does not promise a quota-specific `stopReason` or an escalation when quota leaves an agent idle. If a wake, receipt, or developer report points to a stalled worker, run a one-time `worker-show`, read its output with `worker-read`, and check `orca account list --json`. Use the same checks when resuming a Run with an apparently stalled worker. Apply the exhaustion criteria to that evidence. Report unresolved liveness or quota without guessing from silence.

If verified quota exhaustion prevents work, use `worker-stop` on the exact unsettled Dispatch when Orca can verify its identity and liveness. Confirm settlement before retrying. If Orca returns `stop_unknown` or liveness remains `unverifiable`, inspect `worker-show` and report the blocker. Follow `references/recovery-and-cleanup.md`. For roles with a fallback, select the next available tier under the before-dispatch rules and retry the same Task with `--retry-of <dispatch_id> --task <task_id>`. Specify the placement and agent, especially when changing tiers. Tell the developer which tier was selected without waiting for approval.

### Automatic recovery

Fallback applies only to that dispatch.

- Before the next dispatch, check quota windows again. Return to the highest available tier in `docs/multi-agent-roles.md`. If a tier shares quota with the coordinator, check that `usedPercent` is below 95 or that the recorded `resetsAt` has passed. Apply the shared-quota dispatch limit above.
- After exhaustion, record the reset time from the applicable window's `resetsAt` or the provider's message. If several windows are exhausted, wait for all applicable windows to recover. If the reset time cannot be determined, record the exhaustion time and use a five-hour wait before trying that tier once on the next eligible dispatch. Recheck quota before starting.
- The advisor rule takes precedence over the tier rule above. When an advisor's primary model exhausts its own quota, wait for the reported reset before trying it again. Without a reset time, use the five-hour rule even if shared usage is below 95%.
- The second advisor rule also takes precedence over the tier rule. When the second advisor exhausts quota, record the reset time from the relevant window or worker output. Consult only the first advisor until then. Try once when next selected after reset and clear the record on success. Without a reset time, use the five-hour rule. A developer-supplied date takes precedence.
- Let running fallback workers finish even if the higher tier recovers.
- Tell the developer when returning to the original tier.

## 5. Agent-specific operating notes

Read the relevant [operating notes](multi-agent-tools.md) before configuring or troubleshooting an agent, writing a Claude spec, or launching an Antigravity worker. Also read them before two-stage dispatch, steering a worker, long live runs, temporary verification, or PR creation and merge.

## 6. Session handoff

Read the [handoff procedure](multi-agent-handoff.md) when a complete work unit merges, context reaches the project threshold, or you prepare to hand off or take over a session.

## 7. Environment

- `orca` may not be on PATH. Sessions outside Orca use `%LOCALAPPDATA%/Programs/orca/resources/bin/orca.exe`.
- Create worktrees from `--base-branch origin/main` or an explicit remote branch, never local `main`, so a stale local `main` cannot become their base.
- See `docs/multi-agent-local.md` for workspace locations. Files listed in `.worktreeinclude` are copied. Install dependencies locally using the project setup instructions.
- Orca's default `<github 帳號>/<name>` differs from the `AGENTS.md` §11 prefix convention (e.g., `feature/`). Specify a branch name at creation or rename before the PR.

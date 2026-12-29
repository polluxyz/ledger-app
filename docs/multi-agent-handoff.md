# 6. Session handoff

Use §6.3 for planned switches. If the current assignment becomes unavailable, follow the coordinator policy in [§0](multi-agent.md#0-roles) and preserve the handoff before switching or pausing.

## 6.0 Keep one active session

After the new session takes over, close the old terminal. Otherwise typing into the old tab can cause two agents to edit the same files.

The old session must not close itself by default: closing the terminal ends the conversation before the user receives the explanation.

1. Stop editing immediately after handoff.
2. Report the new handle, your own handle, and `orca terminal close --terminal <舊 handle>`.
3. The user closes the old tab. Close it yourself only if explicitly asked (「你自己關」) and explain first that no reply will follow the command.

Find your handle via `coordinator_handle` from `run-current --json`, or your row in `orca terminal list --json`.

## 6.1 Outgoing session

1. For separate workstreams, update only the workstream's `docs/handoff/<線>.md` and its row in `docs/handoff.md`: status, next step, developer preferences given in-session, known issues, and retained worker workspaces. After the inventory in [§1](multi-agent.md#1-responsibilities), list each retained workspace with its reason and recheck event, or write 「無」. Update only when changed and include in the last PR of the work unit. Open a separate docs PR only if there is no PR to carry it. For a single workstream, update `docs/handoff.md` directly.
2. With a Run, handle deliveries per [§2](multi-agent.md#2-dispatch-loop). Leave a handoff message using `orca orchestration send --to run:<run_id> --subject "handoff" --body "..." --json`, then give the user the `run_id`.
3. Close out as in §6.0.

Include only what Orca cannot retrieve: decisions and rationale, failed attempts, developer preferences, and assumptions absent from Task specs. Omit retrievable task content, worker status, and file changes. Retained worker workspaces are the exception: always list them.

## 6.2 Incoming session

Verify the actual model and effort against [§0](multi-agent.md#0-roles) and the appropriate coordinator row before accepting the handoff. For a workspace, confirm this is a fresh session independent of the old conversation. Read `docs/handoff.md` and only your own workstream's file, if present. Verify the worktree, branch, HEAD, next step, pending approvals, and listed worker workspaces read-only. For a bot task, also confirm that it is taking over the same Orca Item (task record) before writing. If there is a Run:

```bash
orca orchestration run-use     --id <run_id> --json
orca orchestration check       --run <run_id> --peek --json
orca orchestration task-list   --run <run_id> --json
orca orchestration worker-list --run <run_id> --json
```

Confirm `run-use` returns your `coordinator_handle` and `consumer_generation` increased by 1. The one-time `check --peek` inspects unread mail without consuming it. Handle mail when Orca delivers it per [§2](multi-agent.md#2-dispatch-loop).

Report the verification. Without newly approved work, wait for instructions.

## 6.3 Switch when a work unit finishes

Long sessions resend the conversation each turn. See `docs/multi-agent-local.md` for measured context costs. Coordinators switch proactively after a work unit rather than waiting for context exhaustion.

**Trigger:** an entire approved unit, such as a slice or requested fix, is merged. A single constituent PR or a handoff-only PR does not trigger the switch.

**All gates must hold:**

- No active workers, pending deliveries or questions, acceptance work, or background jobs (including `run_in_background`).
- All requests already submitted by the developer are handled.
- No operational state exists only in the conversation (such as the current walkthrough step or output pasted by the developer).

**Large context:** at the project threshold (see `docs/multi-agent-local.md`), record key state in the plan and handoff. Switch at the next point satisfying every gate. Never abandon an active Run to change sessions.

**Procedure:**

1. Update the handoff per §6.1 and stop writing.
2. Start the incoming session as a chat and pass the handoff prompt with `--prompt`. Pick the eligible agent and exact model ID under [§0](multi-agent.md#0-roles), and pass `--effort high`. Run it from Bash with the prompt in single quotes; Chinese text and nested double quotes arrived intact this way on Windows (tested 2026-11-24). If there is a Run, add its `run_id` and 「依 §6.2 綁定 Run」 to the prompt.
   `orca agent launch --agent <agent> --worktree path:<目前的 worktree> --model <id> --effort high --surface chat --prompt '讀 docs/handoff.md 與 docs/handoff/<線>.md，依 docs/multi-agent-handoff.md §6.2 接手<工作線>。先唯讀確認 worktree、分支、HEAD 與下一步、待核可事項，回報後等開發者指示。' --json`
3. Check the result. `outcome.kind` must be `structured` and `prompt.outcome` must be `journaled`. If the launch reply is lost, re-issue the same command with `--retry-launch <operationId>`; never launch again from scratch. If `receipt.detail` reports a fallback to a terminal, continue with `orca terminal wait` and `orca terminal read` on the returned handle instead of step 4.
4. Run `orca agent read orca_session_id:<outcome.sessionId> --limit 5`. Confirm the first user entry is the complete prompt and the session started reading the handoff. `state: working` means the reply is not there yet; read again, do not resend.
5. Chats take no follow-up from the CLI. If the prompt was wrong, tell the developer to correct it in the chat window; do not launch a second session.
6. Per §6.0 report the new session ID and your own handle or session ID. The developer closes the old tab. `orca terminal close --terminal <舊 handle>` applies only when the old session is a terminal; a chat tab has no CLI close.

This procedure covers coordinator sessions only. Use `worker-start` for workers with assignments in `docs/multi-agent-roles.md`. Orca selects the worker's chat or terminal surface from the agent's launch setting.

**Unavailable coordinator:** If the outgoing session cannot write, recover the existing handoff, task record and Run from saved state. Record the blocker and leave ownership traceable. Use only the eligible fallback in [§0](multi-agent.md#0-roles). For bots, set the eligible agent, model and effort in Bot Settings and verify the receiving chat before continuing the same task. If neither assignment is available, retain progress and pause until one is available again. Check the actual assignment of any existing chat before resuming work.

Both sessions still exist until the developer closes the old tab. Single-agent operation during this interval depends on the old session staying idle. Without newly approved work, the incoming session confirms handoff and waits.

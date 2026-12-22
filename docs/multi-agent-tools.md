# 5. Agent-specific operating notes

**All agents**

- Take the actual PR number from `gh pr create`. Before merging, confirm `gh pr view <n> --json headRefName` matches your branch. Never discard `gh pr merge` output to `/dev/null`.
- Verify CI has started before merging. Wait for `gh pr checks <n>` to show `pending`, then `--watch`. Verify checks on the current head per `AGENTS.md` §11.
- Use `orca orchestration send --to dispatch:<dispatch_id> --subject "<topic>" --body "<message>"` to steer a worker. For a finished or closed worker, Orca starts a follow-up Task. Follow the receipt, including any `dispatch_inactive` recovery on a legacy paired server.
- For two-stage dispatch, `worker-start --terminal <handle>` can use the terminal's own workspace when `--worktree` is omitted. A host that returns `terminal_worktree_mismatch` can require the exact matching `--worktree` selector (observed 2026-10-09, with no Task created). Follow the failure receipt before starting again.
- Use `run_in_background` for long live runs. Shell `&` sends no completion notification.
- Use an isolated branch for temporary verification (e.g., a deliberately fake password). Close its PR and remove the branch afterwards. Secret scanners may inspect all branches.

**Codex (observed 2026-10-11)**

- If a terminal launch stalls at the startup update menu (`agent_readiness` failure or `agent_prompt_blocked`), follow the start receipt. For a two-stage launch, add `-c check_for_update_on_startup=false` to startup arguments. Never perform a global `npm install -g` update on the developer's behalf.
- Orca terminals use managed accounts. For an unsupported model, check Orca's `codex.activeAccountId` and CLI version first. `codex debug models` in a regular shell reflects only that shell's account.
- New worktrees may ask “Trust this folder?” and Orca cannot answer via keystrokes. Trust is stored in `~/.codex/config.toml` as `[projects.'<路徑>'] trust_level = "trusted"`. Trusting the repository main checkout path once has also covered later Orca worktrees in testing. If still prompted, get developer approval before adding that worktree path to the config before starting Codex.
- Codex reads `AGENTS.md` by default. Check for higher-priority local instructions such as `AGENTS.override.md`. Orca sets `CODEX_HOME` to `%APPDATA%\orca\codex-accounts\<帳號>\home`. Its Codex does not read `~/.codex/config.toml`; set per-account settings in each account directory. Avoid importing a second copy of the rules. To verify, run `codex exec --json --sandbox read-only` in the repo root and ask it to copy a sentence from the intro block of `AGENTS.md`.
- After a two-stage launch, `draft: "[Pasted Content N chars]"` can indicate unsubmitted input. Follow the [delivery guidance in §2](multi-agent.md#2-dispatch-loop).
- `orca account list --json` exposes `session` and `weekly` usage in `rateLimits.codex`.

**Antigravity (agy)**

- Skip permission prompts for workers. Otherwise every command, edit, and file creation waits for a human response. Configure unattended work only within the permissions approved for that worker. If the task needs additional permissions, report the blocked action.
- Effort is encoded in the model ID (`-xhigh`, `-high`, `-medium`, `-low`). Do not also pass `--effort`.
- The initial folder trust prompt requires answering, then closing and reopening the terminal. Otherwise Orca reports `agent-trust-workspace`.
- A Google auth 503 at startup can leave the whole session returning `Eligibility check failed: UNAVAILABLE (code 503)`. Close and reopen it. Logs are in `~/.gemini/antigravity-cli/log/`.
- If `worker-start` returns `agent_unconfigured`, follow its receipt and diagnose the configuration before retrying.
- If a one-command agy launch fails, follow its receipt before considering a two-stage launch.
- A Gemini worker may commit without sending `worker_done`. If the Dispatch is live and can take input, remind it with `send --to dispatch:<dispatch_id>`.
- agy reads `AGENTS.md` from version 1.5.18. In tests with agy 1.6.1, `AGENTS.md` could include files with `@[label](path)`. Among the configurations tested, `.agents/rules/*.md` files loaded in full only with `trigger: always_on` in their frontmatter. Files without frontmatter did not load. `contextFileName` in `--settings` is unverified. Use `AGENTS.md` as the single project rule file. Verify the loaded guidance with a read-only session.

**Pi**

- In each directory, Pi uses the first match in this order: `AGENTS.override.md`, `AGENTS.md`, then the legacy Claude Code rule file. Keep `AGENTS.md` authoritative.

**Claude Code**

- Do not ask Claude in the spec to 「想清楚再做」 or disclose reasoning in its reply. Control effort only with `--effort`.
- If it stops early without `worker_done` and can take input, name the unfinished items in `send --to dispatch:<dispatch_id>` and ask it to continue. Remind it at most 2–3 times per task, then use `worker-read` to diagnose the blocker.

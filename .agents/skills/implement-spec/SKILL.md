---
name: implement-spec
description: "Use Orca to dispatch, integrate, and verify an approved spec or slice in dependency order until the full scope passes acceptance."
license: MIT
metadata:
  source: "mattpocock/skills@5beb35b040e3de97e54fa9e386d7e42d15c295c2"
---

# Complete an approved spec

Adapted from Matt Pocock 1.3.1's [implement-spec](https://github.com/mattpocock/skills/blob/5beb35b040e3de97e54fa9e386d7e42d15c295c2/skills/engineering/implement-spec/SKILL.md) with the [draft PR update](https://github.com/mattpocock/skills/commit/bc50b96f580a93cca116eb00f8ccba17e9c97ab4). See the [MIT notice](../LICENSE.mattpocock.txt).

Use the user-specified, approved spec, plan, and todo as scope. Keep ready tasks moving through Orca until the whole scope passes integration acceptance. Reuse approved decisions and test interfaces without asking again for each task. The responsible workspace coordinator dispatches, follows up, verifies, and discusses local issues with the developer there. Use multi-agent rules §1 for cross-workstream coordination and milestone reporting.

## Load the contract and recover state

1. Read [AGENTS.md §§5, 11, 12](../../../AGENTS.md) and the [multi-agent rules](../../../docs/multi-agent.md). Select workers from [multi-agent-roles.md](../../../docs/multi-agent-roles.md). Before using Orca commands, run `orca skills get orchestration` and `orca skills get orca-cli` for guides matching the executable. They do not require the agent to have the corresponding skills installed. For the task graph also fetch `orca skills get orchestration --reference references/coordinator-loop.md`; use `--reference references/placement-and-remote.md` for worktree placement and integration bases. These references belong to Orca. Use its documented CLI, never built-in subagents in place of Orca.
2. Resolve the spec file or issue and read its plan, todo, and success criteria. Verify approval and scope. Ask the user only if either is genuinely missing.
3. Check branches, uncommitted changes, existing Run/Task/Dispatch, integrated commits, and verification records. Resume confirmed state without recreating tasks, duplicating active workers, or overwriting others' work.

## Build the task graph

Record each task's role, acceptance criteria, real prerequisites, and Target/Ownership in the existing plan/todo. Label inferred dependencies and check actual interfaces. If there is no task list, propose a breakdown and obtain authorization before dispatch.

Check for cycles and ensure every success criterion maps to a task or integration check. Use Orca Task dependencies and status for execution records. Link matching IDs, branches, commits, and evidence from the plan/todo. The ready view lists candidates; dispatch only after prerequisites pass acceptance and are integrated into this batch's base.

Coordinate exclusive resources separately: a shared test database, live requests to the same external service, and overlapping file Ownership. When a resource is busy, dispatch independent work first. Resource contention is not a task failure.

## Dispatch and follow up

- Use one confirmed feature/integration branch for the batch. Reuse a suitable existing feature branch. Give each implementation worker its own worktree and branch based on the integration branch. Inspect existing branches first and preserve unintegrated work when aligning bases.
- Dispatch the ready batch using the Task spec contract in `docs/multi-agent.md`. Start independent workers in parallel, follow the start receipts, then end the turn and let Orca wake you. Workers write behavioral tests against approved interfaces and implement each task. Apply project decision gates to new design decisions.
- Coordinate exclusive DB test windows. Default to independent worker checks. Report unauthorized DB or live network tests as unexecuted for the designated verifier. No test command overrides shared-resource limits.
- On `worker_done`, check the current Dispatch, result, diff, acceptance evidence, and scope. Orca settles valid completion reports automatically. This does not confer product acceptance. Schedule a corrective attempt or recovery task per the guide if verification fails. Block dependents until acceptance and integration. Follow [§2](../../../docs/multi-agent.md#2-dispatch-loop) for delivery handling and worker cleanup.
- Integrate one change at a time. Have the worker merge the current integration branch and rerun affected checks before integrating its work. Assign one owner to resolve conflicts and reverify. Recompute readiness and dispatch immediately after prerequisites finish, without per-task user prompts.
- For quota, failure, timeout, or redispatch, follow existing recovery rules and Orca's returned next step. Unknown liveness does not prove exit. Do not start a duplicate editor. Preserve completed changes and task mappings for recovery.

## Verify and close

On the integration branch, verify every success criterion and applicable quality check. Run DB tests exclusively. Use a reviewer who did not implement the part under review. Check project compliance separately from missing, incorrect, or out-of-scope implementation. Retain both findings and evidence after fixes.

Write the PR per the [pr skill](../pr/SKILL.md). If a draft PR exists, update its summary, verification evidence, and risks to match the final changes before requesting review. Preserve the draft's references that automatically close related issues on merge. Follow `AGENTS.md §11` for PR, CI, and merge. Mark a task complete only after acceptance and integration. Complete the spec only after all criteria pass. Before cleaning workers or worktrees, confirm their work is committed, accepted, and no longer used by another Dispatch. At each worker's closeout, apply the workspace cleanup rules in `docs/multi-agent.md` §1. Report the dedicated workspaces removed and the reason and recheck event for any retained.

Report completed scope, integration commit/PR, actual verification, deviations, and unresolved issues. For out-of-scope design, missing permission, or unconfirmed execution state, save state and identify what needs attention. The user may later invoke `retro` manually. This workflow does not automatically change environment rules.

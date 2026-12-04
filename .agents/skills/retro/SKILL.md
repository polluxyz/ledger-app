---
name: retro
description: "Review a specified development session and propose evidence-backed improvements to agent guidance, tools, or automated checks."
license: MIT
metadata:
  source: "mattpocock/skills@5beb35b040e3de97e54fa9e386d7e42d15c295c2"
---

# Development retrospective

Adapted from Matt Pocock 1.3.1's [retro](https://github.com/mattpocock/skills/blob/5beb35b040e3de97e54fa9e386d7e42d15c295c2/skills/engineering/retro/SKILL.md) and [writing-for-agents](https://github.com/mattpocock/skills/blob/5beb35b040e3de97e54fa9e386d7e42d15c295c2/skills/productivity/writing-for-agents/SKILL.md). See the [MIT notice](../LICENSE.mattpocock.txt).

Run on user request. Default to the current session, or use the specified slice or session. Report candidates for improving the next run. Do not automatically edit rules, programs, or schedules. Implement only specific changes the user explicitly authorized.

## Inspect observed behavior

Read the relevant conversation, tool results, acceptance output, commits, and current repository rules and checks. Claude Code stores sessions under `~/.claude/projects/` in directories containing the repository name (including worktrees). Codex uses `$CODEX_HOME/sessions/` (normally `~/.codex/sessions/`). For Claude Code usage and per-call context, start with `uv run tools/session_usage.py --match <repo-name>` from the workflow template repository checkout (`--session <id>` for per-call results). Do not read an entire JSONL directly. For Orca history searches, first run `orca skills get orca-cli` and verify the search index is available. Disclose unavailable records and continue with available evidence.

Investigate only where records show a problem:

- **Discovery.** If information was repeatedly sought or sought in the wrong place, consider stating which file to read and when.
- **Cost and missing information.** Cite repeated oversized reads, failed retries, or missing logs or permissions by actual call and result. Claim token savings only with usage evidence.
- **Rules.** Use observed behavior to find stale, conflicting, duplicated, or undiscovered guidance. Length alone is no reason to delete a rule.
- **Recurring errors.** Check existing lint, types, tests, hooks, and CI before concluding that a safeguard is missing. It may already exist but be disconnected.

## Choose a change

For objectively detectable errors, prefer existing tool rules, tests, hooks, or CI. Use written guidance for judgments requiring cross-file understanding or trade-offs. Identify the observed error each new check would catch.

Keep one authoritative source: correct the existing document and link from elsewhere with a cue for when to read it. Split out references only as needed. State expected behavior and verifiable completion criteria first. Retain requirements, trade-offs, and constraints.

## Report candidates

Rank a small number of evidenced candidates by impact. For each, give:

1. The actual problem and its session excerpt, tool result, or file and line.
2. The specific document, setting, or check to change, the change, and expected behavior.
3. Cost or impact, how to verify improvement, and how to roll it back.

Separate observations from inference. Say when nothing merits changing. If the user requests a persistent report, use `docs/reports/`. Record approved decisions in [docs/decisions.md](../../../docs/decisions.md) and execution details in the corresponding plan.

Each candidate must have a source, a specific change, and a verification method. State which records were unavailable and what cannot be concluded.

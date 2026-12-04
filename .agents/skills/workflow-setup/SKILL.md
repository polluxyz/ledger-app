---
name: workflow-setup
description: "Run on user request to check and complete workflow setup for the current project."
---

# Workflow setup

Run on user request.

1. Locate the workflow template repository checkout containing `install.ps1` and `install.sh`. Ask the developer once if the path is unknown. Set `<project-root>` to the current repository root (`git rev-parse --show-toplevel`). A worktree root is valid; the installer finds the main checkout itself.
2. From that checkout, run `./install.ps1 -Doctor -Target <project-root>` (Linux: `./install.sh --doctor --target <project-root>`). Report every row in a table with item, destination, status, and detail.
3. Always run `./install.ps1 -Setup -Target <project-root>` (Linux: `./install.sh --setup --target <project-root>`). Do not ask for installation locations. Setup stops without writing on non-skippable blockers. If only `settings.json` values differ, setup skips those files and completes other items. If setup exits with code 2, report rows marked "阻斷條件" to the developer. Continue with steps 4 and 5 if setup printed its post-setup doctor results; otherwise stop.
4. Handle rows with status "只能人工處理" from setup:
   - For `project-index` with detail starting with "沒有索引", call the MCP tool `index_repository` for the main checkout shown in the destination column. Never index the worktree path or rebuild an existing index.
   - If the codebase-memory-mcp tools are unavailable in this session, explain that newly registered MCP servers load only in a new session. Ask the developer to open a new session and invoke this skill again. Do not use a CLI fallback.
   - For `project-index` with detail starting with "§13 不含索引名稱", "沒有 §13", or "沒有 AGENTS.md", report the exact suggested line. Ask the developer to decide whether to add it to the project-specific text in section 13 of `AGENTS.md`, outside workflow markers. Do not edit `AGENTS.md` or its managed blocks yourself.
   - Report all other rows with status "只能人工處理" without acting on them.
5. Run the same doctor command again. Report differences from the first run and remaining developer actions, including any new suggested index-name line.

## Boundaries

- Never run `codebase-memory-mcp install`, `update`, or `uninstall`, or add `--help` to any of its subcommands. Create indexes only through the MCP tool `index_repository`.
- Never read credential files: `auth.json`, `.credentials.json`, `oauth_creds.json`, or `.env`.
- Do not add `-Adopt` (Linux: `--adopt`) unless the developer explicitly requests it.

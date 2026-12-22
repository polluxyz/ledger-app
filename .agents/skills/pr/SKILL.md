---
name: pr
description: "Write or update a PR description with the reason for the change, verification evidence, impact, and rollback."
license: MIT
metadata:
  source: "mattpocock/skills@5beb35b040e3de97e54fa9e386d7e42d15c295c2"
---

# PR acceptance evidence

Adapted from Matt Pocock 1.3.1's [pr](https://github.com/mattpocock/skills/blob/5beb35b040e3de97e54fa9e386d7e42d15c295c2/skills/engineering/pr/SKILL.md). Visual summaries draw on [Dex Horthy's show-me](https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md). See the [MIT notice](../LICENSE.mattpocock.txt).

Write in Traditional Chinese. The developer approves from this text, so open with a plain summary and explain necessary terms and IDs.

Follow the three sections of the [PR template](../../../.github/pull_request_template.md) and link to detailed evidence. Keep the PR title in English. For Git and CI, use [AGENTS.md §11](../../../AGENTS.md).

## 改動與原因

Describe the original problem, the new behavior, and the reason. Link the applicable spec or plan. Use project terminology. Use short sentences for simple changes. When a relationship is clearer visually, use the smallest suitable flowchart, file tree, pseudocode, or diff.

## 驗證證據

- Identify the tested commit SHA. If verification includes uncommitted changes, state their scope and update the SHA after committing.
- Tie each success criterion to the actual command or action, result (exit code, records, or test count as relevant), and traceable output or CI job. Explain skipped checks.
- Choose evidence suited to the change: UI screenshots and actions, fixed transformation inputs with independent expected and actual values, or the same bug case before and after the fix.
- Identify missing baselines. A green test suite alone cannot establish all criteria. For documentation, report actual formatting, link, or structural checks.
- Rerun affected checks after implementation changes. For later docs-only edits, explain why earlier evidence still covers the same code. Confirm CI evidence is for the latest PR head.
- Redact credentials, connection strings, account identifiers, and real personal or financial data. Link large outputs and excerpt only relevant results.

## 合併風險與回復

Identify affected features, callers, or data and how to roll back. Distinguish a code revert from data restoration or compensation. List residual limitations. Explicitly state whether schema/migrations, APIs, environment variables, or dependencies changed.

A reviewer must be able to trace the change and evidence, identify outstanding verification, and understand merge impact and recovery.

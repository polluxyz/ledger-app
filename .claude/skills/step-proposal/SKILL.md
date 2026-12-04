---
name: step-proposal
description: Prepare an HTML proposal before a step or slice needs developer approval. Compare options side by side, show affected files and acceptance criteria, include UI mockups when applicable, and export choices as a Traditional Chinese prompt. Wait for explicit approval before coding.
allowed-tools: Read, Glob, Grep, Write, Bash(git log:*), Bash(git status:*), Bash(git branch:*)
---

Current branch: !`git branch --show-current`

Uncommitted changes: !`git status --short`

Follow the [shared step-proposal instructions](../../../.agents/skills/step-proposal/SKILL.md).

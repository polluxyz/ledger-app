---
name: step-proposal
description: Prepare an HTML proposal before a step or slice needs developer approval. Compare options side by side, show affected files and acceptance criteria, include UI mockups when applicable, and export choices as a Traditional Chinese prompt. Wait for explicit approval before coding.
---

# Step proposal

Under `AGENTS.md §5`, explain what to do and why, the approach, expected outputs and verification, and the alternatives and rationale. Show trade-offs side by side on one page so the developer can make each decision.

## Current Git state

Use the branch and uncommitted changes supplied by the caller, or read them with `git branch --show-current` and `git status --short`.

## Approval

Producing a proposal does not authorize implementation. Stop after presenting it and wait for explicit approval (「同意」「開始」「OK」). If the developer requests changes, update the page and seek confirmation again. Write agreed decisions back to the Markdown in `docs/specs/` or `tasks/`; the page itself is disposable.

## Before drafting

1. Read the spec and plan. Identify the step's acceptance criteria and associated `SC-x` identifiers (e.g., SC-3 and SC-7).
2. Verify affected files with Glob/Grep. The plan may predate changes.
3. Check for new Python/npm dependencies, environment variables, model changes, or API interface changes. Flag the Ask first items separately on the page (`AGENTS.md §15`).

## Page sections

Always include:

- What the step does and why now, in 2–3 sentences (usually plan §1).
- An affected-file tree, with distinct colors for adds, edits, and deletions and current line counts.
- Each acceptance criterion mapped to SC-x and to a verification method (test command or manual browser steps).
- A dedicated Ask first list for new packages, environment variables, model changes, or API changes. Write 「無」 when empty.

Use one decision card per pending decision. For each option cover affected features and people or projects, behavior changes, cost and **what could go wrong if chosen**. Include the status quo where relevant. Mark the recommendation and give one sentence explaining why.

For frontend UI steps:

- Show 2–3 mockups side by side by default to support layout comparison.
- Use medium-high fidelity, real `web/` design tokens and existing component styles (neutral colors before the frontend exists). Make the approved styles ready to transfer into `*.module.css`. Label this as a layout and information hierarchy proposal, with final visuals still open.
- Match the project's existing buttons, form fields, list rows and summary cards.
- Invent realistic examples using fictional data from the project domain. Never use real accounts, tokens, or `.env` contents.

For data flow or execution order, use an inline SVG diagram, not ASCII art. Examples include multi-stage transformations and operations with timing constraints.

## 「複製成 prompt」

Add radio options (A/B/C) and a free-text note to each decision card. At the bottom, combine the selections into a Traditional Chinese prompt that can be copied back to the terminal, e.g.:

`帳戶管理提案：1. 封存後隱藏帳戶（B）。2. 刪除前顯示確認視窗（A），不用輸入名稱。`

Keep the export visible in a `<textarea>` at all times so manual selection and copying work if `navigator.clipboard.writeText()` is unavailable under `file://`. After copying, briefly show 「已複製」 on the button.

## Delivery

Write `docs/artifacts/step-<slice>-<step>.html` (e.g., `step-slice-1-04-accounts-page.html`). Inline CSS, JS, and data; `fetch()` is blocked when the developer opens `file://`. Stack mockups on narrow viewports and prevent horizontal page scrolling. Exclude all sensitive information, including `.env`, `.env.test`, DB connection strings, `JWT_SECRET`, real email addresses, and tokens. These pages may be shared as project demonstrations.

In chat, summarize the step and ask only pending questions. After consultation, follow the [§2.1 report format](../../../docs/multi-agent.md#21-independent-advice) so the developer can answer without opening the page. Keep supporting detail on the page. Wait for approval before writing any code.

---
name: plan-map
description: Explain a phase or slice's plan in one HTML page with linked source text for steps, dependencies, decisions, success criteria, and scope. Use for understanding the plan, not tracking progress.
---

# Plan map

Show what the slice does, how the steps connect, why decisions were made, and what belongs elsewhere. Default to the current slice or small backend step. Expand to a whole phase or project only on explicit request, then summarize by slice.

## Scope and sources

Read the actual spec and plan for structure. Map the example filenames and headings below to the project's equivalents. Do not show status badges (「未開始 / 進行中 / 已驗收」), read checkbox state (`- [ ]` / `- [x]`), read Git, inspect implementation files in `packages/`, `services/`, or `web/`, verify that a step's files exist, count remaining steps, identify blockers, or suggest a next action. Status dates the map and obscures the plan. Show contradictions **between planning documents** (e.g., spec §9 says Slice 2 while plan D1 says Slice 1). Code bugs belong in code review.

| Source | Use |
| --- | --- |
| `docs/specs/phase-*.md` | `§1 範圍內 / 範圍外`, full `§3 成功條件`, `§9 Step 拆分` and technical debt |
| `tasks/*-plan.md` | `§1 為什麼是這一塊`, `§2 範圍`, `§3 元件與相依`, `§4 決策`, `§5 順序`, `§6 風險` |
| `AGENTS.md` §4 | Position in the project phases |

## Page sections

1. **Purpose.** Use 2–3 sentences from plan §1.
2. **Position.** Show the slice sequence (use the actual slices in the plan). Give one line per slice and highlight the current position only.
3. **Flow and dependencies.** An inline SVG shows steps, order, and why that order matters. Plan §5 often gives order alone. Infer dependencies from §§3–4 only when justified, and label the inference beside the diagram. Example: 「Step 4 需要 Step 1 的 `Dialog`，因為 D2 提到帳戶的新增 / 編輯 / 刪除確認要用它三次」.
4. **Step cards.** One line each for action, governing decision, and verification.
5. **Design decisions.** Give each D-number a one-sentence conclusion and strength (「必要 / 建議 / 待比較」). Keep rationale and alternatives in the linked original.
6. **Success criteria.** Map each SC to the steps that meet it.
7. **Scope.** Show what is in and out. For each excluded item, say **where it belongs** (e.g., 匯出功能 → 階段 2).
8. **Planning contradictions**, if any. Show the source passages side by side.
9. **Reference index**, as below.
10. **Footer.** Generation time and source files.

Keep only what the reader needs for structure. Link details instead of copying plan paragraphs into summaries.

## Link every identifier

- Every occurrence of an identifier, including inline mentions such as `D5`, must link to its source entry. Examples include `D1`–`D6`, `SC-14`, `Step 6`, and `SC-C9`.
- Give each identifier one authoritative entry in the footer index. Include the **verbatim Markdown excerpt**, original path and line (e.g., `tasks/phase-1-plan.md:60`), and a VS Code link of the form `vscode://file/<絕對路徑>:<行號>`. Get actual line numbers with `grep -n`.
- Clicking opens a right-hand panel in place without losing reading position. Clone the index entry into the panel; maintain a single copy of the content.
- Without JS, normal anchors such as `href="#ref-D5"` must work. Render the index in the DOM, not in JS strings. Verify all `href="#ref-…"` and `id="ref-…"` match.

## Delivery

Write `docs/artifacts/plan-<scope>.html` (e.g., `plan-slice-1.html`). Overwrite the same filename for the same scope. Inline all CSS, JS, and SVG. No fetch or CDN: the developer opens `file://`. Use design tokens from `web/` once the frontend exists; until then use neutral colors legible in light and dark themes. Limit interactions to presentation (reference panels, folding, anchors), without checkboxes or editable fields. Let wide tables and SVGs resize or scroll inside their containers on narrow windows. Prevent horizontal page scrolling. Never include any contents of `.env` or `.env.test`.

In chat, give one sentence on the slice's structure: step count, main dependency, and number of decisions awaiting approval. Call out any contradiction between planning documents.

---
name: systematic-debugging
description: Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes
---

# Systematic Debugging

Adapted from [Superpowers v6.3.0](https://github.com/obra/superpowers/tree/v6.3.0/skills/systematic-debugging) under the [MIT license](LICENSE.txt).

Complete the four phases in order. When the cause is simple and directly verifiable, keep each phase brief.

## Phase 1: Root Cause Investigation

Establish the root cause before proposing a fix. Reproduce the failure and trace it to its source. Use [root-cause tracing](root-cause-tracing.md) when the failure appears deep in a call chain.

In multi-component systems, collect evidence at each boundary. Check inputs, outputs, configuration propagation, and component state. Log only presence or a redacted summary. Keep secret values and account identifiers out of logs.

If you cannot establish the cause, record the causes you ruled out and the data still missing. Gather that data or ask for help.

## Phase 2: Pattern Analysis

Compare the failing case with a working example or the documented behavior. Identify differences in inputs, dependencies, and assumptions.

## Phase 3: Hypothesis and Testing

State one hypothesis and the evidence for it. Test it with the smallest diagnostic check. Change one thing at a time throughout the process. If the evidence contradicts the hypothesis, revisit the investigation.

## Phase 4: Implementation

1. Write a test that reproduces the failure and run it to confirm it fails before making the fix. See [AGENTS.md §10](../../../AGENTS.md#10-testing) for test placement.
2. Fix the cause at its source. Use [defense-in-depth](defense-in-depth.md) when invalid data needs validation at multiple layers. Use [condition-based waiting](condition-based-waiting.md) when arbitrary delays make tests flaky.
3. Rerun the failing test. If it passes, run all checks in [AGENTS.md §3](../../../AGENTS.md#3-architecture-and-repository-layout) and quote their actual output before reporting success.
4. After the first or second failed fix, return to Phase 1 with the new evidence. After the third failed fix, stop. Discuss the architecture with the developer before attempting another fix.

# 0002. Task state machine: filling the gaps in the spec

- Status: accepted
- Date: 2026-12-04
- Issue: #11

## Context

CLAUDE.md §3 gives the happy path (`queued → running → verifying → needs_review → accepted`) and
the side statuses (`failed`, `rejected`, `quota_exhausted`, `cap_exceeded`, `cancelled`), but not
every edge. The table in `packages/core/src/state-machine.ts` has to decide them.

## Decisions

1. **Failed acceptance commands → `rejected`, not `failed`.** A red test suite is feedback
   the worker can act on, exactly like a review rejection. The feedback `source` records which
   one (`acceptance` or `reviewer`). `failed` is kept for infrastructure errors and exhausted
   retries.
2. **Retries are counted on `rejected → queued`** (`attempts + 1`, as §3 says), and refused
   once `attempts >= budgets.max_retries`. The caller must then move the task to `failed`.
   With the default `max_retries: 2`, a task gets three attempts in total.
3. **Quota fallback doesn't consume a retry.** `quota_exhausted → queued` shifts the next
   worker off `fallback_chain`; the provider ran out of quota, not the task. An empty chain
   means `failed`.
4. **Terminal statuses:** `accepted`, `failed`, `cap_exceeded`, `cancelled`. Hitting a resource
   cap is a signal to re-plan (smaller task, bigger budget), so it is not retried automatically.
5. **Every non-terminal status can be `cancelled`.**
6. **Tier escalation (#5) is not a status.** It rides on `rejected → queued` via an
   `escalation` option that sets a strictly higher tier, its worker and chain, and resets
   `attempts`. Retries are counted per tier (ADR 0003), so this move is allowed even when the
   current tier's retries are used up.
7. **Feedback is numbered across the task's life** (`feedback.length + 1`), not by `attempts`,
   which restarts at 0 after an escalation.

## Consequences

- The runtime decides between `rejected → queued` and `rejected → failed`. The state machine
  only refuses the illegal one, so a forgotten check fails loudly.
- Adding a status means updating `TASK_STATUSES`, `TRANSITIONS` and the test's separately
  written `LEGAL` set. That duplication is intentional.

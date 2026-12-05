# 0003. Tier routing

- Status: accepted (escalation decided by the maintainer on 2026-12-05: option A)
- Date: 2026-12-05
- Issue: #5

## Context

Hard tasks, even ones that look simple like UI design, should reach the strongest model (Opus).
The user can choose a tier; otherwise Yardmaster decides in plain code, never with an LLM call.

## Decisions

1. **Tier precedence:** user tier > config `tier_policy.rules` (highest matching tier) >
   built-in heuristics > `tier_policy.default_tier`. `tier_source` records which one won.
2. **Heuristics** are deliberately small and visible (`HEURISTIC_LABEL_TIERS`, `LONG_SPEC_CHARS`
   in `packages/core/src/routing.ts`): labels `architecture/design/ui/security/refactor/migration`
   go deep, `docs/typo/chore/format` go fast, and specs of 4000+ characters go deep. Config rules
   always override them.
3. **Worker selection** goes upward only. Exact-tier workers first (config order), then
   higher-tier workers. A deep task is never handed to a fast-only worker, even as a fallback.
4. **Claude routes are worker ids** (`claude-sonnet`, `claude-opus`). Yardmaster only returns
   the route. Claude Code launches a `.claude/agents/*` subagent with the matching `model:`
   (CLAUDE.md §2.1–2.2).

## Escalation and retries (decided: A)

With today's state machine, `rejected → queued` is refused once `attempts >= max_retries`. With
the defaults (`max_retries: 2`, `escalate_after_failures: 2`), a task runs out of retries at the
moment it should escalate, so it never reaches the deep tier. Options:

- **A. Retries per tier (recommended).** Escalating resets `attempts`. A task fails only when
  the top tier also runs out of retries. Needs a guard change: `rejected → queued` with an
  `escalation` option is allowed and resets attempts.
- **B. Escalation shares the retry budget.** No state machine change. Users must set
  `max_retries` above `escalate_after_failures` for escalation to ever happen.
- **C. Escalate instead of the last retry.** When retries run out and a higher tier exists,
  escalate once instead of failing. Smaller change than A, but only one escalation step.

The maintainer chose **A**. The task runner escalates after a rejection when the current tier
has had `tier_policy.escalate_after_failures` failed attempts or has no retries left, and a
higher tier has a worker. Otherwise it retries on the same tier while retries remain, and fails
once the top available tier is also out of retries.

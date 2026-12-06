# 0006. Claude-routed tasks are handed to Claude Code and submitted back

- Status: accepted (maintainer decision, 2026-12-06: option A on #74)
- Issue: #74

## Context

`claude-opus` and `claude-sonnet` are worker ids (ADR 0003), but Yardmaster must never run Claude
itself (CLAUDE.md §2.1–2.2). A monitor task could still land on one of them, by escalating after
rejections or by falling back when a worker ran out of quota. The runner then failed it, so
"hard work ends up with Opus" didn't actually happen.

## Decision

Claude-routed tasks are queued and tracked like any other task. Only the worker step differs:

1. The scheduler picks the task up. The runner creates its worktree, moves it to `running` and
   stops: the task is **parked** (`awaitingClaude`). No status was added, because the state
   machine is unchanged.
2. `GET /api/tasks/:id` (and so `task_status`) returns the hand-off: the model, the worktree,
   and the full prompt, which names the worktree and carries all earlier feedback.
3. Claude Code runs its own subagent with that model, in that worktree.
4. `submit_task` calls `POST /api/tasks/:id/submit`. The scheduler runs `submitHandoff` as a
   tracked attempt: commit, `verifying`, acceptance, then `needs_review`, or `rejected` and back
   in the queue. A re-queued task is parked again, with the new feedback in its prompt.

Rejected:

- **B.** Keep failing, and drop Claude routes from fallback chains. Escalation to Opus never works.
- **C.** Stop escalation at the highest CLI tier. Same problem, and it hides the deep tier from
  routing.

## Consequences

- Yardmaster still never invokes Claude, reads Claude credentials, or spawns `claude -p`. The
  subagent belongs to Claude Code, and so do its permissions.
- Claude work gets the same guarantees as CLI work: an isolated worktree, verification-gated
  review, and the integration-branch merge.
- Parked tasks survive monitor restarts, since nothing was interrupted.
- No wall-clock budget runs while a task is parked; Claude Code's session governs that time.
  The disk cap applies only while a submission is being verified.
- `POST /api/route` stays as a preview, but `delegate_task` no longer needs it.

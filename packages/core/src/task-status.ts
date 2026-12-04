/**
 * Every status a task can be in (CLAUDE.md §3). The order follows the happy path, then the
 * side exits. Transition rules live in the state machine, not here.
 */
export const TASK_STATUSES = [
  "queued",
  "running",
  "verifying",
  "needs_review",
  "accepted",
  "rejected",
  "failed",
  "quota_exhausted",
  "cap_exceeded",
  "cancelled",
] as const;

/** A task's lifecycle status. */
export type TaskStatus = (typeof TASK_STATUSES)[number];

const statusSet: ReadonlySet<string> = new Set(TASK_STATUSES);

/** Narrows an untrusted value (a DB row, an API payload) to a known TaskStatus. */
export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && statusSet.has(value);
}

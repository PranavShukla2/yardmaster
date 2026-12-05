import { type Feedback, type Task, TIERS, type Tier } from "./task.js";
import type { TaskStatus } from "./task-status.js";

/**
 * Legal moves out of each status (CLAUDE.md §3, gaps filled in by ADR 0002). A status with no
 * outgoing moves is terminal.
 */
export const TRANSITIONS: { readonly [S in TaskStatus]: readonly TaskStatus[] } = {
  queued: ["running", "cancelled"],
  running: ["verifying", "failed", "quota_exhausted", "cap_exceeded", "cancelled"],
  // A failing acceptance command sends the task back like a review rejection would.
  verifying: ["needs_review", "rejected", "failed", "cap_exceeded", "cancelled"],
  needs_review: ["accepted", "rejected", "cancelled"],
  rejected: ["queued", "failed", "cancelled"],
  quota_exhausted: ["queued", "failed", "cancelled"],
  accepted: [],
  failed: [],
  cap_exceeded: [],
  cancelled: [],
};

/** True when no transition leaves this status. */
export function isTerminal(status: TaskStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

/** True when `from → to` is in the transition table. Guards may still refuse it. */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Thrown for a move that is not in the table, or that a guard refuses. */
export class IllegalTransitionError extends Error {
  override readonly name = "IllegalTransitionError";

  constructor(
    readonly taskId: string,
    readonly from: TaskStatus,
    readonly to: TaskStatus,
    reason?: string,
  ) {
    super(`Task ${taskId}: cannot move from "${from}" to "${to}"${reason ? `: ${reason}` : ""}.`);
  }
}

/** Extra data a transition needs. `now` is injected so transitions stay pure and testable. */
export interface TransitionOptions {
  now: string;
  /** Required when moving to "rejected": why the attempt was sent back. */
  feedback?: { source: Feedback["source"]; message: string };
  /**
   * Only for `rejected → queued`: move the task up to a higher tier and worker. Retries are
   * counted per tier (ADR 0003), so this is allowed with retries used up and resets attempts.
   */
  escalation?: { tier: Tier; worker: string; fallback_chain: string[] };
}

/**
 * Returns a copy of `task` moved to `to`, or throws IllegalTransitionError. Side effects:
 * - `→ rejected` appends feedback, numbered across the task's whole life.
 * - `rejected → queued` counts a retry on the current tier and is refused once
 *   `budgets.max_retries` is used up, unless it escalates to a higher tier, which resets the
 *   count.
 * - `quota_exhausted → queued` moves to the next worker in the fallback chain, and is refused
 *   when the chain is empty.
 */
export function transition(task: Task, to: TaskStatus, options: TransitionOptions): Task {
  const from = task.status;
  if (!canTransition(from, to)) {
    const reason = isTerminal(from) ? `"${from}" is terminal` : undefined;
    throw new IllegalTransitionError(task.id, from, to, reason);
  }

  const next: Task = { ...task, status: to, updated_at: options.now };

  if (to === "rejected") {
    if (!options.feedback || options.feedback.message.trim() === "") {
      throw new IllegalTransitionError(task.id, from, to, "a rejection needs feedback");
    }
    next.feedback = [
      ...task.feedback,
      // Numbered by position, not by `attempts`, which restarts at 0 after an escalation.
      { attempt: task.feedback.length + 1, ...options.feedback, created_at: options.now },
    ];
  }

  if (options.escalation && !(from === "rejected" && to === "queued")) {
    throw new IllegalTransitionError(task.id, from, to, "only a rejected task can escalate");
  }

  if (from === "rejected" && to === "queued" && options.escalation) {
    const { tier, worker, fallback_chain } = options.escalation;
    if (TIERS.indexOf(tier) <= TIERS.indexOf(task.tier)) {
      throw new IllegalTransitionError(
        task.id,
        from,
        to,
        `escalation must go up from "${task.tier}", not to "${tier}"`,
      );
    }
    Object.assign(next, { tier, tier_source: "escalation", worker, fallback_chain, attempts: 0 });
  } else if (from === "rejected" && to === "queued") {
    if (task.attempts >= task.budgets.max_retries) {
      throw new IllegalTransitionError(
        task.id,
        from,
        to,
        `retries exhausted (${task.attempts}/${task.budgets.max_retries}); move it to "failed"`,
      );
    }
    next.attempts = task.attempts + 1;
  }

  if (from === "quota_exhausted" && to === "queued") {
    const [nextWorker, ...rest] = task.fallback_chain;
    if (nextWorker === undefined) {
      throw new IllegalTransitionError(
        task.id,
        from,
        to,
        'no worker left in the fallback chain; move it to "failed"',
      );
    }
    next.worker = nextWorker;
    next.fallback_chain = rest;
  }

  return next;
}

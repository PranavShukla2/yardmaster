import { describe, expect, it } from "vitest";
import {
  canTransition,
  IllegalTransitionError,
  isTerminal,
  TRANSITIONS,
  transition,
} from "./state-machine.js";
import { BudgetsSchema, type Task } from "./task.js";
import { TASK_STATUSES, type TaskStatus } from "./task-status.js";

// Written out independently of TRANSITIONS: a change to the table must be made in both places.
const LEGAL = new Set([
  "queued>running",
  "queued>cancelled",
  "running>verifying",
  "running>failed",
  "running>quota_exhausted",
  "running>cap_exceeded",
  "running>cancelled",
  "verifying>needs_review",
  "verifying>rejected",
  "verifying>failed",
  "verifying>cap_exceeded",
  "verifying>cancelled",
  "needs_review>accepted",
  "needs_review>rejected",
  "needs_review>cancelled",
  "rejected>queued",
  "rejected>failed",
  "rejected>cancelled",
  "quota_exhausted>queued",
  "quota_exhausted>failed",
  "quota_exhausted>cancelled",
]);
const TERMINAL: TaskStatus[] = ["accepted", "failed", "cap_exceeded", "cancelled"];

const T0 = "2026-12-04T12:00:00.000Z";
const T1 = "2026-12-04T12:05:00.000Z";
const feedback = { source: "reviewer" as const, message: "Missing tests for the timeout path." };

function task(status: TaskStatus, overrides: Partial<Task> = {}): Task {
  return {
    id: "t_1",
    title: "t",
    spec: "s",
    acceptance_commands: ["pnpm test"],
    tier: "standard",
    tier_source: "heuristic",
    worker: "gemini",
    fallback_chain: ["opencode", "codex"],
    status,
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({ max_retries: 2 }),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

const allPairs = TASK_STATUSES.flatMap((from) => TASK_STATUSES.map((to) => [from, to] as const));

describe("transition table", () => {
  it("covers all 100 (from, to) pairs", () => {
    expect(allPairs).toHaveLength(TASK_STATUSES.length ** 2);
  });

  it.each(allPairs)("%s → %s matches the spec", (from, to) => {
    expect(canTransition(from, to)).toBe(LEGAL.has(`${from}>${to}`));
  });

  it.each(allPairs)("transition(%s → %s) throws exactly when illegal", (from, to) => {
    const run = () => transition(task(from), to, { now: T1, feedback });
    if (LEGAL.has(`${from}>${to}`)) {
      expect(run().status).toBe(to);
    } else {
      expect(run).toThrow(IllegalTransitionError);
    }
  });

  it("marks exactly the terminal statuses as terminal", () => {
    expect(TASK_STATUSES.filter(isTerminal)).toEqual(TERMINAL);
  });

  it("lets every non-terminal status be cancelled", () => {
    for (const status of TASK_STATUSES.filter((s) => !isTerminal(s))) {
      expect(TRANSITIONS[status]).toContain("cancelled");
    }
  });
});

describe("transition", () => {
  it("does not mutate the input and stamps updated_at", () => {
    const before = task("queued");
    const after = transition(before, "running", { now: T1 });
    expect(before.status).toBe("queued");
    expect(after).toMatchObject({ status: "running", updated_at: T1, created_at: T0 });
  });

  it("names the task, states and reason in errors", () => {
    expect(() => transition(task("accepted"), "queued", { now: T1 })).toThrow(
      'Task t_1: cannot move from "accepted" to "queued": "accepted" is terminal.',
    );
  });

  describe("→ rejected", () => {
    it("requires non-blank feedback", () => {
      expect(() => transition(task("needs_review"), "rejected", { now: T1 })).toThrow(
        /needs feedback/,
      );
      expect(() =>
        transition(task("needs_review"), "rejected", {
          now: T1,
          feedback: { source: "reviewer", message: " " },
        }),
      ).toThrow(/needs feedback/);
    });

    it("numbers feedback across the task's life, not by the per-tier attempt count", () => {
      const earlier = { attempt: 1, source: "reviewer" as const, message: "first", created_at: T0 };
      const after = transition(
        task("verifying", { attempts: 0, feedback: [earlier] }),
        "rejected",
        {
          now: T1,
          feedback: { source: "acceptance", message: "pnpm test exited 1" },
        },
      );
      expect(after.feedback).toEqual([
        earlier,
        { attempt: 2, source: "acceptance", message: "pnpm test exited 1", created_at: T1 },
      ]);
    });
  });

  describe("rejected → queued", () => {
    it("counts a retry", () => {
      expect(transition(task("rejected"), "queued", { now: T1 }).attempts).toBe(1);
    });

    it("refuses once max_retries is used up, pointing to failed", () => {
      expect(() => transition(task("rejected", { attempts: 2 }), "queued", { now: T1 })).toThrow(
        /retries exhausted \(2\/2\); move it to "failed"/,
      );
      expect(transition(task("rejected", { attempts: 2 }), "failed", { now: T1 }).status).toBe(
        "failed",
      );
    });
  });

  describe("rejected → queued with escalation", () => {
    const up = { tier: "deep" as const, worker: "claude-opus", fallback_chain: [] };

    it("moves to the higher tier and worker and resets attempts, even with retries used up", () => {
      const after = transition(task("rejected", { attempts: 2 }), "queued", {
        now: T1,
        escalation: up,
      });
      expect(after).toMatchObject({
        status: "queued",
        tier: "deep",
        tier_source: "escalation",
        worker: "claude-opus",
        fallback_chain: [],
        attempts: 0,
      });
    });

    it("refuses a same or lower tier", () => {
      expect(() =>
        transition(task("rejected"), "queued", {
          now: T1,
          escalation: { ...up, tier: "standard" },
        }),
      ).toThrow(/escalation must go up from "standard", not to "standard"/);
      expect(() =>
        transition(task("rejected"), "queued", { now: T1, escalation: { ...up, tier: "fast" } }),
      ).toThrow(IllegalTransitionError);
    });

    it("is only allowed on rejected → queued", () => {
      expect(() =>
        transition(task("quota_exhausted"), "queued", { now: T1, escalation: up }),
      ).toThrow(/only a rejected task can escalate/);
      expect(() => transition(task("rejected"), "failed", { now: T1, escalation: up })).toThrow(
        /only a rejected task can escalate/,
      );
    });
  });

  describe("quota_exhausted → queued", () => {
    it("moves to the next worker in the fallback chain", () => {
      const after = transition(task("quota_exhausted"), "queued", { now: T1 });
      expect(after).toMatchObject({ worker: "opencode", fallback_chain: ["codex"], attempts: 0 });
    });

    it("refuses when the chain is empty", () => {
      expect(() =>
        transition(task("quota_exhausted", { fallback_chain: [] }), "queued", { now: T1 }),
      ).toThrow(/no worker left/);
    });
  });
});

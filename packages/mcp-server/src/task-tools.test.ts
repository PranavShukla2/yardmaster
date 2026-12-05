import { BudgetsSchema, type Task } from "@yardmaster/core";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_DIFF_CHARS } from "./task-tools.js";
import { startHarness } from "./test-harness.js";

let h: Awaited<ReturnType<typeof startHarness>>;
afterEach(() => h?.close());

const T = "2026-12-05T10:00:00.000Z";
function add(id: string, overrides: Partial<Task> = {}) {
  return h.store.insert({
    id,
    title: `Task ${id}`,
    spec: "s",
    acceptance_commands: ["pnpm test"],
    tier: "standard",
    tier_source: "policy",
    worker: "gemini",
    fallback_chain: ["opencode"],
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({ max_retries: 2 }),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: T,
    updated_at: T,
    ...overrides,
  });
}

/** Moves a task to needs_review through legal transitions, with a branch and diff stats. */
function toReview(id: string) {
  h.store.update(id, {
    branch: `yardmaster/${id}`,
    diff_stats: { files_changed: 2, insertions: 10, deletions: 3 },
  });
  for (const s of ["running", "verifying", "needs_review"] as const) h.store.transition(id, s);
}

describe("task_status", () => {
  it("lists unfinished tasks when no id is given", async () => {
    h = await startHarness();
    expect((await h.call("task_status")).text).toBe("No unfinished tasks.");
    add("t_1");
    add("t_2");
    h.store.transition("t_2", "cancelled");
    add("t_3");
    toReview("t_3");
    expect((await h.call("task_status")).text.split("\n")).toEqual([
      '- t_1 [queued] "Task t_1" on gemini (standard)',
      '- t_3 [needs_review] "Task t_3" on gemini (standard)',
    ]);
  });

  it("describes one task with feedback, history and the next step", async () => {
    h = await startHarness();
    add("t_1");
    toReview("t_1");
    h.store.transition("t_1", "rejected", {
      feedback: { source: "reviewer", message: "Use the shared helper." },
    });
    h.store.transition("t_1", "queued");
    toReview("t_1");
    const { text, isError } = await h.call("task_status", { task_id: "t_1" });
    expect(isError).toBe(false);
    const lines = text.split("\n");
    expect(lines.slice(0, 5)).toEqual([
      't_1 "Task t_1": needs_review',
      "Worker gemini, tier standard (policy); fallback opencode. Retries used on this tier: 1 of 2.",
      "Branch yardmaster/t_1: 2 files, +10 -3.",
      "Feedback:",
      "  1. [reviewer] Use the shared helper.",
    ]);
    expect(lines[5]).toMatch(/^History: queued \(.+\) → running .* → needs_review \(.+\)$/);
    expect(lines[6]).toBe(
      "Next: Acceptance passed. Read it with task_diff, then accept_task or reject_task.",
    );
  });

  it("returns the monitor's 404 as a tool error", async () => {
    h = await startHarness();
    const { text, isError } = await h.call("task_status", { task_id: "t_missing" });
    expect(isError).toBe(true);
    expect(text).toMatch(/t_missing/);
  });
});

describe("task_diff", () => {
  it("prefixes the diff with its size", async () => {
    h = await startHarness({ diff: async () => "diff --git a/x b/x\n+hello\n" });
    add("t_1");
    toReview("t_1");
    const { text } = await h.call("task_diff", { task_id: "t_1" });
    expect(text).toBe("t_1 on yardmaster/t_1: 2 files, +10 -3\ndiff --git a/x b/x\n+hello\n");
  });

  it("cuts very large diffs and says how to read the rest", async () => {
    const big = "+x\n".repeat(MAX_DIFF_CHARS);
    h = await startHarness({ diff: async () => big });
    add("t_1");
    toReview("t_1");
    const { text } = await h.call("task_diff", { task_id: "t_1" });
    expect(text.length).toBeLessThan(MAX_DIFF_CHARS + 400);
    expect(text).toContain(`diff cut after ${MAX_DIFF_CHARS} of ${big.length} characters`);
    expect(text).toContain("git diff <base>...yardmaster/t_1");
  });

  it("says when there is nothing to show yet", async () => {
    h = await startHarness();
    add("t_1");
    const early = await h.call("task_diff", { task_id: "t_1" });
    expect(early).toMatchObject({ isError: true, text: expect.stringMatching(/hasn't started/) });
    toReview("t_1");
    expect((await h.call("task_diff", { task_id: "t_1" })).text).toBe(
      "Task t_1 has no changes yet.",
    );
  });

  it("validates task ids before calling the monitor", async () => {
    h = await startHarness();
    const { isError } = await h.call("task_diff", { task_id: "../../etc" });
    expect(isError).toBe(true);
  });
});

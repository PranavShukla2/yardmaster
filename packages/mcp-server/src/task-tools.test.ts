import type { Task } from "@yardmaster/core";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_DIFF_CHARS } from "./task-tools.js";
import { addTask, moveToReview, startHarness } from "./test-harness.js";

let h: Awaited<ReturnType<typeof startHarness>>;
afterEach(() => h?.close());

const add = (id: string, overrides: Partial<Task> = {}) => addTask(h.store, id, overrides);
const toReview = (id: string) => moveToReview(h.store, id);

describe("task_status", () => {
  it("lists unfinished tasks when no id is given", async () => {
    h = await startHarness();
    expect((await h.call("task_status")).text).toBe(
      'Integration branch "yardmaster-integration": not checked since the monitor started.\nNo unfinished tasks.',
    );
    add("t_1");
    add("t_2");
    h.store.transition("t_2", "cancelled");
    add("t_3");
    toReview("t_3");
    expect((await h.call("task_status")).text.split("\n")).toEqual([
      'Integration branch "yardmaster-integration": not checked since the monitor started.',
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

  it("gives the worktree and subagent prompt for a task waiting for Claude Code", async () => {
    h = await startHarness();
    add("t_1", { worker: "claude-opus", tier: "deep", worktree_path: "/wt/t_1" });
    h.store.transition("t_1", "running");
    expect((await h.call("task_status")).text).toBe(
      'Integration branch "yardmaster-integration": not checked since the monitor started.\n- t_1 [waiting for Claude Code] "Task t_1" on claude-opus (deep)',
    );
    const { text } = await h.call("task_status", { task_id: "t_1" });
    expect(text).toContain(
      'Next: this task is waiting for you. Run a Claude Code subagent with model "opus" on the prompt below; it must work only in /wt/t_1. When it\'s done, call submit_task("t_1").',
    );
    expect(text).toContain("--- subagent prompt ---\nTask t_1: Task t_1");
    expect(text).toContain("Edit files only inside /wt/t_1");
  });

  it("returns the monitor's 404 as a tool error", async () => {
    h = await startHarness();
    const { text, isError } = await h.call("task_status", { task_id: "t_missing" });
    expect(isError).toBe(true);
    expect(text).toMatch(/t_missing/);
  });
});

describe("task_status integration line", () => {
  it("shows a failing integration branch with what failed", async () => {
    h = await startHarness({
      integration: () => ({
        status: "failing",
        branch: "yardmaster-integration",
        commit: "4f2a9c1d7e3b00112233",
        task_id: "t_9",
        feedback: "`pnpm test` exited 1",
        checked_at: "2026-12-06T10:00:00.000Z",
      }),
    });
    expect((await h.call("task_status")).text).toBe(
      'Integration branch "yardmaster-integration": FAILING at 4f2a9c1d7e3b (after t_9). Fix it before accepting more work.\n`pnpm test` exited 1\nNo unfinished tasks.',
    );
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

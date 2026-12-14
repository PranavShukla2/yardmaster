import { SubmitError } from "@yardmaster/monitor";
import { IntegrationError } from "@yardmaster/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { addTask, moveToReview, startHarness } from "./test-harness.js";

let h: Awaited<ReturnType<typeof startHarness>>;
afterEach(() => h?.close());

describe("accept_task", () => {
  it("merges a reviewed task and reports the commit", async () => {
    h = await startHarness();
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const { text, isError } = await h.call("accept_task", { task_id: "t_1" });
    expect(isError).toBe(false);
    expect(text.split("\n")).toEqual([
      'Accepted t_1. Merged into "yardmaster-integration" as 0123456789ab.',
      "Yardmaster is re-running acceptance on the integration branch with everything merged so far; task_status shows the result.",
    ]);
    expect(h.store.require("t_1").status).toBe("accepted");
  });

  it("returns conflicts and refusals as tool errors, leaving the task in review", async () => {
    let next: "conflict" | "busy" = "conflict";
    h = await startHarness({
      accept: async () => {
        if (next === "busy") throw new IntegrationError("The integration branch is checked out.");
        return { merged: false, conflicts: ["src/a.ts"] };
      },
    });
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const conflict = await h.call("accept_task", { task_id: "t_1" });
    expect(conflict).toMatchObject({ isError: true, text: expect.stringContaining("src/a.ts") });
    next = "busy";
    expect((await h.call("accept_task", { task_id: "t_1" })).text).toMatch(/checked out/);
    expect(h.store.require("t_1").status).toBe("needs_review");
  });
});

describe("submit_task", () => {
  it("hands a parked task back for verification", async () => {
    const submitted: string[] = [];
    h = await startHarness({
      scheduler: {
        tick: () => undefined,
        cancel: async (id) => h.store.transition(id, "cancelled"),
        submit: (id) => {
          submitted.push(id);
        },
      },
    });
    addTask(h.store, "t_1", { worker: "claude-opus", tier: "deep", worktree_path: "/wt/t_1" });
    h.store.transition("t_1", "running");
    const { text, isError } = await h.call("submit_task", { task_id: "t_1" });
    expect(isError).toBe(false);
    expect(text).toBe(
      'Submitted t_1. Acceptance is running; check task_status("t_1") for the result.',
    );
    expect(submitted).toEqual(["t_1"]);
  });

  it("reports a task that isn't waiting for Claude Code as a tool error", async () => {
    h = await startHarness({
      scheduler: {
        tick: () => undefined,
        cancel: async (id) => h.store.transition(id, "cancelled"),
        submit: (id) => {
          throw new SubmitError(`Task ${id} isn't waiting for Claude Code.`);
        },
      },
    });
    addTask(h.store, "t_1");
    const { text, isError } = await h.call("submit_task", { task_id: "t_1" });
    expect(isError).toBe(true);
    expect(text).toMatch(/isn't waiting for Claude Code/);
  });
});

describe("reject_task", () => {
  it("retries on the same tier with the reviewer's feedback", async () => {
    h = await startHarness();
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const { text } = await h.call("reject_task", { task_id: "t_1", feedback: "Add a test." });
    expect(text).toBe(
      'Rejected t_1. It retries on "gemini" with your feedback (retry 1 of 2 on the standard tier).',
    );
    expect(h.store.require("t_1").feedback).toMatchObject([
      { source: "reviewer", message: "Add a test." },
    ]);
  });

  it("discards the listed paths before the retry, and says so", async () => {
    const seen: string[][] = [];
    h = await startHarness({
      discard: async (_id, paths) => {
        seen.push([...paths]);
        return null;
      },
    });
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const { text } = await h.call("reject_task", {
      task_id: "t_1",
      feedback: "Drop the scratch file.",
      discard: [".noop"],
    });
    expect(seen).toEqual([[".noop"]]);
    expect(text).toBe(
      'Discarded .noop. Rejected t_1. It retries on "gemini" with your feedback (retry 1 of 2 on the standard tier).',
    );
  });

  it("passes on the monitor's refusal of a path outside the repository", async () => {
    h = await startHarness({ discard: async () => null });
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const { text, isError } = await h.call("reject_task", {
      task_id: "t_1",
      feedback: "x",
      discard: ["../outside"],
    });
    expect(isError).toBe(true);
    expect(text).toMatch(/inside the repository/);
    expect(h.store.require("t_1").status).toBe("needs_review");
  });

  it("says when the task escalates, and hands Claude routes back to Claude Code", async () => {
    h = await startHarness({
      requeueOrFail: (id) =>
        h.store.transition(id, "queued", {
          escalation: { tier: "deep", worker: "claude-opus", fallback_chain: [] },
        }),
    });
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const { text } = await h.call("reject_task", { task_id: "t_1", feedback: "Still wrong." });
    expect(text.split("\n")).toEqual([
      'Rejected t_1. It escalates to the deep tier on "claude-opus" and starts over with your feedback.',
      'Yardmaster never runs Claude itself, so it waits for you: task_status("t_1") shows its worktree and a prompt with all the feedback so far. Run a subagent with model "opus" there, then call submit_task("t_1").',
    ]);
  });

  it("reports a task that ran out of retries", async () => {
    h = await startHarness({
      requeueOrFail: (id) => {
        h.store.update(id, { result_summary: "Retries exhausted after 3 attempts." });
        return h.store.transition(id, "failed");
      },
    });
    addTask(h.store, "t_1");
    moveToReview(h.store, "t_1");
    const { text } = await h.call("reject_task", { task_id: "t_1", feedback: "No." });
    expect(text).toBe(
      "Rejected t_1; no retries are left, so it failed.\nRetries exhausted after 3 attempts.",
    );
  });

  it("requires feedback and a task in review", async () => {
    h = await startHarness();
    addTask(h.store, "t_1");
    expect((await h.call("reject_task", { task_id: "t_1", feedback: " " })).isError).toBe(true);
    const early = await h.call("reject_task", { task_id: "t_1", feedback: "x" });
    expect(early).toMatchObject({
      isError: true,
      text: expect.stringMatching(/waiting for review/),
    });
  });
});

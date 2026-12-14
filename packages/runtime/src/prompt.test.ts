import { BudgetsSchema, type Task } from "@yardmaster/core";
import { describe, expect, it } from "vitest";
import { buildPrompt } from "./prompt.js";

const T = "2026-12-05T10:00:00.000Z";
const task: Task = {
  id: "t_1",
  title: "Add retry to fetcher",
  spec: "Retry failed fetches 3 times with backoff.",
  acceptance_commands: ["pnpm test", "pnpm typecheck"],
  tier: "standard",
  tier_source: "heuristic",
  worker: "fake",
  fallback_chain: [],
  status: "queued",
  branch: null,
  worktree_path: null,
  budgets: BudgetsSchema.parse({}),
  attempts: 0,
  feedback: [],
  result_summary: null,
  diff_stats: null,
  created_at: T,
  updated_at: T,
};

describe("buildPrompt", () => {
  it("states the task, the spec, the acceptance commands and the rules", () => {
    const prompt = buildPrompt(task);
    expect(prompt).toContain("Task t_1: Add retry to fetcher");
    expect(prompt).toContain("Retry failed fetches 3 times with backoff.");
    expect(prompt).toContain("- `pnpm test`\n- `pnpm typecheck`");
    expect(prompt).toContain("Do not commit, push");
    expect(prompt).toContain("Do not create scratch, temporary or backup files");
    expect(prompt).not.toContain("Earlier attempts");
  });

  it("includes every earlier piece of feedback in order", () => {
    const prompt = buildPrompt({
      ...task,
      feedback: [
        { attempt: 1, source: "acceptance", message: "pnpm test exited 1", created_at: T },
        { attempt: 2, source: "reviewer", message: "Backoff must be exponential.", created_at: T },
      ],
    });
    const first = prompt.indexOf("Attempt 1 (acceptance):\npnpm test exited 1");
    const second = prompt.indexOf("Attempt 2 (reviewer):\nBackoff must be exponential.");
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
  });
});

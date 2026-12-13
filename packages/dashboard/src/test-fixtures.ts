import { BudgetsSchema, type Task } from "@yardmaster/core";
import type { DetailSnapshot, TaskInfo } from "./detail.js";

/** A valid task for tests, queued on gemini unless overridden. Test-only. */
export const makeTask = (id: string, overrides: Partial<Task> = {}): Task => ({
  id,
  title: `Task ${id}`,
  spec: "s",
  acceptance_commands: ["pnpm test"],
  tier: "standard",
  tier_source: "heuristic",
  worker: "gemini",
  fallback_chain: [],
  status: "queued",
  branch: null,
  worktree_path: null,
  budgets: BudgetsSchema.parse({}),
  attempts: 0,
  feedback: [],
  result_summary: null,
  diff_stats: null,
  created_at: "2026-12-13T10:00:00.000Z",
  updated_at: "2026-12-13T10:00:00.000Z",
  ...overrides,
});

/** A task page snapshot: task t1 loaded with `info` merged in, or still loading. Test-only. */
export const snapshotOf = (
  info: Partial<TaskInfo> | null,
  overrides: Partial<DetailSnapshot> = {},
): DetailSnapshot => ({
  status: info ? "ready" : "loading",
  info: info ? { task: makeTask("t1"), history: [], handoff: null, ...info } : null,
  logs: [],
  dropped: 0,
  diff: null,
  noDiff: "Task t1 hasn't started yet, so it has no diff.",
  error: null,
  ...overrides,
});

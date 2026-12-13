import { BudgetsSchema, type Task } from "@yardmaster/core";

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

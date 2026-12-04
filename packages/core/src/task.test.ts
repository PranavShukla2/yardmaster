import { describe, expect, it } from "vitest";
import { BudgetsSchema, type Task, TaskIdSchema, TaskSchema, WorkerIdSchema } from "./task.js";

const now = "2026-12-04T12:00:00.000Z";

function validTask(): Task {
  return {
    id: "t_01",
    title: "Add docker runner",
    spec: "Run workers in a capped container.",
    acceptance_commands: ["pnpm check"],
    tier: "standard",
    tier_source: "heuristic",
    worker: "gemini",
    fallback_chain: ["opencode", "codex"],
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({}),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: now,
    updated_at: now,
  };
}

describe("TaskSchema", () => {
  it("accepts a valid task", () => {
    expect(TaskSchema.parse(validTask())).toEqual(validTask());
  });

  it("requires at least one acceptance command", () => {
    const result = TaskSchema.safeParse({ ...validTask(), acceptance_commands: [] });
    expect(result.success).toBe(false);
  });

  it("rejects blank acceptance commands", () => {
    const result = TaskSchema.safeParse({ ...validTask(), acceptance_commands: ["  "] });
    expect(result.success).toBe(false);
  });

  it("rejects duplicate workers in the fallback chain", () => {
    const result = TaskSchema.safeParse({ ...validTask(), fallback_chain: ["codex", "codex"] });
    expect(result.success).toBe(false);
  });

  it("rejects unknown fields", () => {
    const result = TaskSchema.safeParse({ ...validTask(), api_key: "sk-123" });
    expect(result.success).toBe(false);
  });

  it("rejects an unknown status or tier", () => {
    expect(TaskSchema.safeParse({ ...validTask(), status: "done" }).success).toBe(false);
    expect(TaskSchema.safeParse({ ...validTask(), tier: "ultra" }).success).toBe(false);
  });

  it("rejects non-ISO timestamps", () => {
    const result = TaskSchema.safeParse({ ...validTask(), created_at: "yesterday" });
    expect(result.success).toBe(false);
  });
});

describe("TaskIdSchema", () => {
  it.each(["t_01", "abc", "A-1_b"])("accepts %s", (id) => {
    expect(TaskIdSchema.safeParse(id).success).toBe(true);
  });

  it.each(["", "../etc", "a/b", "a b", "-flag", "$(rm)", "x".repeat(65)])("rejects %j", (id) => {
    expect(TaskIdSchema.safeParse(id).success).toBe(false);
  });
});

describe("WorkerIdSchema", () => {
  it.each(["gemini", "claude-opus", "codex2"])("accepts %s", (id) => {
    expect(WorkerIdSchema.safeParse(id).success).toBe(true);
  });

  it.each(["Gemini", "2codex", "", "claude_opus", "a".repeat(33)])("rejects %j", (id) => {
    expect(WorkerIdSchema.safeParse(id).success).toBe(false);
  });
});

describe("BudgetsSchema", () => {
  it("fills every default", () => {
    expect(BudgetsSchema.parse({})).toEqual({
      timeout_s: 1_800,
      max_retries: 2,
      mem_mb: 2_048,
      cpus: 2,
      disk_mb: 2_048,
    });
  });

  it("keeps overrides and enforces bounds", () => {
    expect(BudgetsSchema.parse({ cpus: 0.5 }).cpus).toBe(0.5);
    expect(BudgetsSchema.safeParse({ cpus: 0 }).success).toBe(false);
    expect(BudgetsSchema.safeParse({ mem_mb: 64 }).success).toBe(false);
    expect(BudgetsSchema.safeParse({ timeout_s: 1.5 }).success).toBe(false);
  });
});

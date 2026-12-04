import type { Database } from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../event-bus.js";
import type { YardmasterEvents } from "../events.js";
import { BudgetsSchema, type Task } from "../task.js";
import { openDatabase } from "./database.js";
import { StoreCorruptionError, TaskNotFoundError, TaskStore } from "./task-store.js";

const T0 = "2026-12-04T12:00:00.000Z";

function newTask(id = "t_1", overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: "Add docker runner",
    spec: "Run workers in a capped container.",
    acceptance_commands: ["pnpm check"],
    tier: "standard",
    tier_source: "heuristic",
    worker: "gemini",
    fallback_chain: ["codex"],
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({}),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

let db: Database;
let store: TaskStore;
let bus: EventBus<YardmasterEvents>;

beforeEach(() => {
  db = openDatabase(":memory:");
  bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  store = new TaskStore(db, { bus });
});

describe("TaskStore", () => {
  it("round-trips a task and emits task.created", () => {
    const created = vi.fn();
    bus.on("task.created", created);
    store.insert(newTask());
    expect(store.get("t_1")).toEqual(newTask());
    expect(created).toHaveBeenCalledWith({ task: newTask() });
    expect(db.prepare("SELECT from_status, to_status FROM task_transitions").all()).toEqual([
      { from_status: null, to_status: "queued" },
    ]);
  });

  it("rejects invalid, non-queued and duplicate tasks without writing", () => {
    expect(() => store.insert(newTask("t_1", { acceptance_commands: [] }))).toThrow();
    expect(() => store.insert(newTask("t_1", { status: "running" }))).toThrow(
      /must start "queued"/,
    );
    store.insert(newTask());
    expect(() => store.insert(newTask())).toThrow(/already exists/);
    expect(store.list()).toHaveLength(1);
  });

  it("returns undefined from get and throws from require for unknown ids", () => {
    expect(store.get("nope")).toBeUndefined();
    expect(() => store.require("nope")).toThrow(TaskNotFoundError);
  });

  it("lists oldest first and filters by status", () => {
    store.insert(newTask("t_b", { created_at: "2026-12-04T11:00:00.000Z" }));
    store.insert(newTask("t_a"));
    store.insert(newTask("t_c"));
    db.prepare("UPDATE tasks SET status = 'running' WHERE id = 't_c'").run();
    expect(store.list().map((t) => t.id)).toEqual(["t_b", "t_a", "t_c"]);
    expect(store.list({ status: ["running"] }).map((t) => t.id)).toEqual(["t_c"]);
    expect(store.list({ status: ["queued", "running"] })).toHaveLength(3);
    expect(store.list({ status: [] })).toHaveLength(3);
  });

  it("reports rows edited outside Yardmaster instead of returning bad data", () => {
    store.insert(newTask());
    db.prepare("UPDATE tasks SET data = json_set(data, '$.attempts', -1) WHERE id = 't_1'").run();
    expect(() => store.get("t_1")).toThrow(StoreCorruptionError);
    expect(() => store.get("t_1")).toThrow(/Stored task t_1.*\n.*attempts/s);
  });
});

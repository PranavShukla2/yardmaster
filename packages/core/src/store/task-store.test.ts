import type { Database } from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../event-bus.js";
import type { YardmasterEvents } from "../events.js";
import { IllegalTransitionError } from "../state-machine.js";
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
let tick: number;

beforeEach(() => {
  db = openDatabase(":memory:");
  bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  tick = 0;
  store = new TaskStore(db, { bus, now: () => `2026-12-04T12:0${++tick}:00.000Z` });
});

describe("TaskStore", () => {
  it("round-trips a task and emits task.created", () => {
    const created = vi.fn();
    bus.on("task.created", created);
    store.insert(newTask());
    expect(store.get("t_1")).toEqual(newTask());
    expect(created).toHaveBeenCalledWith({ task: newTask() });
    expect(store.history("t_1")).toEqual([{ from: null, to: "queued", at: T0 }]);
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
    expect(() => store.transition("nope", "running")).toThrow(TaskNotFoundError);
  });

  it("lists oldest first and filters by status", () => {
    store.insert(newTask("t_b", { created_at: "2026-12-04T11:00:00.000Z" }));
    store.insert(newTask("t_a"));
    store.insert(newTask("t_c"));
    store.transition("t_c", "running");
    expect(store.list().map((t) => t.id)).toEqual(["t_b", "t_a", "t_c"]);
    expect(store.list({ status: ["running"] }).map((t) => t.id)).toEqual(["t_c"]);
    expect(store.list({ status: ["queued", "running"] })).toHaveLength(3);
    expect(store.list({ status: [] })).toHaveLength(3);
  });

  it("transitions through the state machine, records history and emits after commit", () => {
    store.insert(newTask());
    const seen: Array<{ from: string; to: string; persisted: string | undefined }> = [];
    bus.on("task.transitioned", ({ task, from }) =>
      seen.push({ from, to: task.status, persisted: store.get(task.id)?.status }),
    );
    store.transition("t_1", "running");
    store.transition("t_1", "verifying");
    const rejected = store.transition("t_1", "rejected", {
      feedback: { source: "acceptance", message: "pnpm check exited 1" },
    });
    expect(rejected.feedback).toHaveLength(1);
    expect(store.transition("t_1", "queued").attempts).toBe(1);
    expect(seen.map((s) => `${s.from}>${s.to}`)).toEqual([
      "queued>running",
      "running>verifying",
      "verifying>rejected",
      "rejected>queued",
    ]);
    expect(seen.every((s) => s.persisted === s.to)).toBe(true);
    expect(store.history("t_1").map((h) => h.to)).toEqual([
      "queued",
      "running",
      "verifying",
      "rejected",
      "queued",
    ]);
  });

  it("writes nothing and emits nothing for an illegal transition", () => {
    store.insert(newTask());
    const transitioned = vi.fn();
    bus.on("task.transitioned", transitioned);
    expect(() => store.transition("t_1", "accepted")).toThrow(IllegalTransitionError);
    expect(store.require("t_1").status).toBe("queued");
    expect(store.history("t_1")).toHaveLength(1);
    expect(transitioned).not.toHaveBeenCalled();
  });

  it("keeps the indexed columns in sync with the JSON", () => {
    store.insert(newTask("t_1", { fallback_chain: ["codex"] }));
    store.transition("t_1", "running");
    store.transition("t_1", "quota_exhausted");
    store.transition("t_1", "queued");
    expect(db.prepare("SELECT status, worker FROM tasks WHERE id = 't_1'").get()).toEqual({
      status: "queued",
      worker: "codex",
    });
  });

  it("updates non-status fields but refuses status and unknown fields", () => {
    store.insert(newTask());
    const updated = store.update("t_1", {
      branch: "yardmaster/t_1",
      diff_stats: { files_changed: 2, insertions: 10, deletions: 1 },
    });
    expect(updated).toMatchObject({
      branch: "yardmaster/t_1",
      updated_at: "2026-12-04T12:01:00.000Z",
    });
    expect(store.require("t_1").diff_stats?.insertions).toBe(10);
    expect(() => store.update("t_1", { status: "accepted" } as never)).toThrow();
    expect(store.require("t_1").status).toBe("queued");
  });

  it("reports rows edited outside Yardmaster instead of returning bad data", () => {
    store.insert(newTask());
    db.prepare("UPDATE tasks SET data = json_set(data, '$.attempts', -1) WHERE id = 't_1'").run();
    expect(() => store.get("t_1")).toThrow(StoreCorruptionError);
    expect(() => store.get("t_1")).toThrow(/Stored task t_1.*\n.*attempts/s);
  });
});

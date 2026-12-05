import {
  BudgetsSchema,
  EventBus,
  openDatabase,
  TaskStore,
  type YardmasterEvents,
} from "@yardmaster/core";
import { CapExceeded } from "@yardmaster/runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DiskWatcher } from "./disk-watcher.js";

const T = "2026-12-05T10:00:00.000Z";
const MIB = 1024 * 1024;
let store: TaskStore;
let bus: EventBus<YardmasterEvents>;
let samples: YardmasterEvents["task.resources"][];
let aborted: Array<{ id: string; reason: unknown }>;
const scheduler = {
  running: [] as string[],
  abort: (id: string, reason: unknown) => {
    aborted.push({ id, reason });
    return true;
  },
};

function addRunning(id: string, worktree_path: string | null, disk_mb = 100) {
  store.insert({
    id,
    title: id,
    spec: "s",
    acceptance_commands: ["true"],
    tier: "standard",
    tier_source: "heuristic",
    worker: "fake",
    fallback_chain: [],
    status: "queued",
    branch: null,
    worktree_path,
    budgets: BudgetsSchema.parse({ disk_mb }),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: T,
    updated_at: T,
  });
  store.transition(id, "running");
}

beforeEach(() => {
  bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  store = new TaskStore(openDatabase(":memory:"));
  samples = [];
  aborted = [];
  bus.on("task.resources", (e) => samples.push(e));
  scheduler.running = [];
});

const watcher = (sizes: Record<string, number>) =>
  new DiskWatcher({
    store,
    scheduler,
    bus,
    measure: async (path) => sizes[path] ?? 0,
    now: () => T,
  });

describe("DiskWatcher", () => {
  it("publishes a sample for each running task with a worktree", async () => {
    addRunning("a", "/wt/a");
    addRunning("b", null);
    scheduler.running = ["a", "b"];
    await watcher({ "/wt/a": 12.34 * MIB }).check();
    expect(samples).toEqual([{ task_id: "a", disk_mb: 12.3, at: T }]);
    expect(aborted).toEqual([]);
  });

  it("stops a task whose worktree outgrows its disk cap", async () => {
    addRunning("a", "/wt/a", 100);
    addRunning("b", "/wt/b", 100);
    scheduler.running = ["a", "b"];
    await watcher({ "/wt/a": 100 * MIB, "/wt/b": 150 * MIB }).check();
    expect(aborted.map((a) => a.id)).toEqual(["b"]);
    const reason = aborted[0]?.reason;
    expect(reason).toBeInstanceOf(CapExceeded);
    expect(reason).toMatchObject({
      cap: "disk_mb",
      message: expect.stringMatching(/grew to 150 MB, over the task's 100 MB disk cap/),
    });
  });

  it("logs a failed measurement and keeps checking other tasks", async () => {
    addRunning("a", "/wt/a");
    addRunning("b", "/wt/b");
    scheduler.running = ["a", "b"];
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const w = new DiskWatcher({
      store,
      scheduler,
      bus,
      measure: async (path) => {
        if (path === "/wt/a") throw new Error("EACCES");
        return MIB;
      },
      now: () => T,
    });
    await w.check();
    expect(samples.map((s) => s.task_id)).toEqual(["b"]);
    expect(errors).toHaveBeenCalledOnce();
    errors.mockRestore();
  });

  it("skips a check while the previous one is still running", async () => {
    addRunning("a", "/wt/a");
    scheduler.running = ["a"];
    let release: () => void = () => undefined;
    const measure = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          release = () => resolve(0);
        }),
    );
    const w = new DiskWatcher({ store, scheduler, bus, measure, now: () => T });
    const first = w.check();
    await w.check();
    release();
    await first;
    expect(measure).toHaveBeenCalledOnce();
  });
});

import {
  BudgetsSchema,
  EventBus,
  openDatabase,
  type Task,
  TaskStore,
  type YardmasterEvents,
} from "@yardmaster/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AttemptRunner, Scheduler, SubmitError } from "./scheduler.js";

let store: TaskStore;
let bus: EventBus<YardmasterEvents>;
let scheduler: Scheduler | undefined;
let n = 0;

beforeEach(() => {
  bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  store = new TaskStore(openDatabase(":memory:"), { bus });
  n = 0;
});
afterEach(async () => {
  await scheduler?.stop();
  scheduler = undefined;
});

function add(id: string, status: Task["status"] = "queued", worker = "fake"): void {
  const created_at = `2026-12-05T10:00:${String(n++).padStart(2, "0")}.000Z`;
  store.insert({
    id,
    title: id,
    spec: "s",
    acceptance_commands: ["true"],
    tier: "standard",
    tier_source: "heuristic",
    worker,
    fallback_chain: [],
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({}),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at,
    updated_at: created_at,
  });
  if (status === "running") store.transition(id, "running");
  if (status === "verifying") {
    store.transition(id, "running");
    store.transition(id, "verifying");
  }
}

/** A runner that walks a task to needs_review after `ms`, or cancels it on abort. */
function fakeRunner(ms = 20, order: string[] = []): AttemptRunner & { maxConcurrent: number } {
  let current = 0;
  const runner = {
    maxConcurrent: 0,
    async runAttempt(id: string, signal: AbortSignal) {
      order.push(id);
      current++;
      runner.maxConcurrent = Math.max(runner.maxConcurrent, current);
      store.transition(id, "running");
      try {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        store.transition(id, "verifying");
        return store.transition(id, "needs_review");
      } catch {
        return store.transition(id, "cancelled");
      } finally {
        current--;
      }
    },
  };
  return runner;
}

const settled = (ids: string[]) =>
  vi.waitFor(() => expect(ids.map((id) => store.require(id).status)).not.toContain("queued"), {
    timeout: 2_000,
  });

describe("Scheduler", () => {
  it("rejects a non-positive concurrency", () => {
    expect(() => new Scheduler({ store, runner: fakeRunner(), concurrency: 0 })).toThrow(
      /positive integer/,
    );
  });

  it("runs queued tasks oldest first, never exceeding the concurrency limit", async () => {
    for (const id of ["a", "b", "c", "d", "e"]) add(id);
    const order: string[] = [];
    const runner = fakeRunner(30, order);
    scheduler = new Scheduler({ store, runner, concurrency: 2, bus, pollMs: 10 });
    scheduler.start();
    await vi.waitFor(() => expect(store.list({ status: ["needs_review"] })).toHaveLength(5), {
      timeout: 3_000,
    });
    expect(order).toEqual(["a", "b", "c", "d", "e"]);
    expect(runner.maxConcurrent).toBe(2);
  });

  it("picks up newly created tasks right away via the bus", async () => {
    scheduler = new Scheduler({
      store,
      runner: fakeRunner(5),
      concurrency: 1,
      bus,
      pollMs: 60_000,
    });
    scheduler.start();
    add("late");
    await vi.waitFor(() => expect(store.require("late").status).toBe("needs_review"));
  });

  it("runs a task again when its attempt leaves it queued (retry or fallback)", async () => {
    add("r");
    let calls = 0;
    const runner: AttemptRunner = {
      async runAttempt(id) {
        calls++;
        store.transition(id, "running");
        store.transition(id, "verifying");
        if (calls === 1) {
          store.transition(id, "rejected", { feedback: { source: "acceptance", message: "x" } });
          return store.transition(id, "queued");
        }
        return store.transition(id, "needs_review");
      },
    };
    scheduler = new Scheduler({ store, runner, concurrency: 1, pollMs: 10 });
    scheduler.start();
    await vi.waitFor(() => expect(store.require("r").status).toBe("needs_review"));
    expect(calls).toBe(2);
  });

  it("cancels a running attempt, and a queued task directly", async () => {
    add("busy");
    add("waiting");
    scheduler = new Scheduler({ store, runner: fakeRunner(10_000), concurrency: 1, pollMs: 10 });
    scheduler.start();
    await vi.waitFor(() => expect(scheduler?.running).toEqual(["busy"]));
    expect((await scheduler.cancel("waiting")).status).toBe("cancelled");
    expect((await scheduler.cancel("busy")).status).toBe("cancelled");
    expect(scheduler.running).toEqual([]);
  });

  it("cancels a parked Claude task, even one an attempt parked as the abort landed", async () => {
    add("parked", "running", "claude-opus");
    add("racing", "queued", "claude-opus");
    // Parks the task whatever the signal says, like an attempt that passed its abort check
    // just before the cancel arrived.
    const runner: AttemptRunner = {
      async runAttempt(id, signal) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return store.transition(id, "running");
      },
    };
    scheduler = new Scheduler({ store, runner, concurrency: 1, pollMs: 10 });
    scheduler.start();
    await vi.waitFor(() => expect(scheduler?.running).toEqual(["racing"]));
    expect((await scheduler.cancel("parked")).status).toBe("cancelled");
    expect((await scheduler.cancel("racing")).status).toBe("cancelled");
  });

  it("fails tasks a crash left mid-attempt, on start", () => {
    add("was-running", "running");
    add("was-verifying", "verifying");
    add("fine");
    scheduler = new Scheduler({
      store,
      runner: fakeRunner(10_000),
      concurrency: 1,
      pollMs: 60_000,
    });
    const recovered = scheduler.recoverInterrupted();
    expect(recovered.map((t) => t.id)).toEqual(["was-running", "was-verifying"]);
    expect(store.require("was-running")).toMatchObject({
      status: "failed",
      result_summary:
        "The monitor stopped while this task was running. Re-delegate it to try again.",
    });
    expect(store.require("fine").status).toBe("queued");
  });

  it("fails a task whose attempt throws, and keeps going", async () => {
    add("boom");
    add("ok");
    const errors = vi.spyOn(console, "error").mockImplementation(vi.fn());
    const good = fakeRunner(5);
    const runner: AttemptRunner = {
      async runAttempt(id, signal) {
        if (id === "boom") {
          store.transition(id, "running");
          throw new Error("git worktree add failed");
        }
        return good.runAttempt(id, signal);
      },
    };
    scheduler = new Scheduler({ store, runner, concurrency: 1, pollMs: 10 });
    scheduler.start();
    await settled(["boom", "ok"]);
    await vi.waitFor(() => expect(store.require("ok").status).toBe("needs_review"));
    expect(store.require("boom")).toMatchObject({
      status: "failed",
      result_summary: "Yardmaster hit an internal error: git worktree add failed",
    });
    errors.mockRestore();
  });

  it("abort() stops a running attempt with the given reason", async () => {
    add("long");
    const reasons: unknown[] = [];
    const inner = fakeRunner(10_000);
    const runner: AttemptRunner = {
      runAttempt: (id, signal) => {
        signal.addEventListener("abort", () => reasons.push(signal.reason), { once: true });
        return inner.runAttempt(id, signal);
      },
    };
    scheduler = new Scheduler({ store, runner, concurrency: 1, pollMs: 10 });
    scheduler.start();
    await vi.waitFor(() => expect(scheduler?.running).toEqual(["long"]));
    const reason = new Error("over the disk cap");
    expect(scheduler.abort("long", reason)).toBe(true);
    expect(scheduler.abort("long", reason)).toBe(false);
    expect(scheduler.abort("missing", reason)).toBe(false);
    await vi.waitFor(() => expect(scheduler?.running).toEqual([]));
    expect(reasons).toEqual([reason]);
  });

  it("keeps tasks parked for Claude Code across a restart", () => {
    add("parked", "running", "claude-opus");
    add("cli", "running");
    scheduler = new Scheduler({ store, runner: fakeRunner(), concurrency: 1 });
    expect(scheduler.recoverInterrupted().map((t) => t.id)).toEqual(["cli"]);
    expect(store.require("parked").status).toBe("running");
  });

  it("submit() verifies a parked task as a tracked attempt", async () => {
    add("parked", "running", "claude-opus");
    const submitted: string[] = [];
    const runner: AttemptRunner = {
      runAttempt: fakeRunner().runAttempt,
      submitHandoff: async (id) => {
        submitted.push(id);
        store.transition(id, "verifying");
        return store.transition(id, "needs_review");
      },
    };
    scheduler = new Scheduler({ store, runner, concurrency: 1, pollMs: 10_000 });
    scheduler.submit("parked");
    expect(scheduler.running).toEqual(["parked"]);
    await vi.waitFor(() => expect(store.require("parked").status).toBe("needs_review"));
    expect(submitted).toEqual(["parked"]);
  });

  it("submit() refuses tasks that aren't parked, or a runner without hand-offs", () => {
    add("cli", "running");
    add("queued-claude", "queued", "claude-opus");
    const runner: AttemptRunner = {
      runAttempt: fakeRunner().runAttempt,
      submitHandoff: async (id) => store.require(id),
    };
    scheduler = new Scheduler({ store, runner, concurrency: 1 });
    expect(() => scheduler?.submit("cli")).toThrow(SubmitError);
    expect(() => scheduler?.submit("queued-claude")).toThrow(/isn't waiting for Claude Code/);
    const plain = new Scheduler({ store, runner: fakeRunner(), concurrency: 1 });
    add("parked", "running", "claude-opus");
    expect(() => plain.submit("parked")).toThrow(/can't take Claude Code hand-offs/);
  });

  it("stop() aborts running attempts and waits for them", async () => {
    add("long");
    scheduler = new Scheduler({ store, runner: fakeRunner(10_000), concurrency: 1, pollMs: 10 });
    scheduler.start();
    await vi.waitFor(() => expect(scheduler?.running).toEqual(["long"]));
    await scheduler.stop();
    expect(store.require("long").status).toBe("cancelled");
    add("after-stop");
    scheduler.tick();
    expect(store.require("after-stop").status).toBe("queued");
  });
});

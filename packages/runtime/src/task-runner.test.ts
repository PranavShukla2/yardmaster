import { FakeAdapter, type FakeAdapterOptions } from "@yardmaster/adapters";
import {
  BudgetsSchema,
  EventBus,
  openDatabase,
  type Task,
  TaskStore,
  type YardmasterEvents,
} from "@yardmaster/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostExecutor } from "./executor.js";
import { TaskRunner } from "./task-runner.js";
import { makeTestRepo } from "./test-repo.js";
import { WorktreeManager } from "./worktree-manager.js";

const T = "2026-12-05T10:00:00.000Z";
let repo: ReturnType<typeof makeTestRepo>;
let store: TaskStore;

beforeEach(() => {
  repo = makeTestRepo();
  store = new TaskStore(openDatabase(":memory:"));
});
afterEach(() => repo.cleanup());

function setup(
  adapter: FakeAdapterOptions | null,
  overrides: Partial<Task> = {},
  bus?: EventBus<YardmasterEvents>,
) {
  store.insert({
    id: "t_1",
    title: "Add greeting",
    spec: "Create greeting.txt containing hello.",
    acceptance_commands: ["grep -q hello greeting.txt"],
    tier: "standard",
    tier_source: "heuristic",
    worker: "fake",
    fallback_chain: [],
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({ max_retries: 1, timeout_s: 30 }),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: T,
    updated_at: T,
    ...overrides,
  });
  const fake = adapter ? new FakeAdapter(adapter) : undefined;
  const runner = new TaskRunner({
    store,
    worktrees: new WorktreeManager({ repoDir: repo.dir }),
    adapters: new Map(fake ? [["fake", fake]] : []),
    executorFor: () => new HostExecutor(),
    ...(bus ? { bus } : {}),
  });
  return { runner, fake };
}

const pass = { files: { "greeting.txt": "hello\n" }, lines: [{ line: "wrote greeting.txt" }] };
const wrong = { files: { "greeting.txt": "goodbye\n" } };

describe("TaskRunner", () => {
  it("takes a passing attempt to needs_review with branch, worktree and diff recorded", async () => {
    const { runner, fake } = setup({ script: pass });
    const done = await runner.runAttempt("t_1");
    expect(done.status).toBe("needs_review");
    expect(done.branch).toBe("yardmaster/t_1");
    expect(done.worktree_path).toContain(".yardmaster/worktrees/t_1");
    expect(done.diff_stats).toEqual({ files_changed: 1, insertions: 1, deletions: 0 });
    expect(store.history("t_1").map((h) => h.to)).toEqual([
      "queued",
      "running",
      "verifying",
      "needs_review",
    ]);
    expect(fake?.runs[0]?.prompt).toContain("grep -q hello greeting.txt");
    expect(repo.run("log", "-1", "--format=%s", "yardmaster/t_1").trim()).toBe(
      "yardmaster: t_1 attempt 1",
    );
  });

  it("re-queues a failed acceptance with feedback, and the retry sees it", async () => {
    const { runner, fake } = setup({ script: (_run, i) => (i === 0 ? wrong : pass) });
    const first = await runner.runAttempt("t_1");
    expect(first).toMatchObject({ status: "queued", attempts: 1 });
    expect(first.feedback[0]).toMatchObject({ attempt: 1, source: "acceptance" });
    expect(first.feedback[0]?.message).toContain("`grep -q hello greeting.txt` exited with code 1");

    const second = await runner.runAttempt("t_1");
    expect(second.status).toBe("needs_review");
    expect(fake?.runs[1]?.prompt).toContain("Attempt 1 (acceptance):");
  });

  it("fails once retries are exhausted", async () => {
    const { runner } = setup({ script: wrong });
    await runner.runAttempt("t_1");
    const last = await runner.runAttempt("t_1");
    expect(last.status).toBe("failed");
    expect(last.result_summary).toMatch(/^Retries exhausted after 2 attempts/);
  });

  it("fails with the output tail when the worker exits non-zero", async () => {
    const { runner } = setup({
      script: { lines: [{ stream: "stderr", line: "boom" }], exitCode: 2 },
    });
    const done = await runner.runAttempt("t_1");
    expect(done.status).toBe("failed");
    expect(done.result_summary).toBe('Worker "fake" exited with code 2.\nboom');
  });

  it("fails clearly when no adapter is registered for the worker", async () => {
    const { runner } = setup(null);
    const done = await runner.runAttempt("t_1");
    expect(done.status).toBe("failed");
    expect(done.result_summary).toMatch(/No adapter is registered for worker "fake"/);
  });

  it("fails when the adapter throws", async () => {
    const { runner } = setup({ script: { throws: new Error("adapter bug") } });
    const done = await runner.runAttempt("t_1");
    expect(done).toMatchObject({
      status: "failed",
      result_summary: expect.stringContaining("crashed: adapter bug"),
    });
  });

  it("cancels when the signal aborts mid-run", async () => {
    const { runner } = setup({ script: { hang: true } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    expect((await runner.runAttempt("t_1", controller.signal)).status).toBe("cancelled");
  });

  it("emits redacted task.log events", async () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const bus = new EventBus<YardmasterEvents>({
      onError: (e) => {
        throw e;
      },
    });
    const seen: string[] = [];
    bus.on("task.log", (e) => seen.push(e.line));
    const { runner } = setup(
      { script: { ...pass, lines: [{ line: `using ${secret}` }] } },
      {},
      bus,
    );
    await runner.runAttempt("t_1");
    expect(seen).toContain("using [REDACTED]");
    expect(seen.join("\n")).not.toContain(secret);
  });
});

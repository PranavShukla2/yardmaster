import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { CapExceeded } from "./caps.js";
import { HostExecutor } from "./executor.js";
import { HandoffError, handoffFor, TaskRunner } from "./task-runner.js";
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

  describe("Claude Code hand-off (ADR 0006)", () => {
    const claude = { worker: "claude-opus", tier: "deep" as const };

    it("parks a Claude-routed task in running with a ready worktree", async () => {
      const { runner } = setup(null, claude);
      const parked = await runner.runAttempt("t_1");
      expect(parked.status).toBe("running");
      expect(parked.worktree_path).toBeTruthy();
      const handoff = handoffFor(parked);
      expect(handoff).toMatchObject({ model: "opus", worktree_path: parked.worktree_path });
      expect(handoff?.prompt).toContain(`Edit files only inside ${parked.worktree_path}`);
      expect(handoff?.prompt).toContain("`grep -q hello greeting.txt`");
    });

    it("verifies submitted work like any other attempt", async () => {
      const { runner } = setup(null, claude);
      const parked = await runner.runAttempt("t_1");
      writeFileSync(join(parked.worktree_path ?? "", "greeting.txt"), "hello\n");
      const done = await runner.submitHandoff("t_1");
      expect(done).toMatchObject({ status: "needs_review", diff_stats: { files_changed: 1 } });
      expect(handoffFor(done)).toBeNull();
    });

    it("sends failing work back to the queue with acceptance feedback", async () => {
      const { runner } = setup(null, claude);
      await runner.runAttempt("t_1");
      const back = await runner.submitHandoff("t_1");
      expect(back).toMatchObject({ status: "queued", attempts: 1 });
      expect(back.feedback[0]?.source).toBe("acceptance");
      const again = await runner.runAttempt("t_1");
      expect(handoffFor(again)?.prompt).toContain("Attempt 1 (acceptance):");
    });

    it.each([
      ["cancelled", undefined, null],
      [
        "cap_exceeded",
        new CapExceeded("disk_mb", "Worktree uses 900 MB."),
        "Worktree uses 900 MB.",
      ],
    ] as const)(
      "ends %s, not parked, when aborted during worktree creation",
      async (status, reason, summary) => {
        setup(null, claude);
        const controller = new AbortController();
        // Resolves only after the abort, like a cancel that lands while git is still working.
        class AbortingWorktrees extends WorktreeManager {
          override async create(taskId: string, baseRef?: string) {
            const worktree = await super.create(taskId, baseRef);
            controller.abort(reason);
            return worktree;
          }
        }
        const runner = new TaskRunner({
          store,
          worktrees: new AbortingWorktrees({ repoDir: repo.dir }),
          adapters: new Map(),
          executorFor: () => new HostExecutor(),
        });
        const done = await runner.runAttempt("t_1", controller.signal);
        expect(done).toMatchObject({ status, result_summary: summary });
        expect(handoffFor(done)).toBeNull();
      },
    );

    it("refuses to take back a task that isn't parked for Claude Code", async () => {
      const { runner } = setup({ script: {} });
      await expect(runner.submitHandoff("t_1")).rejects.toThrow(HandoffError);
      await expect(runner.submitHandoff("t_1")).rejects.toThrow(/isn't waiting for Claude Code/);
    });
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

  it("ends in cap_exceeded when aborted for a cap breach", async () => {
    const { runner } = setup({ script: { hang: true } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new CapExceeded("disk_mb", "Worktree uses 900 MB.")), 100);
    expect(await runner.runAttempt("t_1", controller.signal)).toMatchObject({
      status: "cap_exceeded",
      result_summary: "Worktree uses 900 MB.",
    });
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

describe("TaskRunner failure handling", () => {
  function runnerWith(
    adapters: Record<string, FakeAdapter>,
    deadline?: (ms: number) => AbortSignal,
  ) {
    return new TaskRunner({
      store,
      worktrees: new WorktreeManager({ repoDir: repo.dir }),
      adapters: new Map(Object.entries(adapters)),
      executorFor: () => new HostExecutor(),
      ...(deadline ? { deadline } : {}),
    });
  }
  const quota = {
    lines: [{ stream: "stderr" as const, line: "Error 429: quota exceeded for today" }],
    exitCode: 1,
  };

  it("falls back to the next worker on quota exhaustion, without using a retry", async () => {
    setup(null, { fallback_chain: ["backup"] });
    const runner = runnerWith({
      fake: new FakeAdapter({ script: quota }),
      backup: new FakeAdapter({ script: pass }),
    });
    const requeued = await runner.runAttempt("t_1");
    expect(requeued).toMatchObject({
      status: "queued",
      worker: "backup",
      fallback_chain: [],
      attempts: 0,
    });
    expect(store.history("t_1").map((h) => h.to)).toContain("quota_exhausted");
    expect((await runner.runAttempt("t_1")).status).toBe("needs_review");
  });

  it("fails with a clear message when the chain is empty", async () => {
    setup(null);
    const done = await runnerWith({ fake: new FakeAdapter({ script: quota }) }).runAttempt("t_1");
    expect(done.status).toBe("failed");
    expect(done.result_summary).toMatch(/out of quota and the fallback chain is empty/);
  });

  it("fails an auth error with a log-in instruction", async () => {
    setup(null);
    const auth = new FakeAdapter({
      script: { lines: [{ line: "Error: not logged in" }], exitCode: 1 },
    });
    const done = await runnerWith({ fake: auth }).runAttempt("t_1");
    expect(done.status).toBe("failed");
    expect(done.result_summary).toMatch(/not logged in\. Log in to its CLI yourself/);
  });

  it("marks a worker that outlives its time budget as cap_exceeded", async () => {
    setup(null);
    const hung = new FakeAdapter({ script: { hang: true } });
    const done = await runnerWith({ fake: hung }, () => AbortSignal.timeout(50)).runAttempt("t_1");
    expect(done.status).toBe("cap_exceeded");
    expect(done.result_summary).toMatch(/hit the 30s time budget/);
  });

  it("still fails unknown errors with the output tail", async () => {
    setup(null);
    const odd = new FakeAdapter({ script: { lines: [{ line: "something odd" }], exitCode: 3 } });
    const done = await runnerWith({ fake: odd }).runAttempt("t_1");
    expect(done).toMatchObject({
      status: "failed",
      result_summary: 'Worker "fake" exited with code 3.\nsomething odd',
    });
  });
});

describe("TaskRunner tier escalation", () => {
  const workers = [
    { id: "fake", enabled: true, tiers: ["fast" as const] },
    { id: "sonnet", enabled: true, tiers: ["standard" as const] },
  ];
  function escalatingRunner(adapters: Record<string, FakeAdapter>, escalateAfterFailures: number) {
    return new TaskRunner({
      store,
      worktrees: new WorktreeManager({ repoDir: repo.dir }),
      adapters: new Map(Object.entries(adapters)),
      executorFor: () => new HostExecutor(),
      routing: { workers, escalateAfterFailures },
    });
  }

  it("retries on the tier, then escalates after escalateAfterFailures failures", async () => {
    setup(null, { tier: "fast", budgets: BudgetsSchema.parse({ max_retries: 3, timeout_s: 30 }) });
    const sonnet = new FakeAdapter({ script: pass });
    const runner = escalatingRunner({ fake: new FakeAdapter({ script: wrong }), sonnet }, 2);

    expect(await runner.runAttempt("t_1")).toMatchObject({
      status: "queued",
      tier: "fast",
      attempts: 1,
    });
    const escalated = await runner.runAttempt("t_1");
    expect(escalated).toMatchObject({
      status: "queued",
      tier: "standard",
      tier_source: "escalation",
      worker: "sonnet",
      attempts: 0,
    });
    expect((await runner.runAttempt("t_1")).status).toBe("needs_review");
    expect(sonnet.runs[0]?.prompt).toMatch(
      /Attempt 1 \(acceptance\)[\s\S]*Attempt 2 \(acceptance\)/,
    );
  });

  it("escalates when the tier is out of retries, even before the failure threshold", async () => {
    setup(null, { tier: "fast", budgets: BudgetsSchema.parse({ max_retries: 0, timeout_s: 30 }) });
    const runner = escalatingRunner(
      { fake: new FakeAdapter({ script: wrong }), sonnet: new FakeAdapter({ script: pass }) },
      5,
    );
    expect(await runner.runAttempt("t_1")).toMatchObject({
      status: "queued",
      tier: "standard",
      worker: "sonnet",
    });
  });

  it("fails once the highest available tier is out of retries", async () => {
    setup(null, {
      tier: "standard",
      worker: "sonnet",
      budgets: BudgetsSchema.parse({ max_retries: 0, timeout_s: 30 }),
    });
    const done = await escalatingRunner(
      { sonnet: new FakeAdapter({ script: wrong }) },
      1,
    ).runAttempt("t_1");
    expect(done.status).toBe("failed");
    expect(done.result_summary).toMatch(
      /^Retries exhausted after 1 attempts; the "standard" tier was the highest available/,
    );
  });

  it("applies the same rules to a reviewer rejection via requeueOrFail", async () => {
    setup(null, { tier: "fast", budgets: BudgetsSchema.parse({ max_retries: 2, timeout_s: 30 }) });
    const runner = escalatingRunner({ fake: new FakeAdapter({ script: pass }) }, 1);
    expect((await runner.runAttempt("t_1")).status).toBe("needs_review");
    store.transition("t_1", "rejected", {
      feedback: { source: "reviewer", message: "Use the shared helper." },
    });
    expect(runner.requeueOrFail("t_1")).toMatchObject({
      status: "queued",
      tier: "standard",
      worker: "sonnet",
    });
  });
});

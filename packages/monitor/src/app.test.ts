import { BudgetsSchema, type Config, openDatabase, parseConfig, TaskStore } from "@yardmaster/core";
import { IntegrationError } from "@yardmaster/runtime";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppDeps, createApp } from "./app.js";
import { SubmitError } from "./scheduler.js";
import { TaskLogs } from "./task-logs.js";

const T = "2026-12-05T10:00:00.000Z";
let store: TaskStore;
let app: FastifyInstance;
const local = { host: "127.0.0.1:4317" };

function add(id: string, created_at = T, worker = "fake") {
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
}

const workersConfig = parseConfig({
  version: 1,
  workers: [
    { id: "gemini", tiers: ["fast", "standard"] },
    { id: "claude-opus", tiers: ["deep"] },
  ],
});
const tick = vi.fn();
const logs = new TaskLogs();
let accept: AppDeps["accept"];
let discard: AppDeps["discard"];
let submit: (id: string) => void;

function makeApp(config: Config = workersConfig): FastifyInstance {
  return createApp({
    store,
    config,
    scheduler: {
      tick,
      cancel: async (id) => store.transition(id, "cancelled"),
      submit: (id) => submit(id),
    },
    requeueOrFail: (id) => store.transition(id, "queued"),
    diff: async (id) => `diff --git a/x b/x\n+change for ${id}\n`,
    discard: (id, paths) => (discard ? discard(id, paths) : Promise.resolve(null)),
    logs,
    accept: async (task) => accept(task),
    workers: async () => [
      {
        id: "claude-opus",
        enabled: true,
        tiers: ["deep"],
        out_of_quota_since: null,
        kind: "claude",
        model: "opus",
        health: null,
      },
    ],
    now: () => T,
  });
}

beforeEach(() => {
  store = new TaskStore(openDatabase(":memory:"));
  tick.mockClear();
  discard = undefined;
  submit = (id) => {
    store.transition(id, "verifying");
  };
  accept = async () => ({ merged: true, commit: "0123456789abcdef0123456789abcdef01234567" });
  app = makeApp();
});
afterEach(() => app.close());

describe("monitor API: reads", () => {
  it("reports the integration branch as unknown until a check runs", async () => {
    const res = await app.inject({ url: "/api/integration", headers: local });
    expect(res.json()).toEqual({ status: "unknown", branch: "yardmaster-integration" });
  });

  it("lists workers", async () => {
    const res = await app.inject({ url: "/api/workers", headers: local });
    expect(res.json()).toMatchObject([{ id: "claude-opus", kind: "claude", model: "opus" }]);
  });

  it("reports health and where acceptance commands run", async () => {
    const res = await app.inject({ url: "/api/health", headers: local });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, isolation: "none" });
    const docker = makeApp(parseConfig({ version: 1, isolation: { image: "node:24" } }));
    const inDocker = await docker.inject({ url: "/api/health", headers: local });
    expect(inDocker.json()).toEqual({ ok: true, isolation: "container" });
    await docker.close();
  });

  it("lists tasks, optionally by status", async () => {
    add("a");
    add("b", "2026-12-05T10:00:01.000Z");
    store.transition("b", "running");
    expect(
      (await app.inject({ url: "/api/tasks", headers: local }))
        .json()
        .map((t: { id: string }) => t.id),
    ).toEqual(["a", "b"]);
    const running = await app.inject({
      url: "/api/tasks?status=running,verifying",
      headers: local,
    });
    expect(running.json().map((t: { id: string }) => t.id)).toEqual(["b"]);
  });

  it("rejects an unknown status filter with a readable 400", async () => {
    const res = await app.inject({ url: "/api/tasks?status=done", headers: local });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/status/);
  });

  it("returns a task with its history, or 404", async () => {
    add("a");
    const res = await app.inject({ url: "/api/tasks/a", headers: local });
    expect(res.json()).toMatchObject({
      task: { id: "a", status: "queued" },
      history: [{ from: null, to: "queued" }],
    });
    const missing = await app.inject({ url: "/api/tasks/nope", headers: local });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toMatch(/Task nope does not exist/);
  });
});

describe("monitor API: request origin checks", () => {
  it.each(["127.0.0.1:4317", "localhost:4317", "[::1]:4317", "localhost"])(
    "accepts Host %s",
    async (host) => {
      expect((await app.inject({ url: "/api/health", headers: { host } })).statusCode).toBe(200);
    },
  );

  it.each(["evil.example:4317", "192.168.1.20:4317", "127.0.0.1.evil.example"])(
    "refuses Host %s (DNS rebinding)",
    async (host) => {
      const res = await app.inject({ url: "/api/health", headers: { host } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatch(/only accepts requests addressed to localhost/);
    },
  );

  it("refuses cross-origin browser requests but allows the local dashboard", async () => {
    const evil = await app.inject({
      url: "/api/tasks",
      headers: { ...local, origin: "https://evil.example" },
    });
    expect(evil.statusCode).toBe(403);
    const dashboard = await app.inject({
      url: "/api/tasks",
      headers: { ...local, origin: "http://localhost:4317" },
    });
    expect(dashboard.statusCode).toBe(200);
    const garbage = await app.inject({ url: "/api/tasks", headers: { ...local, origin: "null" } });
    expect(garbage.statusCode).toBe(403);
  });

  it("skips the checks when monitor.allow_remote is set", async () => {
    const remote = makeApp(
      parseConfig({ version: 1, monitor: { host: "0.0.0.0", allow_remote: true } }),
    );
    const res = await remote.inject({ url: "/api/health", headers: { host: "my-mac.lan:4317" } });
    expect(res.statusCode).toBe(200);
    await remote.close();
  });
});

describe("monitor API: writes", () => {
  const post = (url: string, payload?: object) =>
    app.inject({ method: "POST", url, headers: local, ...(payload ? { payload } : {}) });

  const uiTask = {
    title: "Redesign settings",
    spec: "Make it clearer.",
    acceptance_commands: ["pnpm test"],
    labels: ["ui"],
  };

  it("creates a routed, queued task and wakes the scheduler", async () => {
    const res = await post("/api/tasks", { ...uiTask, labels: ["docs"] });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      status: "queued",
      tier: "fast",
      tier_source: "heuristic",
      worker: "gemini",
    });
    expect(res.json().id).toMatch(/^t_[0-9a-z]{9}[0-9a-f]{8}$/);
    expect(store.list()).toHaveLength(1);
    expect(tick).toHaveBeenCalledOnce();
  });

  it("previews a route without creating anything, naming the Claude model", async () => {
    const res = await post("/api/route", uiTask);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tier: "deep",
      tier_source: "heuristic",
      worker: "claude-opus",
      fallback_chain: [],
      claude_model: "opus",
    });
    const cli = await post("/api/route", { ...uiTask, labels: [] });
    expect(cli.json()).toMatchObject({ worker: "gemini", claude_model: null });
    expect(store.list()).toHaveLength(0);
  });

  it("queues Claude-routed tasks like any other (ADR 0006)", async () => {
    const res = await post("/api/tasks", uiTask);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ worker: "claude-opus", status: "queued" });
    expect(tick).toHaveBeenCalledOnce();
  });

  it("shows the hand-off for a task parked for Claude Code", async () => {
    add("p", T, "claude-opus");
    store.update("p", { worktree_path: "/repo/.yardmaster/worktrees/p" });
    store.transition("p", "running");
    const { handoff } = (await app.inject({ url: "/api/tasks/p", headers: local })).json();
    expect(handoff).toMatchObject({
      model: "opus",
      worktree_path: "/repo/.yardmaster/worktrees/p",
    });
    expect(handoff.prompt).toContain("Edit files only inside /repo/.yardmaster/worktrees/p");
    add("q");
    expect((await app.inject({ url: "/api/tasks/q", headers: local })).json().handoff).toBeNull();
  });

  it("submits a hand-off for verification, or explains why it can't", async () => {
    add("p", T, "claude-opus");
    store.update("p", { worktree_path: "/wt/p" });
    store.transition("p", "running");
    const res = await post("/api/tasks/p/submit");
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe("verifying");
    submit = () => {
      throw new SubmitError("Task q isn't waiting for Claude Code.");
    };
    add("q");
    const refused = await post("/api/tasks/q/submit");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/isn't waiting for Claude Code/);
  });

  it("rejects invalid input and unservable tiers with readable errors", async () => {
    const bad = await post("/api/tasks", { title: "x", spec: "y", acceptance_commands: [] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/at least one acceptance command/);
    app = makeApp(parseConfig({ version: 1 }));
    const none = await post("/api/tasks", { title: "x", spec: "y", acceptance_commands: ["true"] });
    expect(none.statusCode).toBe(422);
    expect(none.json().error).toMatch(/No enabled worker/);
  });

  it("cancels through the scheduler", async () => {
    add("a");
    expect((await post("/api/tasks/a/cancel")).json().status).toBe("cancelled");
    expect((await post("/api/tasks/a/cancel")).statusCode).toBe(409);
  });

  it("rejects a task in review with reviewer feedback and re-queues it", async () => {
    add("a");
    for (const s of ["running", "verifying", "needs_review"] as const) store.transition("a", s);
    const res = await post("/api/tasks/a/reject", { message: "Use the shared helper." });
    expect(res.json()).toMatchObject({ status: "queued" });
    expect(store.require("a").feedback).toMatchObject([
      { source: "reviewer", message: "Use the shared helper." },
    ]);
    expect(tick).toHaveBeenCalled();
  });

  const review = (id: string) => {
    add(id);
    for (const s of ["running", "verifying", "needs_review"] as const) store.transition(id, s);
  };

  it("accepts a reviewed task by merging it into the integration branch", async () => {
    review("a");
    const res = await post("/api/tasks/a/accept");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "accepted",
      result_summary: 'Merged into "yardmaster-integration" as 0123456789ab.',
    });
  });

  it("keeps a conflicting task in review and says what to do", async () => {
    review("a");
    accept = async () => ({ merged: false, conflicts: ["src/a.ts", "README.md"] });
    const res = await post("/api/tasks/a/accept");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(
      /conflicts with "yardmaster-integration" in: src\/a.ts, README.md/,
    );
    expect(res.json().error).toMatch(/Rejecting it won't help/);
    expect(store.require("a").status).toBe("needs_review");
  });

  it("refuses to accept unless the task is in review, or the branch can't move", async () => {
    add("a");
    const early = await post("/api/tasks/a/accept");
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toMatch(/only a task waiting for review can be accepted/);
    review("b");
    accept = async () => {
      throw new IntegrationError('The integration branch "x" is checked out in a worktree.');
    };
    const busy = await post("/api/tasks/b/accept");
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/checked out/);
    expect(store.require("b").status).toBe("needs_review");
  });

  it("discards the named paths before re-queueing, and tells the worker", async () => {
    review("a");
    const seen: string[][] = [];
    discard = async (_id, paths) => {
      seen.push([...paths]);
      return "abc";
    };
    const res = await post("/api/tasks/a/reject", {
      message: "Remove the stray files.",
      discard: ["./.noop", ".noop.tmp"],
    });
    expect(res.json()).toMatchObject({ status: "queued" });
    expect(seen).toEqual([[".noop", ".noop.tmp"]]);
    expect(store.require("a").feedback[0]?.message).toBe(
      "Remove the stray files.\n\nThe reviewer discarded these paths, so they are back as they were before this task: .noop, .noop.tmp. Don't create them again.",
    );
  });

  it("keeps the task in review when discarding fails, and refuses unsafe paths", async () => {
    review("a");
    discard = async () => {
      throw new Error("git said no");
    };
    const failed = await post("/api/tasks/a/reject", { message: "x", discard: ["a.txt"] });
    expect(failed.statusCode).toBe(409);
    expect(failed.json().error).toMatch(/Couldn't discard a.txt in task a: git said no/);
    expect(store.require("a").status).toBe("needs_review");
    for (const path of ["../outside", "/etc/hosts", ".git/config"]) {
      const bad = await post("/api/tasks/a/reject", { message: "x", discard: [path] });
      expect(bad.statusCode).toBe(400);
    }
    expect(store.require("a").status).toBe("needs_review");
  });

  it("only rejects tasks waiting for review, and requires a message", async () => {
    add("a");
    const early = await post("/api/tasks/a/reject", { message: "no" });
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toMatch(/only a task waiting for review/);
    expect((await post("/api/tasks/a/reject", { message: " " })).statusCode).toBe(400);
  });

  it("serves the diff once work has started", async () => {
    add("a");
    expect((await app.inject({ url: "/api/tasks/a/diff", headers: local })).statusCode).toBe(409);
    store.update("a", { branch: "yardmaster/a" });
    const res = await app.inject({ url: "/api/tasks/a/diff", headers: local });
    expect(res.headers["content-type"]).toMatch(/^text\/x-diff/);
    expect(res.body).toContain("+change for a");
  });

  it("serves a task's kept log lines, and 404s for an unknown task", async () => {
    add("a");
    expect((await app.inject({ url: "/api/tasks/a/logs", headers: local })).json()).toEqual({
      lines: [],
      dropped: 0,
    });
    logs.add({ task_id: "a", stream: "stderr", line: "boom", at: T });
    const res = await app.inject({ url: "/api/tasks/a/logs", headers: local });
    expect(res.json()).toEqual({ lines: [{ stream: "stderr", line: "boom", at: T }], dropped: 0 });
    expect((await app.inject({ url: "/api/tasks/zz/logs", headers: local })).statusCode).toBe(404);
  });
});

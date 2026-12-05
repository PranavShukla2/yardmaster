import { BudgetsSchema, openDatabase, parseConfig, TaskStore } from "@yardmaster/core";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";

const T = "2026-12-05T10:00:00.000Z";
let store: TaskStore;
let app: FastifyInstance;
const local = { host: "127.0.0.1:4317" };

function add(id: string, created_at = T) {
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

beforeEach(() => {
  store = new TaskStore(openDatabase(":memory:"));
  app = createApp({ store, config: parseConfig({ version: 1 }) });
});
afterEach(() => app.close());

describe("monitor API: reads", () => {
  it("reports health", async () => {
    const res = await app.inject({ url: "/api/health", headers: local });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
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
    const remote = createApp({
      store,
      config: parseConfig({ version: 1, monitor: { host: "0.0.0.0", allow_remote: true } }),
    });
    const res = await remote.inject({ url: "/api/health", headers: { host: "my-mac.lan:4317" } });
    expect(res.statusCode).toBe(200);
    await remote.close();
  });
});

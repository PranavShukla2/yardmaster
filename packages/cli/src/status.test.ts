import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAdapter } from "@yardmaster/adapters";
import { parseConfig } from "@yardmaster/core";
import { type RunningMonitor, startMonitor } from "@yardmaster/monitor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitorUrl, runStatus } from "./status.js";

let repo: string;
let monitor: RunningMonitor | undefined;
let out: string[];
let err: string[];
const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-status-")));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  out = [];
  err = [];
});
afterEach(async () => {
  await monitor?.close();
  monitor = undefined;
  rmSync(repo, { recursive: true, force: true });
});

/** A monitor with one fake-worker task that has reached needs_review. */
async function monitorWithTask(): Promise<{ url: string; done: string }> {
  monitor = await startMonitor({
    config: parseConfig({ version: 1, workers: [{ id: "fake", tiers: ["standard"] }] }),
    repoDir: repo,
    dbPath: join(repo, ".yardmaster", "yardmaster.db"),
    adapters: new Map([
      ["fake", new FakeAdapter({ script: { files: { "greeting.txt": "hello\n" } } })],
    ]),
    port: 0,
    log: () => undefined,
  });
  const url = monitor.url;
  const create = async (title: string, command: string) => {
    const response = await fetch(`${url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, spec: title, acceptance_commands: [command] }),
    });
    return ((await response.json()) as { id: string }).id;
  };
  const done = await create("Add greeting", "grep -q hello greeting.txt");
  await vi.waitFor(
    async () => {
      const { task } = (await (await fetch(`${url}/api/tasks/${done}`)).json()) as {
        task: { status: string };
      };
      expect(task.status).toBe("needs_review");
    },
    { timeout: 10_000, interval: 100 },
  );
  return { url, done };
}

// Real git and child processes: seconds each, more on a loaded machine.
describe("yardmaster status", { timeout: 30_000 }, () => {
  it("lists a live monitor's tasks by status, then the integration branch", async () => {
    const { url, done } = await monitorWithTask();
    expect(await runStatus({ url, json: false }, io)).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("needs_review (1)");
    expect(out[1]).toMatch(new RegExp(`^  ${done}  Add greeting  fake  standard  \\d+s ago$`));
    expect(out.at(-1)).toBe(
      "Integration branch yardmaster-integration: not checked since the monitor started.",
    );

    out = [];
    expect(await runStatus({ url, json: true }, io)).toBe(0);
    const raw = JSON.parse(out.join("\n")) as { tasks: { id: string }[]; integration: object };
    expect(raw.tasks.map((t) => t.id)).toEqual([done]);
    expect(raw.integration).toEqual({ status: "unknown", branch: "yardmaster-integration" });
  });

  it("groups needs_review first, and shows a checked integration branch", async () => {
    const task = (id: string, status: string, created_at: string) => ({
      id,
      title: `Task ${id}`,
      worker: "codex",
      tier: "fast",
      status,
      created_at,
    });
    const answers: Record<string, unknown> = {
      "/api/tasks": [
        task("t_a", "accepted", "2026-12-13T12:00:00.000Z"),
        task("t_q", "queued", "2026-12-14T11:59:15.000Z"),
        task("t_r", "needs_review", "2026-12-14T09:00:00.000Z"),
      ],
      "/api/integration": {
        status: "failing",
        branch: "yardmaster-integration",
        commit: "0123456789abcdef",
        task_id: "t_a",
        feedback: "pnpm test exited 1\nmore detail",
        checked_at: "2026-12-14T11:58:00.000Z",
      },
    };
    const fakeFetch = (async (input: string) =>
      Response.json(answers[new URL(input).pathname])) as typeof fetch;
    const now = () => new Date("2026-12-14T12:00:00.000Z");
    expect(await runStatus({ url: "http://x:1", json: false }, io, { fetch: fakeFetch, now })).toBe(
      0,
    );
    expect(out).toEqual([
      "needs_review (1)",
      "  t_r  Task t_r  codex  fast  3h ago",
      "",
      "queued (1)",
      "  t_q  Task t_q  codex  fast  45s ago",
      "",
      "accepted (1)",
      "  t_a  Task t_a  codex  fast  1d ago",
      "",
      "Integration branch yardmaster-integration: failing at 0123456789ab (merged from t_a), checked 2m ago.",
      "  pnpm test exited 1",
    ]);
  });

  it("says to run yardmaster up when no monitor answers", async () => {
    const refused = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(
      await runStatus({ url: "http://127.0.0.1:1", json: false }, io, { fetch: refused }),
    ).toBe(1);
    expect(err).toEqual([
      "No Yardmaster monitor is answering at http://127.0.0.1:1. Start it with `yardmaster up`.",
    ]);
    expect(out).toEqual([]);
  });

  it("builds the monitor URL from the config's host and port", () => {
    expect(monitorUrl("127.0.0.1", 4317)).toBe("http://127.0.0.1:4317");
    expect(monitorUrl("::1", 4400)).toBe("http://[::1]:4400");
  });
});

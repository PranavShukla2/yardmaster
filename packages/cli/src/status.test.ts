import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAdapter } from "@yardmaster/adapters";
import { parseConfig } from "@yardmaster/core";
import { type RunningMonitor, startMonitor } from "@yardmaster/monitor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitorUrl, runStatus } from "./status.js";

let repo: string | undefined;
let monitor: RunningMonitor | undefined;
let out: string[];
let err: string[];
const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };

beforeEach(() => {
  out = [];
  err = [];
});
afterEach(async () => {
  await monitor?.close();
  monitor = undefined;
  if (repo) rmSync(repo, { recursive: true, force: true });
});

/** A monitor started in-process, with one fake-worker task that has reached needs_review. */
async function monitorWithTask(): Promise<{ url: string; done: string }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-status-")));
  repo = dir;
  const git = "git -c user.name=T -c user.email=t@example.invalid -c commit.gpgsign=false";
  execFileSync("sh", ["-c", `git init -q -b main && ${git} commit -q --allow-empty -m init`], {
    cwd: dir,
  });
  const lines = [{ line: "writing greeting.txt" }, { stream: "stderr" as const, line: "warn: x" }];
  monitor = await startMonitor({
    config: parseConfig({ version: 1, workers: [{ id: "fake", tiers: ["standard"] }] }),
    repoDir: dir,
    dbPath: join(dir, ".yardmaster", "yardmaster.db"),
    adapters: new Map([["fake", new FakeAdapter({ script: { lines } })]]),
    port: 0,
    log: () => undefined,
  });
  const url = monitor.url;
  const created = await fetch(`${url}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Add greeting", spec: "Add it.", acceptance_commands: ["true"] }),
  });
  const { id } = (await created.json()) as { id: string };
  await vi.waitFor(
    async () => {
      const detail = (await (await fetch(`${url}/api/tasks/${id}`)).json()) as {
        task: { status: string };
      };
      expect(detail.task.status).toBe("needs_review");
    },
    { timeout: 10_000, interval: 100 },
  );
  return { url, done: id };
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

    out = [];
    expect(await runStatus({ url, json: false, taskId: done }, io)).toBe(0);
    expect(out[0]).toBe(`${done}  Add greeting`);
    expect(out).toContain("  retries   0 of 2 used on this tier");
    expect(out).toContain("  writing greeting.txt");
    expect(out).toContain("  [stderr] warn: x");

    expect(await runStatus({ url, json: false, taskId: "t_nope" }, io)).toBe(1);
    expect(err).toEqual(["Task t_nope does not exist; check the task id."]);
  });

  it("shows a task's feedback, and only its latest output", async () => {
    const task = {
      id: "t_f",
      title: "Fix it",
      worker: "codex",
      tier: "deep",
      tier_source: "escalation",
      status: "queued",
      attempts: 1,
      budgets: { max_retries: 2 },
      branch: null,
      result_summary: "Retries exhausted.\nLast failure: pnpm test",
      feedback: [
        { attempt: 1, source: "acceptance", message: "pnpm test failed\n  1 test", created_at: "" },
      ],
      updated_at: "2026-12-14T11:59:50.000Z",
    };
    const lines = Array.from({ length: 25 }, (_, i) => ({ stream: "stdout", line: `l${i}` }));
    const fakeFetch = (async (input: string) =>
      Response.json(input.endsWith("/logs") ? { lines, dropped: 5 } : { task })) as typeof fetch;
    const now = () => new Date("2026-12-14T12:00:00.000Z");
    const code = await runStatus({ url: "http://x:1", json: false, taskId: "t_f" }, io, {
      fetch: fakeFetch,
      now,
    });
    expect(code).toBe(0);
    expect(out.slice(0, 13)).toEqual([
      "t_f  Fix it",
      "  status    queued (updated 10s ago)",
      "  worker    codex, tier deep (escalation)",
      "  retries   1 of 2 used on this tier",
      "  summary   Retries exhausted.",
      "            Last failure: pnpm test",
      "",
      "Feedback:",
      "  attempt 1, acceptance:",
      "    pnpm test failed",
      "      1 test",
      "",
      "Output (last 20 of 30 lines):",
    ]);
    expect(out.slice(13)).toEqual(lines.slice(5).map((l) => `  ${l.line}`));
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

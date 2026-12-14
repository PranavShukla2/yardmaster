import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAdapter } from "@yardmaster/adapters";
import { parseConfig } from "@yardmaster/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningMonitor, startMonitor } from "./daemon.js";

let repo: string;
let monitor: RunningMonitor | undefined;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-daemon-")));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
});
afterEach(async () => {
  await monitor?.close();
  monitor = undefined;
  rmSync(repo, { recursive: true, force: true });
});

const config = parseConfig({ version: 1, workers: [{ id: "fake", tiers: ["standard"] }] });
const start = (overrides: Partial<Parameters<typeof startMonitor>[0]> = {}) =>
  startMonitor({
    config,
    repoDir: repo,
    dbPath: join(repo, ".yardmaster", "yardmaster.db"),
    adapters: new Map([
      ["fake", new FakeAdapter({ script: { files: { "greeting.txt": "hello\n" } } })],
    ]),
    port: 0,
    log: () => undefined,
    ...overrides,
  });

// Real git and child processes: seconds each, more on a loaded machine.
describe("startMonitor", { timeout: 30_000 }, () => {
  it("runs a delegated task end to end and merges it on accept", async () => {
    monitor = await start();
    expect(monitor.isolation).toBe("none");
    const api = (path: string, body?: object) =>
      fetch(`${monitor?.url}${path}`, {
        method: body ? "POST" : "GET",
        ...(body
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });

    const created = await api("/api/tasks", {
      title: "Add greeting",
      spec: "Create greeting.txt containing hello.",
      acceptance_commands: ["grep -q hello greeting.txt"],
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    await vi.waitFor(
      async () => {
        const { task } = (await (await api(`/api/tasks/${id}`)).json()) as {
          task: { status: string };
        };
        expect(task.status).toBe("needs_review");
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(await (await api(`/api/tasks/${id}/diff`)).text()).toContain("+hello");

    const accepted = await api(`/api/tasks/${id}/accept`, {});
    expect(await accepted.json()).toMatchObject({ status: "accepted" });
    expect(git("show", "yardmaster-integration:greeting.txt")).toBe("hello\n");
    expect(git("worktree", "list")).not.toContain(id);
    await vi.waitFor(
      async () => {
        const integration = (await (await api("/api/integration")).json()) as { status: string };
        expect(integration).toMatchObject({ status: "passing", task_id: id });
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(git("worktree", "list")).not.toContain("_integration");
    expect(git("branch", "--show-current").trim()).toBe("main");
  });

  it("discards a stray file on reject, so the retry's diff is clean (#120)", async () => {
    // Like OpenCode in #120: the first attempt leaves a stray file and the worker can't delete it.
    const fake = new FakeAdapter({
      script: (_run, index) =>
        index === 0 ? { files: { "greeting.txt": "hello\n", ".noop": "" } } : {},
    });
    monitor = await start({ adapters: new Map([["fake", fake]]) });
    const api = (path: string, body?: object) =>
      fetch(`${monitor?.url}${path}`, {
        method: body ? "POST" : "GET",
        ...(body
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
    const inReview = (id: string, attempts: number) =>
      vi.waitFor(
        async () => {
          const { task } = (await (await api(`/api/tasks/${id}`)).json()) as {
            task: { status: string; attempts: number };
          };
          expect(task).toMatchObject({ status: "needs_review", attempts });
        },
        { timeout: 10_000, interval: 100 },
      );

    const created = await api("/api/tasks", {
      title: "Add greeting",
      spec: "Create greeting.txt containing hello.",
      acceptance_commands: ["grep -q hello greeting.txt"],
    });
    const { id } = (await created.json()) as { id: string };
    await inReview(id, 0);
    expect(await (await api(`/api/tasks/${id}/diff`)).text()).toContain("b/.noop");

    const rejected = await api(`/api/tasks/${id}/reject`, {
      message: "Remove the stray file.",
      discard: [".noop"],
    });
    expect(rejected.status).toBe(200);
    await inReview(id, 1);
    const diff = await (await api(`/api/tasks/${id}/diff`)).text();
    expect(diff).toContain("+hello");
    expect(diff).not.toContain(".noop");
  });

  it("parks a Claude-routed task and verifies what Claude Code submits", async () => {
    const withClaude = parseConfig({
      version: 1,
      workers: [
        { id: "fake", tiers: ["standard"] },
        { id: "claude-opus", tiers: ["deep"] },
      ],
    });
    monitor = await start({ config: withClaude });
    const api = async (path: string, body?: object) =>
      (
        await fetch(`${monitor?.url}${path}`, {
          method: body ? "POST" : "GET",
          ...(body
            ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
            : {}),
        })
      ).json() as Promise<{
        id: string;
        task: { status: string };
        handoff: { worktree_path: string; model: string } | null;
      }>;

    const { id } = await api("/api/tasks", {
      title: "Redesign greeting",
      spec: "Create greeting.txt containing hello.",
      acceptance_commands: ["grep -q hello greeting.txt"],
      tier: "deep",
    });
    const handoff = await vi.waitFor(
      async () => {
        const { handoff } = await api(`/api/tasks/${id}`);
        if (!handoff) throw new Error("not parked yet");
        return handoff;
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(handoff.model).toBe("opus");
    // Stands in for the Claude Code subagent doing the work in the worktree.
    writeFileSync(join(handoff.worktree_path, "greeting.txt"), "hello\n");
    await api(`/api/tasks/${id}/submit`, {});
    await vi.waitFor(
      async () => {
        const { task } = await api(`/api/tasks/${id}`);
        expect(task.status).toBe("needs_review");
      },
      { timeout: 10_000, interval: 100 },
    );
  });

  it("refuses to start outside a git repo or with Docker unavailable", async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-plain-")));
    try {
      await expect(start({ repoDir: plain })).rejects.toThrow(/not a git repository/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    const docker = parseConfig({ version: 1, isolation: { image: "node:24" } });
    await expect(start({ config: docker, dockerAvailable: async () => false })).rejects.toThrow(
      /Docker isn't answering/,
    );
  });
});

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MonitorOptions } from "@yardmaster/monitor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";

let dir: string;
let out: string[];
let err: string[];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-cli-")));
  out = [];
  err = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const io = (extra = {}) => ({
  out: (l: string) => out.push(l),
  err: (l: string) => err.push(l),
  cwd: dir,
  ...extra,
});
const writeConfig = (config: object) =>
  writeFileSync(join(dir, "yardmaster.config.json"), JSON.stringify(config));

describe("yardmaster CLI", () => {
  it("prints help, and refuses unknown or planned commands", async () => {
    expect(await runCli([], io())).toBe(0);
    expect(out.join("\n")).toMatch(/Usage: yardmaster <command>/);
    expect(await runCli(["frobnicate"], io())).toBe(2);
    expect(err.at(-1)).toMatch(/Unknown command "frobnicate"/);
    expect(await runCli(["status", "--bogus"], io())).toBe(2);
    expect(await runCli(["status", "t_a", "t_b"], io())).toBe(2);
    expect(await runCli(["init", "--bogus"], io())).toBe(2);
    expect(await runCli(["doctor", "--bogus"], io())).toBe(2);
  });

  it("up starts the monitor with resolved paths and stops on signal", async () => {
    writeConfig({
      version: 1,
      workers: [
        { id: "fake" },
        { id: "antigravity", model: "gemini-4-hydrogen-low" },
        { id: "gemini" },
        { id: "claude-opus", tiers: ["deep"] },
      ],
    });
    const close = vi.fn(async () => undefined);
    let seen: MonitorOptions | undefined;
    const code = await runCli(
      ["up", "--concurrency", "3"],
      io({
        start: async (options: MonitorOptions) => {
          seen = options;
          return { url: "http://127.0.0.1:4317", isolation: "none" as const, close };
        },
        untilStopped: async () => undefined,
      }),
    );
    expect(code).toBe(0);
    expect(seen).toMatchObject({
      repoDir: dir,
      dbPath: join(dir, ".yardmaster", "yardmaster.db"),
      concurrency: 3,
    });
    expect([...(seen?.adapters.keys() ?? [])]).toEqual(["fake", "antigravity"]);
    expect(err).toContain(
      '[yardmaster] worker "gemini" has no adapter in this version; its tasks will fail.',
    );
    expect(out[0]).toBe("Yardmaster monitor listening on http://127.0.0.1:4317 (Ctrl-C to stop).");
    expect(out[1]).toBe("Dashboard: http://127.0.0.1:4317/");
    expect(close).toHaveBeenCalledOnce();
  });

  it("status asks the monitor in the config, and needs a config", async () => {
    expect(await runCli(["status"], io())).toBe(1);
    expect(err.at(-1)).toMatch(/yardmaster init/);
    writeConfig({ version: 1, monitor: { port: 4400 } });
    const asked: string[] = [];
    const fetch = (async (input: string) => {
      asked.push(input);
      return Response.json(input.endsWith("/api/tasks") ? [] : { status: "unknown", branch: "b" });
    }) as typeof globalThis.fetch;
    expect(await runCli(["status"], io({ status: { fetch } }))).toBe(0);
    expect(asked.sort()).toEqual([
      "http://127.0.0.1:4400/api/integration",
      "http://127.0.0.1:4400/api/tasks",
    ]);
    expect(out[0]).toBe("No tasks yet. Delegate one from Claude Code with delegate_task.");
  });

  it("up reports config, option and startup errors with a next step", async () => {
    expect(await runCli(["up"], io())).toBe(1);
    expect(err.at(-1)).toMatch(/yardmaster init/);
    writeConfig({ version: 1 });
    expect(await runCli(["up", "--concurrency", "0"], io())).toBe(2);
    expect(await runCli(["up", "--nope"], io())).toBe(2);
    const failing = io({
      start: async () => {
        throw new Error("port 4317 is in use");
      },
    });
    expect(await runCli(["up"], failing)).toBe(1);
    expect(err.at(-1)).toBe("Couldn't start the monitor: port 4317 is in use");
  });
});

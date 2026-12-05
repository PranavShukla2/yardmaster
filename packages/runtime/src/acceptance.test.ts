import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAcceptance } from "./acceptance.js";
import { type CommandExecutor, type ExecOptions, HostExecutor } from "./executor.js";

let cwd: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-acc-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const host = new HostExecutor();
const base = { commandTimeoutS: 10, totalTimeoutS: 30 };

describe("runAcceptance", () => {
  it("passes when every command exits 0", async () => {
    const result = await runAcceptance(host, { ...base, cwd, commands: ["true", "echo ok"] });
    expect(result.passed).toBe(true);
    expect(result.feedback).toBeNull();
    expect(result.results.map((r) => [r.command, r.exitCode, r.outputTail])).toEqual([
      ["true", 0, ""],
      ["echo ok", 0, "ok"],
    ]);
  });

  it("stops at the first failure and turns it into feedback", async () => {
    const result = await runAcceptance(host, {
      ...base,
      cwd,
      commands: ["echo building", "echo 'FAIL src/a.test.ts' >&2; exit 1", "echo never"],
    });
    expect(result.passed).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.feedback).toBe(
      "Acceptance command `echo 'FAIL src/a.test.ts' >&2; exit 1` exited with code 1. Fix the cause and keep every acceptance command passing.\nLast output:\nFAIL src/a.test.ts",
    );
  });

  it("redacts secrets in live lines, the tail and the feedback", async () => {
    const live: string[] = [];
    const secret = `sk-ant-api03-${"x".repeat(40)}`;
    const result = await runAcceptance(host, {
      ...base,
      cwd,
      commands: [`echo "auth failed for ${secret}"; exit 1`],
      onLine: (_c, _s, line) => live.push(line),
    });
    expect(live).toEqual(["auth failed for [REDACTED]"]);
    expect(result.results[0]?.outputTail).not.toContain(secret);
    expect(result.feedback).not.toContain(secret);
  });

  it("keeps only the last tailLines lines", async () => {
    const result = await runAcceptance(host, {
      ...base,
      cwd,
      commands: ["for i in 1 2 3 4 5; do echo line$i; done"],
      tailLines: 2,
    });
    expect(result.results[0]?.outputTail).toBe("line4\nline5");
  });

  it("reports a timed-out command", async () => {
    const result = await runAcceptance(host, {
      cwd,
      commands: ["sleep 30"],
      commandTimeoutS: 0.3,
      totalTimeoutS: 30,
    });
    expect(result.passed).toBe(false);
    expect(result.results[0]).toMatchObject({ exitCode: null, timedOut: true });
    expect(result.feedback).toMatch(/`sleep 30` timed out\.[\s\S]*\(no output\)/);
  });

  it("gives later commands only the remaining total time, and fails when none is left", async () => {
    const timeouts: number[] = [];
    let clock = 0;
    const fake: CommandExecutor = {
      isolation: "none",
      async exec(_command: string, options: ExecOptions) {
        timeouts.push(options.timeoutMs);
        clock += 6_000;
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, durationMs: 6_000 };
      },
    };
    const realNow = Date.now;
    const start = realNow();
    Date.now = () => start + clock;
    try {
      const result = await runAcceptance(fake, {
        cwd,
        commands: ["a", "b", "c"],
        commandTimeoutS: 10,
        totalTimeoutS: 12,
      });
      expect(timeouts).toEqual([10_000, 6_000]);
      expect(result.passed).toBe(false);
      expect(result.results.map((r) => r.timedOut)).toEqual([false, false, true]);
    } finally {
      Date.now = realNow;
    }
  });

  it("explains an out-of-memory kill", async () => {
    const oom: CommandExecutor = {
      isolation: "container",
      exec: async () => ({
        exitCode: null,
        signal: "SIGKILL",
        timedOut: false,
        aborted: false,
        oomKilled: true,
        durationMs: 5,
      }),
    };
    const result = await runAcceptance(oom, { ...base, cwd, commands: ["pnpm test"] });
    expect(result.results[0]?.oomKilled).toBe(true);
    expect(result.feedback).toMatch(/`pnpm test` ran out of memory \(raise budgets\.mem_mb/);
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const result = await runAcceptance(host, {
      ...base,
      cwd,
      commands: ["sleep 30", "echo never"],
      signal: controller.signal,
    });
    expect(result.passed).toBe(false);
    expect(result.results).toHaveLength(1);
    expect(result.feedback).toMatch(/was stopped/);
  });
});

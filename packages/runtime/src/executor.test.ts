import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostExecutor, safeEnv } from "./executor.js";

let cwd: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-exec-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const host = new HostExecutor();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("safeEnv", () => {
  it("passes an allowlist through and drops everything else", () => {
    process.env["YARDMASTER_TEST_SECRET"] = "s3cret";
    try {
      const env = safeEnv({ EXTRA: "1" });
      expect(env["PATH"]).toBe(process.env["PATH"]);
      expect(env["CI"]).toBe("1");
      expect(env["EXTRA"]).toBe("1");
      expect(env["YARDMASTER_TEST_SECRET"]).toBeUndefined();
    } finally {
      delete process.env["YARDMASTER_TEST_SECRET"];
    }
  });
});

describe("HostExecutor", () => {
  it("reports no isolation", () => {
    expect(host.isolation).toBe("none");
  });

  it("runs in cwd, streams lines from both streams, and returns the exit code", async () => {
    const lines: string[] = [];
    const result = await host.exec("pwd; echo oops >&2; exit 3", {
      cwd,
      timeoutMs: 5_000,
      onLine: (stream, line) => lines.push(`${stream}:${line}`),
    });
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, aborted: false });
    expect(lines).toContain(`stdout:${cwd}`);
    expect(lines).toContain("stderr:oops");
  });

  it("does not leak the parent environment to the command", async () => {
    process.env["ANTHROPIC_API_KEY"] = "should-not-leak";
    const lines: string[] = [];
    try {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, expanded by /bin/sh
      await host.exec('echo "key=${ANTHROPIC_API_KEY:-unset}"', {
        cwd,
        timeoutMs: 5_000,
        onLine: (_s, l) => lines.push(l),
      });
    } finally {
      delete process.env["ANTHROPIC_API_KEY"];
    }
    expect(lines).toEqual(["key=unset"]);
  });

  it("kills the whole process group on timeout, grandchildren included", async () => {
    const lines: string[] = [];
    const result = await host.exec("sleep 30 & echo $!; wait", {
      cwd,
      timeoutMs: 300,
      onLine: (_s, l) => lines.push(l),
    });
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    const grandchild = Number(lines[0]);
    await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(grandchild)).toBe(false);
  });

  it("stops on abort, including an already-aborted signal", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    expect(
      await host.exec("sleep 30", { cwd, timeoutMs: 10_000, signal: controller.signal }),
    ).toMatchObject({
      aborted: true,
      timedOut: false,
      exitCode: null,
    });
    expect(
      await host.exec("sleep 30", { cwd, timeoutMs: 10_000, signal: AbortSignal.abort() }),
    ).toMatchObject({ aborted: true });
  });

  it("rejects with a clear message when the working directory is missing", async () => {
    await expect(
      host.exec("true", { cwd: join(cwd, "missing"), timeoutMs: 1_000 }),
    ).rejects.toThrow(/Could not start \/bin\/sh/);
  });
});

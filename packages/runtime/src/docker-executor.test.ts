import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildRunArgs,
  DockerExecutor,
  type DockerLimits,
  wasOomKilled,
} from "./docker-executor.js";

const limits: DockerLimits = { image: "alpine:3.21", memMb: 256, cpus: 1 };

describe("buildRunArgs", () => {
  const args = buildRunArgs("yardmaster-x", "pnpm test", "/repo/wt", limits, { TOKEN_FREE: "1" });
  const flag = (name: string) => args[args.indexOf(name) + 1];

  it("caps memory without extra swap, CPU and processes", () => {
    expect(flag("--memory")).toBe("256m");
    expect(flag("--memory-swap")).toBe("256m");
    expect(flag("--cpus")).toBe("1");
    expect(flag("--pids-limit")).toBe("512");
  });

  it("sandboxes by default: no network, read-only root, no capabilities", () => {
    expect(flag("--network")).toBe("none");
    expect(args).toContain("--read-only");
    expect(flag("--cap-drop")).toBe("ALL");
    expect(flag("--security-opt")).toBe("no-new-privileges");
    expect(flag("--tmpfs")).toBe("/tmp:rw,nosuid,size=512m");
  });

  it("mounts only the worktree, at /work", () => {
    expect(args.filter((a) => a === "--volume")).toHaveLength(1);
    expect(flag("--volume")).toBe("/repo/wt:/work:rw");
    expect(flag("--workdir")).toBe("/work");
  });

  it("passes only explicit env vars, and the command as one argument", () => {
    const envs = args.flatMap((a, i) => (a === "--env" ? [args[i + 1]] : []));
    expect(envs).toEqual(["CI=1", "HOME=/tmp", "TOKEN_FREE=1"]);
    expect(args.slice(-4)).toEqual(["alpine:3.21", "/bin/sh", "-c", "pnpm test"]);
  });

  it("honours overrides", () => {
    const custom = buildRunArgs("n", "x", "/w", {
      ...limits,
      network: "bridge",
      pidsLimit: 64,
      user: "501:20",
    });
    expect(custom[custom.indexOf("--network") + 1]).toBe("bridge");
    expect(custom[custom.indexOf("--pids-limit") + 1]).toBe("64");
    expect(custom[custom.indexOf("--user") + 1]).toBe("501:20");
  });
});

describe("wasOomKilled", () => {
  const base = { flagged: false, exitCode: 0, timedOut: false, aborted: false };
  it.each([
    ["Docker flagged it", { ...base, flagged: true, exitCode: null }, true],
    ["a child was SIGKILLed that we didn't kill", { ...base, exitCode: 137 }, true],
    ["we killed it on timeout", { ...base, exitCode: 137, timedOut: true }, false],
    ["we killed it on abort", { ...base, exitCode: 137, aborted: true }, false],
    ["an ordinary failure", { ...base, exitCode: 1 }, false],
    ["success", base, false],
  ])("%s → %s", (_label, run, expected) => {
    expect(wasOomKilled(run)).toBe(expected);
  });
});

const dockerUp = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!dockerUp)
  console.warn("Skipping DockerExecutor integration tests: the Docker daemon isn't reachable.");

describe.skipIf(!dockerUp)("DockerExecutor (integration)", () => {
  let cwd: string;
  const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  const executor = new DockerExecutor({ ...limits, user });

  beforeAll(() => {
    execFileSync("docker", ["pull", "--quiet", limits.image], { stdio: "ignore" });
  }, 120_000);
  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-docker-")));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it("reports container isolation", () => {
    expect(executor.isolation).toBe("container");
  });

  it("runs in /work, writes through to the worktree, and returns the exit code", async () => {
    const lines: string[] = [];
    const result = await executor.exec("pwd; echo hi > out.txt; exit 4", {
      cwd,
      timeoutMs: 30_000,
      onLine: (_s, l) => lines.push(l),
    });
    expect(result).toMatchObject({ exitCode: 4, timedOut: false, oomKilled: false });
    expect(lines).toEqual(["/work"]);
    expect(readFileSync(join(cwd, "out.txt"), "utf8")).toBe("hi\n");
  }, 60_000);

  it("blocks writes outside the worktree and network access", async () => {
    const roots = await executor.exec("touch /etc/evil", { cwd, timeoutMs: 30_000 });
    expect(roots.exitCode).not.toBe(0);
    const net = await executor.exec("wget -q -T 3 -O /dev/null http://1.1.1.1", {
      cwd,
      timeoutMs: 30_000,
    });
    expect(net.exitCode).not.toBe(0);
  }, 60_000);

  it("does not leak the host environment", async () => {
    process.env["ANTHROPIC_API_KEY"] = "should-not-leak";
    const lines: string[] = [];
    try {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, expanded in the container
      await executor.exec('echo "${ANTHROPIC_API_KEY:-unset}"', {
        cwd,
        timeoutMs: 30_000,
        onLine: (_s, l) => lines.push(l),
      });
    } finally {
      delete process.env["ANTHROPIC_API_KEY"];
    }
    expect(lines).toEqual(["unset"]);
  }, 60_000);

  it("kills and removes the container on timeout", async () => {
    const result = await executor.exec("sleep 60", { cwd, timeoutMs: 1_500 });
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    const left = execFileSync("docker", ["ps", "-aq", "--filter", "label=yardmaster=1"], {
      encoding: "utf8",
    });
    expect(left.trim()).toBe("");
  }, 60_000);

  it("reports an out-of-memory kill, including when the killed process is a child", async () => {
    const small = new DockerExecutor({ ...limits, memMb: 32, user });
    // tail buffers everything while waiting for a newline that never comes.
    const result = await small.exec("head -c 512m /dev/zero | tail", { cwd, timeoutMs: 30_000 });
    expect(result).toMatchObject({ oomKilled: true, exitCode: null });
  }, 60_000);

  it("does not report OOM for an ordinary non-zero exit", async () => {
    const result = await executor.exec("exit 1", { cwd, timeoutMs: 30_000 });
    expect(result).toMatchObject({ oomKilled: false, exitCode: 1 });
  }, 60_000);
});

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskRun, WorkerEvent } from "../adapter.js";
import type { CliInvocation, QuickResult } from "../cli-process.js";
import { CodexAdapter } from "./codex-adapter.js";

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8").trimEnd();

const task: TaskRun = {
  taskId: "t1",
  cwd: "/work/tree",
  prompt: "Fix it; $(rm -rf ~) stays text",
  timeoutS: 90,
};

/** A runCli stand-in that records the invocation and replays recorded output. */
function replay(stdout: string, stderr: string, code: number | null) {
  const calls: CliInvocation[] = [];
  async function* fake(invocation: CliInvocation): AsyncIterable<WorkerEvent> {
    calls.push(invocation);
    for (const line of stdout ? stdout.split("\n") : []) {
      yield { type: "log", stream: "stdout", line };
    }
    for (const line of stderr ? stderr.split("\n") : []) {
      yield { type: "log", stream: "stderr", line };
    }
    yield { type: "exit", code, signal: code === null ? "SIGTERM" : null };
  }
  return { calls, fake };
}

async function collect(events: AsyncIterable<WorkerEvent>): Promise<WorkerEvent[]> {
  const all: WorkerEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

const never = new AbortController().signal;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("CodexAdapter.run", () => {
  it("runs codex exec sandboxed to the worktree, with the prompt only on stdin", async () => {
    const { calls, fake } = replay("", "", 0);
    await collect(new CodexAdapter({ runCli: fake }).run(task, never));
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.command).toBe("codex");
    // No argument contains a space, so the expected list can be written as one line.
    const expected = `exec --sandbox workspace-write -c sandbox_workspace_write.exclude_slash_tmp=true
      -c sandbox_workspace_write.exclude_tmpdir_env_var=true -c approval_policy="never"
      --ephemeral --json --color never -C /work/tree -`;
    expect(call?.args).toEqual(expected.split(/\s+/));
    expect(call?.args.join(" ")).not.toContain("rm -rf");
    expect(call?.stdin).toBe(task.prompt);
    expect(call?.cwd).toBe("/work/tree");
    expect(call?.timeoutMs).toBe(90_000);
  });

  it("passes the configured model with -m", async () => {
    const { calls, fake } = replay("", "", 0);
    const adapter = new CodexAdapter({ worker: { model: "gpt-6-luna" }, runCli: fake });
    await collect(adapter.run(task, never));
    expect(calls[0]?.args.slice(-5)).toEqual(["-m", "gpt-6-luna", "-C", "/work/tree", "-"]);
  });

  it("keeps API keys out of the environment and CODEX_HOME in", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test-not-real");
    vi.stubEnv("CODEX_API_KEY", "sk-test-not-real");
    vi.stubEnv("CODEX_HOME", "/custom/codex");
    const { calls, fake } = replay("", "", 0);
    await collect(new CodexAdapter({ runCli: fake }).run(task, never));
    expect(calls[0]?.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(calls[0]?.env).not.toHaveProperty("CODEX_API_KEY");
    expect(calls[0]?.env?.["CODEX_HOME"]).toBe("/custom/codex");
  });

  it("renders a recorded success as readable lines and exits 0", async () => {
    const { fake } = replay(fixture("exec-success.jsonl"), "", 0);
    const events = await collect(new CodexAdapter({ runCli: fake }).run(task, never));
    const lines = events.flatMap((e) => (e.type === "log" ? [e.line] : []));
    expect(lines).toContain("$ ls missing-dir");
    expect(lines).toContain("  (exit 1)");
    expect(lines.at(-1)).toBe("tokens: 22868 in (20282 cached), 189 out");
    expect(lines.some((l) => l.startsWith("{"))).toBe(false);
    expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
  });

  it("keeps stderr as-is and passes failing and killed exits through", async () => {
    const notLoggedIn = replay("", fixture("exec-not-logged-in.stderr.txt"), 1);
    const failed = await collect(new CodexAdapter({ runCli: notLoggedIn.fake }).run(task, never));
    expect(failed).toEqual([
      {
        type: "log",
        stream: "stderr",
        line: "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.",
      },
      { type: "exit", code: 1, signal: null },
    ]);

    const killed = replay("", "", null);
    const events = await collect(new CodexAdapter({ runCli: killed.fake }).run(task, never));
    expect(events.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGTERM" });
  });

  it("never reports success for a failed turn", async () => {
    const { fake } = replay(fixture("exec-unsupported-model.jsonl"), "", 0);
    const events = await collect(new CodexAdapter({ runCli: fake }).run(task, never));
    expect(events.at(-1)).toEqual({ type: "exit", code: 1, signal: null });
  });
});

describe("CodexAdapter.detect", () => {
  function quick(answers: Record<string, QuickResult>) {
    const calls: string[][] = [];
    const fake = async (_command: string, args: readonly string[]): Promise<QuickResult> => {
      calls.push([...args]);
      return answers[args.join(" ")] ?? { code: 2, stdout: "", stderr: "" };
    };
    return { calls, fake };
  }
  const version: QuickResult = { code: 0, stdout: "codex-cli 0.177.4", stderr: "" };

  it("reports a ChatGPT login using only --version and login status", async () => {
    const { calls, fake } = quick({
      "--version": version,
      "login status": { code: 0, stdout: "", stderr: fixture("login-status-chatgpt.stderr.txt") },
    });
    const health = await new CodexAdapter({ runQuick: fake }).detect();
    expect(health).toEqual({ installed: true, version: "0.177.4", authenticated: true });
    expect(calls).toEqual([["--version"], ["login", "status"]]);
  });

  it("says how to sign in when Codex isn't logged in", async () => {
    const { fake } = quick({
      "--version": version,
      "login status": {
        code: 1,
        stdout: "",
        stderr: fixture("login-status-not-logged-in.stderr.txt"),
      },
    });
    const health = await new CodexAdapter({ runQuick: fake }).detect();
    expect(health).toMatchObject({ installed: true, authenticated: false });
    expect(health.hint).toContain("Sign in with ChatGPT");
  });

  it("refuses an API-key login, which would bill per token", async () => {
    const apiKey = { code: 0, stdout: "", stderr: "Logged in using an API key - sk-***" };
    const { fake } = quick({ "--version": version, "login status": apiKey });
    const health = await new CodexAdapter({ runQuick: fake }).detect();
    expect(health.authenticated).toBe(false);
    expect(health.hint).toMatch(/billed per token.*codex logout/);
  });

  it("explains a missing CLI and an unreadable login status", async () => {
    const missing = quick({ "--version": { code: 127, stdout: "", stderr: "" } });
    const none = await new CodexAdapter({ runQuick: missing.fake }).detect();
    expect(none).toMatchObject({ installed: false, version: null, authenticated: false });
    expect(none.hint).toContain("npm install -g @openai/codex");
    expect(missing.calls).toEqual([["--version"]]);

    const odd = quick({
      "--version": version,
      "login status": { code: 3, stdout: "", stderr: "" },
    });
    const health = await new CodexAdapter({ runQuick: odd.fake }).detect();
    expect(health.authenticated).toBe("unknown");
  });
});

describe("CodexAdapter.classifyFailure", () => {
  const adapter = new CodexAdapter();

  it("classifies recorded auth failures", () => {
    expect(adapter.classifyFailure(fixture("exec-not-logged-in.stderr.txt"), 1)).toBe("auth");
    expect(
      adapter.classifyFailure("Your access token could not be refreshed. Please sign in again.", 1),
    ).toBe("auth");
  });

  it("classifies usage-limit messages from the binary as quota", () => {
    for (const message of [
      "You've hit your usage limit. Upgrade to Plus to continue using Codex",
      "Usage limit reached. You've reached your usage limit.",
      "Your workspace is out of credits. Add credits to continue.",
      "Quota exceeded. Check your plan and billing details.",
      "exceeded retry limit, last status: 429 Too Many Requests",
    ]) {
      expect(adapter.classifyFailure(message, 1)).toBe("quota");
    }
  });

  it("classifies panics as crashes, kills as timeouts, and the rest as unknown", () => {
    expect(adapter.classifyFailure("thread 'main' panicked at src/main.rs", 101)).toBe("crash");
    expect(adapter.classifyFailure("", null)).toBe("timeout");
    expect(adapter.classifyFailure(fixture("exec-unsupported-model.jsonl"), 1)).toBe("unknown");
  });
});

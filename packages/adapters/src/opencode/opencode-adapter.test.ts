import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskRun, WorkerEvent } from "../adapter.js";
import type { CliInvocation, QuickResult } from "../cli-process.js";
import {
  EXAMPLE_FREE_MODEL,
  OpenCodeAdapter,
  openCodeInvocation,
  openCodeSessionConfig,
} from "./opencode-adapter.js";

const task: TaskRun = {
  taskId: "t1",
  cwd: "/home/user/task-worktree",
  prompt: "Add a README. $(rm -rf ~)",
  timeoutS: 90,
};
const never = new AbortController().signal;

function fixture(name: string): string[] {
  const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  return text.split("\n").filter((line) => line !== "");
}

/** A runner that replays recorded stdout/stderr and an exit code, capturing the invocation. */
function replay(stdout: string[], stderr: string[], code: number | null) {
  const calls: CliInvocation[] = [];
  async function* runner(invocation: CliInvocation): AsyncIterable<WorkerEvent> {
    calls.push(invocation);
    for (const line of stdout) yield { type: "log", stream: "stdout", line };
    for (const line of stderr) yield { type: "log", stream: "stderr", line };
    yield { type: "exit", code, signal: code === null ? "SIGTERM" : null };
  }
  return { calls, runner };
}

async function collect(events: AsyncIterable<WorkerEvent>): Promise<WorkerEvent[]> {
  const all: WorkerEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("openCodeInvocation", () => {
  it("runs `opencode run` headless with the agent, model and JSON output, prompt on stdin", () => {
    const invocation = openCodeInvocation(task, EXAMPLE_FREE_MODEL);
    expect(invocation).toMatchObject({
      command: "opencode",
      args: [
        "run",
        "--pure",
        "--agent",
        "yardmaster",
        "--model",
        EXAMPLE_FREE_MODEL,
        "--format",
        "json",
        "--print-logs",
        "--log-level",
        "ERROR",
      ],
      cwd: task.cwd,
      stdin: task.prompt,
      timeoutMs: 90_000,
    });
    expect(invocation.args).not.toContain("--auto");
    expect(invocation.args).not.toContain(task.prompt);
  });

  it("passes the session config by env and leaves provider keys out", () => {
    vi.stubEnv("XDG_DATA_HOME", "/home/user/.data");
    vi.stubEnv("OPENAI_API_KEY", "sk-should-not-pass");
    const env = openCodeInvocation(task, EXAMPLE_FREE_MODEL).env ?? {};
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    expect(env["OPENCODE_DISABLE_AUTOUPDATE"]).toBe("1");
    expect(env["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"]).toBe("1");
    expect(JSON.parse(env["OPENCODE_CONFIG_CONTENT"] ?? "")).toEqual(
      openCodeSessionConfig("/home/user/.data"),
    );
  });

  it("falls back to ~/.local/share for OpenCode's data dir", () => {
    vi.stubEnv("XDG_DATA_HOME", undefined);
    vi.stubEnv("HOME", "/home/user");
    const env = openCodeInvocation(task, EXAMPLE_FREE_MODEL).env ?? {};
    expect(env["OPENCODE_CONFIG_CONTENT"]).toContain(
      "/home/user/.local/share/opencode/tool-output/*",
    );
  });
});

describe("openCodeSessionConfig", () => {
  it("lets the agent read, search and edit, and denies the shell and every outside path", () => {
    const config = openCodeSessionConfig("/home/user/.local/share");
    expect(config).toMatchObject({ autoupdate: false, share: "disabled" });
    expect(config["agent"]).toEqual({
      yardmaster: {
        mode: "primary",
        description: "Yardmaster worker: edits files inside the task worktree only.",
        permission: {
          "*": "deny",
          read: { "*": "allow", "*.env": "deny", "*.env.*": "deny", "*.env.example": "allow" },
          edit: "allow",
          glob: "allow",
          grep: "allow",
          todowrite: "allow",
          bash: "deny",
          task: "deny",
          webfetch: "deny",
          websearch: "deny",
          skill: "deny",
          question: "deny",
          doom_loop: "deny",
          external_directory: {
            "*": "deny",
            "/home/user/.local/share/opencode/tool-output/*": "deny",
          },
        },
      },
    });
  });
});

describe("OpenCodeAdapter.run", () => {
  it("renders a recorded run and keeps its exit code", async () => {
    const { calls, runner } = replay(fixture("confined-run.jsonl"), [], 0);
    const adapter = new OpenCodeAdapter({ model: EXAMPLE_FREE_MODEL }, { runner });
    const events = await collect(adapter.run(task, never));
    expect(calls).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "log",
      stream: "stdout",
      line: "[write] completed: inside.txt",
    });
    expect(events.filter((e) => e.type === "log")).toHaveLength(5);
    expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
  });

  it("passes stderr through and reports a failed run's exit code", async () => {
    const { runner } = replay(
      fixture("provider-not-logged-in.jsonl"),
      fixture("provider-not-logged-in.stderr.txt"),
      1,
    );
    const adapter = new OpenCodeAdapter({ model: "openai/gpt-5.4-mini" }, { runner });
    const events = await collect(adapter.run(task, never));
    expect(events).toContainEqual({
      type: "log",
      stream: "stdout",
      line: "error: UnknownError: Unexpected server error. Check server logs for details.",
    });
    const stderr = events.find((e) => e.type === "log" && e.stream === "stderr");
    expect(stderr).toMatchObject({ line: expect.stringContaining("ProviderModelNotFoundError") });
    expect(events.at(-1)).toEqual({ type: "exit", code: 1, signal: null });
  });

  it("keeps a killed run's null exit code", async () => {
    const { runner } = replay([], [], null);
    const adapter = new OpenCodeAdapter({ model: EXAMPLE_FREE_MODEL }, { runner });
    const events = await collect(adapter.run(task, never));
    expect(events.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGTERM" });
  });

  it("fails fast without a model and never starts the CLI", async () => {
    const { calls, runner } = replay([], [], 0);
    const adapter = new OpenCodeAdapter({}, { runner });
    const events = await collect(adapter.run(task, never));
    expect(calls).toHaveLength(0);
    expect(events).toEqual([
      {
        type: "log",
        stream: "stderr",
        line: expect.stringContaining(`OpenCode needs a model: set "model"`),
      },
      { type: "exit", code: 2, signal: null },
    ]);
  });
});

describe("OpenCodeAdapter.detect", () => {
  const modelsList = ["opencode/big-pickle", EXAMPLE_FREE_MODEL, "opencode/hy4-flash-free"];

  function quickFrom(answers: Record<string, QuickResult>) {
    const calls: string[][] = [];
    const quick = async (_command: string, args: readonly string[]) => {
      calls.push([...args]);
      return answers[args.join(" ")] ?? { code: 127, stdout: "", stderr: "not found" };
    };
    return { calls, quick };
  }
  const version = { code: 0, stdout: "1.19.6", stderr: "" };

  it("reports a missing CLI", async () => {
    const { quick } = quickFrom({});
    const health = await new OpenCodeAdapter({ model: EXAMPLE_FREE_MODEL }, { quick }).detect();
    expect(health).toMatchObject({ installed: false, version: null, authenticated: "unknown" });
    expect(health.hint).toContain("Install OpenCode");
  });

  it("names a free model to configure when the worker has none", async () => {
    const { calls, quick } = quickFrom({ "--version": version });
    const health = await new OpenCodeAdapter({}, { quick }).detect();
    expect(health).toMatchObject({ installed: true, version: "1.19.6", authenticated: "unknown" });
    expect(health.hint).toContain(EXAMPLE_FREE_MODEL);
    expect(health.hint).toContain("yardmaster.config.json");
    expect(calls).toEqual([["--version"]]);
  });

  it("accepts a listed free model without hints", async () => {
    const { calls, quick } = quickFrom({
      "--version": version,
      "models opencode --pure": { code: 0, stdout: modelsList.join("\n"), stderr: "" },
    });
    const health = await new OpenCodeAdapter({ model: EXAMPLE_FREE_MODEL }, { quick }).detect();
    expect(health).toEqual({ installed: true, version: "1.19.6", authenticated: true });
    expect(calls).toContainEqual(["models", "opencode", "--pure"]);
  });

  it("lists today's free models when the configured one is gone", async () => {
    const { quick } = quickFrom({
      "--version": version,
      "models opencode --pure": { code: 0, stdout: modelsList.join("\n"), stderr: "" },
    });
    const adapter = new OpenCodeAdapter({ model: "opencode/retired-free" }, { quick });
    const health = await adapter.detect();
    expect(health.hint).toBe(
      `OpenCode doesn't offer "opencode/retired-free". Free models now: ${EXAMPLE_FREE_MODEL}, opencode/hy4-flash-free.`,
    );
  });

  it("reports a provider OpenCode can't use as not logged in", async () => {
    const { quick } = quickFrom({
      "--version": version,
      "models openai --pure": { code: 1, stdout: "", stderr: "Error: Provider not found: openai" },
    });
    const health = await new OpenCodeAdapter({ model: "openai/gpt-5.4-mini" }, { quick }).detect();
    expect(health).toMatchObject({ installed: true, authenticated: false });
    expect(health.hint).toContain("opencode auth login");
  });

  it("warns that a non-free model may be billed", async () => {
    const { quick } = quickFrom({
      "--version": version,
      "models opencode --pure": { code: 0, stdout: modelsList.join("\n"), stderr: "" },
    });
    const health = await new OpenCodeAdapter({ model: "opencode/big-pickle" }, { quick }).detect();
    expect(health.hint).toContain("may bill per token");
  });
});

describe("OpenCodeAdapter.classifyFailure", () => {
  const adapter = new OpenCodeAdapter({ model: EXAMPLE_FREE_MODEL });

  it("treats a killed run as a timeout", () => {
    expect(adapter.classifyFailure("anything", null)).toBe("timeout");
  });

  it("recognises OpenCode's quota and rate-limit messages", () => {
    for (const output of [
      'APIError: {"type":"error","error":{"type":"FreeUsageLimitError"}}',
      "Free limit reached",
      "Quota exceeded. Check your plan and billing details.",
      "Too Many Requests",
      "rate limit exceeded",
    ]) {
      expect(adapter.classifyFailure(output, 1)).toBe("quota");
    }
  });

  it("recognises auth failures", () => {
    for (const output of [
      "ProviderAuthError: OpenAI API key is missing.",
      "Unauthorized: request was blocked by a gateway or proxy. Your authentication token may be missing or expired — try running `opencode auth login <your provider URL>` to re-authenticate.",
      'Failed to initialize provider "openai". Check credentials and configuration.',
    ]) {
      expect(adapter.classifyFailure(output, 1)).toBe("auth");
    }
  });

  it("leaves a missing model as unknown (the output tail says why)", () => {
    const output = fixture("provider-not-logged-in.stderr.txt").join("\n");
    expect(adapter.classifyFailure(output, 1)).toBe("unknown");
  });
});

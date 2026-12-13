import { describe, expect, it } from "vitest";
import type { WorkerEvent } from "./adapter.js";
import { runCli, runQuick, workerEnv } from "./cli-process.js";

async function collect(events: AsyncIterable<WorkerEvent>): Promise<WorkerEvent[]> {
  const all: WorkerEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

const node = process.execPath;
const script = (code: string) => ["-e", code];
const never = new AbortController().signal;

describe("runCli", () => {
  it("streams stdout and stderr lines, then exactly one exit", async () => {
    const events = await collect(
      runCli(
        {
          command: node,
          args: script("console.log('a\\nb'); console.error('oops'); process.exit(3)"),
          cwd: process.cwd(),
          timeoutMs: 10_000,
        },
        never,
      ),
    );
    expect(events.filter((e) => e.type === "log")).toEqual(
      expect.arrayContaining([
        { type: "log", stream: "stdout", line: "a" },
        { type: "log", stream: "stdout", line: "b" },
        { type: "log", stream: "stderr", line: "oops" },
      ]),
    );
    expect(events.at(-1)).toEqual({ type: "exit", code: 3, signal: null });
    expect(events.filter((e) => e.type === "exit")).toHaveLength(1);
  });

  it("passes the prompt on stdin without a shell", async () => {
    const prompt = "$(touch /tmp/never) `rm -rf ~` ; echo hi";
    const events = await collect(
      runCli(
        {
          command: node,
          args: script("process.stdin.on('data', d => process.stdout.write(d))"),
          cwd: process.cwd(),
          stdin: prompt,
          timeoutMs: 10_000,
        },
        never,
      ),
    );
    expect(events[0]).toEqual({ type: "log", stream: "stdout", line: prompt });
  });

  it("kills the process group on timeout and on abort, ending with a null exit code", async () => {
    const hang = script("setInterval(() => {}, 1000)");
    const timedOut = await collect(
      runCli({ command: node, args: hang, cwd: process.cwd(), timeoutMs: 200 }, never),
    );
    expect(timedOut.at(-1)).toMatchObject({ type: "exit", code: null });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const aborted = await collect(
      runCli(
        { command: node, args: hang, cwd: process.cwd(), timeoutMs: 60_000 },
        controller.signal,
      ),
    );
    expect(aborted.at(-1)).toMatchObject({ type: "exit", code: null });
  });

  it("explains a missing binary and exits 127", async () => {
    const events = await collect(
      runCli(
        { command: "yardmaster-no-such-cli", args: [], cwd: process.cwd(), timeoutMs: 5_000 },
        never,
      ),
    );
    expect(events[0]).toMatchObject({
      stream: "stderr",
      line: expect.stringMatching(/not found on PATH/),
    });
    expect(events.at(-1)).toEqual({ type: "exit", code: 127, signal: null });
  });
});

describe("workerEnv", () => {
  it("passes HOME and PATH but never provider API keys", () => {
    process.env["OPENAI_API_KEY"] = "sk-test";
    process.env["GEMINI_API_KEY"] = "test";
    try {
      const env = workerEnv({ EXTRA: "1" });
      expect(env["HOME"]).toBe(process.env["HOME"]);
      expect(env["PATH"]).toBe(process.env["PATH"]);
      expect(env["EXTRA"]).toBe("1");
      expect(env).not.toHaveProperty("OPENAI_API_KEY");
      expect(env).not.toHaveProperty("GEMINI_API_KEY");
    } finally {
      delete process.env["OPENAI_API_KEY"];
      delete process.env["GEMINI_API_KEY"];
    }
  });
});

describe("runQuick", () => {
  it("collects output and never throws for a missing binary", async () => {
    expect(await runQuick(node, script("console.log('v1.2.3')"))).toMatchObject({
      code: 0,
      stdout: "v1.2.3",
    });
    expect((await runQuick("yardmaster-no-such-cli", [])).code).toBe(127);
  });
});

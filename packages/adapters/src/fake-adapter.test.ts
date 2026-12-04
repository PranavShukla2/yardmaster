import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskRun, WorkerEvent } from "./adapter.js";
import { FakeAdapter, OutsideWorktreeError } from "./fake-adapter.js";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "yardmaster-fake-"));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const run = (): TaskRun => ({ taskId: "t_1", cwd, prompt: "do it", timeoutS: 60 });

async function collect(iterable: AsyncIterable<WorkerEvent>): Promise<WorkerEvent[]> {
  const events: WorkerEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe("FakeAdapter", () => {
  it("reports healthy by default and returns a copy of its health", async () => {
    const adapter = new FakeAdapter();
    const health = await adapter.detect();
    expect(health).toEqual({ installed: true, version: "0.0.0-fake", authenticated: true });
    health.installed = false;
    expect((await adapter.detect()).installed).toBe(true);
  });

  it("emits scripted lines, writes files, and ends with one exit", async () => {
    const adapter = new FakeAdapter({
      script: {
        lines: [{ line: "working" }, { stream: "stderr", line: "warn" }],
        files: { "src/a.ts": "export {};\n" },
        exitCode: 0,
      },
    });
    const events = await collect(adapter.run(run(), new AbortController().signal));
    expect(events).toEqual([
      { type: "log", stream: "stdout", line: "working" },
      { type: "log", stream: "stderr", line: "warn" },
      { type: "exit", code: 0, signal: null },
    ]);
    expect(readFileSync(join(cwd, "src/a.ts"), "utf8")).toBe("export {};\n");
    expect(adapter.runs).toEqual([run()]);
  });

  it("can pick a script per run, e.g. fail first then pass", async () => {
    const adapter = new FakeAdapter({ script: (_run, i) => ({ exitCode: i === 0 ? 1 : 0 }) });
    const signal = new AbortController().signal;
    expect((await collect(adapter.run(run(), signal))).at(-1)).toMatchObject({ code: 1 });
    expect((await collect(adapter.run(run(), signal))).at(-1)).toMatchObject({ code: 0 });
  });

  it("refuses to write outside the worktree", async () => {
    for (const path of ["../escape.txt", "/etc/passwd-copy", "."]) {
      const adapter = new FakeAdapter({ script: { files: { [path]: "x" } } });
      await expect(collect(adapter.run(run(), new AbortController().signal))).rejects.toThrow(
        OutsideWorktreeError,
      );
    }
  });

  it("hangs until aborted, then exits with a signal and no code", async () => {
    const adapter = new FakeAdapter({ script: { lines: [{ line: "started" }], hang: true } });
    const controller = new AbortController();
    const pending = collect(adapter.run(run(), controller.signal));
    setTimeout(() => controller.abort(), 20);
    expect(await pending).toEqual([
      { type: "log", stream: "stdout", line: "started" },
      { type: "exit", code: null, signal: "SIGTERM" },
    ]);
  });

  it("stops between delayed lines when aborted", async () => {
    const adapter = new FakeAdapter({
      script: { lines: [{ line: "one" }, { line: "two", delayMs: 10_000 }] },
    });
    const controller = new AbortController();
    const pending = collect(adapter.run(run(), controller.signal));
    setTimeout(() => controller.abort(), 20);
    expect((await pending).map((e) => e.type)).toEqual(["log", "exit"]);
  });

  it("throws a scripted adapter error without an exit event", async () => {
    const adapter = new FakeAdapter({ script: { throws: new Error("adapter bug") } });
    await expect(collect(adapter.run(run(), new AbortController().signal))).rejects.toThrow(
      "adapter bug",
    );
  });

  it.each([
    ["Quota exceeded, try tomorrow", 1, "quota"],
    ["Error: not logged in", 1, "auth"],
    ["panic: boom", 2, "crash"],
    ["", null, "timeout"],
    ["tests failed", 1, "unknown"],
  ] as const)("classifies %j (exit %s) as %s", (output, code, kind) => {
    expect(new FakeAdapter().classifyFailure(output, code)).toBe(kind);
  });
});

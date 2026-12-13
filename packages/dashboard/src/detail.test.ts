import type { TaskLogView } from "@yardmaster/monitor";
import { describe, expect, it } from "vitest";
import {
  type DetailDeps,
  type DiffAnswer,
  MAX_LOG_LINES,
  TaskDetail,
  type TaskInfo,
} from "./detail.js";
import type { StreamListener } from "./live.js";
import { makeTask } from "./test-fixtures.js";

const DIFF = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";
const line = (text: string, at = "2026-12-13T10:00:00.000Z") =>
  ({ stream: "stdout", line: text, at }) as const;
const log = (text: string, at?: string) => ({
  type: "task.log",
  payload: { task_id: "t1", ...line(text, at) },
});

function harness(overrides: Partial<DetailDeps> = {}) {
  let info: TaskInfo | null = { task: makeTask("t1"), history: [], handoff: null };
  let logs: TaskLogView = { lines: [], dropped: 0 };
  let diff: DiffAnswer = { none: "Task t1 hasn't started yet, so it has no diff." };
  const calls: string[] = [];
  let gate: Promise<void> = Promise.resolve();
  const deps: DetailDeps = {
    fetchTask: async () => {
      calls.push("task");
      await gate;
      return info;
    },
    fetchLogs: async () => {
      calls.push("logs");
      return logs;
    },
    fetchDiff: async () => {
      calls.push("diff");
      return diff;
    },
    ...overrides,
  };
  const listeners: StreamListener[] = [];
  const detail = new TaskDetail("t1", deps);
  const stop = detail.start({
    listen: (l) => {
      listeners.push(l);
      return () => listeners.splice(listeners.indexOf(l), 1);
    },
  });
  return {
    detail,
    stop,
    calls,
    send: (message: object) => {
      for (const l of [...listeners]) l.message(message as never);
    },
    reconnect: () => listeners[0]?.opened(),
    set: (next: { info?: TaskInfo | null; logs?: TaskLogView; diff?: DiffAnswer }) => {
      if (next.info !== undefined) info = next.info;
      if (next.logs) logs = next.logs;
      if (next.diff) diff = next.diff;
    },
    /** Holds fetchTask until the returned function is called. */
    hold: () => {
      let release: (() => void) | undefined;
      gate = new Promise((r) => {
        release = r;
      });
      return () => release?.();
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("TaskDetail", () => {
  it("loads task, logs and diff, then appends live lines for this task only", async () => {
    const h = harness();
    h.set({ logs: { lines: [line("one")], dropped: 3 } });
    expect(h.detail.getSnapshot().status).toBe("loading");
    await flush();
    expect(h.detail.getSnapshot()).toMatchObject({
      status: "ready",
      dropped: 3,
      diff: null,
      noDiff: "Task t1 hasn't started yet, so it has no diff.",
    });
    h.send(log("two"));
    h.send({ type: "task.log", payload: { ...log("other").payload, task_id: "t2" } });
    expect(h.detail.getSnapshot().logs.map((l) => l.line)).toEqual(["one", "two"]);
  });

  it("replays lines that arrived during the load, skipping ones the load returned", async () => {
    const h = harness();
    const release = h.hold();
    h.reconnect();
    h.send(log("a", "2026-12-13T10:00:01.000Z"));
    h.send(log("b", "2026-12-13T10:00:02.000Z"));
    h.send(log("b", "2026-12-13T10:00:02.000Z"));
    h.set({ logs: { lines: [line("a", "2026-12-13T10:00:01.000Z")], dropped: 0 } });
    release();
    await flush();
    expect(h.detail.getSnapshot().logs.map((l) => l.line)).toEqual(["a", "b", "b"]);
  });

  it("refetches task, history and diff when this task transitions", async () => {
    const h = harness();
    await flush();
    const running = makeTask("t1", { status: "running", branch: "ym/t1" });
    h.set({
      info: { task: running, history: [{ from: "queued", to: "running", at: "x" }], handoff: null },
      diff: { text: DIFF },
    });
    h.calls.length = 0;
    h.send({ type: "task.transitioned", payload: { task: running, from: "queued" } });
    expect(h.detail.getSnapshot().info?.task.status).toBe("running");
    await flush();
    expect(h.calls.sort()).toEqual(["diff", "task"]);
    expect(h.detail.getSnapshot().info?.history).toHaveLength(1);
    expect(h.detail.getSnapshot().diff?.[0]?.path).toBe("x");
    expect(h.detail.getSnapshot().noDiff).toBeNull();
  });

  it("reports an unknown task, and loads it if it is created later", async () => {
    const h = harness();
    h.set({ info: null });
    await flush();
    expect(h.detail.getSnapshot().status).toBe("not_found");
    expect(h.calls).toEqual(["task"]);
    h.set({ info: { task: makeTask("t1"), history: [], handoff: null } });
    h.send({ type: "task.created", payload: { task: makeTask("t1") } });
    await flush();
    expect(h.detail.getSnapshot().status).toBe("ready");
  });

  it("reloads after a stream gap and keeps at most MAX_LOG_LINES", async () => {
    const h = harness();
    await flush();
    const many = Array.from({ length: MAX_LOG_LINES + 2 }, (_, i) => line(`l${i}`));
    h.set({ logs: { lines: many, dropped: 1 } });
    h.send({ type: "stream.gap", dropped: 4 });
    await flush();
    const { logs, dropped } = h.detail.getSnapshot();
    expect([logs.length, dropped, logs[0]?.line]).toEqual([MAX_LOG_LINES, 3, "l2"]);
  });

  it("shows load errors and ignores answers that arrive after stop", async () => {
    const h = harness({
      fetchLogs: async () => {
        throw new Error("the monitor answered 500");
      },
    });
    await flush();
    expect(h.detail.getSnapshot().error).toBe("Couldn't load task t1: the monitor answered 500");
    const release = h.hold();
    h.reconnect();
    h.stop();
    release();
    await flush();
    h.send(log("late"));
    expect(h.detail.getSnapshot().logs).toEqual([]);
  });
});

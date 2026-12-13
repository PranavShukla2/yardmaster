import type { Task } from "@yardmaster/core";
import type { WorkerStatus } from "@yardmaster/monitor";
import { describe, expect, it } from "vitest";
import { LiveBoard, type SocketLike } from "./live.js";
import { makeTask } from "./test-fixtures.js";
import type { WorkersAnswer } from "./workers.js";

const worker = (id: string): WorkerStatus => ({
  id,
  enabled: true,
  tiers: ["standard"],
  out_of_quota_since: null,
  kind: "cli",
  model: null,
  health: { installed: true, version: null, authenticated: "unknown" },
});

function harness(
  lists: Array<Task[] | Error>,
  fetchWorkers = async (): Promise<WorkersAnswer> => ({ workers: [], isolation: "none" }),
) {
  const sockets: SocketLike[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  let fetches = 0;
  const board = new LiveBoard({
    fetchTasks: async () => {
      const next = lists[Math.min(fetches++, lists.length - 1)];
      if (next instanceof Error) throw next;
      return next ?? [];
    },
    fetchWorkers,
    openSocket: () => {
      const socket: SocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        close: () => undefined,
      };
      sockets.push(socket);
      return socket;
    },
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return () => undefined;
    },
  });
  return { board, sockets, timers, fetches: () => fetches };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const send = (socket: SocketLike | undefined, message: object) =>
  socket?.onmessage?.({ data: JSON.stringify(message) });

describe("LiveBoard", () => {
  it("loads the task list on connect, then applies live events", async () => {
    const { board, sockets } = harness([[makeTask("a")]]);
    const seen: string[] = [];
    board.subscribe(() => seen.push(board.getSnapshot().connection));
    board.start();
    expect(board.getSnapshot().connection).toBe("connecting");
    sockets[0]?.onopen?.();
    await flush();
    expect(board.getSnapshot()).toMatchObject({ connection: "live", error: null });
    send(sockets[0], { type: "task.created", payload: { task: makeTask("b") } });
    expect(Object.keys(board.getSnapshot().tasks)).toEqual(["a", "b"]);
    sockets[0]?.onmessage?.({ data: "not json" });
    // The worker check also notifies (checking, then its answer), but junk never does.
    expect(seen.slice(-2)).toEqual(["live", "live"]);
    expect(seen).toHaveLength(4);
  });

  it("checks workers on connect and on request, and follows their quota on the stream", async () => {
    const answers: Array<WorkersAnswer | Error> = [
      { workers: [worker("codex")], isolation: "none" },
      new Error("the monitor answered 500"),
    ];
    const { board, sockets } = harness([[]], async () => {
      const next = answers.shift();
      if (!next || next instanceof Error) throw next;
      return next;
    });
    board.start();
    sockets[0]?.onopen?.();
    expect(board.getSnapshot().workers.checking).toBe(true);
    board.recheckWorkers(); // already checking: not repeated
    await flush();
    expect(board.getSnapshot().workers).toMatchObject({ isolation: "none", checking: false });
    const exhausted = makeTask("t", { worker: "codex", status: "quota_exhausted" });
    send(sockets[0], { type: "task.transitioned", payload: { task: exhausted, from: "running" } });
    expect(board.getSnapshot().workers.list?.[0]?.out_of_quota_since).toBe(exhausted.updated_at);
    board.recheckWorkers();
    await flush();
    expect(board.getSnapshot().workers).toMatchObject({
      error: "Couldn't check workers: the monitor answered 500",
      checking: false,
    });
    expect(board.getSnapshot().workers.list).toHaveLength(1);
  });

  it("keeps events that stream in while the task list is loading", async () => {
    const { board, sockets } = harness([[makeTask("a", { status: "queued" })]]);
    board.start();
    sockets[0]?.onopen?.();
    // The list was read before this event, so it still says "queued".
    send(sockets[0], {
      type: "task.transitioned",
      payload: { task: makeTask("a", { status: "running" }) },
    });
    await flush();
    expect(board.getSnapshot().tasks["a"]?.status).toBe("running");
    send(sockets[0], { type: "task.created", payload: { task: makeTask("b") } });
    expect(Object.keys(board.getSnapshot().tasks)).toEqual(["a", "b"]);
  });

  it("keeps resource samples, those streamed during a load included, for running tasks", async () => {
    const { board, sockets, timers } = harness([
      [makeTask("a", { status: "running" })],
      [makeTask("a", { status: "failed" })],
    ]);
    board.start();
    sockets[0]?.onopen?.();
    send(sockets[0], { type: "task.resources", payload: { task_id: "a", at: "t", disk_mb: 3 } });
    await flush();
    send(sockets[0], { type: "task.resources", payload: { task_id: "a", at: "u", mem_mb: 9 } });
    expect(board.getSnapshot().resources).toEqual({ a: { at: "u", disk_mb: 3, mem_mb: 9 } });
    // The task stopped while the board was disconnected: its sample goes with the reload.
    sockets[0]?.onclose?.();
    timers[0]?.fn();
    sockets[1]?.onopen?.();
    await flush();
    expect(board.getSnapshot().resources).toEqual({});
  });

  it("reconnects with backoff and reloads the list after a drop", async () => {
    const { board, sockets, timers, fetches } = harness([
      [makeTask("a")],
      [makeTask("a"), makeTask("c")],
    ]);
    board.start();
    sockets[0]?.onopen?.();
    await flush();
    sockets[0]?.onclose?.();
    expect(board.getSnapshot().connection).toBe("reconnecting");
    sockets[0]?.onclose?.();
    expect(timers.map((t) => t.ms)).toEqual([500, 1000]);
    timers[0]?.fn();
    sockets[1]?.onopen?.();
    await flush();
    expect(fetches()).toBe(2);
    expect(Object.keys(board.getSnapshot().tasks)).toEqual(["a", "c"]);
    expect(board.getSnapshot().connection).toBe("live");
  });

  it("reports a failed load and stops reconnecting once stopped", async () => {
    const { board, sockets, timers } = harness([new Error("the monitor answered 500")]);
    board.start();
    sockets[0]?.onopen?.();
    await flush();
    expect(board.getSnapshot().error).toBe("Couldn't load tasks: the monitor answered 500");
    board.stop();
    sockets[0]?.onclose?.();
    expect(timers).toEqual([]);
  });

  it("shares the stream with other listeners, events during the load included", async () => {
    const { board, sockets } = harness([[makeTask("a")]]);
    const seen: string[] = [];
    const detach = board.listen({
      opened: () => seen.push("opened"),
      message: (message) => seen.push(message.type),
    });
    board.start();
    sockets[0]?.onopen?.();
    send(sockets[0], { type: "task.log", payload: { task_id: "a", stream: "stdout", line: "hi" } });
    await flush();
    detach();
    send(sockets[0], { type: "task.created", payload: { task: makeTask("b") } });
    expect(seen).toEqual(["opened", "task.log"]);
  });
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BudgetsSchema,
  EventBus,
  parseConfig,
  type Task,
  type YardmasterEvents,
} from "@yardmaster/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  attachEventStream,
  EVENTS_PATH,
  type StreamLimits,
  type StreamMessage,
} from "./event-stream.js";

const T = "2026-12-05T10:00:00.000Z";
const task: Task = {
  id: "t_1",
  title: "t",
  spec: "s",
  acceptance_commands: ["true"],
  tier: "standard",
  tier_source: "heuristic",
  worker: "fake",
  fallback_chain: [],
  status: "running",
  branch: null,
  worktree_path: null,
  budgets: BudgetsSchema.parse({}),
  attempts: 0,
  feedback: [],
  result_summary: null,
  diff_stats: null,
  created_at: T,
  updated_at: T,
};
const log = (line: string): YardmasterEvents["task.log"] => ({
  task_id: "t_1",
  stream: "stdout",
  line,
  at: T,
});

let server: Server;
let bus: EventBus<YardmasterEvents>;
let stream: ReturnType<typeof attachEventStream>;
let port: number;

async function start(limits?: StreamLimits) {
  bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  server = createServer((_req, res) => res.end());
  stream = attachEventStream(server, bus, parseConfig({ version: 1 }), limits);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}

/** Connects and collects messages; resolves once the hello arrives. */
function connect(headers: Record<string, string> = {}, path = EVENTS_PATH) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  const messages: StreamMessage[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as StreamMessage;
      messages.push(msg);
      if (msg.type === "hello") resolve();
    });
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on("error", reject);
  });
  return { ws, messages, ready };
}

beforeEach(async () => {
  await start();
});
afterEach(async () => {
  await stream.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("attachEventStream", () => {
  it("streams bus events to connected clients as typed JSON", async () => {
    const client = connect();
    await client.ready;
    bus.emit("task.created", { task: { ...task, status: "queued" } });
    bus.emit("task.transitioned", { task, from: "queued" });
    bus.emit("task.log", log("compiling"));
    await vi.waitFor(() => expect(client.messages).toHaveLength(4));
    expect(client.messages.map((m) => m.type)).toEqual([
      "hello",
      "task.created",
      "task.transitioned",
      "task.log",
    ]);
    expect(client.messages[3]).toEqual({ type: "task.log", payload: log("compiling") });
    client.ws.close();
  });

  it("broadcasts to every client and tracks the count", async () => {
    const a = connect();
    const b = connect();
    await Promise.all([a.ready, b.ready]);
    expect(stream.clientCount()).toBe(2);
    bus.emit("task.log", log("x"));
    await vi.waitFor(() => expect([a.messages.length, b.messages.length]).toEqual([2, 2]));
    a.ws.close();
    b.ws.close();
  });

  it("refuses upgrades from other origins or hosts, and on other paths", async () => {
    await expect(connect({ origin: "https://evil.example" }).ready).rejects.toThrow("HTTP 403");
    await expect(connect({ host: "evil.example" }).ready).rejects.toThrow("HTTP 403");
    await expect(connect({}, "/somewhere").ready).rejects.toThrow("HTTP 404");
    await connect({ origin: "http://localhost:4317" }).ready;
  });

  it("drops logs for a slow client, tells it how many, but still sends state events", async () => {
    await stream.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await start({ dropLogsAbove: -1, disconnectAbove: Number.POSITIVE_INFINITY });
    const client = connect();
    await client.ready;
    bus.emit("task.log", log("1"));
    bus.emit("task.log", log("2"));
    bus.emit("task.transitioned", { task, from: "queued" });
    await vi.waitFor(() => expect(client.messages).toHaveLength(3));
    expect(client.messages.slice(1)).toEqual([
      { type: "stream.gap", dropped: 2 },
      { type: "task.transitioned", payload: { task, from: "queued" } },
    ]);
    client.ws.close();
  });

  it("disconnects a client that is too far behind", async () => {
    await stream.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await start({ dropLogsAbove: Number.POSITIVE_INFINITY, disconnectAbove: -1 });
    const client = connect();
    await client.ready;
    const closed = new Promise<void>((resolve) => client.ws.on("close", () => resolve()));
    bus.emit("task.log", log("x"));
    await closed;
    await vi.waitFor(() => expect(stream.clientCount()).toBe(0));
  });

  it("close() disconnects clients and stops listening to the bus", async () => {
    const client = connect();
    await client.ready;
    const closed = new Promise<void>((resolve) => client.ws.on("close", () => resolve()));
    await stream.close();
    await closed;
    expect(bus.listenerCount("task.log")).toBe(0);
    stream = attachEventStream(server, bus, parseConfig({ version: 1 }));
  });
});

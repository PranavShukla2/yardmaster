import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Config, YardmasterBus, YardmasterEvents } from "@yardmaster/core";
import { type WebSocket, WebSocketServer } from "ws";
import { refuseReason } from "./request-guard.js";

/** The path dashboards connect to. */
export const EVENTS_PATH = "/api/events";

/** Backpressure limits per client, in bytes buffered but not yet sent. */
export interface StreamLimits {
  /** Above this, task.log lines are dropped for that client (state events still go). */
  dropLogsAbove: number;
  /** Above this, the client is too slow to keep up and is disconnected. */
  disconnectAbove: number;
}

const DEFAULT_LIMITS: StreamLimits = { dropLogsAbove: 1 << 20, disconnectAbove: 16 << 20 };

/** What a client receives. `stream.gap` reports log lines it missed while it was slow. */
export type StreamMessage =
  | { type: "hello" }
  | { type: "stream.gap"; dropped: number }
  | {
      [K in keyof YardmasterEvents]: { type: K; payload: YardmasterEvents[K] };
    }[keyof YardmasterEvents];

/**
 * Streams bus events to dashboard clients at EVENTS_PATH over WebSocket. Upgrades go through
 * the same Host/Origin guard as the REST API. A slow client loses log lines first (and is told
 * how many), then is disconnected, so one stuck browser tab can't grow the daemon's memory.
 */
export function attachEventStream(
  server: Server,
  bus: YardmasterBus,
  config: Config,
  limits: StreamLimits = DEFAULT_LIMITS,
): { close(): Promise<void>; clientCount(): number } {
  const wss = new WebSocketServer({ noServer: true });
  const dropped = new WeakMap<WebSocket, number>();

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const reason =
      path === EVENTS_PATH
        ? refuseReason(request.headers, config)
        : `Nothing to upgrade at ${path}.`;
    if (reason) {
      const status = path === EVENTS_PATH ? "403 Forbidden" : "404 Not Found";
      socket.end(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`,
      );
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: "hello" } satisfies StreamMessage));
    });
  };
  server.on("upgrade", onUpgrade);

  const send = (message: StreamMessage) => {
    const data = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState !== client.OPEN) continue;
      if (client.bufferedAmount > limits.disconnectAbove) {
        client.terminate();
        continue;
      }
      if (message.type === "task.log" && client.bufferedAmount > limits.dropLogsAbove) {
        dropped.set(client, (dropped.get(client) ?? 0) + 1);
        continue;
      }
      const missed = dropped.get(client);
      if (missed) {
        client.send(
          JSON.stringify({ type: "stream.gap", dropped: missed } satisfies StreamMessage),
        );
        dropped.delete(client);
      }
      client.send(data);
    }
  };

  const unsubscribe = [
    bus.on("task.created", (payload) => send({ type: "task.created", payload })),
    bus.on("task.transitioned", (payload) => send({ type: "task.transitioned", payload })),
    bus.on("task.log", (payload) => send({ type: "task.log", payload })),
    bus.on("task.resources", (payload) => send({ type: "task.resources", payload })),
    bus.on("claude.hook", (payload) => send({ type: "claude.hook", payload })),
    bus.on("integration.checked", (payload) => send({ type: "integration.checked", payload })),
  ];

  return {
    clientCount: () => wss.clients.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const off of unsubscribe) off();
        server.off("upgrade", onUpgrade);
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

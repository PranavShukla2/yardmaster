import type { Task } from "@yardmaster/core";
import type { StreamMessage, WorkerStatus } from "@yardmaster/monitor";
import { applyMessage, fromList, type TaskMap } from "./board.js";
import { applyResources, pruneResources, type ResourceMap } from "./resources.js";
import {
  applyQuota,
  type Isolation,
  NO_WORKERS,
  type WorkerPanelState,
  type WorkersAnswer,
} from "./workers.js";

/** What the board shows about its link to the monitor. */
export type ConnectionState = "connecting" | "live" | "reconnecting";

/** A snapshot for React (useSyncExternalStore): replaced, never mutated. */
export interface LiveSnapshot {
  tasks: TaskMap;
  /** The latest resource sample of each running task. */
  resources: ResourceMap;
  /** Worker health, checked on every (re)connect and on request. */
  workers: WorkerPanelState;
  connection: ConnectionState;
  /** The last error worth showing, e.g. "the monitor isn't running". */
  error: string | null;
}

/** The parts of WebSocket LiveBoard uses, so tests can pass a fake. */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  close(): void;
}

/** Receives the raw stream, for views that keep state of their own (e.g. one task's page). */
export interface StreamListener {
  /** The stream (re)connected. Events may have been missed meanwhile, so reload. */
  opened(): void;
  /** One message, as soon as it arrives (LiveBoard's own buffering doesn't apply). */
  message(message: StreamMessage): void;
}

/** Injectable I/O for LiveBoard. */
export interface LiveDeps {
  fetchTasks: () => Promise<Task[]>;
  /** Runs every worker's health check (slow: each CLI is asked), plus the isolation mode. */
  fetchWorkers: () => Promise<WorkersAnswer>;
  openSocket: () => SocketLike;
  /** Schedules a reconnect; returns a cancel function. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const MAX_BACKOFF_MS = 10_000;

/**
 * Keeps the board in sync with the monitor: a fresh task list on every (re)connect, so nothing
 * is missed while disconnected, then live events from the WebSocket stream. Reconnects with
 * backoff when the monitor restarts or isn't running yet.
 */
export class LiveBoard {
  #snapshot: LiveSnapshot = {
    tasks: {},
    resources: {},
    workers: NO_WORKERS,
    connection: "connecting",
    error: null,
  };
  readonly #listeners = new Set<() => void>();
  readonly #streamListeners = new Set<StreamListener>();
  #socket: SocketLike | undefined;
  #cancelRetry: (() => void) | undefined;
  #backoff = 500;
  #stopped = false;
  /** Messages that arrived while the task list was loading; applied on top of it. */
  #pending: StreamMessage[] | undefined;

  constructor(private readonly deps: LiveDeps) {}

  /** The current snapshot. */
  getSnapshot = (): LiveSnapshot => this.#snapshot;

  /** Subscribes to changes; returns the unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Shares this board's WebSocket with another view; returns the function that detaches it. */
  listen = (listener: StreamListener): (() => void) => {
    this.#streamListeners.add(listener);
    return () => this.#streamListeners.delete(listener);
  };

  /** Checks the workers again (the panel's button); a check already running is not repeated. */
  recheckWorkers = (): void => void this.#checkWorkers();

  /** Opens the stream. */
  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  /** Closes the stream and stops reconnecting. */
  stop(): void {
    this.#stopped = true;
    this.#cancelRetry?.();
    this.#socket?.close();
  }

  #connect(): void {
    const socket = this.deps.openSocket();
    this.#socket = socket;
    socket.onopen = () => {
      this.#backoff = 500;
      this.#pending = [];
      void this.#refresh();
      void this.#checkWorkers();
      for (const listener of this.#streamListeners) listener.opened();
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let message: StreamMessage;
      try {
        message = JSON.parse(event.data) as StreamMessage;
      } catch {
        // The monitor only sends JSON; anything else is dropped rather than crashing the board.
        return;
      }
      for (const listener of this.#streamListeners) listener.message(message);
      // Quota state doesn't depend on the task list, so it never waits for a reload.
      const list = applyQuota(this.#snapshot.workers.list, message);
      if (list !== this.#snapshot.workers.list)
        this.#set({ workers: { ...this.#snapshot.workers, list } });
      if (this.#pending) {
        this.#pending.push(message);
        return;
      }
      const tasks = applyMessage(this.#snapshot.tasks, message);
      const resources = applyResources(this.#snapshot.resources, message);
      if (tasks !== this.#snapshot.tasks || resources !== this.#snapshot.resources) {
        this.#set({ tasks, resources });
      }
    };
    socket.onclose = () => {
      if (this.#stopped) return;
      this.#set({ connection: "reconnecting" });
      const delay = this.#backoff;
      this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MS);
      const setTimer =
        this.deps.setTimer ??
        ((fn: () => void, ms: number) => {
          const id = setTimeout(fn, ms);
          return () => clearTimeout(id);
        });
      this.#cancelRetry = setTimer(() => this.#connect(), delay);
    };
  }

  async #refresh(): Promise<void> {
    let tasks = this.#snapshot.tasks;
    let error: string | null = null;
    try {
      tasks = fromList(await this.deps.fetchTasks());
    } catch (cause) {
      error = `Couldn't load tasks: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
    let resources = pruneResources(this.#snapshot.resources, tasks);
    // Replay what streamed in meanwhile, so a list fetched just before an event can't undo it.
    for (const message of this.#pending ?? []) {
      tasks = applyMessage(tasks, message);
      resources = applyResources(resources, message);
    }
    this.#pending = undefined;
    this.#set(
      error ? { tasks, resources, error } : { tasks, resources, connection: "live", error: null },
    );
  }

  async #checkWorkers(): Promise<void> {
    if (this.#snapshot.workers.checking) return;
    this.#set({ workers: { ...this.#snapshot.workers, checking: true } });
    try {
      const { workers, isolation } = await this.deps.fetchWorkers();
      this.#set({ workers: { list: workers, isolation, checking: false, error: null } });
    } catch (cause) {
      const error = `Couldn't check workers: ${cause instanceof Error ? cause.message : String(cause)}`;
      this.#set({ workers: { ...this.#snapshot.workers, checking: false, error } });
    }
  }

  #set(patch: Partial<LiveSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

/** The browser wiring: same-origin REST and WebSocket, as served by the monitor or Vite's proxy. */
export function browserDeps(): LiveDeps {
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`the monitor answered ${response.status}`);
    return (await response.json()) as T;
  };
  return {
    fetchTasks: () => get<Task[]>("/api/tasks"),
    fetchWorkers: async () => {
      const [workers, health] = await Promise.all([
        get<WorkerStatus[]>("/api/workers"),
        get<{ isolation: Isolation }>("/api/health"),
      ]);
      return { workers, isolation: health.isolation };
    },
    openSocket: () => {
      const ws = new WebSocket(
        `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/events`,
      );
      const socket: SocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        close: () => ws.close(),
      };
      ws.onopen = () => socket.onopen?.();
      ws.onmessage = (event) => socket.onmessage?.({ data: event.data });
      ws.onclose = () => socket.onclose?.();
      return socket;
    },
  };
}

import type { Task, TransitionRecord } from "@yardmaster/core";
import type { LogLine, StreamMessage, TaskLogView } from "@yardmaster/monitor";
import { type DiffFile, parseDiff } from "./diff.js";
import type { StreamListener } from "./live.js";

/** Mirrors Handoff in @yardmaster/runtime: what Claude Code needs to run a parked task. */
export interface Handoff {
  model: string;
  worktree_path: string;
  prompt: string;
}

/** What GET /api/tasks/:id answers. */
export interface TaskInfo {
  task: Task;
  history: TransitionRecord[];
  handoff: Handoff | null;
}

/** GET /api/tasks/:id/diff: the diff text, or the monitor's reason there is none yet (409). */
export type DiffAnswer = { text: string } | { none: string };

/** Injectable I/O for TaskDetail. */
export interface DetailDeps {
  /** Resolves null when the monitor has no such task (404). */
  fetchTask: (id: string) => Promise<TaskInfo | null>;
  fetchLogs: (id: string) => Promise<TaskLogView>;
  fetchDiff: (id: string) => Promise<DiffAnswer>;
}

/** A snapshot for React (useSyncExternalStore): replaced, never mutated. */
export interface DetailSnapshot {
  status: "loading" | "ready" | "not_found";
  info: TaskInfo | null;
  logs: readonly LogLine[];
  /** Earlier lines that weren't kept, by the monitor or by this page. */
  dropped: number;
  diff: DiffFile[] | null;
  /** Why there's no diff yet, as the monitor put it. */
  noDiff: string | null;
  error: string | null;
}

/** Lines a page keeps; older ones are dropped and counted, like the monitor does. */
export const MAX_LOG_LINES = 5_000;

const INITIAL: DetailSnapshot = {
  status: "loading",
  info: null,
  logs: [],
  dropped: 0,
  diff: null,
  noDiff: null,
  error: null,
};

const keyOf = (line: LogLine) => `${line.at}\n${line.stream}\n${line.line}`;
const diffFields = (answer: DiffAnswer) =>
  "text" in answer
    ? { diff: parseDiff(answer.text), noDiff: null }
    : { diff: null, noDiff: answer.none };

/**
 * Keeps one task's page in sync with the monitor: task, history, kept logs and diff on every
 * (re)connect, then live log lines from the shared stream. Events that arrive while loading are
 * replayed on top (log lines the load already returned are skipped), and a transition of this
 * task refetches its history and diff.
 */
export class TaskDetail {
  #snapshot = INITIAL;
  readonly #listeners = new Set<() => void>();
  /** Messages for this task that arrived during a load. */
  #pending: StreamMessage[] | undefined;
  /** Bumped by every load and by stop(), so a stale answer is dropped. */
  #generation = 0;
  #refreshing = false;
  #refreshAgain = false;

  constructor(
    readonly id: string,
    private readonly deps: DetailDeps,
  ) {}

  /** The current snapshot. */
  getSnapshot = (): DetailSnapshot => this.#snapshot;

  /** Subscribes to changes; returns the unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Loads the task and follows `stream`; returns the function that stops following. */
  start(stream: { listen(listener: StreamListener): () => void }): () => void {
    const unlisten = stream.listen({
      opened: () => void this.#load(),
      message: (message) => this.#onMessage(message),
    });
    void this.#load();
    return () => {
      unlisten();
      this.#generation++;
    };
  }

  #onMessage(message: StreamMessage): void {
    const ours =
      message.type === "task.log"
        ? message.payload.task_id === this.id
        : message.type === "task.created" || message.type === "task.transitioned"
          ? message.payload.task.id === this.id
          : message.type === "stream.gap";
    if (!ours) return;
    if (this.#pending) {
      // A gap during a load is covered by the load itself.
      if (message.type !== "stream.gap") this.#pending.push(message);
      return;
    }
    if (message.type === "task.log") {
      const { task_id: _, ...line } = message.payload;
      this.#set(this.#withLines(this.#snapshot.logs, this.#snapshot.dropped, [line]));
    } else if (message.type === "stream.gap" || this.#snapshot.status !== "ready") {
      // Live lines were dropped for this slow tab, or the task just appeared: reload it all.
      void this.#load();
    } else if (message.type === "task.created" || message.type === "task.transitioned") {
      const { info } = this.#snapshot;
      if (info) this.#set({ info: { ...info, task: message.payload.task } });
      this.#refresh();
    }
  }

  async #load(): Promise<void> {
    const generation = ++this.#generation;
    this.#pending = [];
    try {
      const info = await this.deps.fetchTask(this.id);
      if (generation !== this.#generation) return;
      if (!info) {
        this.#pending = undefined;
        this.#set({ ...INITIAL, status: "not_found" });
        return;
      }
      const [logs, diff] = await Promise.all([
        this.deps.fetchLogs(this.id),
        this.deps.fetchDiff(this.id),
      ]);
      if (generation !== this.#generation) return;
      const pending = this.#pending ?? [];
      this.#pending = undefined;
      // Skip live lines the monitor already returned; count duplicates so repeats survive.
      const seen = new Map<string, number>();
      for (const line of logs.lines) seen.set(keyOf(line), (seen.get(keyOf(line)) ?? 0) + 1);
      const fresh: LogLine[] = [];
      let transitioned = false;
      for (const message of pending) {
        if (message.type !== "task.log") {
          transitioned = true;
          continue;
        }
        const { task_id: _, ...line } = message.payload;
        const count = seen.get(keyOf(line)) ?? 0;
        if (count > 0) seen.set(keyOf(line), count - 1);
        else fresh.push(line);
      }
      this.#set({
        status: "ready",
        info,
        ...this.#withLines(logs.lines, logs.dropped, fresh),
        ...diffFields(diff),
        error: null,
      });
      // The task may have been read just before it moved on.
      if (transitioned) this.#refresh();
    } catch (cause) {
      if (generation !== this.#generation) return;
      this.#pending = undefined;
      this.#set({ error: `Couldn't load task ${this.id}: ${messageOf(cause)}` });
    }
  }

  /** Refetches task, history and diff after a transition; overlapping calls coalesce. */
  #refresh(): void {
    if (this.#refreshing) {
      this.#refreshAgain = true;
      return;
    }
    this.#refreshing = true;
    const generation = this.#generation;
    void (async () => {
      try {
        do {
          this.#refreshAgain = false;
          const [info, diff] = await Promise.all([
            this.deps.fetchTask(this.id),
            this.deps.fetchDiff(this.id),
          ]);
          if (generation !== this.#generation) return;
          if (!info) return this.#set({ ...INITIAL, status: "not_found" });
          this.#set({ info, ...diffFields(diff), error: null });
        } while (this.#refreshAgain);
      } catch (cause) {
        if (generation === this.#generation) {
          this.#set({ error: `Couldn't refresh task ${this.id}: ${messageOf(cause)}` });
        }
      } finally {
        this.#refreshing = false;
      }
    })();
  }

  #withLines(kept: readonly LogLine[], dropped: number, added: readonly LogLine[]) {
    const all = added.length > 0 ? [...kept, ...added] : kept;
    const over = Math.max(0, all.length - MAX_LOG_LINES);
    return { logs: over > 0 ? all.slice(over) : all, dropped: dropped + over };
  }

  #set(patch: Partial<DetailSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The browser wiring: same-origin REST calls to the monitor. */
export function browserDetailDeps(): DetailDeps {
  const get = async (path: string, expected: number[] = []) => {
    const response = await fetch(path);
    if (!response.ok && !expected.includes(response.status)) {
      // A body that isn't JSON just means there's no detail to add to the status.
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      const detail = typeof body?.error === "string" ? `: ${body.error}` : "";
      throw new Error(`the monitor answered ${response.status}${detail}`);
    }
    return response;
  };
  const base = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;
  return {
    fetchTask: async (id) => {
      const response = await get(base(id), [404]);
      return response.status === 404 ? null : ((await response.json()) as TaskInfo);
    },
    fetchLogs: async (id) => (await (await get(`${base(id)}/logs`)).json()) as TaskLogView,
    fetchDiff: async (id) => {
      const response = await get(`${base(id)}/diff`, [409]);
      if (response.status !== 409) return { text: await response.text() };
      const body = (await response.json()) as { error?: unknown };
      return { none: typeof body.error === "string" ? body.error : "No diff yet." };
    },
  };
}

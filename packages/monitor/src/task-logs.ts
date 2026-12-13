import type { YardmasterBus, YardmasterEvents } from "@yardmaster/core";

/** One kept log line: a task.log event without its task id. */
export type LogLine = Omit<YardmasterEvents["task.log"], "task_id">;

/** What GET /api/tasks/:id/logs answers. */
export interface TaskLogView {
  lines: LogLine[];
  /** Earlier lines of this task that were dropped to stay within the limit. */
  dropped: number;
}

/** How much TaskLogs keeps. */
export interface TaskLogLimits {
  /** Lines kept per task; older ones are dropped first. */
  linesPerTask: number;
  /** Tasks kept; the one written to least recently goes first. */
  tasks: number;
}

const DEFAULT_LIMITS: TaskLogLimits = { linesPerTask: 1000, tasks: 200 };

/**
 * Keeps the recent log lines of each task in memory, so a task page opened mid-run (or after
 * the run) can show what happened before it connected. Lines arrive already redacted. Nothing
 * is written to disk: after a restart, a task's earlier output is gone.
 */
export class TaskLogs {
  readonly #logs = new Map<string, { lines: LogLine[]; dropped: number }>();
  readonly #limits: TaskLogLimits;

  constructor(limits: Partial<TaskLogLimits> = {}) {
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** Starts keeping every task.log event on `bus`; returns the function that stops it. */
  attach(bus: YardmasterBus): () => void {
    return bus.on("task.log", (event) => this.add(event));
  }

  /** Keeps one line, dropping the oldest line or task when over a limit. */
  add({ task_id, ...line }: YardmasterEvents["task.log"]): void {
    let log = this.#logs.get(task_id);
    if (log) {
      // Re-insert so the Map's order is least recently written first.
      this.#logs.delete(task_id);
    } else {
      log = { lines: [], dropped: 0 };
    }
    this.#logs.set(task_id, log);
    log.lines.push(line);
    if (log.lines.length > this.#limits.linesPerTask) {
      log.lines.shift();
      log.dropped += 1;
    }
    if (this.#logs.size > this.#limits.tasks) {
      const oldest = this.#logs.keys().next().value;
      if (oldest !== undefined) this.#logs.delete(oldest);
    }
  }

  /** The kept lines of a task, oldest first; empty for a task with no kept output. */
  get(taskId: string): TaskLogView {
    const log = this.#logs.get(taskId);
    return { lines: log ? [...log.lines] : [], dropped: log?.dropped ?? 0 };
  }
}

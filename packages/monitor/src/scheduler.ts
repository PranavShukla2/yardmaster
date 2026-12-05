import type { Task, TaskStatus, TaskStore, YardmasterBus } from "@yardmaster/core";

/** The part of TaskRunner the scheduler uses; a structural type so tests can pass a fake. */
export interface AttemptRunner {
  runAttempt(taskId: string, signal: AbortSignal): Promise<Task>;
}

/** Options for the scheduler. */
export interface SchedulerOptions {
  store: TaskStore;
  runner: AttemptRunner;
  /** How many attempts may run at once. */
  concurrency: number;
  bus?: YardmasterBus;
  /** Safety-net poll for queued work, in ms. Default 2000. */
  pollMs?: number;
}

/** Statuses an attempt is in while it runs; a task found in one at startup was interrupted. */
const IN_FLIGHT: readonly TaskStatus[] = ["running", "verifying"];

/**
 * Runs queued tasks, oldest first, up to a concurrency limit. A task that comes back queued
 * (retry, escalation, quota fallback) is picked up again. Lives in the monitor daemon, so work
 * survives Claude Code sessions (ADR 0004).
 */
export class Scheduler {
  readonly #opts: SchedulerOptions;
  readonly #active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  #timer: NodeJS.Timeout | undefined;
  #unsubscribe: (() => void) | undefined;
  #stopping = false;

  constructor(options: SchedulerOptions) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
      throw new Error(
        `Scheduler concurrency must be a positive integer, got ${options.concurrency}.`,
      );
    }
    this.#opts = options;
  }

  /** Recovers interrupted tasks, then starts picking up queued work. */
  start(): void {
    this.#stopping = false;
    this.recoverInterrupted();
    this.#unsubscribe = this.#opts.bus?.on("task.created", () => this.tick());
    this.#timer = setInterval(() => this.tick(), this.#opts.pollMs ?? 2_000);
    this.#timer.unref();
    this.tick();
  }

  /** Stops scheduling, cancels running attempts and waits for them to settle. */
  async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#timer);
    this.#unsubscribe?.();
    const running = [...this.#active.values()];
    for (const { controller } of running) controller.abort();
    await Promise.all(running.map((r) => r.done));
  }

  /**
   * Fails tasks a crash left mid-attempt. Their worker or container may still be running, and
   * their state can't be trusted, so they need to be re-delegated, not silently resumed.
   */
  recoverInterrupted(): Task[] {
    const { store } = this.#opts;
    return store.list({ status: IN_FLIGHT }).map((task) => {
      store.update(task.id, {
        result_summary: `The monitor stopped while this task was ${task.status}. Re-delegate it to try again.`,
      });
      return store.transition(task.id, "failed");
    });
  }

  /** Cancels a task: aborts its running attempt, or cancels it directly if it isn't running. */
  async cancel(taskId: string): Promise<Task> {
    const active = this.#active.get(taskId);
    if (active) {
      active.controller.abort();
      await active.done;
      return this.#opts.store.require(taskId);
    }
    return this.#opts.store.transition(taskId, "cancelled");
  }

  /**
   * Aborts a running attempt with `reason` (e.g. a CapExceeded) without waiting for it to
   * settle. Returns false when the task has no attempt in progress.
   */
  abort(taskId: string, reason: unknown): boolean {
    const active = this.#active.get(taskId);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort(reason);
    return true;
  }

  /** Ids of tasks with an attempt in progress. */
  get running(): string[] {
    return [...this.#active.keys()];
  }

  /** Starts attempts for queued tasks while there is capacity. Safe to call any time. */
  tick(): void {
    if (this.#stopping) return;
    const free = this.#opts.concurrency - this.#active.size;
    if (free <= 0) return;
    const next = this.#opts.store
      .list({ status: ["queued"] })
      .filter((t) => !this.#active.has(t.id))
      .slice(0, free);
    for (const task of next) this.#launch(task.id);
  }

  #launch(taskId: string): void {
    const controller = new AbortController();
    const done = this.#opts.runner
      .runAttempt(taskId, controller.signal)
      .then(
        () => undefined,
        (error: unknown) => this.#handleCrash(taskId, error),
      )
      .finally(() => {
        this.#active.delete(taskId);
        this.tick();
      });
    this.#active.set(taskId, { controller, done });
  }

  /** An unexpected throw (e.g. git failed) must not leave the task stuck mid-attempt. */
  #handleCrash(taskId: string, error: unknown): void {
    const { store } = this.#opts;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[yardmaster] attempt for task ${taskId} crashed:`, error);
    const task = store.get(taskId);
    if (!task || !["queued", ...IN_FLIGHT].includes(task.status)) return;
    store.update(taskId, { result_summary: `Yardmaster hit an internal error: ${message}` });
    // queued → failed isn't a legal move; a task that never started is cancelled instead.
    store.transition(taskId, task.status === "queued" ? "cancelled" : "failed");
  }
}

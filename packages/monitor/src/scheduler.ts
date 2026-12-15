import {
  awaitingClaude,
  type Task,
  type TaskStatus,
  type TaskStore,
  type YardmasterBus,
} from "@yardmaster/core";

/** The part of TaskRunner the scheduler uses; a structural type so tests can pass a fake. */
export interface AttemptRunner {
  runAttempt(taskId: string, signal: AbortSignal): Promise<Task>;
  /** Verifies work a Claude Code subagent finished (TaskRunner.submitHandoff, ADR 0006). */
  submitHandoff?(taskId: string, signal: AbortSignal): Promise<Task>;
}

/** Thrown when a task can't be submitted; the message says why. */
export class SubmitError extends Error {
  override readonly name = "SubmitError";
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
    // A task parked for Claude Code isn't mid-attempt: its subagent can still submit it.
    const interrupted = store.list({ status: IN_FLIGHT }).filter((t) => !awaitingClaude(t));
    return interrupted.map((task) => {
      store.update(task.id, {
        result_summary: `The monitor stopped while this task was ${task.status}. Re-delegate it to try again.`,
      });
      return store.transition(task.id, "failed");
    });
  }

  /** Cancels a task: aborts its running attempt, or cancels it directly if it isn't running. */
  async cancel(taskId: string): Promise<Task> {
    const { store } = this.#opts;
    const active = this.#active.get(taskId);
    if (active) {
      active.controller.abort();
      await active.done;
      // An attempt that had already parked the task for Claude Code when the abort landed
      // returns it still running; the cancel was confirmed, so finish it here (#131).
      const after = store.require(taskId);
      return awaitingClaude(after) ? store.transition(taskId, "cancelled") : after;
    }
    return store.transition(taskId, "cancelled");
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

  /**
   * Starts verifying a task a Claude Code subagent finished. It runs like an attempt (it can be
   * cancelled, and the disk watcher sees it) but outside the concurrency limit, since the work
   * itself already happened in Claude Code. Throws SubmitError if the task isn't parked.
   */
  submit(taskId: string): void {
    const submitHandoff = this.#opts.runner.submitHandoff?.bind(this.#opts.runner);
    if (!submitHandoff) throw new SubmitError("This monitor can't take Claude Code hand-offs.");
    if (this.#stopping) {
      throw new SubmitError("The monitor is shutting down; submit again once it's back up.");
    }
    const task = this.#opts.store.require(taskId);
    if (this.#active.has(taskId)) {
      throw new SubmitError(`Task ${taskId} is already being verified.`);
    }
    if (!awaitingClaude(task)) {
      throw new SubmitError(
        `Task ${taskId} isn't waiting for Claude Code (it is "${task.status}" on "${task.worker}"); only a parked Claude-routed task can be submitted.`,
      );
    }
    this.#launch(taskId, submitHandoff);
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

  #launch(
    taskId: string,
    run: (id: string, signal: AbortSignal) => Promise<Task> = (id, signal) =>
      this.#opts.runner.runAttempt(id, signal),
  ): void {
    const controller = new AbortController();
    const done = run(taskId, controller.signal)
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

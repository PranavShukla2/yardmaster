import type { Task, YardmasterBus } from "@yardmaster/core";

/** The integration branch's health as GET /api/integration reports it. */
export type IntegrationState =
  | { status: "unknown"; branch: string }
  | { status: "checking"; branch: string; commit: string; task_id: string }
  | {
      status: "passing" | "failing";
      branch: string;
      commit: string;
      task_id: string;
      feedback: string | null;
      checked_at: string;
    };

/** Options for IntegrationWatch. */
export interface IntegrationWatchOptions {
  branch: string;
  /** Runs the check for one merge (checkIntegration in the daemon). */
  check: (
    commit: string,
    task: Task,
    signal: AbortSignal,
  ) => Promise<{
    passed: boolean;
    feedback: string | null;
  }>;
  bus?: YardmasterBus;
  now?: () => string;
  log?: (line: string) => void;
}

/**
 * Re-checks the integration branch after each accept (#77), one check at a time. A merge that
 * lands mid-check is checked next; if several land, only the newest is checked, since it
 * contains the others. Results stay in memory: after a restart the state is "unknown".
 */
export class IntegrationWatch {
  readonly #opts: IntegrationWatchOptions;
  #state: IntegrationState;
  #pending: { commit: string; task: Task } | undefined;
  #running: Promise<void> | undefined;
  readonly #controller = new AbortController();

  constructor(options: IntegrationWatchOptions) {
    this.#opts = options;
    this.#state = { status: "unknown", branch: options.branch };
  }

  /** The latest known state. */
  get state(): IntegrationState {
    return this.#state;
  }

  /** Queues a check of `commit`, the merge that accepted `task`. */
  schedule(commit: string, task: Task): void {
    this.#pending = { commit, task };
    if (!this.#running) this.#running = this.#drain();
  }

  /** Resolves once no check is running or queued. */
  async idle(): Promise<void> {
    await this.#running;
  }

  /** Aborts the running check and drops queued ones. */
  async stop(): Promise<void> {
    this.#pending = undefined;
    this.#controller.abort();
    await this.#running;
  }

  async #drain(): Promise<void> {
    try {
      while (this.#pending && !this.#controller.signal.aborted) {
        const { commit, task } = this.#pending;
        this.#pending = undefined;
        await this.#runOne(commit, task);
      }
    } finally {
      this.#running = undefined;
    }
  }

  async #runOne(commit: string, task: Task): Promise<void> {
    const { branch } = this.#opts;
    this.#state = { status: "checking", branch, commit, task_id: task.id };
    let passed: boolean;
    let feedback: string | null;
    try {
      ({ passed, feedback } = await this.#opts.check(commit, task, this.#controller.signal));
    } catch (error) {
      passed = false;
      feedback = `The integration check couldn't run: ${error instanceof Error ? error.message : String(error)}`;
      (this.#opts.log ?? console.error)(`[yardmaster] ${feedback}`);
    }
    if (this.#controller.signal.aborted) return;
    const at = (this.#opts.now ?? (() => new Date().toISOString()))();
    this.#state = {
      status: passed ? "passing" : "failing",
      branch,
      commit,
      task_id: task.id,
      feedback,
      checked_at: at,
    };
    this.#opts.bus?.emit("integration.checked", {
      branch,
      commit,
      task_id: task.id,
      passed,
      feedback,
      at,
    });
  }
}

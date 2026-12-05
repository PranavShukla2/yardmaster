import type { TaskStore, YardmasterBus } from "@yardmaster/core";
import { CapExceeded, directorySizeBytes } from "@yardmaster/runtime";

const MIB = 1024 * 1024;

/** Options for the disk watcher. Everything is injectable for tests. */
export interface DiskWatcherOptions {
  store: TaskStore;
  /** The scheduler: which attempts are running, and how to stop one. */
  scheduler: { readonly running: string[]; abort(taskId: string, reason: unknown): boolean };
  bus?: YardmasterBus;
  /** Bytes used under a path. Default directorySizeBytes. */
  measure?: (path: string) => Promise<number>;
  /** How often to sample, in ms. Default 5000. */
  intervalMs?: number;
  now?: () => string;
}

/**
 * Samples each running task's worktree size, publishes it as `task.resources`, and stops a
 * task whose worktree outgrows `budgets.disk_mb` (CLAUDE.md §1, hard caps). Memory and CPU are
 * capped by Docker itself; this covers the cap Docker can't see, since worktrees are bind
 * mounts on the host.
 */
export class DiskWatcher {
  readonly #opts: DiskWatcherOptions;
  #timer: NodeJS.Timeout | undefined;
  #checking = false;

  constructor(options: DiskWatcherOptions) {
    this.#opts = options;
  }

  /** Starts sampling on an interval. */
  start(): void {
    this.#timer = setInterval(() => void this.check(), this.#opts.intervalMs ?? 5_000);
    this.#timer.unref();
  }

  /** Stops sampling. */
  stop(): void {
    clearInterval(this.#timer);
  }

  /** Samples every running task once. Overlapping calls are skipped, not queued. */
  async check(): Promise<void> {
    if (this.#checking) return;
    this.#checking = true;
    try {
      await Promise.all(this.#opts.scheduler.running.map((id) => this.#checkTask(id)));
    } finally {
      this.#checking = false;
    }
  }

  async #checkTask(taskId: string): Promise<void> {
    const { store, bus, scheduler } = this.#opts;
    const task = store.get(taskId);
    if (!task?.worktree_path) return;
    let bytes: number;
    try {
      bytes = await (this.#opts.measure ?? directorySizeBytes)(task.worktree_path);
    } catch (error) {
      console.error(`[yardmaster] couldn't measure the worktree of task ${taskId}:`, error);
      return;
    }
    const diskMb = Math.round((bytes / MIB) * 10) / 10;
    const at = (this.#opts.now ?? (() => new Date().toISOString()))();
    bus?.emit("task.resources", { task_id: taskId, disk_mb: diskMb, at });
    const cap = task.budgets.disk_mb;
    if (bytes > cap * MIB) {
      scheduler.abort(
        taskId,
        new CapExceeded(
          "disk_mb",
          `The worktree grew to ${diskMb} MB, over the task's ${cap} MB disk cap. Raise budgets.disk_mb or split the task, then re-delegate.`,
        ),
      );
    }
  }
}

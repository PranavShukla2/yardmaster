import type { YardmasterBus } from "@yardmaster/core";
import { type ContainerUsage, sampleTaskContainers } from "@yardmaster/runtime";

/** Options for the container watcher. Everything is injectable for tests. */
export interface ContainerWatcherOptions {
  /** Which attempts are running. */
  scheduler: { readonly running: string[] };
  bus: YardmasterBus;
  /** Samples task containers. Default: `docker ps` + `docker stats`. */
  sample?: () => Promise<Map<string, ContainerUsage>>;
  /** Where to report a failed sample (once until sampling works again). */
  log?: (line: string) => void;
  /** How often to sample, in ms. Default 5000. */
  intervalMs?: number;
  now?: () => string;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Publishes the memory and CPU of each running task's container as `task.resources`, for the
 * dashboard's meters. Display only: Docker itself enforces the memory and CPU caps
 * (`--memory`, `--cpus`) and reports OOM kills.
 */
export class ContainerWatcher {
  readonly #opts: ContainerWatcherOptions;
  #timer: NodeJS.Timeout | undefined;
  #checking = false;
  #failing = false;

  constructor(options: ContainerWatcherOptions) {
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

  /** Samples once. Skipped when nothing runs or a sample is still in flight. */
  async check(): Promise<void> {
    const running = new Set(this.#opts.scheduler.running);
    if (this.#checking || running.size === 0) return;
    this.#checking = true;
    try {
      const usage = await (this.#opts.sample ?? sampleTaskContainers)();
      this.#failing = false;
      const at = (this.#opts.now ?? (() => new Date().toISOString()))();
      for (const [taskId, u] of usage) {
        if (!running.has(taskId)) continue;
        this.#opts.bus.emit("task.resources", {
          task_id: taskId,
          at,
          mem_mb: round1(u.memMb),
          mem_limit_mb: round1(u.memLimitMb),
          cpu_percent: round1(u.cpuPercent),
        });
      }
    } catch (error) {
      if (!this.#failing) {
        this.#failing = true;
        this.#opts.log?.(
          `[yardmaster] couldn't read container stats (meters paused until Docker answers): ${String(error)}`,
        );
      }
    } finally {
      this.#checking = false;
    }
  }
}

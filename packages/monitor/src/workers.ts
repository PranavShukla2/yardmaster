import type { WorkerAdapter, WorkerHealth } from "@yardmaster/adapters";
import {
  type ClaudeModel,
  type Config,
  claudeModelFor,
  redact,
  type YardmasterBus,
} from "@yardmaster/core";

type Configured = Config["workers"][number];

/** A configured worker as `list_workers` reports it. */
export type WorkerStatus = Omit<Configured, "model"> & {
  /** When a task last ran this worker out of quota, or null when it isn't known to be out. */
  out_of_quota_since: string | null;
} & (
    | { kind: "claude"; model: ClaudeModel; health: null }
    /** `model` is the configured CLI model, or null for the CLI's default. */
    | { kind: "cli"; model: string | null; health: WorkerHealth }
  );

/** How long one adapter's detect() may take before it is reported as unresponsive. */
export const DETECT_TIMEOUT_MS = 5_000;

/**
 * Remembers which workers are out of quota, from task transitions: a task moving to
 * quota_exhausted marks its worker, and the worker's next finished run (running → verifying)
 * clears it, since CLIs don't say when a quota resets. Kept in memory, so a restart forgets it.
 */
export class QuotaWatch {
  readonly #since = new Map<string, string>();

  /** Follows `bus`; returns the function that stops following. */
  attach(bus: YardmasterBus): () => void {
    return bus.on("task.transitioned", ({ task, from }) => {
      if (task.status === "quota_exhausted") this.#since.set(task.worker, task.updated_at);
      else if (from === "running" && task.status === "verifying") this.#since.delete(task.worker);
    });
  }

  /** When `workerId` ran out of quota, or null when it isn't known to be out. */
  since = (workerId: string): string | null => this.#since.get(workerId) ?? null;
}

/**
 * Reports every configured worker: Claude routes need no check (Claude Code runs them), and
 * each CLI worker is checked with its adapter's detect(), all at once. A missing adapter, a
 * detect() that throws or one that hangs becomes an unhealthy entry with a hint, never an error.
 */
export async function workerStatuses(
  config: Config,
  adapters: ReadonlyMap<string, WorkerAdapter>,
  options: { outOfQuotaSince?: (workerId: string) => string | null; timeoutMs?: number } = {},
): Promise<WorkerStatus[]> {
  const { outOfQuotaSince = () => null, timeoutMs = DETECT_TIMEOUT_MS } = options;
  return Promise.all(
    config.workers.map(async (worker): Promise<WorkerStatus> => {
      const out_of_quota_since = outOfQuotaSince(worker.id);
      const model = claudeModelFor(worker.id);
      if (model) return { ...worker, out_of_quota_since, kind: "claude", model, health: null };
      return {
        ...worker,
        out_of_quota_since,
        kind: "cli",
        model: worker.model ?? null,
        health: await detect(worker.id, adapters, timeoutMs),
      };
    }),
  );
}

async function detect(
  id: string,
  adapters: ReadonlyMap<string, WorkerAdapter>,
  timeoutMs: number,
): Promise<WorkerHealth> {
  const adapter = adapters.get(id);
  const unhealthy = (hint: string): WorkerHealth => ({
    installed: false,
    version: null,
    authenticated: false,
    hint,
  });
  if (!adapter) {
    return unhealthy(
      `This Yardmaster version has no adapter for "${id}"; remove it from workers in yardmaster.config.json.`,
    );
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([adapter.detect(), timeout]);
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    return unhealthy(
      `Checking "${id}" failed (${message}); run \`yardmaster doctor\` for details.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

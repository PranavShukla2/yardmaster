import type { WorkerAdapter, WorkerHealth } from "@yardmaster/adapters";
import { type ClaudeModel, type Config, claudeModelFor, redact } from "@yardmaster/core";

type Configured = Config["workers"][number];

/** A configured worker as `list_workers` reports it. */
export type WorkerStatus = Omit<Configured, "model"> &
  (
    | { kind: "claude"; model: ClaudeModel; health: null }
    /** `model` is the configured CLI model, or null for the CLI's default. */
    | { kind: "cli"; model: string | null; health: WorkerHealth }
  );

/** How long one adapter's detect() may take before it is reported as unresponsive. */
export const DETECT_TIMEOUT_MS = 5_000;

/**
 * Reports every configured worker: Claude routes need no check (Claude Code runs them), and
 * each CLI worker is checked with its adapter's detect(), all at once. A missing adapter, a
 * detect() that throws or one that hangs becomes an unhealthy entry with a hint, never an error.
 */
export async function workerStatuses(
  config: Config,
  adapters: ReadonlyMap<string, WorkerAdapter>,
  timeoutMs = DETECT_TIMEOUT_MS,
): Promise<WorkerStatus[]> {
  return Promise.all(
    config.workers.map(async (worker): Promise<WorkerStatus> => {
      const model = claudeModelFor(worker.id);
      if (model) return { ...worker, kind: "claude", model, health: null };
      return {
        ...worker,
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

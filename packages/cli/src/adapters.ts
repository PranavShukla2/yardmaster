import {
  AntigravityAdapter,
  CodexAdapter,
  FakeAdapter,
  OpenCodeAdapter,
  type WorkerAdapter,
} from "@yardmaster/adapters";
import { type Config, claudeModelFor, type WorkerConfig } from "@yardmaster/core";

/** Adapters this build ships, by worker id. Real CLIs join as their adapters land (M2). */
export const ADAPTERS: Readonly<Record<string, (worker: WorkerConfig) => WorkerAdapter>> = {
  fake: () => new FakeAdapter(),
  codex: (worker) => new CodexAdapter({ worker }),
  opencode: (worker) => new OpenCodeAdapter(worker),
  antigravity: (worker) => new AntigravityAdapter(worker),
};

/**
 * Instantiates an adapter for every enabled CLI worker this build supports, warning about the
 * rest. Claude routes need none: Claude Code runs them (ADR 0006).
 */
export function adaptersFor(
  config: Config,
  warn: (line: string) => void,
): Map<string, WorkerAdapter> {
  const adapters = new Map<string, WorkerAdapter>();
  for (const worker of config.workers) {
    if (!worker.enabled || claudeModelFor(worker.id)) continue;
    const make = ADAPTERS[worker.id];
    if (make) adapters.set(worker.id, make(worker));
    else
      warn(
        `[yardmaster] worker "${worker.id}" has no adapter in this version; its tasks will fail.`,
      );
  }
  return adapters;
}

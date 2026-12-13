import type { StreamMessage, WorkerStatus } from "@yardmaster/monitor";

/** Where the monitor runs acceptance commands (GET /api/health). Worker CLIs always run on the host. */
export type Isolation = "container" | "none";

/** What the monitor reports about its workers. */
export interface WorkersAnswer {
  workers: WorkerStatus[];
  isolation: Isolation;
}

/** The worker panel's state, inside the board's snapshot. */
export interface WorkerPanelState {
  /** null until the first check answers. */
  list: readonly WorkerStatus[] | null;
  isolation: Isolation | null;
  checking: boolean;
  error: string | null;
}

/** Before the first check. */
export const NO_WORKERS: WorkerPanelState = {
  list: null,
  isolation: null,
  checking: false,
  error: null,
};

/**
 * Applies a task transition to the workers' quota state, mirroring QuotaWatch in the monitor
 * (quota_exhausted marks the task's worker, its next running → verifying clears it), so the
 * panel stays current without re-running every CLI's detect(). Unchanged: the same list.
 */
export function applyQuota(
  list: readonly WorkerStatus[] | null,
  message: StreamMessage,
): readonly WorkerStatus[] | null {
  if (!list || message.type !== "task.transitioned") return list;
  const { task, from } = message.payload;
  let since: string | null;
  if (task.status === "quota_exhausted") since = task.updated_at;
  else if (from === "running" && task.status === "verifying") since = null;
  else return list;
  if (!list.some((w) => w.id === task.worker && w.out_of_quota_since !== since)) return list;
  return list.map((w) => (w.id === task.worker ? { ...w, out_of_quota_since: since } : w));
}

/** A worker's state in words, e.g. "installed v0.9.1, not logged in". */
export function healthOf(worker: WorkerStatus): string {
  if (worker.kind === "claude") return `Claude Code subagent, model ${worker.model}`;
  const { installed, version, authenticated } = worker.health;
  if (!installed) return "not installed";
  const installedText = `installed${version ? ` v${version}` : ""}`;
  if (authenticated === "unknown") return `${installedText}, login not checkable`;
  return `${installedText}, ${authenticated ? "logged in" : "not logged in"}`;
}

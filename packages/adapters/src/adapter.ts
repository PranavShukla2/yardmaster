/** What `detect()` learned about a worker CLI on this machine. */
export interface WorkerHealth {
  installed: boolean;
  /** The CLI's reported version, or null when not installed or unparseable. */
  version: string | null;
  /** "unknown" when the CLI offers no way to check login status without side effects. */
  authenticated: boolean | "unknown";
  /** A human-readable next step when something is wrong, e.g. "run `gemini` once to log in". */
  hint?: string;
}

/** One run of a worker on one task attempt. */
export interface TaskRun {
  taskId: string;
  /** The task's worktree. The worker must not write outside it (CLAUDE.md §2.7). */
  cwd: string;
  /** The full instruction for this attempt, including earlier feedback. */
  prompt: string;
  timeoutS: number;
}

/**
 * Streamed while a worker runs. Exactly one `exit` event ends every run that doesn't throw;
 * a throw is an adapter bug, and the runtime treats it as a crash.
 */
export type WorkerEvent =
  | { type: "log"; stream: "stdout" | "stderr"; line: string }
  | { type: "exit"; code: number | null; signal: string | null };

/** Why a run failed, which decides what happens next (fallback, retry or stop). */
export type FailureKind = "quota" | "auth" | "crash" | "timeout" | "unknown";

/** Drives one AI coding CLI through its official headless mode (CLAUDE.md §2.4). */
export interface WorkerAdapter {
  /** Matches a worker id in the config, e.g. "gemini". */
  readonly id: string;
  /** Checks installation, version and login without changing anything. */
  detect(): Promise<WorkerHealth>;
  /** Runs one attempt. Aborting the signal must stop the CLI and still end with an `exit`. */
  run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent>;
  /** Classifies a failed run from its combined output and exit code (null = killed). */
  classifyFailure(output: string, exitCode: number | null): FailureKind;
}

/** A regex per failure kind, checked in the order quota, auth, crash. */
export interface FailurePatterns {
  quota: RegExp;
  auth: RegExp;
  crash?: RegExp;
}

/**
 * Shared classification: a missing exit code means the run was killed (timeout); otherwise
 * the first matching pattern wins, and an unmatched non-zero exit is "unknown".
 */
export function classifyByPatterns(
  output: string,
  exitCode: number | null,
  patterns: FailurePatterns,
): FailureKind {
  if (exitCode === null) return "timeout";
  if (patterns.quota.test(output)) return "quota";
  if (patterns.auth.test(output)) return "auth";
  if (patterns.crash?.test(output)) return "crash";
  return "unknown";
}

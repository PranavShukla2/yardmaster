import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Options for one command execution. */
export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called for every output line as it arrives (before any redaction). */
  onLine?: (stream: "stdout" | "stderr", line: string) => void;
  /** Extra environment variables on top of the minimal safe set. */
  env?: Record<string, string>;
  /** The task this command belongs to, so its container can be found for resource meters. */
  taskId?: string;
}

/** How a command ended. `exitCode` is null when it was killed. */
export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  /** True when the container was killed for exceeding its memory cap. */
  oomKilled?: boolean;
  durationMs: number;
}

/**
 * Runs shell commands somewhere. The Docker runner (#22) is the sandboxed implementation;
 * HostExecutor exists for tests and for CLIs that can't run in a container, and reports
 * `isolation: "none"` so the dashboard can say so.
 */
export interface CommandExecutor {
  readonly isolation: "container" | "none";
  exec(command: string, options: ExecOptions): Promise<ExecResult>;
}

/** Variables passed through from Yardmaster's own environment. Everything else is dropped. */
const PASSTHROUGH_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "SHELL", "USER"];

/**
 * The environment untrusted commands get: a small allowlist, never the full parent env, so
 * worker-written tests can't read ANTHROPIC_API_KEY or other secrets Yardmaster runs with.
 */
export function safeEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { CI: "1" };
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/** Grace period between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** Runs commands directly on the host with `/bin/sh -c`, killing the whole process group. */
export class HostExecutor implements CommandExecutor {
  readonly isolation = "none" as const;

  exec(command: string, options: ExecOptions): Promise<ExecResult> {
    const started = performance.now();
    return new Promise((resolve, reject) => {
      // detached: the shell leads its own process group, so a kill also reaches grandchildren
      // (e.g. the node process behind `pnpm test`).
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: options.cwd,
        env: safeEnv(options.env),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let timedOut = false;
      let aborted = false;
      let killTimer: NodeJS.Timeout | undefined;

      const killGroup = (signal: NodeJS.Signals) => {
        if (child.pid === undefined || child.exitCode !== null) return;
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          // ESRCH: the group already exited between the check and the kill.
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      };
      const stop = () => {
        killGroup("SIGTERM");
        killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs);
      const onAbort = () => {
        aborted = true;
        stop();
      };
      if (options.signal?.aborted) onAbort();
      options.signal?.addEventListener("abort", onAbort, { once: true });

      for (const stream of ["stdout", "stderr"] as const) {
        createInterface({ input: child[stream], crlfDelay: Number.POSITIVE_INFINITY }).on(
          "line",
          (line) => options.onLine?.(stream, line),
        );
      }

      child.on("error", (error) => {
        clearTimeout(timeout);
        reject(
          new Error(`Could not start /bin/sh for "${command}" in ${options.cwd}: ${error.message}`),
        );
      });
      child.on("close", (exitCode, signal) => {
        clearTimeout(timeout);
        clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode,
          signal,
          timedOut,
          aborted,
          durationMs: Math.round(performance.now() - started),
        });
      });
    });
  }
}

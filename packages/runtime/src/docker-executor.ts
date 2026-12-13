import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { CommandExecutor, ExecOptions, ExecResult } from "./executor.js";

/** Resource caps and sandbox settings for one task's containers. */
export interface DockerLimits {
  image: string;
  memMb: number;
  cpus: number;
  /** Max processes in the container; stops fork bombs. Default 512. */
  pidsLimit?: number;
  /** "none" (default) blocks all network access; "bridge" allows it. */
  network?: "none" | "bridge";
  /** Size of the writable /tmp. Default 512 MB. */
  tmpfsMb?: number;
  /** "uid:gid" to run as, so files in the worktree stay owned by the user. */
  user?: string;
}

/** The container label that names the task a container runs for. */
export const TASK_LABEL = "yardmaster.task";

/**
 * The `docker run` arguments for one command: the worktree mounted read-write at /work and
 * nothing else writable, no capabilities, no privilege escalation, capped memory/CPU/pids,
 * and no network unless asked. Exposed for tests.
 */
export function buildRunArgs(
  name: string,
  command: string,
  cwd: string,
  limits: DockerLimits,
  env: Record<string, string> = {},
  taskId?: string,
): string[] {
  const args = [
    "run",
    "--init",
    "--name",
    name,
    "--label",
    "yardmaster=1",
    "--memory",
    `${limits.memMb}m`,
    // Same as --memory: no swap on top, so the cap is real.
    "--memory-swap",
    `${limits.memMb}m`,
    "--cpus",
    String(limits.cpus),
    "--pids-limit",
    String(limits.pidsLimit ?? 512),
    "--network",
    limits.network ?? "none",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,nosuid,size=${limits.tmpfsMb ?? 512}m`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--volume",
    `${cwd}:/work:rw`,
    "--workdir",
    "/work",
  ];
  if (taskId) args.push("--label", `${TASK_LABEL}=${taskId}`);
  if (limits.user) args.push("--user", limits.user);
  for (const [key, value] of Object.entries({ CI: "1", HOME: "/tmp", ...env })) {
    args.push("--env", `${key}=${value}`);
  }
  args.push(limits.image, "/bin/sh", "-c", command);
  return args;
}

/**
 * Decides whether a container run ended in an out-of-memory kill. Docker only reliably sets
 * State.OOMKilled when the container's main process dies. When the kernel kills a child (e.g.
 * `tail` under `sh`), the shell exits 137 = 128 + SIGKILL. If Yardmaster didn't send that kill
 * (no timeout or abort), then in a memory-capped container with no capabilities it is almost
 * always the OOM killer.
 */
export function wasOomKilled(run: {
  flagged: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}): boolean {
  return run.flagged || (run.exitCode === 137 && !run.timedOut && !run.aborted);
}

function docker(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args[0]} failed: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
}

/**
 * Runs each command in a fresh, capped container with only the task's worktree mounted.
 * Timeouts and aborts `docker kill` the container (killing the CLI alone would leave it
 * running). Out-of-memory kills are reported via `oomKilled`.
 */
export class DockerExecutor implements CommandExecutor {
  readonly isolation = "container" as const;

  constructor(readonly limits: DockerLimits) {}

  exec(command: string, options: ExecOptions): Promise<ExecResult> {
    const started = performance.now();
    const name = `yardmaster-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const child = spawn(
        "docker",
        buildRunArgs(name, command, options.cwd, this.limits, options.env, options.taskId),
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let timedOut = false;
      let aborted = false;
      const kill = () => {
        docker(["kill", name]).catch(() => {
          // The container already exited, or never started; `close` reports the outcome.
        });
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs);
      const onAbort = () => {
        aborted = true;
        kill();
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
          new Error(`Could not run docker: ${error.message}. Is Docker installed and running?`),
        );
      });
      child.on("close", async (code) => {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", onAbort);
        const flagged =
          (
            await docker(["inspect", "--format", "{{.State.OOMKilled}}", name]).catch(() => "")
          ).trim() === "true";
        const oomKilled = wasOomKilled({ flagged, exitCode: code, timedOut, aborted });
        await docker(["rm", "--force", name]).catch(() => {
          // Never created (e.g. image pull failed); nothing to remove.
        });
        const killed = timedOut || aborted || oomKilled;
        resolve({
          exitCode: killed ? null : code,
          signal: killed ? "SIGKILL" : null,
          timedOut,
          aborted,
          oomKilled,
          durationMs: Math.round(performance.now() - started),
        });
      });
    });
  }
}

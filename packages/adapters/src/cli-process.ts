import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { WorkerEvent } from "./adapter.js";

/** Variables a worker CLI gets from Yardmaster's environment. Everything else is dropped. */
const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
];

/**
 * The environment a worker CLI runs with: enough to find its binary and the login the user made
 * (HOME, the OS keychain), and nothing else. Provider API keys such as OPENAI_API_KEY or
 * GEMINI_API_KEY are left out on purpose, so a CLI can't silently switch from the user's account
 * login to per-token billing, and Yardmaster's own secrets never reach a worker.
 */
export function workerEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/** One CLI invocation. The command runs without a shell: prompt text is never parsed as code. */
export interface CliInvocation {
  command: string;
  args: readonly string[];
  cwd: string;
  /** Written to stdin, which is then closed. Without it, stdin is empty. */
  stdin?: string;
  env?: Record<string, string>;
  /** Kill the process group after this long. */
  timeoutMs: number;
}

/** Grace period between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2_000;

/**
 * Runs a CLI and streams its output as WorkerEvents: one `log` per line, then exactly one
 * `exit`. Aborting or timing out kills the whole process group (the CLI's own children too) and
 * still ends with an `exit` whose code is null. A CLI that can't start ends with exit code 127
 * after a stderr line saying why.
 */
export async function* runCli(
  invocation: CliInvocation,
  signal: AbortSignal,
): AsyncIterable<WorkerEvent> {
  const queue: WorkerEvent[] = [];
  let wake: (() => void) | undefined;
  const push = (event: WorkerEvent) => {
    queue.push(event);
    wake?.();
  };

  if (signal.aborted) {
    yield { type: "exit", code: null, signal: "SIGTERM" };
    return;
  }

  const child = spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env ?? workerEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    // Its own process group, so a kill reaches everything the CLI started.
    detached: true,
  });

  let killedBy: string | null = null;
  let graceTimer: NodeJS.Timeout | undefined;
  const kill = (reason: string) => {
    if (killedBy !== null || child.exitCode !== null) return;
    killedBy = reason;
    signalGroup(child.pid, "SIGTERM");
    graceTimer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
  };
  const timer = setTimeout(() => kill("timeout"), invocation.timeoutMs);
  const onAbort = () => kill("abort");
  signal.addEventListener("abort", onAbort, { once: true });

  let open = 2;
  let exit: WorkerEvent | undefined;
  const finish = () => {
    if (open === 0 && exit) push(exit);
  };
  for (const [stream, source] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
  ] as const) {
    const lines = createInterface({ input: source, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on("line", (line) => push({ type: "log", stream, line }));
    lines.on("close", () => {
      open -= 1;
      finish();
    });
  }
  child.on("error", (error: NodeJS.ErrnoException) => {
    const why =
      error.code === "ENOENT"
        ? `"${invocation.command}" was not found on PATH; install it or check PATH.`
        : `couldn't start "${invocation.command}": ${error.message}`;
    push({ type: "log", stream: "stderr", line: why });
    exit = { type: "exit", code: 127, signal: null };
    open = 0;
    finish();
  });
  child.on("close", (code, sig) => {
    exit ??= killedBy
      ? { type: "exit", code: null, signal: sig ?? "SIGTERM" }
      : { type: "exit", code, signal: sig };
    finish();
  });
  // EPIPE when the CLI exits without reading stdin is not an error worth surfacing.
  child.stdin.on("error", () => undefined);
  child.stdin.end(invocation.stdin ?? "");

  try {
    while (true) {
      const event = queue.shift();
      if (event) {
        yield event;
        if (event.type === "exit") return;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    // The consumer stopped early (or we're done): never leave the CLI running.
    if (child.exitCode === null && child.signalCode === null) kill("abort");
    if (graceTimer && child.exitCode !== null) clearTimeout(graceTimer);
  }
}

function signalGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, sig);
  } catch (error) {
    // ESRCH: the group is already gone, which is the goal.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** The result of a short, read-only CLI call such as `--version`. */
export interface QuickResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a short read-only command (a version or login-status check) and collects its output.
 * Never throws: a missing binary answers code 127.
 */
export async function runQuick(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<QuickResult> {
  const out: string[] = [];
  const err: string[] = [];
  let code: number | null = null;
  for await (const event of runCli(
    {
      command,
      args,
      cwd: options.cwd ?? process.cwd(),
      timeoutMs: options.timeoutMs ?? 15_000,
      ...(options.env ? { env: options.env } : {}),
    },
    new AbortController().signal,
  )) {
    if (event.type === "log") (event.stream === "stdout" ? out : err).push(event.line);
    else code = event.code;
  }
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

import { realpathSync } from "node:fs";
import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  classifyByPatterns,
  type FailureKind,
  type TaskRun,
  type WorkerAdapter,
  type WorkerEvent,
  type WorkerHealth,
} from "../adapter.js";
import { runCli, runQuick, workerEnv } from "../cli-process.js";
import { AgyStreamReader } from "./stream.js";

/**
 * Settings for this session only (`--settings` never writes the user's settings.json).
 * `proceed-in-sandbox` lets shell commands run without approval only inside agy's terminal
 * sandbox, whose writable paths are the workspace plus temp and tool-cache dirs, with no network.
 * A command that would need to leave the sandbox asks, and headless mode denies what it can't ask.
 */
export const AGY_SESSION_SETTINGS = { toolPermission: "proceed-in-sandbox" } as const;

/**
 * Paths under the home directory that agy 1.5.30's sandbox profile leaves writable: tool caches,
 * and agy's knowledge and memory folders, where one task could leave notes that steer the next.
 */
export const AGY_HOME_WRITE_DENY = [
  ".cache",
  "Library/Caches",
  ".npm/_logs",
  ".gradle/caches",
  ".cargo/.global-cache",
  ".cargo/.package-cache",
  ".cargo/.package-cache-mutate",
  ".gemini/antigravity-cli/knowledge",
  ".gemini/antigravity-cli/memory",
] as const;

/** The per-run TMPDIR, relative to the worktree. It ignores itself, so it is never committed. */
export const TASK_TMP_DIR = ".yardmaster/tmp";

/** The places a run's sandbox should not write to, besides the ones agy already blocks. */
export interface AgyDenyInput {
  /** The task's worktree. */
  worktree: string;
  home: string;
  /** Yardmaster's own $TMPDIR, which agy's sandbox would leave writable. */
  tmpDir?: string | undefined;
  /** Resolves symlinks (/tmp → /private/tmp on macOS). Default: realpath, or the path itself. */
  real?: (path: string) => string;
}

/**
 * The directories to pass as `write_file` deny rules: /tmp, Yardmaster's $TMPDIR, tool caches
 * and agy's memory folders, each in its written and its resolved form, since agy's profile lists
 * both. A directory that holds the worktree is left out: agy applies a deny rule to its own file
 * edits too, even inside the workspace, so denying it would stop all edits.
 */
export function agyDenyDirs(input: AgyDenyInput): string[] {
  const real = input.real ?? realOrSelf;
  const worktree = real(resolve(input.worktree));
  const candidates = [
    ["/tmp", "/private/tmp"],
    ...(input.tmpDir ? [[resolve(input.tmpDir)]] : []),
    ...AGY_HOME_WRITE_DENY.map((p) => [join(input.home, p)]),
  ];
  const denied = new Set<string>();
  for (const group of candidates) {
    const forms = [...new Set(group.flatMap((p) => [p, real(p)]))];
    if (forms.some((dir) => worktree === dir || worktree.startsWith(`${dir}${sep}`))) continue;
    for (const dir of forms) denied.add(dir);
  }
  return [...denied];
}

/** The `--settings` object: sandboxed commands, plus a `write_file` deny rule per directory. */
export function agySessionSettings(deny: readonly string[] = []): Record<string, unknown> {
  if (deny.length === 0) return { ...AGY_SESSION_SETTINGS };
  return {
    ...AGY_SESSION_SETTINGS,
    permissions: { deny: deny.map((dir) => `write_file(${dir})`) },
  };
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A path that doesn't exist yet is denied as written; agy matches rules by path.
    return path;
  }
}

/** Extra time agy gets past its own `--print-timeout` to report a result before it's killed. */
const KILL_GRACE_S = 30;

/** Options for the Antigravity adapter. */
export interface AntigravityAdapterOptions {
  /** The command and leading arguments that start agy. Default `["agy"]`; tests inject a stand-in. */
  command?: readonly [string, ...string[]];
}

/**
 * The flags for one headless run. The prompt goes to stdin, never into argv. `deny` lists the
 * directories sandboxed commands and file edits may not write to (see `agyDenyDirs`).
 */
export function antigravityArgs(
  task: Pick<TaskRun, "timeoutS">,
  model?: string,
  deny: readonly string[] = [],
): string[] {
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    // Workspace edits are approved; commands follow toolPermission from the session settings.
    "--mode",
    "accept-edits",
    "--sandbox",
    "--settings",
    JSON.stringify(agySessionSettings(deny)),
    // A task prompt that starts with "/" is text for the model, not a CLI command.
    "--disable-slash-commands",
    "--print-timeout",
    `${task.timeoutS}s`,
    ...(model ? ["--model", model] : []),
  ];
}

/** The stdin message carrying one prompt (`--input-format stream-json`). */
export function promptMessage(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

/**
 * Drives the Antigravity CLI (`agy`), Google's coding agent for personal accounts, in headless
 * stream-json mode on the user's own sign-in. Commands run in agy's terminal sandbox; file edits
 * outside the worktree are denied because headless mode can't ask for approval.
 */
export class AntigravityAdapter implements WorkerAdapter {
  readonly id = "antigravity";
  readonly #model: string | undefined;
  readonly #command: readonly [string, ...string[]];

  constructor(
    worker: { model?: string | undefined } = {},
    options: AntigravityAdapterOptions = {},
  ) {
    this.#model = worker.model;
    this.#command = options.command ?? ["agy"];
  }

  async *run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent> {
    const [command, ...prefix] = this.#command;
    const reader = new AgyStreamReader();
    const deny = agyDenyDirs({ worktree: task.cwd, home: homedir(), tmpDir: tmpdir() });
    // Commands get their own TMPDIR inside the worktree, so mkdtemp works with /tmp denied and
    // temp files count toward the disk cap. agy adds $TMPDIR to its sandbox's writable paths.
    const tmp = join(task.cwd, TASK_TMP_DIR);
    await mkdir(tmp, { recursive: true });
    await writeFile(join(tmp, ".gitignore"), "*\n");
    try {
      for await (const event of runCli(
        {
          command,
          args: [...prefix, ...antigravityArgs(task, this.#model, deny)],
          cwd: task.cwd,
          stdin: promptMessage(task.prompt),
          // workerEnv drops GEMINI_API_KEY and friends, so agy can only use the user's sign-in.
          env: workerEnv({ TMPDIR: tmp }),
          timeoutMs: (task.timeoutS + KILL_GRACE_S) * 1000,
        },
        signal,
      )) {
        if (event.type === "log" && event.stream === "stdout") {
          for (const line of reader.read(event.line)) yield { type: "log", stream: "stdout", line };
          continue;
        }
        if (event.type === "exit" && event.code === 0 && reader.status !== "SUCCESS") {
          // agy exits 0 for ERROR, CANCELED and missing results too; that is not a success.
          yield {
            type: "log",
            stream: "stderr",
            line: `agy exited 0 without a SUCCESS result (status: ${reader.status ?? "none"}).`,
          };
          yield { type: "exit", code: 1, signal: null };
          return;
        }
        yield event;
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
      // Leaves .yardmaster/ alone unless it's now empty: it may hold the repo's own files.
      await rmdir(dirname(tmp)).catch(() => undefined);
    }
  }

  async detect(): Promise<WorkerHealth> {
    const [command, ...prefix] = this.#command;
    const quick = (...args: string[]) => runQuick(command, [...prefix, ...args]);
    const version = await quick("--version");
    if (version.code !== 0) {
      return {
        installed: false,
        version: null,
        authenticated: false,
        hint: "install the Antigravity CLI (`agy`, see https://antigravity.google/docs) and make sure it is on PATH",
      };
    }
    const found = /\d+\.\d+\.\d+\S*/.exec(version.stdout)?.[0] ?? null;
    // `login --status` exits 0 when signed in and 1 when not. Its output names the account, so
    // only the exit code is used.
    const login = await quick("login", "--status");
    if (login.code === 1) {
      return {
        installed: true,
        version: found,
        authenticated: false,
        hint: "run `agy` once and sign in with your Google account (or `agy login`)",
      };
    }
    if (login.code !== 0) return { installed: true, version: found, authenticated: "unknown" };
    const empty = exhaustedQuota((await quick("usage", "--json")).stdout);
    return {
      installed: true,
      version: found,
      authenticated: true,
      ...(empty ? { hint: `agy quota used up: ${empty}` } : {}),
    };
  }

  classifyFailure(output: string, exitCode: number | null): FailureKind {
    // Strings from agy 1.5.30's own messages (see fixtures/README.md).
    return classifyByPatterns(output, exitCode, {
      quota: /quota limit reached|quota exhausted|RESOURCE_EXHAUSTED|\b429\b/i,
      auth: /authentication required|not signed in/i,
      crash: /^panic: |goroutine \d+ \[running\]/m,
    });
  }
}

/**
 * Reads `agy usage --json` and describes the first bucket with nothing left, e.g.
 * "Weekly Limit Remaining is 0% until 2026-12-20T09:29:14Z", or null.
 */
export function exhaustedQuota(json: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    // Unreadable output says nothing about quota; detect() reports health without it.
    return null;
  }
  // The shape agy 1.5.30 prints (fixtures/usage.json); every field is still checked below.
  const groups = (parsed as UsageJson | null)?.command?.data?.groups;
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (typeof bucket?.remaining_fraction === "number" && bucket.remaining_fraction <= 0) {
        return `${bucket.name ?? bucket.id ?? "a limit"} is 0% until ${bucket.reset_time ?? "its reset"}`;
      }
    }
  }
  return null;
}

interface UsageJson {
  command?: {
    data?: {
      groups?: Array<{
        buckets?: Array<{
          id?: string;
          name?: string;
          remaining_fraction?: number;
          reset_time?: string;
        } | null>;
      } | null>;
    };
  };
}

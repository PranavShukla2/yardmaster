import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  classifyByPatterns,
  type FailureKind,
  type TaskRun,
  type WorkerAdapter,
  type WorkerEvent,
  type WorkerHealth,
} from "./adapter.js";

/** What one fake run does. */
export interface FakeScript {
  /** Lines to emit, in order, optionally after a delay. */
  lines?: Array<{ stream?: "stdout" | "stderr"; line: string; delayMs?: number }>;
  /** Files to write inside the worktree, keyed by path relative to it. */
  files?: Record<string, string>;
  /** Exit code once the lines are out. Default 0. Ignored when `hang` is set. */
  exitCode?: number;
  /** Never finish on its own: only an abort ends the run, like a stuck CLI. */
  hang?: boolean;
  /** Throw from inside the run instead of exiting, like an adapter bug. */
  throws?: Error;
}

/** Options for the fake adapter. */
export interface FakeAdapterOptions {
  id?: string;
  health?: WorkerHealth;
  /** A fixed script, or one chosen per run (e.g. fail the first attempt, pass the second). */
  script?: FakeScript | ((run: TaskRun, runIndex: number) => FakeScript);
}

/** Thrown when a fake script tries to write outside the worktree. */
export class OutsideWorktreeError extends Error {
  override readonly name = "OutsideWorktreeError";
}

/**
 * A scriptable worker for tests: simulates success, failing output, quota exhaustion, login
 * problems, hangs and adapter crashes without any real CLI.
 */
export class FakeAdapter implements WorkerAdapter {
  readonly id: string;
  /** Every TaskRun this adapter received, in order. */
  readonly runs: TaskRun[] = [];
  readonly #health: WorkerHealth;
  readonly #script: NonNullable<FakeAdapterOptions["script"]>;

  constructor(options: FakeAdapterOptions = {}) {
    this.id = options.id ?? "fake";
    this.#health = options.health ?? {
      installed: true,
      version: "0.0.0-fake",
      authenticated: true,
    };
    this.#script = options.script ?? {};
  }

  async detect(): Promise<WorkerHealth> {
    return { ...this.#health };
  }

  async *run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent> {
    const index = this.runs.push(task) - 1;
    const script = typeof this.#script === "function" ? this.#script(task, index) : this.#script;
    try {
      for (const [path, content] of Object.entries(script.files ?? {})) {
        await writeInside(task.cwd, path, content);
      }
      for (const { stream = "stdout", line, delayMs = 0 } of script.lines ?? []) {
        if (delayMs > 0) await sleep(delayMs, undefined, { signal });
        signal.throwIfAborted();
        yield { type: "log", stream, line };
      }
      if (script.throws) throw script.throws;
      if (script.hang) await sleep(2 ** 31 - 1, undefined, { signal });
      signal.throwIfAborted();
      yield { type: "exit", code: script.exitCode ?? 0, signal: null };
    } catch (error) {
      if (!signal.aborted) throw error;
      yield { type: "exit", code: null, signal: "SIGTERM" };
    }
  }

  classifyFailure(output: string, exitCode: number | null): FailureKind {
    return classifyByPatterns(output, exitCode, {
      quota: /quota exceeded|rate limit|\b429\b/i,
      auth: /not logged in|unauthenticated|\b401\b/i,
      crash: /panic:|segmentation fault/i,
    });
  }
}

async function writeInside(root: string, path: string, content: string): Promise<void> {
  const target = resolve(root, path);
  const rel = relative(resolve(root), target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new OutsideWorktreeError(`Refusing to write "${path}": it resolves outside ${root}.`);
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

import type { FailureKind, WorkerAdapter, WorkerEvent } from "@yardmaster/adapters";
import {
  awaitingClaude,
  type ClaudeModel,
  type Config,
  claudeModelFor,
  nextEscalation,
  redact,
  type Task,
  type TaskStore,
  type YardmasterBus,
} from "@yardmaster/core";
import { runAcceptance } from "./acceptance.js";
import { abortedByCap } from "./caps.js";
import type { CommandExecutor } from "./executor.js";
import { buildPrompt } from "./prompt.js";
import type { WorktreeManager } from "./worktree-manager.js";

/** Everything the runner needs. All of it is injected so tests can use fakes. */
export interface TaskRunnerDeps {
  store: TaskStore;
  worktrees: WorktreeManager;
  adapters: ReadonlyMap<string, WorkerAdapter>;
  /** Where a task's acceptance commands run; a DockerExecutor unless isolation is unavailable. */
  executorFor: (task: Task) => CommandExecutor;
  bus?: YardmasterBus;
  /** The ref new worktrees start from. Default "HEAD". */
  baseRef?: string;
  /** Creates the worker's wall-clock deadline. Default AbortSignal.timeout; injectable for tests. */
  deadline?: (ms: number) => AbortSignal;
  /** Enables tier escalation after rejections (ADR 0003). Without it, tasks stay on their tier. */
  routing?: { workers: Config["workers"]; escalateAfterFailures: number };
}

/** Thrown when submitHandoff is called for a task that isn't parked for Claude Code. */
export class HandoffError extends Error {
  override readonly name = "HandoffError";
}

/** What Claude Code needs to run a parked task in its own subagent. */
export interface Handoff {
  model: ClaudeModel;
  worktree_path: string;
  /** The full instruction for the subagent, including earlier feedback. */
  prompt: string;
}

/** The hand-off for a task parked for Claude Code, or null for any other task. */
export function handoffFor(task: Task): Handoff | null {
  const model = claudeModelFor(task.worker);
  if (!model || !awaitingClaude(task) || !task.worktree_path) return null;
  return {
    model,
    worktree_path: task.worktree_path,
    prompt: buildPrompt(task, { workdir: task.worktree_path }),
  };
}

/** How many output lines go into a failure summary. */
const SUMMARY_TAIL_LINES = 40;
/** How many output lines failure classification looks at (a quota error can scroll by early). */
const CLASSIFY_TAIL_LINES = 400;

interface WorkerRun {
  exitCode: number | null;
  threw: string | undefined;
  timedOut: boolean;
  /** Up to CLASSIFY_TAIL_LINES redacted lines, for classification. */
  output: string;
  /** Up to SUMMARY_TAIL_LINES redacted lines, for summaries. */
  tail: string;
}

/**
 * Drives one attempt of a queued task through worktree → worker → snapshot → acceptance, and
 * leaves it in needs_review, queued (for a retry), failed or cancelled. Every status change
 * goes through the store, so the state machine guards every step.
 */
export class TaskRunner {
  constructor(private readonly deps: TaskRunnerDeps) {}

  /**
   * Runs one attempt. Aborting `signal` cancels the task, or ends it in cap_exceeded when the
   * abort reason is a CapExceeded. Returns the task's final state.
   */
  async runAttempt(
    taskId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Task> {
    const { store, worktrees } = this.deps;
    const queued = store.require(taskId);
    const worktree = await worktrees.create(queued.id, this.deps.baseRef ?? "HEAD");
    store.update(queued.id, { branch: worktree.branch, worktree_path: worktree.path });
    const task = store.transition(queued.id, "running");
    // A cancel or cap breach can land while the worktree is being created. Check before parking a
    // Claude-routed task, or it would sit in running after the caller was told it stopped (#131).
    if (signal.aborted) return this.#stopped(task.id, signal);

    const model = claudeModelFor(task.worker);
    if (model) {
      // Yardmaster never runs Claude (CLAUDE.md §2.1–2.2): park the task in running for a Claude
      // Code subagent, which hands the work back through submitHandoff (ADR 0006).
      this.#log(
        task.id,
        "system",
        `waiting for a Claude Code subagent (model "${model}") to work in ${worktree.path}`,
      );
      return task;
    }
    const adapter = this.deps.adapters.get(task.worker);
    if (!adapter) {
      return this.#fail(
        task.id,
        `No adapter is registered for worker "${task.worker}". Check the workers list in yardmaster.config.json.`,
      );
    }

    const run = await this.#runWorker(adapter, task, worktree.path, signal);
    if (signal.aborted) return this.#stopped(task.id, signal);
    if (run.exitCode !== 0) return this.#handleWorkerFailure(adapter, task, run);
    return this.#verify(task, worktree.path, signal);
  }

  /**
   * Takes back a task a Claude Code subagent worked on (ADR 0006): snapshots the worktree and
   * runs acceptance exactly as for a CLI worker. Throws HandoffError unless the task is parked
   * for Claude Code.
   */
  async submitHandoff(
    taskId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Task> {
    const task = this.deps.store.require(taskId);
    if (!awaitingClaude(task) || !task.worktree_path) {
      throw new HandoffError(
        `Task ${taskId} isn't waiting for Claude Code (it is "${task.status}" on "${task.worker}").`,
      );
    }
    this.#log(task.id, "system", "Claude Code submitted its work; verifying");
    return this.#verify(task, task.worktree_path, signal);
  }

  /** Commits the attempt's changes and runs acceptance: needs_review, or rejected and requeued. */
  async #verify(task: Task, worktreePath: string, signal: AbortSignal): Promise<Task> {
    const { store, worktrees } = this.deps;
    await worktrees.commitAll(task.id, `yardmaster: ${task.id} attempt ${task.attempts + 1}`);
    store.update(task.id, {
      diff_stats: await worktrees.diffStats(task.id, this.deps.baseRef ?? "HEAD"),
    });
    const verifying = store.transition(task.id, "verifying");

    const acceptance = await runAcceptance(this.deps.executorFor(verifying), {
      cwd: worktreePath,
      commands: verifying.acceptance_commands,
      commandTimeoutS: verifying.budgets.timeout_s,
      totalTimeoutS: verifying.budgets.timeout_s,
      signal,
      taskId: task.id,
      onLine: (_command, stream, line) => this.#log(task.id, stream, line),
    });
    if (signal.aborted) return this.#stopped(task.id, signal);
    if (acceptance.passed) return store.transition(task.id, "needs_review");

    store.transition(task.id, "rejected", {
      feedback: { source: "acceptance", message: acceptance.feedback ?? "Acceptance failed." },
    });
    return this.requeueOrFail(task.id);
  }

  /**
   * Decides what happens to a rejected task (acceptance or reviewer). It escalates to the next
   * tier when this tier has had `escalateAfterFailures` failures or is out of retries and a
   * higher tier has a worker. Otherwise it retries on the same tier while retries remain, and
   * fails once none do (retries are counted per tier, ADR 0003).
   */
  requeueOrFail(taskId: string): Task {
    const { store, routing } = this.deps;
    const task = store.require(taskId);
    const failuresOnTier = task.attempts + 1;
    const retriesLeft = task.attempts < task.budgets.max_retries;
    if (routing && (failuresOnTier >= routing.escalateAfterFailures || !retriesLeft)) {
      const up = nextEscalation(task.tier, routing.workers);
      if (up) {
        this.#log(
          task.id,
          "system",
          `escalating from "${task.tier}" to "${up.tier}" on "${up.worker}"`,
        );
        return store.transition(task.id, "queued", { escalation: up });
      }
    }
    if (retriesLeft) return store.transition(task.id, "queued");
    const last = task.feedback.at(-1)?.message ?? "";
    return this.#fail(
      task.id,
      `Retries exhausted after ${task.feedback.length} attempts; the "${task.tier}" tier was the highest available.\n${last}`,
    );
  }

  async #runWorker(
    adapter: WorkerAdapter,
    task: Task,
    cwd: string,
    signal: AbortSignal,
  ): Promise<WorkerRun> {
    const tail: string[] = [];
    let exitCode: number | null = null;
    let threw: string | undefined;
    const budgetMs = task.budgets.timeout_s * 1_000;
    const deadline = this.deps.deadline
      ? this.deps.deadline(budgetMs)
      : AbortSignal.timeout(budgetMs);
    const workerSignal = AbortSignal.any([signal, deadline]);
    try {
      const events: AsyncIterable<WorkerEvent> = adapter.run(
        { taskId: task.id, cwd, prompt: buildPrompt(task), timeoutS: task.budgets.timeout_s },
        workerSignal,
      );
      for await (const event of events) {
        if (event.type === "exit") {
          exitCode = event.code;
          break;
        }
        const line = redact(event.line);
        tail.push(line);
        if (tail.length > CLASSIFY_TAIL_LINES) tail.shift();
        this.#log(task.id, event.stream, line);
      }
    } catch (error) {
      threw = redact(error instanceof Error ? error.message : String(error));
    }
    return {
      exitCode,
      threw,
      timedOut: deadline.aborted && !signal.aborted,
      output: tail.join("\n"),
      tail: tail.slice(-SUMMARY_TAIL_LINES).join("\n"),
    };
  }

  /**
   * Turns a failed worker run into the right move (CLAUDE.md §1, quota-aware routing):
   * - quota: quota_exhausted, then re-queued on the next worker in the chain, or failed.
   * - timeout: cap_exceeded, since the wall-clock budget is a resource cap.
   * - auth: failed, telling the user to log in to that CLI themselves.
   * - crash / unknown: failed, with the output tail.
   */
  #handleWorkerFailure(adapter: WorkerAdapter, task: Task, run: WorkerRun): Task {
    const { store } = this.deps;
    const kind: FailureKind = run.threw
      ? "crash"
      : run.timedOut
        ? "timeout"
        : adapter.classifyFailure(run.output, run.exitCode);
    this.#log(task.id, "system", `worker "${task.worker}" failed: ${kind}`);

    switch (kind) {
      case "quota": {
        store.update(task.id, { result_summary: `Worker "${task.worker}" is out of quota.` });
        const exhausted = store.transition(task.id, "quota_exhausted");
        if (exhausted.fallback_chain.length === 0) {
          return this.#fail(
            task.id,
            `Worker "${task.worker}" is out of quota and the fallback chain is empty. Wait for the quota to reset or add workers to the chain.`,
          );
        }
        return store.transition(task.id, "queued");
      }
      case "timeout":
        store.update(task.id, {
          result_summary: `Worker "${task.worker}" hit the ${task.budgets.timeout_s}s time budget.\n${run.tail}`,
        });
        return store.transition(task.id, "cap_exceeded");
      case "auth":
        return this.#fail(
          task.id,
          `Worker "${task.worker}" is not logged in. Log in to its CLI yourself, then retry; Yardmaster never handles credentials.\n${run.tail}`,
        );
      default: {
        const how = run.threw ? `crashed: ${run.threw}` : `exited with code ${run.exitCode}`;
        return this.#fail(task.id, `Worker "${task.worker}" ${how}.\n${run.tail}`);
      }
    }
  }

  /** Ends an aborted attempt: cap_exceeded for a cap breach, otherwise cancelled. */
  #stopped(taskId: string, signal: AbortSignal): Task {
    const cap = abortedByCap(signal);
    if (!cap) return this.deps.store.transition(taskId, "cancelled");
    this.#log(taskId, "system", `stopped: ${cap.message}`);
    this.deps.store.update(taskId, { result_summary: cap.message });
    return this.deps.store.transition(taskId, "cap_exceeded");
  }

  #fail(taskId: string, summary: string): Task {
    this.deps.store.update(taskId, { result_summary: summary });
    return this.deps.store.transition(taskId, "failed");
  }

  #log(taskId: string, stream: "stdout" | "stderr" | "system", line: string): void {
    this.deps.bus?.emit("task.log", {
      task_id: taskId,
      stream,
      line,
      at: new Date().toISOString(),
    });
  }
}

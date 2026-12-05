import type { WorkerAdapter, WorkerEvent } from "@yardmaster/adapters";
import { redact, type Task, type TaskStore, type YardmasterBus } from "@yardmaster/core";
import { runAcceptance } from "./acceptance.js";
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
}

/** How many output lines to keep for failure summaries. */
const OUTPUT_TAIL_LINES = 40;

/**
 * Drives one attempt of a queued task through worktree → worker → snapshot → acceptance, and
 * leaves it in needs_review, queued (for a retry), failed or cancelled. Every status change
 * goes through the store, so the state machine guards every step.
 */
export class TaskRunner {
  constructor(private readonly deps: TaskRunnerDeps) {}

  /** Runs one attempt. Aborting `signal` cancels the task. Returns the task's final state. */
  async runAttempt(
    taskId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Task> {
    const { store, worktrees } = this.deps;
    const queued = store.require(taskId);
    const worktree = await worktrees.create(queued.id, this.deps.baseRef ?? "HEAD");
    store.update(queued.id, { branch: worktree.branch, worktree_path: worktree.path });
    const task = store.transition(queued.id, "running");

    const adapter = this.deps.adapters.get(task.worker);
    if (!adapter) {
      return this.#fail(
        task.id,
        `No adapter is registered for worker "${task.worker}". Check the workers list in yardmaster.config.json.`,
      );
    }

    const run = await this.#runWorker(adapter, task, worktree.path, signal);
    if (signal.aborted) return store.transition(task.id, "cancelled");
    if (run.exitCode !== 0) {
      const how = run.threw ? `crashed: ${run.threw}` : `exited with code ${run.exitCode}`;
      return this.#fail(task.id, `Worker "${task.worker}" ${how}.\n${run.tail}`);
    }

    await worktrees.commitAll(task.id, `yardmaster: ${task.id} attempt ${task.attempts + 1}`);
    store.update(task.id, {
      diff_stats: await worktrees.diffStats(task.id, this.deps.baseRef ?? "HEAD"),
    });
    const verifying = store.transition(task.id, "verifying");

    const acceptance = await runAcceptance(this.deps.executorFor(verifying), {
      cwd: worktree.path,
      commands: verifying.acceptance_commands,
      commandTimeoutS: verifying.budgets.timeout_s,
      totalTimeoutS: verifying.budgets.timeout_s,
      signal,
      onLine: (_command, stream, line) => this.#log(task.id, stream, line),
    });
    if (signal.aborted) return store.transition(task.id, "cancelled");
    if (acceptance.passed) return store.transition(task.id, "needs_review");

    const rejected = store.transition(task.id, "rejected", {
      feedback: { source: "acceptance", message: acceptance.feedback ?? "Acceptance failed." },
    });
    return rejected.attempts < rejected.budgets.max_retries
      ? store.transition(task.id, "queued")
      : this.#fail(
          task.id,
          `Retries exhausted after ${rejected.attempts + 1} attempts.\n${acceptance.feedback ?? ""}`,
        );
  }

  async #runWorker(adapter: WorkerAdapter, task: Task, cwd: string, signal: AbortSignal) {
    const tail: string[] = [];
    let exitCode: number | null = null;
    let threw: string | undefined;
    const workerSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(task.budgets.timeout_s * 1_000),
    ]);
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
        if (tail.length > OUTPUT_TAIL_LINES) tail.shift();
        this.#log(task.id, event.stream, line);
      }
    } catch (error) {
      threw = redact(error instanceof Error ? error.message : String(error));
    }
    return { exitCode, threw, tail: tail.join("\n") };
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

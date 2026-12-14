import {
  type Config,
  claudeModelFor,
  generateTaskId,
  IllegalTransitionError,
  NewTaskInputSchema,
  NoWorkerError,
  RepoPathSchema,
  resolveNewTask,
  TASK_STATUSES,
  type Task,
  TaskNotFoundError,
  type TaskStore,
  type YardmasterBus,
} from "@yardmaster/core";
import { handoffFor, IntegrationError, type IntegrationResult } from "@yardmaster/runtime";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError, z } from "zod";
import { registerClaudeHooks } from "./claude-hooks.js";
import { registerDashboard } from "./dashboard-static.js";
import type { IntegrationState } from "./integration-watch.js";
import { refuseReason } from "./request-guard.js";
import { SubmitError } from "./scheduler.js";
import type { TaskLogView } from "./task-logs.js";
import type { WorkerStatus } from "./workers.js";

/** What the API needs. Everything is injected, so tests can use fakes. */
export interface AppDeps {
  store: TaskStore;
  config: Config;
  /**
   * The task queue: new tasks wake it, cancels go through it so running work stops, and Claude
   * Code hand-offs are submitted to it for verification (ADR 0006).
   */
  scheduler: { tick(): void; cancel(taskId: string): Promise<Task>; submit(taskId: string): void };
  /** TaskRunner.requeueOrFail: retry, escalate or fail after a rejection. */
  requeueOrFail: (taskId: string) => Task;
  /**
   * WorktreeManager.discard: puts paths in the task's worktree back as they were before the task
   * and commits that. Unset: a reject that names paths to discard is refused.
   */
  discard?: (taskId: string, paths: readonly string[]) => Promise<string | null>;
  /** The task branch's redacted diff against its base. */
  diff: (taskId: string) => Promise<string>;
  /**
   * Merges a reviewed task's branch into config.integration_branch (mergeIntoIntegration) and
   * cleans up its worktree once merged.
   */
  accept: (task: Task) => Promise<IntegrationResult>;
  /** The integration branch's latest re-check (IntegrationWatch, #77). */
  integration?: () => IntegrationState;
  /** Every configured worker with its health (workerStatuses). */
  workers: () => Promise<WorkerStatus[]>;
  /** Recent log lines per task. Unset: every task reads as having no kept output. */
  logs?: { get(taskId: string): TaskLogView };
  /** The built dashboard (packages/dashboard/dist), served at /. Unset: / explains how to build it. */
  dashboardDir?: string;
  /** Where Claude Code hook events are republished. */
  bus?: YardmasterBus;
  now?: () => string;
}

const TaskListQuery = z.strictObject({
  status: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(",") : []))
    .pipe(z.array(z.enum(TASK_STATUSES))),
});
const TaskParams = z.strictObject({ id: z.string().min(1) });
const RejectBody = z.strictObject({
  message: z.string().trim().min(1, { error: "say what needs to change; the worker sees this" }),
  /** Paths to put back as they were before the task, for strays the worker can't delete (#120). */
  discard: z.array(RepoPathSchema).max(100).optional(),
});

/**
 * Builds the monitor's HTTP API. It binds to loopback (config.monitor), and also refuses
 * requests whose Host isn't loopback (DNS rebinding) or that come from another origin (a web
 * page in the user's browser), because this API can create, accept and cancel tasks.
 * `monitor.allow_remote` turns both checks off deliberately.
 */
export function createApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.addHook("onRequest", async (request, reply) => {
    const reason = refuseReason(request.headers, deps.config);
    if (reason) return reply.code(403).send({ error: reason });
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: z.prettifyError(error) });
    }
    if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: error.message });
    if (error instanceof NoWorkerError) return reply.code(422).send({ error: error.message });
    if (
      error instanceof IllegalTransitionError ||
      error instanceof IntegrationError ||
      error instanceof SubmitError
    ) {
      return reply.code(409).send({ error: error.message });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: (error as Error).message });
    }
    console.error("[yardmaster] monitor API error:", error);
    return reply.code(500).send({ error: "Internal error in the monitor; see its log." });
  });

  // Where acceptance commands run, for the dashboard; worker CLIs always run on the host (ADR 0007).
  app.get("/api/health", async () => ({
    ok: true,
    isolation: deps.config.isolation.image ? "container" : "none",
  }));
  registerClaudeHooks(app, deps.bus, deps.now);

  app.get("/api/tasks", async (request) => {
    const { status } = TaskListQuery.parse(request.query);
    return deps.store.list({ status });
  });

  app.get("/api/tasks/:id", async (request) => {
    const { id } = TaskParams.parse(request.params);
    const task = deps.store.require(id);
    return { task, history: deps.store.history(id), handoff: handoffFor(task) };
  });

  app.get("/api/workers", async () => deps.workers());

  app.get("/api/integration", async () =>
    deps.integration
      ? deps.integration()
      : { status: "unknown", branch: deps.config.integration_branch },
  );

  /** Where a task would go, without creating it; a Claude route is Claude Code's to run. */
  app.post("/api/route", async (request) => {
    const { tier, tier_source, worker, fallback_chain } = resolve(request.body);
    return { tier, tier_source, worker, fallback_chain, claude_model: claudeModelFor(worker) };
  });

  app.post("/api/tasks", async (request, reply) => {
    // Claude-routed tasks are queued too; the runner parks them for Claude Code (ADR 0006).
    const task = resolve(request.body);
    deps.store.insert(task);
    deps.scheduler.tick();
    return reply.code(201).send(task);
  });

  app.post("/api/tasks/:id/cancel", async (request) => {
    const { id } = TaskParams.parse(request.params);
    return deps.scheduler.cancel(id);
  });

  /** A Claude Code subagent finished a parked task: verify it in the background (ADR 0006). */
  app.post("/api/tasks/:id/submit", async (request, reply) => {
    const { id } = TaskParams.parse(request.params);
    deps.scheduler.submit(id);
    return reply.code(202).send(deps.store.require(id));
  });

  app.post("/api/tasks/:id/reject", async (request, reply) => {
    const { id } = TaskParams.parse(request.params);
    const { message, discard = [] } = RejectBody.parse(request.body);
    const task = deps.store.require(id);
    if (task.status !== "needs_review") {
      return reply.code(409).send({
        error: `Task ${id} is "${task.status}"; only a task waiting for review can be rejected.`,
      });
    }
    let feedback = message;
    if (discard.length > 0) {
      if (!deps.discard) {
        return reply.code(501).send({ error: "This monitor can't discard paths." });
      }
      try {
        await deps.discard(id, discard);
      } catch (error) {
        // Nothing moved yet, so the task stays in review and the reviewer can try again.
        return reply.code(409).send({
          error: `Couldn't discard ${discard.join(", ")} in task ${id}: ${error instanceof Error ? error.message : String(error)}. The task is still waiting for review.`,
        });
      }
      feedback += `\n\nThe reviewer discarded these paths, so they are back as they were before this task: ${discard.join(", ")}. Don't create them again.`;
    }
    deps.store.transition(id, "rejected", { feedback: { source: "reviewer", message: feedback } });
    const next = deps.requeueOrFail(id);
    deps.scheduler.tick();
    return next;
  });

  app.post("/api/tasks/:id/accept", async (request, reply) => {
    const { id } = TaskParams.parse(request.params);
    const task = deps.store.require(id);
    if (task.status !== "needs_review") {
      return reply.code(409).send({
        error: `Task ${id} is "${task.status}"; only a task waiting for review can be accepted.`,
      });
    }
    const branch = deps.config.integration_branch;
    const result = await deps.accept(task);
    if (!result.merged) {
      return reply.code(409).send({
        error: `Task ${id} conflicts with "${branch}" in: ${result.conflicts.join(", ")}. Nothing was merged, and the task is still waiting for review. Rejecting it won't help: a retry keeps the task's original base, so it conflicts again (#125). Merge it into "${branch}" by hand, or cancel it, merge "${branch}" into your main branch, and delegate it again.`,
      });
    }
    deps.store.update(id, {
      result_summary: `Merged into "${branch}" as ${result.commit.slice(0, 12)}.`,
    });
    return deps.store.transition(id, "accepted");
  });

  app.get("/api/tasks/:id/logs", async (request) => {
    const { id } = TaskParams.parse(request.params);
    deps.store.require(id);
    return deps.logs?.get(id) ?? { lines: [], dropped: 0 };
  });

  app.get("/api/tasks/:id/diff", async (request, reply) => {
    const { id } = TaskParams.parse(request.params);
    const task = deps.store.require(id);
    if (task.branch === null) {
      return reply.code(409).send({ error: `Task ${id} hasn't started yet, so it has no diff.` });
    }
    return reply.type("text/x-diff; charset=utf-8").send(await deps.diff(id));
  });

  function resolve(body: unknown): Task {
    const now = (deps.now ?? (() => new Date().toISOString()))();
    return resolveNewTask(NewTaskInputSchema.parse(body), deps.config, {
      id: generateTaskId(),
      now,
    });
  }

  registerDashboard(app, deps.dashboardDir);
  return app;
}

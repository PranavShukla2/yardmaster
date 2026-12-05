import {
  type Config,
  generateTaskId,
  IllegalTransitionError,
  NewTaskInputSchema,
  NoWorkerError,
  resolveNewTask,
  TASK_STATUSES,
  type Task,
  TaskNotFoundError,
  type TaskStore,
} from "@yardmaster/core";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError, z } from "zod";

/** What the API needs. Everything is injected, so tests can use fakes. */
export interface AppDeps {
  store: TaskStore;
  config: Config;
  /** The task queue: new tasks wake it, and cancels go through it so running work stops. */
  scheduler: { tick(): void; cancel(taskId: string): Promise<Task> };
  /** TaskRunner.requeueOrFail: retry, escalate or fail after a rejection. */
  requeueOrFail: (taskId: string) => Task;
  /** The task branch's redacted diff against its base. */
  diff: (taskId: string) => Promise<string>;
  now?: () => string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

function hostnameOf(hostHeader: string): string {
  // "127.0.0.1:4317" → "127.0.0.1", "[::1]:4317" → "::1"
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(hostHeader);
  return bracketed?.[1] ?? hostHeader.replace(/:\d+$/, "");
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(origin).hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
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
    if (deps.config.monitor.allow_remote) return;
    if (!LOOPBACK_HOSTNAMES.has(hostnameOf(request.headers.host ?? ""))) {
      return reply.code(403).send({
        error: "This monitor only accepts requests addressed to localhost.",
      });
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !isLoopbackOrigin(origin)) {
      return reply.code(403).send({
        error: `Requests from ${origin} are not allowed; the monitor only serves its local dashboard.`,
      });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: z.prettifyError(error) });
    }
    if (error instanceof TaskNotFoundError) return reply.code(404).send({ error: error.message });
    if (error instanceof NoWorkerError) return reply.code(422).send({ error: error.message });
    if (error instanceof IllegalTransitionError) {
      return reply.code(409).send({ error: error.message });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: (error as Error).message });
    }
    console.error("[yardmaster] monitor API error:", error);
    return reply.code(500).send({ error: "Internal error in the monitor; see its log." });
  });

  app.get("/api/health", async () => ({ ok: true }));

  app.get("/api/tasks", async (request) => {
    const { status } = TaskListQuery.parse(request.query);
    return deps.store.list({ status });
  });

  app.get("/api/tasks/:id", async (request) => {
    const { id } = TaskParams.parse(request.params);
    return { task: deps.store.require(id), history: deps.store.history(id) };
  });

  app.post("/api/tasks", async (request, reply) => {
    const input = NewTaskInputSchema.parse(request.body);
    const now = (deps.now ?? (() => new Date().toISOString()))();
    const task = deps.store.insert(
      resolveNewTask(input, deps.config, { id: generateTaskId(), now }),
    );
    deps.scheduler.tick();
    return reply.code(201).send(task);
  });

  app.post("/api/tasks/:id/cancel", async (request) => {
    const { id } = TaskParams.parse(request.params);
    return deps.scheduler.cancel(id);
  });

  app.post("/api/tasks/:id/reject", async (request, reply) => {
    const { id } = TaskParams.parse(request.params);
    const { message } = RejectBody.parse(request.body);
    const task = deps.store.require(id);
    if (task.status !== "needs_review") {
      return reply.code(409).send({
        error: `Task ${id} is "${task.status}"; only a task waiting for review can be rejected.`,
      });
    }
    deps.store.transition(id, "rejected", { feedback: { source: "reviewer", message } });
    const next = deps.requeueOrFail(id);
    deps.scheduler.tick();
    return next;
  });

  app.get("/api/tasks/:id/diff", async (request, reply) => {
    const { id } = TaskParams.parse(request.params);
    const task = deps.store.require(id);
    if (task.branch === null) {
      return reply.code(409).send({ error: `Task ${id} hasn't started yet, so it has no diff.` });
    }
    return reply.type("text/x-diff; charset=utf-8").send(await deps.diff(id));
  });

  return app;
}

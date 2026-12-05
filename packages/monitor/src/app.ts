import {
  type Config,
  IllegalTransitionError,
  TASK_STATUSES,
  TaskNotFoundError,
  type TaskStore,
} from "@yardmaster/core";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError, z } from "zod";

/** What the API needs. Routes that change tasks are added in later issues. */
export interface AppDeps {
  store: TaskStore;
  config: Config;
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

  return app;
}

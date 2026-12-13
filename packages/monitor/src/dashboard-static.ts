import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

/**
 * The dashboard only talks to its own origin (REST and WebSocket), never loads third-party
 * code, and must not be framed by another site.
 */
const CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * Serves the built dashboard (packages/dashboard/dist) from the monitor's root, without a
 * static-file dependency. Paths are resolved inside `dir` only; hashed assets are cached for a
 * year, and any other non-API path gets index.html so client-side routes work.
 */
export function registerDashboard(app: FastifyInstance, dir: string | undefined): void {
  const root = dir ? resolve(dir) : undefined;

  app.get("/*", async (request, reply) => {
    const path = decodeURIComponent((request.url.split("?")[0] ?? "/").replace(/^\/+/, ""));
    if (path === "api" || path.startsWith("api/")) {
      return reply.code(404).send({ error: `No API route ${request.method} ${request.url}.` });
    }
    reply
      .header("content-security-policy", CSP)
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer");
    if (!root) return notBuilt(reply);

    const target = normalize(join(root, path));
    if (target !== root && !target.startsWith(root + sep)) {
      return reply.code(404).send({ error: "Not found." });
    }
    const ext = extname(target);
    if (ext && ext !== ".html") {
      const body = await readFile(target).catch(() => null);
      if (!body) return reply.code(404).send({ error: "Not found." });
      return reply
        .type(TYPES[ext] ?? "application/octet-stream")
        .header("cache-control", "public, max-age=31536000, immutable")
        .send(body);
    }
    const index = await readFile(join(root, "index.html")).catch(() => null);
    if (!index) return notBuilt(reply);
    return reply
      .type(TYPES[".html"] ?? "text/html")
      .header("cache-control", "no-cache")
      .send(index);
  });
}

function notBuilt(reply: import("fastify").FastifyReply) {
  return reply
    .code(503)
    .type("text/plain; charset=utf-8")
    .send("The dashboard isn't built yet. Run `pnpm build` in the Yardmaster repo, then reload.");
}

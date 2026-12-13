import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerDashboard } from "./dashboard-static.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yardmaster-dash-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Yardmaster</title>");
  writeFileSync(join(dir, "assets/index-abc.js"), "console.log(1)");
  writeFileSync(join(dir, "..", "secret.txt"), "do not serve");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(dir, "..", "secret.txt"), { force: true });
});

const app = (...args: [string | undefined] | []) => {
  const d = args.length === 0 ? dir : args[0];
  const a = Fastify();
  registerDashboard(a, d);
  return a;
};

describe("dashboard static files", () => {
  it("serves index.html at / and for client routes, uncached, with a strict CSP", async () => {
    for (const url of ["/", "/tasks/t_1"]) {
      const res = await app().inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["content-security-policy"]).toMatch(
        /default-src 'self'.*frame-ancestors 'none'/,
      );
      expect(res.body).toContain("<title>Yardmaster</title>");
    }
  });

  it("serves hashed assets with long caching and the right type", async () => {
    const res = await app().inject({ url: "/assets/index-abc.js?v=1" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.headers["cache-control"]).toContain("immutable");
    expect((await app().inject({ url: "/assets/missing.js" })).statusCode).toBe(404);
  });

  it("never serves files outside the dashboard folder", async () => {
    for (const url of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt"]) {
      const res = await app().inject({ url });
      expect(res.body).not.toContain("do not serve");
    }
  });

  it("answers unknown API paths with JSON 404, and explains an unbuilt dashboard", async () => {
    const api = await app().inject({ url: "/api/nope" });
    expect(api.statusCode).toBe(404);
    expect(api.json().error).toMatch(/No API route GET \/api\/nope/);
    const unbuilt = await app(undefined).inject({ url: "/" });
    expect(unbuilt.statusCode).toBe(503);
    expect(unbuilt.body).toMatch(/pnpm build/);
    const empty = await app(join(dir, "assets")).inject({ url: "/" });
    expect(empty.statusCode).toBe(503);
  });
});

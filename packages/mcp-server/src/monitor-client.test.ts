import { describe, expect, it } from "vitest";
import { MonitorClient, MonitorError, MonitorUnreachableError } from "./monitor-client.js";

const reply =
  (status: number, body: string, seen: string[] = []): typeof fetch =>
  async (input, init) => {
    seen.push(`${init?.method} ${String(input)} ${init?.body ?? ""}`.trim());
    return new Response(body, { status });
  };

describe("MonitorClient", () => {
  it("joins paths onto the base URL and sends JSON bodies", async () => {
    const seen: string[] = [];
    const client = new MonitorClient("http://127.0.0.1:4317//", reply(200, '{"ok":true}', seen));
    expect(await client.get("/api/health")).toEqual({ ok: true });
    await client.post("/api/route", { title: "x" });
    expect(seen).toEqual([
      "GET http://127.0.0.1:4317/api/health",
      'POST http://127.0.0.1:4317/api/route {"title":"x"}',
    ]);
  });

  it("surfaces the monitor's own error message with its status", async () => {
    const client = new MonitorClient(undefined, reply(409, '{"error":"Task a is running."}'));
    const error = await client.get("/api/tasks/a").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MonitorError);
    expect(error).toMatchObject({ status: 409, message: "Task a is running." });
  });

  it("falls back to the raw body when the error isn't JSON", async () => {
    const client = new MonitorClient(undefined, reply(502, "<html>Bad gateway</html>"));
    await expect(client.get("/api/health")).rejects.toThrow(
      "The monitor answered 502: <html>Bad gateway</html>",
    );
  });

  it("explains how to start the monitor when nothing answers", async () => {
    const client = new MonitorClient(undefined, async () => {
      throw new TypeError("fetch failed");
    });
    const error = await client.get("/api/health").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MonitorUnreachableError);
    expect((error as Error).message).toMatch(/127\.0\.0\.1:4317.*yardmaster up/);
  });
});

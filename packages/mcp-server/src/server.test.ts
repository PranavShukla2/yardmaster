import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MonitorClient } from "./monitor-client.js";
import { callTool, connect, startHarness } from "./test-harness.js";

let h: Awaited<ReturnType<typeof startHarness>>;
afterEach(() => h?.close());

const task = {
  title: "Fix typo",
  spec: "Fix the typo in README.",
  acceptance_commands: ["pnpm test"],
  labels: ["docs"],
};

describe("tool listing", () => {
  beforeEach(async () => {
    h = await startHarness();
  });

  it("exposes the tools with their input schemas", async () => {
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      "list_workers",
      "delegate_task",
      "task_status",
      "task_diff",
      "accept_task",
      "submit_task",
      "reject_task",
    ]);
    const delegate = tools.find((t) => t.name === "delegate_task");
    expect(delegate?.inputSchema.required).toEqual(
      expect.arrayContaining(["title", "spec", "acceptance_commands"]),
    );
  });
});

describe("list_workers", () => {
  it("describes CLI health and Claude routes", async () => {
    h = await startHarness({
      workers: async () => [
        {
          id: "gemini",
          enabled: true,
          tiers: ["fast", "standard"],
          out_of_quota_since: null,
          kind: "cli",
          model: null,
          health: { installed: true, version: "0.9.1", authenticated: "unknown" },
        },
        {
          id: "opencode",
          enabled: false,
          tiers: ["standard"],
          out_of_quota_since: null,
          kind: "cli",
          model: null,
          health: { installed: false, version: null, authenticated: false, hint: "install it" },
        },
        {
          id: "claude-opus",
          enabled: true,
          tiers: ["deep"],
          out_of_quota_since: null,
          kind: "claude",
          model: "opus",
          health: null,
        },
      ],
    });
    const { text, isError } = await h.call("list_workers");
    expect(isError).toBe(false);
    expect(text.split("\n")).toEqual([
      "- gemini: CLI v0.9.1, ready (login not checkable); tiers fast, standard",
      "- opencode [disabled]: CLI, not installed (install it); tiers standard",
      '- claude-opus: Claude Code subagent, model "opus"; tiers deep',
    ]);
  });

  it("says how to add workers when none are configured", async () => {
    h = await startHarness();
    expect((await h.call("list_workers")).text).toMatch(/No workers are configured/);
  });
});

describe("delegate_task", () => {
  beforeEach(async () => {
    h = await startHarness();
  });

  it("queues CLI-routed work in the monitor and says how to follow it", async () => {
    const { text, isError } = await h.call("delegate_task", task);
    expect(isError).toBe(false);
    const [stored] = h.store.list();
    expect(stored).toMatchObject({ worker: "gemini", tier: "fast", status: "queued" });
    expect(text).toContain(
      `Delegated as task ${stored?.id} to "gemini" (tier fast, chosen by heuristic`,
    );
    expect(text).toContain(`task_status("${stored?.id}")`);
  });

  it("queues Claude-routed work for a Claude Code subagent", async () => {
    const { text, isError } = await h.call("delegate_task", { ...task, labels: ["ui"] });
    expect(isError).toBe(false);
    const [stored] = h.store.list();
    expect(stored).toMatchObject({ worker: "claude-opus", tier: "deep", status: "queued" });
    expect(text).toContain(
      `Queued as task ${stored?.id} for a Claude Code subagent with model "opus" (tier deep, chosen by heuristic).`,
    );
    expect(text).toContain(`submit_task("${stored?.id}")`);
    expect(text).toContain("pnpm test");
  });

  it("reports invalid input and unservable routes as tool errors", async () => {
    const empty = await h.call("delegate_task", { ...task, acceptance_commands: [] });
    expect(empty.isError).toBe(true);
    expect(empty.text).toMatch(/acceptance command/);

    const unknown = await h.call("delegate_task", { ...task, worker: "codex" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/"codex" is not an enabled worker/);
  });
});

describe("when the monitor is down", () => {
  it("tells the user to start it", async () => {
    // Port 1 is privileged and never has the monitor on it, so the connection is refused.
    const client = await connect(new MonitorClient("http://127.0.0.1:1"));
    const { text, isError } = await callTool(client, "list_workers");
    expect(isError).toBe(true);
    expect(text).toMatch(
      /Can't reach the Yardmaster monitor at http:\/\/127\.0\.0\.1:1.*yardmaster up/,
    );
    await client.close();
  });
});

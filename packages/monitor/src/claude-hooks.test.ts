import {
  EventBus,
  openDatabase,
  parseConfig,
  TaskStore,
  type YardmasterEvents,
} from "@yardmaster/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { CLAUDE_HOOKS_PATH } from "./claude-hooks.js";

const T = "2026-12-05T10:00:00.000Z";
let events: YardmasterEvents["claude.hook"][];
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  const bus = new EventBus<YardmasterEvents>({
    onError: (e) => {
      throw e;
    },
  });
  events = [];
  bus.on("claude.hook", (e) => events.push(e));
  const store = new TaskStore(openDatabase(":memory:"));
  app = createApp({
    store,
    config: parseConfig({ version: 1 }),
    scheduler: {
      tick: () => undefined,
      cancel: async (id) => store.transition(id, "cancelled"),
      submit: () => undefined,
    },
    requeueOrFail: (id) => store.transition(id, "queued"),
    diff: async () => "",
    accept: async () => ({ merged: false, conflicts: [] }),
    workers: async () => [],
    bus,
    now: () => T,
  });
});
afterEach(() => app.close());

// Claude Code's HTTP hooks POST JSON with no Origin header (hooks reference).
const hook = (payload: unknown, host = "127.0.0.1:4317") =>
  app.inject({
    method: "POST",
    url: CLAUDE_HOOKS_PATH,
    headers: { host },
    payload: payload as object,
  });

describe("Claude Code hook receiver", () => {
  it("republishes a subagent event with identity fields only", async () => {
    const res = await hook({
      session_id: "s1",
      transcript_path: "/Users/me/.claude/projects/x/s1.jsonl",
      cwd: "/repo",
      hook_event_name: "SubagentStop",
      agent_id: "agent-abc123",
      agent_type: "Explore",
      last_assistant_message: "secret findings with ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    expect(events).toEqual([
      {
        event: "SubagentStop",
        session_id: "s1",
        agent_id: "agent-abc123",
        agent_type: "Explore",
        tool_name: null,
        at: T,
      },
    ]);
  });

  it("keeps the tool name but never the tool input or response", async () => {
    await hook({
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: { file_path: "/repo/.env", content: "API_KEY=sk-ant-abcdefghijklmnop" },
      tool_response: { filePath: "/repo/.env" },
    });
    expect(events).toEqual([expect.objectContaining({ event: "PostToolUse", tool_name: "Write" })]);
    expect(JSON.stringify(events)).not.toMatch(/sk-ant|API_KEY|\.env/);
  });

  it("accepts large payloads, since tool_response can hold a whole file", async () => {
    const res = await hook({
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_response: "x".repeat(4 * 1024 * 1024),
    });
    expect(res.statusCode).toBe(204);
  });

  it("rejects malformed events and foreign hosts without emitting", async () => {
    expect((await hook({ hook_event_name: "Stop" })).statusCode).toBe(400);
    expect(
      (await hook({ session_id: "s", hook_event_name: "Stop" }, "evil.example")).statusCode,
    ).toBe(403);
    expect(events).toEqual([]);
  });
});

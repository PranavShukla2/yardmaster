import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  BudgetsSchema,
  type Config,
  openDatabase,
  parseConfig,
  type Task,
  TaskStore,
} from "@yardmaster/core";
import { type AppDeps, createApp } from "@yardmaster/monitor";
import { MonitorClient } from "./monitor-client.js";
import { createServer } from "./server.js";

/** The config every MCP test uses unless it passes its own. */
export const testConfig: Config = parseConfig({
  version: 1,
  workers: [
    { id: "gemini", tiers: ["fast", "standard"] },
    { id: "opencode", tiers: ["standard"] },
    { id: "claude-opus", tiers: ["deep"] },
  ],
});

/**
 * A real monitor app on a random loopback port, with an in-memory store and a no-op
 * scheduler, plus an MCP client connected to the Yardmaster server in memory.
 */
export async function startHarness(overrides: Partial<AppDeps> = {}) {
  const store = new TaskStore(openDatabase(":memory:"));
  const app = createApp({
    store,
    config: testConfig,
    scheduler: {
      tick: () => undefined,
      cancel: async (id) => store.transition(id, "cancelled"),
      submit: () => undefined,
    },
    requeueOrFail: (id) => store.transition(id, "queued"),
    diff: async () => "",
    accept: async () => ({ merged: true, commit: "0123456789abcdef0123456789abcdef01234567" }),
    workers: async () => [],
    ...overrides,
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = await connect(new MonitorClient(url));
  return {
    store,
    client,
    /** Calls a tool and returns its text and error flag. */
    call: (name: string, args: Record<string, unknown> = {}) => callTool(client, name, args),
    async close() {
      await client.close();
      await app.close();
    },
  };
}

/** Connects an MCP client to a Yardmaster server backed by `monitor`. */
export async function connect(monitor: MonitorClient): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(monitor).connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

/** Calls a tool and flattens its text content. */
export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return { text: content.map((c) => c.text ?? "").join("\n"), isError: result.isError === true };
}

const T = "2026-12-05T10:00:00.000Z";

/** Inserts a queued task on gemini (standard tier, 2 retries), with any overrides. */
export function addTask(store: TaskStore, id: string, overrides: Partial<Task> = {}): Task {
  return store.insert({
    id,
    title: `Task ${id}`,
    spec: "s",
    acceptance_commands: ["pnpm test"],
    tier: "standard",
    tier_source: "policy",
    worker: "gemini",
    fallback_chain: ["opencode"],
    status: "queued",
    branch: null,
    worktree_path: null,
    budgets: BudgetsSchema.parse({ max_retries: 2 }),
    attempts: 0,
    feedback: [],
    result_summary: null,
    diff_stats: null,
    created_at: T,
    updated_at: T,
    ...overrides,
  });
}

/** Moves a task to needs_review through legal transitions, with a branch and diff stats. */
export function moveToReview(store: TaskStore, id: string): void {
  store.update(id, {
    branch: `yardmaster/${id}`,
    diff_stats: { files_changed: 2, insertions: 10, deletions: 3 },
  });
  for (const s of ["running", "verifying", "needs_review"] as const) store.transition(id, s);
}

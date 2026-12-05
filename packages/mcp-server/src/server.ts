import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type ClaudeModel,
  NewTaskInputSchema,
  type Task,
  type Tier,
  type TierSource,
} from "@yardmaster/core";
import type { MonitorClient } from "./monitor-client.js";

/** Reported to Claude Code during the MCP handshake. */
export const SERVER_VERSION = "0.0.0";

/** The parts of the monitor's GET /api/workers entries these tools read. */
interface WorkerEntry {
  id: string;
  enabled: boolean;
  tiers: Tier[];
  kind: "claude" | "cli";
  model: ClaudeModel | null;
  health: {
    installed: boolean;
    version: string | null;
    authenticated: boolean | "unknown";
    hint?: string;
  } | null;
}

/** The monitor's POST /api/route reply. */
interface Route {
  tier: Tier;
  tier_source: TierSource;
  worker: string;
  fallback_chain: string[];
  claude_model: ClaudeModel | null;
}

/**
 * Builds the Yardmaster MCP server. It holds no task state: every tool is a thin call to the
 * monitor (ADR 0004), and Claude routes come back as instructions for Claude Code to run its
 * own subagent, never as work Yardmaster does (CLAUDE.md §2.1–2.2).
 */
export function createServer(monitor: MonitorClient): McpServer {
  const server = new McpServer({ name: "yardmaster", version: SERVER_VERSION });

  server.registerTool(
    "list_workers",
    {
      title: "List workers",
      description:
        "Lists the configured workers: CLI workers with install and login health, and Claude routes (run as Claude Code subagents), each with the tiers it serves.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      respond(async () => {
        const workers = await monitor.get<WorkerEntry[]>("/api/workers");
        if (workers.length === 0) {
          return "No workers are configured. Add some to workers in yardmaster.config.json.";
        }
        return workers.map(describeWorker).join("\n");
      }),
  );

  server.registerTool(
    "delegate_task",
    {
      title: "Delegate a task",
      description: [
        "Delegates a coding task. Yardmaster picks the tier (yours if given, else config policy, else heuristics) and a worker for it.",
        "A CLI worker runs it in an isolated git worktree inside the monitor, and it only reaches review once the acceptance commands pass; follow it with task_status.",
        "If the route is a Claude model, nothing is queued: the reply says which model to run it with in your own subagent.",
      ].join(" "),
      inputSchema: NewTaskInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      respond(async () => {
        const route = await monitor.post<Route>("/api/route", input);
        if (route.claude_model) return claudeHandoff(route, input.acceptance_commands);
        const task = await monitor.post<Task>("/api/tasks", input);
        const fallback = task.fallback_chain.length
          ? `; falls back to ${task.fallback_chain.join(", ")}`
          : "";
        return [
          `Delegated as task ${task.id} to "${task.worker}" (tier ${task.tier}, chosen by ${task.tier_source}${fallback}).`,
          `It runs in its own worktree and is verified with: ${task.acceptance_commands.join(" && ")}.`,
          `Check on it with task_status("${task.id}").`,
        ].join("\n");
      }),
  );

  return server;
}

function describeWorker(w: WorkerEntry): string {
  const tiers = `tiers ${w.tiers.join(", ")}`;
  const off = w.enabled ? "" : " [disabled]";
  if (w.kind === "claude") {
    return `- ${w.id}${off}: Claude Code subagent, model "${w.model}"; ${tiers}`;
  }
  const h = w.health;
  let state: string;
  if (!h?.installed) state = "not installed";
  else if (h.authenticated === false) state = "not logged in";
  else state = `ready${h.authenticated === "unknown" ? " (login not checkable)" : ""}`;
  const version = h?.version ? ` v${h.version}` : "";
  const hint = h?.hint ? ` (${h.hint})` : "";
  return `- ${w.id}${off}: CLI${version}, ${state}${hint}; ${tiers}`;
}

function claudeHandoff(route: Route, acceptance: string[]): string {
  return [
    `Route: "${route.worker}" (tier ${route.tier}, chosen by ${route.tier_source}). Yardmaster doesn't run Claude models itself, so nothing was queued.`,
    `Run this task in a Claude Code subagent with model "${route.claude_model}", giving it the title and spec you sent here.`,
    `It is done only when these pass: ${acceptance.join(" && ")}.`,
  ].join("\n");
}

/** Runs a tool body and turns any failure into an MCP error result Claude can read. */
async function respond(body: () => Promise<string>): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: await body() }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

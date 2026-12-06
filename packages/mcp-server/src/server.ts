import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type ClaudeModel,
  claudeModelFor,
  NewTaskInputSchema,
  type Task,
  type Tier,
} from "@yardmaster/core";
import type { MonitorClient } from "./monitor-client.js";
import { respond } from "./respond.js";
import { registerReviewTools } from "./review-tools.js";
import { registerTaskTools } from "./task-tools.js";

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

/**
 * Builds the Yardmaster MCP server. It holds no task state: every tool is a thin call to the
 * monitor (ADR 0004). Claude-routed tasks are handed to Claude Code to run in its own subagent,
 * never run by Yardmaster (CLAUDE.md §2.1–2.2, ADR 0006).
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
        "If the route is a Claude model, the task is queued for you: run it in your own subagent with the prompt task_status gives, then call submit_task.",
      ].join(" "),
      inputSchema: NewTaskInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      respond(async () => {
        const task = await monitor.post<Task>("/api/tasks", input);
        const model = claudeModelFor(task.worker);
        if (model) {
          return [
            `Queued as task ${task.id} for a Claude Code subagent with model "${model}" (tier ${task.tier}, chosen by ${task.tier_source}). Yardmaster never runs Claude itself.`,
            `In a moment task_status("${task.id}") shows its worktree and the subagent's prompt. Run the subagent there, then call submit_task("${task.id}"); it is verified with: ${task.acceptance_commands.join(" && ")}.`,
          ].join("\n");
        }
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

  registerTaskTools(server, monitor);
  registerReviewTools(server, monitor);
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

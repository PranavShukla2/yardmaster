import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { claudeModelFor, type Task, TaskIdSchema } from "@yardmaster/core";
import { z } from "zod";
import type { MonitorClient } from "./monitor-client.js";
import { respond } from "./respond.js";

/** Registers accept_task and reject_task on `server`. */
export function registerReviewTools(server: McpServer, monitor: MonitorClient): void {
  server.registerTool(
    "accept_task",
    {
      title: "Accept a task",
      description:
        "Accepts a task waiting for review: merges its branch into the integration branch without touching any working tree. On a conflict nothing is merged and the task stays in review.",
      inputSchema: z.strictObject({ task_id: TaskIdSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ task_id }) =>
      respond(async () => {
        const task = await monitor.post<Task>(`/api/tasks/${encodeURIComponent(task_id)}/accept`);
        return [
          `Accepted ${task.id}. ${task.result_summary ?? ""}`.trim(),
          "Yardmaster is re-running acceptance on the integration branch with everything merged so far; task_status shows the result.",
        ].join("\n");
      }),
  );

  server.registerTool(
    "submit_task",
    {
      title: "Submit a hand-off",
      description:
        "Hands back a task that was waiting for Claude Code, once your subagent has finished in its worktree. Yardmaster commits the worktree and runs the acceptance commands; follow the result with task_status.",
      inputSchema: z.strictObject({ task_id: TaskIdSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ task_id }) =>
      respond(async () => {
        await monitor.post<Task>(`/api/tasks/${encodeURIComponent(task_id)}/submit`);
        return `Submitted ${task_id}. Acceptance is running; check task_status("${task_id}") for the result.`;
      }),
  );

  server.registerTool(
    "reject_task",
    {
      title: "Reject a task",
      description:
        "Rejects a task waiting for review with feedback the worker sees on its next attempt. Yardmaster then retries it, escalates it to a higher tier, or fails it once no retries are left. To get rid of stray files (some workers can create files but not delete them), list them in discard instead of asking the worker to remove them.",
      inputSchema: z.strictObject({
        task_id: TaskIdSchema,
        feedback: z
          .string()
          .trim()
          .min(1)
          .describe("What needs to change, written for the worker."),
        discard: z
          .array(z.string().trim().min(1))
          .max(100)
          .optional()
          .describe(
            "Paths, relative to the repository root, to put back as they were before the task: files the task added are deleted, files it changed are restored. Done before the retry starts.",
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ task_id, feedback, discard }) =>
      respond(async () => {
        const next = await monitor.post<Task>(`/api/tasks/${encodeURIComponent(task_id)}/reject`, {
          message: feedback,
          ...(discard?.length ? { discard } : {}),
        });
        const discarded = discard?.length ? `Discarded ${discard.join(", ")}. ` : "";
        return discarded + describeRejection(next);
      }),
  );
}

function describeRejection(task: Task): string {
  if (task.status === "failed") {
    return `Rejected ${task.id}; no retries are left, so it failed.\n${task.result_summary ?? ""}`.trim();
  }
  // Escalation resets attempts (ADR 0003), so a fresh count on an escalated tier means it moved up.
  const escalated = task.tier_source === "escalation" && task.attempts === 0;
  if (!escalated) {
    return `Rejected ${task.id}. It retries on "${task.worker}" with your feedback (retry ${task.attempts} of ${task.budgets.max_retries} on the ${task.tier} tier).`;
  }
  const model = claudeModelFor(task.worker);
  const line = `Rejected ${task.id}. It escalates to the ${task.tier} tier on "${task.worker}" and starts over with your feedback.`;
  if (!model) return line;
  return `${line}\nYardmaster never runs Claude itself, so it waits for you: task_status("${task.id}") shows its worktree and a prompt with all the feedback so far. Run a subagent with model "${model}" there, then call submit_task("${task.id}").`;
}

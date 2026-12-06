import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { awaitingClaude, type Task, TaskIdSchema, type TaskStatus } from "@yardmaster/core";
import { z } from "zod";
import type { MonitorClient } from "./monitor-client.js";
import { respond } from "./respond.js";

/** A transition as GET /api/tasks/:id reports it. */
interface TransitionRecord {
  from: TaskStatus | null;
  to: TaskStatus;
  at: string;
}

/** What GET /api/tasks/:id reports for a task parked for Claude Code (ADR 0006). */
interface Handoff {
  model: string;
  worktree_path: string;
  prompt: string;
}

/** GET /api/integration: the integration branch's latest re-check (#77). */
interface IntegrationState {
  status: "unknown" | "checking" | "passing" | "failing";
  branch: string;
  commit?: string;
  task_id?: string;
  feedback?: string | null;
}

/** One line (plus failure details) on the integration branch's health. */
function describeIntegration(s: IntegrationState): string {
  const at = s.commit ? ` at ${s.commit.slice(0, 12)} (after ${s.task_id})` : "";
  switch (s.status) {
    case "unknown":
      return `Integration branch "${s.branch}": not checked since the monitor started.`;
    case "checking":
      return `Integration branch "${s.branch}": checking${at}.`;
    case "passing":
      return `Integration branch "${s.branch}": passing${at}.`;
    case "failing":
      return `Integration branch "${s.branch}": FAILING${at}. Fix it before accepting more work.\n${s.feedback ?? ""}`.trimEnd();
  }
}

/** Statuses task_status lists when no id is given: everything that isn't finished. */
const OPEN: readonly TaskStatus[] = [
  "queued",
  "running",
  "verifying",
  "needs_review",
  "rejected",
  "quota_exhausted",
];

/** Diffs longer than this are cut so one big task can't flood Claude's context. */
export const MAX_DIFF_CHARS = 60_000;

const NEXT_STEP: Partial<Record<TaskStatus, string>> = {
  queued: "Waiting for a free slot in the monitor.",
  running: "The worker is on it; check again later.",
  verifying: "Acceptance commands are running; check again later.",
  needs_review: "Acceptance passed. Read it with task_diff, then accept_task or reject_task.",
  failed: "Re-delegate it, perhaps with a higher tier or a clearer spec.",
  cap_exceeded: "It hit a resource cap; raise the budget or split the task, then re-delegate.",
};

/** Registers task_status and task_diff on `server`. */
export function registerTaskTools(server: McpServer, monitor: MonitorClient): void {
  server.registerTool(
    "task_status",
    {
      title: "Task status",
      description:
        "Shows a task's status, worker and tier, attempts, feedback, result summary and history; for a task waiting for Claude Code, also the worktree and subagent prompt. Without task_id, lists every unfinished task.",
      inputSchema: z.strictObject({ task_id: TaskIdSchema.optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ task_id }) =>
      respond(async () => {
        if (!task_id) {
          const [tasks, integration] = await Promise.all([
            monitor.get<Task[]>(`/api/tasks?status=${OPEN.join(",")}`),
            monitor.get<IntegrationState>("/api/integration"),
          ]);
          const header = describeIntegration(integration);
          if (tasks.length === 0) return `${header}\nNo unfinished tasks.`;
          return `${header}\n${tasks
            .map((t) => {
              const status = awaitingClaude(t) ? "waiting for Claude Code" : t.status;
              return `- ${t.id} [${status}] "${t.title}" on ${t.worker} (${t.tier})`;
            })
            .join("\n")}`;
        }
        const { task, history, handoff } = await monitor.get<{
          task: Task;
          history: TransitionRecord[];
          handoff: Handoff | null;
        }>(`/api/tasks/${encodeURIComponent(task_id)}`);
        return describeTask(task, history, handoff);
      }),
  );

  server.registerTool(
    "task_diff",
    {
      title: "Task diff",
      description: `Shows a task's changes against its base as a unified diff (secrets redacted, cut at ${MAX_DIFF_CHARS} characters).`,
      inputSchema: z.strictObject({ task_id: TaskIdSchema }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ task_id }) =>
      respond(async () => {
        const path = `/api/tasks/${encodeURIComponent(task_id)}`;
        const [{ task }, diff] = await Promise.all([
          monitor.get<{ task: Task }>(path),
          monitor.getText(`${path}/diff`),
        ]);
        if (diff.trim() === "") return `Task ${task_id} has no changes yet.`;
        const s = task.diff_stats;
        const header = s
          ? `${task_id} on ${task.branch}: ${s.files_changed} files, +${s.insertions} -${s.deletions}\n`
          : `${task_id} on ${task.branch}\n`;
        if (diff.length <= MAX_DIFF_CHARS) return header + diff;
        return `${header}${diff.slice(0, MAX_DIFF_CHARS)}\n… diff cut after ${MAX_DIFF_CHARS} of ${diff.length} characters; read the rest with \`git diff <base>...${task.branch}\` in the repo.`;
      }),
  );
}

function describeTask(task: Task, history: TransitionRecord[], handoff: Handoff | null): string {
  const lines = [`${task.id} "${task.title}": ${task.status}`];
  const fallback = task.fallback_chain.length ? `; fallback ${task.fallback_chain.join(", ")}` : "";
  lines.push(
    `Worker ${task.worker}, tier ${task.tier} (${task.tier_source})${fallback}. Retries used on this tier: ${task.attempts} of ${task.budgets.max_retries}.`,
  );
  if (task.branch) {
    const s = task.diff_stats;
    const size = s ? `: ${s.files_changed} files, +${s.insertions} -${s.deletions}` : "";
    lines.push(`Branch ${task.branch}${size}.`);
  }
  if (task.result_summary) lines.push(`Summary: ${task.result_summary}`);
  if (task.feedback.length) {
    lines.push("Feedback:");
    for (const f of task.feedback) lines.push(`  ${f.attempt}. [${f.source}] ${f.message}`);
  }
  lines.push(`History: ${history.map((h) => `${h.to} (${h.at})`).join(" → ")}`);
  if (handoff) {
    lines.push(
      `Next: this task is waiting for you. Run a Claude Code subagent with model "${handoff.model}" on the prompt below; it must work only in ${handoff.worktree_path}. When it's done, call submit_task("${task.id}").`,
      "--- subagent prompt ---",
      handoff.prompt.trimEnd(),
    );
    return lines.join("\n");
  }
  const next = NEXT_STEP[task.status];
  if (next) lines.push(`Next: ${next}`);
  return lines.join("\n");
}

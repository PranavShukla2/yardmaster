import type { Task, TaskStatus } from "@yardmaster/core";
import type { StreamMessage } from "@yardmaster/monitor";

/** Every task the board knows about, by id. */
export type TaskMap = Readonly<Record<string, Task>>;

/** A board column and the statuses it shows. */
export interface Column {
  id: string;
  title: string;
  statuses: readonly TaskStatus[];
}

/**
 * The board's columns, in workflow order. rejected and quota_exhausted are brief stops on the
 * way back to the queue, so they show there rather than getting columns of their own.
 */
export const COLUMNS: readonly Column[] = [
  { id: "queued", title: "Queued", statuses: ["queued", "rejected", "quota_exhausted"] },
  { id: "running", title: "Running", statuses: ["running", "verifying"] },
  { id: "review", title: "Needs review", statuses: ["needs_review"] },
  { id: "accepted", title: "Accepted", statuses: ["accepted"] },
  { id: "stopped", title: "Stopped", statuses: ["failed", "cap_exceeded", "cancelled"] },
];

/**
 * Claude routes, mirrored from CLAUDE_ROUTES in @yardmaster/core, which can't be bundled for the
 * browser because it also exports the SQLite store. board.test.ts keeps the two in sync.
 */
export const CLAUDE_ROUTE_IDS: readonly string[] = ["claude-sonnet", "claude-opus"];

/** True when a task is parked for a Claude Code subagent (ADR 0006). */
export function isWaitingForClaude(task: Pick<Task, "status" | "worker">): boolean {
  return task.status === "running" && CLAUDE_ROUTE_IDS.includes(task.worker);
}

/** Replaces the board's tasks with a fresh list from GET /api/tasks. */
export function fromList(tasks: readonly Task[]): TaskMap {
  return Object.fromEntries(tasks.map((t) => [t.id, t]));
}

/** Applies one WebSocket message. Messages that don't change a task return the same map. */
export function applyMessage(tasks: TaskMap, message: StreamMessage): TaskMap {
  switch (message.type) {
    case "task.created":
    case "task.transitioned": {
      const { task } = message.payload;
      return { ...tasks, [task.id]: task };
    }
    default:
      return tasks;
  }
}

/** Groups tasks into COLUMNS, most recently updated first. */
export function columnsOf(tasks: TaskMap): Array<{ column: Column; tasks: Task[] }> {
  const all = Object.values(tasks).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return COLUMNS.map((column) => ({
    column,
    tasks: all.filter((t) => column.statuses.includes(t.status)),
  }));
}

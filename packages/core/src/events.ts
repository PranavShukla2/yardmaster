import type { EventBus } from "./event-bus.js";
import type { Task } from "./task.js";
import type { TaskStatus } from "./task-status.js";

/**
 * Every event that flows through Yardmaster's in-process bus. The monitor forwards these to
 * the dashboard over WebSocket. `worker.*` events are added with the adapters in M2.
 */
export type YardmasterEvents = {
  "task.created": { task: Task };
  /** Emitted after the new state is persisted; `task.status` is the new status. */
  "task.transitioned": { task: Task; from: TaskStatus };
  /** One line of worker or acceptance-command output, already redacted. */
  "task.log": { task_id: string; stream: "stdout" | "stderr" | "system"; line: string; at: string };
  /** A resource sample for a running task, for live meters. Sizes are in MiB. */
  "task.resources": { task_id: string; disk_mb: number; at: string };
  /**
   * A Claude Code hook event (e.g. SubagentStart), reduced to who did what. Prompts, tool
   * inputs and responses are never kept.
   */
  "claude.hook": {
    event: string;
    session_id: string;
    agent_id: string | null;
    agent_type: string | null;
    tool_name: string | null;
    at: string;
  };
};

/** The bus type shared by the store, runtime, monitor and MCP server. */
export type YardmasterBus = EventBus<YardmasterEvents>;

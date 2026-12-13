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
  /**
   * A resource sample for a running task, for live meters. Sizes are in MiB. Each sampler
   * fills what it measures: the disk watcher the worktree size, the container watcher memory
   * and CPU of the task's container (when one is running).
   */
  "task.resources": {
    task_id: string;
    at: string;
    disk_mb?: number;
    mem_mb?: number;
    mem_limit_mb?: number;
    /** 100 = one full CPU core. */
    cpu_percent?: number;
  };
  /**
   * A Claude Code hook event (e.g. SubagentStart), reduced to who did what. Prompts, tool
   * inputs and responses are never kept.
   */
  /** The integration branch was re-checked after an accept (#77). */
  "integration.checked": {
    branch: string;
    commit: string;
    /** The accepted task whose merge triggered this check. */
    task_id: string;
    passed: boolean;
    /** What failed, already redacted; null when it passed. */
    feedback: string | null;
    at: string;
  };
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

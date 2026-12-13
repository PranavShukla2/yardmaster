import type { Budgets, Task, TaskStatus, YardmasterEvents } from "@yardmaster/core";
import type { StreamMessage } from "@yardmaster/monitor";

/** A task's latest resource readings, merged across samplers (disk, container). */
export type ResourceSample = Omit<YardmasterEvents["task.resources"], "task_id">;

/** The latest sample per task id, for tasks that are being sampled. */
export type ResourceMap = Readonly<Record<string, ResourceSample>>;

/** One meter: a reading against its cap, with the words a screen reader (and everyone) gets. */
export interface Meter {
  label: string;
  value: number;
  max: number;
  /** e.g. "512 of 2048 MiB, near cap": never colour alone. */
  text: string;
}

/** The share of a cap from which a meter reads "near cap". */
export const NEAR_CAP = 0.8;

/** True while the monitor samples a task (worker run or acceptance commands). */
export const isSampled = (status: TaskStatus) => status === "running" || status === "verifying";

/**
 * Applies one stream message: a sample merges into its task's last one (each sampler sends only
 * what it measures), and a task that stops running loses its sample. Unchanged: same map.
 */
export function applyResources(resources: ResourceMap, message: StreamMessage): ResourceMap {
  if (message.type === "task.resources") {
    const { task_id, ...sample } = message.payload;
    return { ...resources, [task_id]: { ...resources[task_id], ...sample } };
  }
  if (message.type === "task.transitioned") {
    const { id, status } = message.payload.task;
    if (!isSampled(status) && id in resources) {
      const { [id]: _, ...rest } = resources;
      return rest;
    }
  }
  return resources;
}

/** Drops samples of tasks that aren't running in a fresh task list (stops missed offline). */
export function pruneResources(resources: ResourceMap, tasks: Readonly<Record<string, Task>>) {
  const kept = Object.entries(resources).filter(([id]) => {
    const task = tasks[id];
    return task !== undefined && isSampled(task.status);
  });
  return kept.length === Object.keys(resources).length ? resources : Object.fromEntries(kept);
}

const mb = (n: number) => (n < 10 ? n.toFixed(1) : String(Math.round(n)));

function meter(label: string, value: number, max: number, reading: string): Meter {
  const level = value > max ? ", over cap" : value >= max * NEAR_CAP ? ", near cap" : "";
  return { label, value, max, text: `${reading}${level}` };
}

/** The meters a sample supports, each against the task's cap (or the container's own limit). */
export function metersOf(sample: ResourceSample, budgets: Budgets): Meter[] {
  const meters: Meter[] = [];
  if (sample.mem_mb !== undefined) {
    const max = sample.mem_limit_mb ?? budgets.mem_mb;
    meters.push(meter("Memory", sample.mem_mb, max, `${mb(sample.mem_mb)} of ${mb(max)} MiB`));
  }
  if (sample.cpu_percent !== undefined) {
    const cores = `${budgets.cpus} ${budgets.cpus === 1 ? "core" : "cores"}`;
    const reading = `${Math.round(sample.cpu_percent)}% of ${budgets.cpus * 100}% (${cores})`;
    meters.push(meter("CPU", sample.cpu_percent, budgets.cpus * 100, reading));
  }
  if (sample.disk_mb !== undefined) {
    const reading = `${mb(sample.disk_mb)} of ${mb(budgets.disk_mb)} MiB`;
    meters.push(meter("Disk", sample.disk_mb, budgets.disk_mb, reading));
  }
  return meters;
}

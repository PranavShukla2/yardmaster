import { execFile } from "node:child_process";
import { TASK_LABEL } from "./docker-executor.js";

/** Memory and CPU of one task's containers, summed. */
export interface ContainerUsage {
  memMb: number;
  memLimitMb: number;
  /** 100 = one full CPU core. */
  cpuPercent: number;
}

const UNIT_MB: Readonly<Record<string, number>> = {
  b: 1 / (1024 * 1024),
  kib: 1 / 1024,
  kb: 1000 / (1024 * 1024),
  mib: 1,
  mb: 1_000_000 / (1024 * 1024),
  gib: 1024,
  gb: 1e9 / (1024 * 1024),
  tib: 1024 * 1024,
  tb: 1e12 / (1024 * 1024),
};

/** Parses a docker size such as "12.5MiB" or "1.2GB" into MiB; null if unreadable. */
export function parseSizeMb(text: string): number | null {
  const match = /^\s*([\d.]+)\s*([a-z]+)\s*$/i.exec(text);
  const unit = match?.[2] ? UNIT_MB[match[2].toLowerCase()] : undefined;
  if (!match?.[1] || unit === undefined) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value * unit : null;
}

/** Parses one `docker stats --format json` line into its container name and usage. */
export function parseStatsLine(line: string): { name: string; usage: ContainerUsage } | null {
  let row: { Name?: unknown; MemUsage?: unknown; CPUPerc?: unknown };
  try {
    row = JSON.parse(line) as typeof row;
  } catch {
    return null;
  }
  if (typeof row.Name !== "string" || typeof row.MemUsage !== "string") return null;
  const [used, limit] = row.MemUsage.split("/");
  const memMb = used ? parseSizeMb(used) : null;
  const memLimitMb = limit ? parseSizeMb(limit) : null;
  const cpuPercent = typeof row.CPUPerc === "string" ? Number.parseFloat(row.CPUPerc) : Number.NaN;
  if (memMb === null || memLimitMb === null || !Number.isFinite(cpuPercent)) return null;
  return { name: row.Name, usage: { memMb, memLimitMb, cpuPercent } };
}

/** Runs the docker CLI and returns stdout. Injectable for tests. */
export type DockerRun = (args: readonly string[]) => Promise<string>;

const runDocker: DockerRun = (args) =>
  new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args[0]} failed: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });

/**
 * Samples memory and CPU of every running Yardmaster task container, by task id. Containers
 * are found by their task label; a task with several containers (rare) gets their sum.
 */
export async function sampleTaskContainers(
  run: DockerRun = runDocker,
): Promise<Map<string, ContainerUsage>> {
  const listed = await run([
    "ps",
    "--filter",
    `label=${TASK_LABEL}`,
    "--format",
    `{{.Names}}\t{{.Label "${TASK_LABEL}"}}`,
  ]);
  const taskOf = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const [name, taskId] = line.trim().split("\t");
    if (name && taskId) taskOf.set(name, taskId);
  }
  const usage = new Map<string, ContainerUsage>();
  if (taskOf.size === 0) return usage;

  const stats = await run(["stats", "--no-stream", "--format", "json", ...taskOf.keys()]);
  for (const line of stats.split("\n")) {
    const parsed = line.trim() ? parseStatsLine(line) : null;
    const taskId = parsed ? taskOf.get(parsed.name) : undefined;
    if (!parsed || !taskId) continue;
    const sum = usage.get(taskId);
    usage.set(
      taskId,
      sum
        ? {
            memMb: sum.memMb + parsed.usage.memMb,
            memLimitMb: sum.memLimitMb + parsed.usage.memLimitMb,
            cpuPercent: sum.cpuPercent + parsed.usage.cpuPercent,
          }
        : parsed.usage,
    );
  }
  return usage;
}

import type { Task, TaskStatus } from "@yardmaster/core";
import type { IntegrationState } from "@yardmaster/monitor";

/** What `yardmaster status` needs; injectable for tests. */
export interface StatusDeps {
  fetch: typeof fetch;
  now: () => Date;
}

/** Options for runStatus. */
export interface StatusOptions {
  /** The monitor's base URL, e.g. http://127.0.0.1:4317. */
  url: string;
  /** Print the monitor's JSON as is instead of a summary. */
  json: boolean;
}

/** Where `out` and `err` lines go. */
export interface StatusOutput {
  out: (line: string) => void;
  err: (line: string) => void;
}

// needs_review first: that is what's waiting on the user. Then live work, then finished tasks.
// A Record, so a new status fails the typecheck until it is placed here.
const GROUP_RANK: Record<TaskStatus, number> = {
  needs_review: 0,
  running: 1,
  verifying: 2,
  queued: 3,
  rejected: 4,
  quota_exhausted: 5,
  cap_exceeded: 6,
  failed: 7,
  accepted: 8,
  cancelled: 9,
};

/** The base URL of the monitor configured at `host`:`port`. */
export function monitorUrl(host: string, port: number): string {
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** Thrown when the monitor can't be reached or answers with an error. */
class MonitorError extends Error {}

async function getJson<T>(url: string, path: string, deps: StatusDeps): Promise<T> {
  let response: Response;
  try {
    response = await deps.fetch(`${url}${path}`, { signal: AbortSignal.timeout(5_000) });
  } catch {
    // Refused or timed out: nothing usable is listening there.
    throw new MonitorError(
      `No Yardmaster monitor is answering at ${url}. Start it with \`yardmaster up\`.`,
    );
  }
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    throw new MonitorError(
      `The monitor at ${url} answered ${response.status}: ${body.error ?? response.statusText}`,
    );
  }
  return body as T;
}

/**
 * Prints the running monitor's tasks, grouped by status, and the integration branch's state.
 * Returns 1 when the monitor can't be reached or refuses, 0 otherwise.
 */
export async function runStatus(
  options: StatusOptions,
  io: StatusOutput,
  overrides: Partial<StatusDeps> = {},
): Promise<number> {
  const deps: StatusDeps = { fetch, now: () => new Date(), ...overrides };
  try {
    const [tasks, integration] = await Promise.all([
      getJson<Task[]>(options.url, "/api/tasks", deps),
      getJson<IntegrationState>(options.url, "/api/integration", deps),
    ]);
    if (options.json) io.out(JSON.stringify({ tasks, integration }, null, 2));
    else printBoard(tasks, integration, io.out, deps.now());
    return 0;
  } catch (error) {
    if (!(error instanceof MonitorError)) throw error;
    io.err(error.message);
    return 1;
  }
}

function printBoard(
  tasks: Task[],
  integration: IntegrationState,
  out: (line: string) => void,
  now: Date,
): void {
  if (tasks.length === 0) {
    out("No tasks yet. Delegate one from Claude Code with delegate_task.");
  } else {
    const rows = [...tasks].sort((a, b) => GROUP_RANK[a.status] - GROUP_RANK[b.status]);
    const cells = rows.map((t) => [
      t.id,
      truncate(t.title, 48),
      t.worker,
      t.tier,
      `${ago(t.created_at, now)} ago`,
    ]);
    const widths = cells[0]?.map((_, i) => Math.max(...cells.map((c) => c[i]?.length ?? 0))) ?? [];
    let group: TaskStatus | undefined;
    rows.forEach((task, i) => {
      if (task.status !== group) {
        group = task.status;
        if (i > 0) out("");
        out(`${group} (${rows.filter((t) => t.status === group).length})`);
      }
      const line = (cells[i] ?? []).map((c, j) => c.padEnd(widths[j] ?? 0)).join("  ");
      out(`  ${line.trimEnd()}`);
    });
  }
  out("");
  for (const line of describeIntegration(integration, now)) out(line);
}

function describeIntegration(state: IntegrationState, now: Date): string[] {
  const head = `Integration branch ${state.branch}:`;
  switch (state.status) {
    case "unknown":
      return [`${head} not checked since the monitor started.`];
    case "checking":
      return [`${head} checking ${state.commit.slice(0, 12)} (merged from ${state.task_id})…`];
    default: {
      const line = `${head} ${state.status} at ${state.commit.slice(0, 12)} (merged from ${state.task_id}), checked ${ago(state.checked_at, now)} ago.`;
      // The first line of the failure says which command failed; the task page has the rest.
      return state.feedback ? [line, `  ${state.feedback.split("\n")[0]}`] : [line];
    }
  }
}

/** "45s", "12m", "3h", "2d": how long before `now` `iso` was. */
function ago(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

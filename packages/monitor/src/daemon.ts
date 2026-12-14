import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { WorkerAdapter } from "@yardmaster/adapters";
import {
  type Config,
  EventBus,
  openDatabase,
  type Task,
  TaskStore,
  type YardmasterEvents,
} from "@yardmaster/core";
import {
  type CommandExecutor,
  checkIntegration,
  DockerExecutor,
  gitSucceeds,
  HostExecutor,
  mergeIntoIntegration,
  TaskRunner,
  WorktreeManager,
} from "@yardmaster/runtime";
import { createApp } from "./app.js";
import { ContainerWatcher } from "./container-watcher.js";
import { DiskWatcher } from "./disk-watcher.js";
import { attachEventStream } from "./event-stream.js";
import { IntegrationWatch } from "./integration-watch.js";
import { Scheduler } from "./scheduler.js";
import { TaskLogs } from "./task-logs.js";
import { QuotaWatch, workerStatuses } from "./workers.js";

/** What `yardmaster up` passes in. */
export interface MonitorOptions {
  config: Config;
  /** The git repository tasks branch from and merge back into. */
  repoDir: string;
  /** The SQLite file; its folder is created if needed. */
  dbPath: string;
  adapters: ReadonlyMap<string, WorkerAdapter>;
  /** How many attempts run at once. Default 2. */
  concurrency?: number;
  /** Overrides config.monitor.port (tests pass 0 for a free port). */
  port?: number;
  /** Where startup notes and runtime errors go. Default console.error (stdout stays clean). */
  log?: (line: string) => void;
  /** The built dashboard. Default: packages/dashboard/dist in this repo. */
  dashboardDir?: string;
  /** Checks that Docker answers. Injectable for tests. */
  dockerAvailable?: () => Promise<boolean>;
}

/** A running monitor. */
export interface RunningMonitor {
  url: string;
  /** "container" when acceptance commands run in Docker, "none" when they run on the host. */
  isolation: "container" | "none";
  /** Stops scheduling, cancels running attempts and closes the server and database. */
  close(): Promise<void>;
}

/**
 * Starts the monitor daemon (ADR 0004): one process that owns the store, runs tasks through
 * the scheduler, enforces the disk cap, and serves the REST API and WebSocket stream on
 * loopback.
 */
export async function startMonitor(options: MonitorOptions): Promise<RunningMonitor> {
  const { config, repoDir, adapters } = options;
  const log = options.log ?? ((line: string) => console.error(line));

  if (!(await gitSucceeds(repoDir, ["rev-parse", "--git-dir"]))) {
    throw new Error(`${repoDir} is not a git repository. Run yardmaster from your project's repo.`);
  }
  const image = config.isolation.image;
  if (image && !(await (options.dockerAvailable ?? dockerAnswers)())) {
    throw new Error(
      `isolation.image is "${image}" but Docker isn't answering. Start Docker (Docker Desktop, OrbStack or Colima), or set isolation.image to null to run acceptance commands on the host.`,
    );
  }
  if (!image) {
    log(
      "[yardmaster] container isolation: unavailable (isolation.image is null); acceptance commands run on the host.",
    );
  }

  const bus = new EventBus<YardmasterEvents>({
    onError: (error) => log(`[yardmaster] event handler failed: ${String(error)}`),
  });
  mkdirSync(dirname(options.dbPath), { recursive: true });
  const db = openDatabase(options.dbPath);
  const store = new TaskStore(db, { bus });
  const worktrees = new WorktreeManager({ repoDir });
  const user =
    process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined;
  const executorFor = (task: Task): CommandExecutor =>
    image
      ? new DockerExecutor({
          image,
          memMb: task.budgets.mem_mb,
          cpus: task.budgets.cpus,
          ...(user ? { user } : {}),
        })
      : new HostExecutor();
  const runner = new TaskRunner({
    store,
    worktrees,
    adapters,
    bus,
    executorFor,
    routing: {
      workers: config.workers,
      escalateAfterFailures: config.tier_policy.escalate_after_failures,
    },
  });
  const scheduler = new Scheduler({
    store,
    runner,
    concurrency: options.concurrency ?? 2,
    bus,
  });
  const watcher = new DiskWatcher({ store, scheduler, bus });
  // Memory/CPU meters only make sense when commands run in containers.
  const containers = image ? new ContainerWatcher({ scheduler, bus, log }) : undefined;
  const logs = new TaskLogs();
  const stopKeepingLogs = logs.attach(bus);
  const quota = new QuotaWatch();
  const stopWatchingQuota = quota.attach(bus);
  const integration = new IntegrationWatch({
    branch: config.integration_branch,
    bus,
    log,
    check: (commit, task, signal) =>
      checkIntegration({
        repoDir,
        scratchRoot: worktrees.root,
        commit,
        commands: config.integration_commands.length
          ? config.integration_commands
          : task.acceptance_commands,
        executor: executorFor(task),
        timeoutS: task.budgets.timeout_s,
        signal,
      }),
  });

  const app = createApp({
    store,
    config,
    scheduler,
    bus,
    logs,
    requeueOrFail: (id) => runner.requeueOrFail(id),
    diff: (id) => worktrees.diff(id),
    discard: (id, paths) => worktrees.discard(id, paths),
    workers: () => workerStatuses(config, adapters, { outOfQuotaSince: quota.since }),
    integration: () => integration.state,
    // src/daemon.ts and dist/daemon.js both sit two levels below packages/.
    dashboardDir:
      options.dashboardDir ?? fileURLToPath(new URL("../../dashboard/dist", import.meta.url)),
    accept: async (task) => {
      const result = await mergeIntoIntegration({
        repoDir,
        integrationBranch: config.integration_branch,
        taskBranch: task.branch ?? "",
        message: `yardmaster: accept ${task.id}: ${task.title}`,
      });
      // The branch stays for history; only the checkout goes.
      if (result.merged) {
        integration.schedule(result.commit, task);
        await worktrees.remove(task.id).catch((error: unknown) => {
          log(`[yardmaster] couldn't remove the worktree of ${task.id}: ${String(error)}`);
        });
      }
      return result;
    },
  });

  const url = await app.listen({
    host: config.monitor.host,
    port: options.port ?? config.monitor.port,
  });
  const stream = attachEventStream(app.server, bus, config);
  scheduler.start();
  watcher.start();
  containers?.start();

  return {
    url,
    isolation: image ? "container" : "none",
    async close() {
      watcher.stop();
      containers?.stop();
      stopKeepingLogs();
      stopWatchingQuota();
      await integration.stop();
      await scheduler.stop();
      await stream.close();
      await app.close();
      db.close();
    },
  };
}

/** True when the Docker daemon answers `docker info` within 10 s. */
export async function dockerAnswers(): Promise<boolean> {
  try {
    await promisify(execFile)("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 10_000,
    });
    return true;
  } catch {
    // Not installed, daemon down, or no permission: all mean "can't isolate in Docker".
    return false;
  }
}

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { FakeAdapter, type WorkerAdapter } from "@yardmaster/adapters";
import { type Config, ConfigError, claudeModelFor, loadConfig } from "@yardmaster/core";
import { type MonitorOptions, type RunningMonitor, startMonitor } from "@yardmaster/monitor";

/** Adapters this build ships, by worker id. Real CLIs join as their adapters land (M2). */
const ADAPTERS: Readonly<Record<string, () => WorkerAdapter>> = {
  fake: () => new FakeAdapter(),
};

/** Where output goes, and how `up` starts and waits. All injectable for tests. */
export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  start?: (options: MonitorOptions) => Promise<RunningMonitor>;
  /** Resolves when the daemon should stop. Default: SIGINT or SIGTERM. */
  untilStopped?: () => Promise<void>;
}

const HELP = `Usage: yardmaster <command> [options]

Commands:
  up       Start the monitor daemon
             --config <path>      config file (default ./yardmaster.config.json)
             --repo <dir>         git repo tasks run against (default: current directory)
             --db <path>          SQLite file (default <repo>/.yardmaster/yardmaster.db)
             --concurrency <n>    attempts at once (default 2)
  doctor   Check Docker, each worker CLI and the monitor (planned, #69)
  init     Write a config, register the MCP server, install hooks (planned, #70)
  help     Show this help`;

/** Runs the CLI with `argv` (without node and script) and returns the exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "up":
      return up(rest, io);
    case "doctor":
    case "init":
    case "status":
      io.err(`yardmaster ${command} isn't available yet; it's planned for M6. See the README.`);
      return 2;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(HELP);
      return 0;
    default:
      io.err(`Unknown command "${command}".\n\n${HELP}`);
      return 2;
  }
}

async function up(argv: string[], io: CliIo): Promise<number> {
  let values: { config?: string; repo?: string; db?: string; concurrency?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: "string" },
        repo: { type: "string" },
        db: { type: "string" },
        concurrency: { type: "string" },
      },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  const concurrency = values.concurrency === undefined ? 2 : Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    io.err(`--concurrency must be a whole number from 1 to 32, got "${values.concurrency}".`);
    return 2;
  }
  const repoDir = resolve(io.cwd, values.repo ?? ".");
  const configPath = resolve(io.cwd, values.config ?? "yardmaster.config.json");

  let config: Config;
  try {
    config = await loadConfig(configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(error.message);
      return 1;
    }
    throw error;
  }

  let monitor: RunningMonitor;
  try {
    monitor = await (io.start ?? startMonitor)({
      config,
      repoDir,
      dbPath: resolve(io.cwd, values.db ?? resolve(repoDir, ".yardmaster", "yardmaster.db")),
      adapters: adaptersFor(config, io.err),
      concurrency,
      log: io.err,
    });
  } catch (error) {
    io.err(`Couldn't start the monitor: ${(error as Error).message}`);
    return 1;
  }
  io.out(`Yardmaster monitor listening on ${monitor.url} (Ctrl-C to stop).`);
  await (io.untilStopped ?? untilSignal)();
  io.out("Stopping: cancelling running attempts…");
  await monitor.close();
  return 0;
}

/** Instantiates an adapter for every configured CLI worker this build supports. */
function adaptersFor(config: Config, warn: (line: string) => void): Map<string, WorkerAdapter> {
  const adapters = new Map<string, WorkerAdapter>();
  for (const worker of config.workers) {
    if (!worker.enabled || claudeModelFor(worker.id)) continue;
    const make = ADAPTERS[worker.id];
    if (make) adapters.set(worker.id, make());
    else
      warn(
        `[yardmaster] worker "${worker.id}" has no adapter in this version; its tasks will fail.`,
      );
  }
  return adapters;
}

function untilSignal(): Promise<void> {
  return new Promise((done) => {
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
}

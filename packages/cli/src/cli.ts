import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { type Config, ConfigError, loadConfig } from "@yardmaster/core";
import { type MonitorOptions, type RunningMonitor, startMonitor } from "@yardmaster/monitor";
import { adaptersFor } from "./adapters.js";
import { type DoctorDeps, runDoctor } from "./doctor.js";
import { runInit } from "./init.js";
import { monitorUrl, runStatus, type StatusDeps } from "./status.js";

/** Where output goes, and how `up` starts and waits. All injectable for tests. */
export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  start?: (options: MonitorOptions) => Promise<RunningMonitor>;
  /** Resolves when the daemon should stop. Default: SIGINT or SIGTERM. */
  untilStopped?: () => Promise<void>;
  /** Asks a yes/no question for init. Default: a y/N prompt on a terminal, else "no". */
  confirm?: (question: string) => Promise<boolean>;
  /** Overrides doctor's Docker and monitor probes. */
  doctor?: Partial<DoctorDeps>;
  /** Overrides how status reaches the monitor and tells the time. */
  status?: Partial<StatusDeps>;
}

const HELP = `Usage: yardmaster <command> [options]

Commands:
  up       Start the monitor daemon
             --config <path>      config file (default ./yardmaster.config.json)
             --repo <dir>         git repo tasks run against (default: current directory)
             --db <path>          SQLite file (default <repo>/.yardmaster/yardmaster.db)
             --concurrency <n>    attempts at once (default 2)
  doctor   Check the config, the repo, Docker, each worker CLI and the monitor
             --config <path>  --repo <dir>
  status [task-id]
           List the running monitor's tasks by status and the integration branch's state;
           with a task id, its status, retries, feedback and latest output
             --config <path>  --json (print the monitor's JSON)
  init     Write a starter config; with your consent, gitignore .yardmaster/, register the
           MCP server with Claude Code and add the dashboard's Claude Code hooks
             --repo <dir>  --yes (accept every step)
  help     Show this help`;

/** Runs the CLI with `argv` (without node and script) and returns the exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "up":
      return up(rest, io);
    case "doctor":
      return doctor(rest, io);
    case "init":
      return init(rest, io);
    case "status":
      return status(rest, io);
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

  const config = await readConfig(configPath, io);
  if (!config) return 1;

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
  io.out(`Dashboard: ${monitor.url}/`);
  await (io.untilStopped ?? untilSignal)();
  io.out("Stopping: cancelling running attempts…");
  await monitor.close();
  return 0;
}

async function doctor(argv: string[], io: CliIo): Promise<number> {
  let values: { config?: string; repo?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { config: { type: "string" }, repo: { type: "string" } },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  return runDoctor(
    {
      configPath: resolve(io.cwd, values.config ?? "yardmaster.config.json"),
      repoDir: resolve(io.cwd, values.repo ?? "."),
    },
    io.out,
    io.doctor,
  );
}

async function status(argv: string[], io: CliIo): Promise<number> {
  let values: { config?: string; json?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { config: { type: "string" }, json: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  if (positionals.length > 1) {
    io.err(`status takes at most one task id, got ${positionals.length}.\n\n${HELP}`);
    return 2;
  }
  const config = await readConfig(resolve(io.cwd, values.config ?? "yardmaster.config.json"), io);
  if (!config) return 1;
  return runStatus(
    {
      url: monitorUrl(config.monitor.host, config.monitor.port),
      json: values.json ?? false,
      taskId: positionals[0],
    },
    io,
    io.status,
  );
}

async function init(argv: string[], io: CliIo): Promise<number> {
  let values: { repo?: string; yes?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { repo: { type: "string" }, yes: { type: "boolean" } },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  const ask = io.confirm ?? promptYesNo;
  return runInit({
    repoDir: resolve(io.cwd, values.repo ?? "."),
    out: io.out,
    confirm: values.yes ? async () => true : ask,
  });
}

/** Loads the config, or prints why it can't be used (with a next step) and returns undefined. */
async function readConfig(path: string, io: CliIo): Promise<Config | undefined> {
  try {
    return await loadConfig(path);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    io.err(error.message);
    return undefined;
  }
}

/** A y/N prompt. With no terminal attached, it answers no, so scripts never change settings. */
async function promptYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

function untilSignal(): Promise<void> {
  return new Promise((done) => {
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
}

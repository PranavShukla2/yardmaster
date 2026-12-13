import { redact } from "@yardmaster/core";
import type { CommandExecutor } from "./executor.js";

/** The outcome of one acceptance command. `exitCode` is null when it was killed. */
export interface AcceptanceCommandResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Killed for exceeding the memory cap (container executors only). */
  oomKilled: boolean;
  durationMs: number;
  /** The last lines of combined output, redacted. */
  outputTail: string;
}

/** The outcome of a task's acceptance commands. */
export interface AcceptanceResult {
  passed: boolean;
  /** One entry per command that ran; commands after the first failure don't run. */
  results: AcceptanceCommandResult[];
  /** Ready-to-use rejection feedback when `passed` is false, otherwise null. */
  feedback: string | null;
}

/** Options for running a task's acceptance commands. */
export interface AcceptanceOptions {
  cwd: string;
  commands: readonly string[];
  /** Limit for each command. */
  commandTimeoutS: number;
  /** Limit for all commands together; later commands get whatever time is left. */
  totalTimeoutS: number;
  signal?: AbortSignal;
  /** Receives every output line for live logs; the command and line are both redacted. */
  onLine?: (command: string, stream: "stdout" | "stderr", line: string) => void;
  /** How many lines of output to keep per command. Default 60. */
  tailLines?: number;
  /** Labels each command's container with the task, for resource meters. */
  taskId?: string;
}

/**
 * Runs acceptance commands in order through `executor` and stops at the first failure.
 * A task is verified only when every command exits 0 (CLAUDE.md §1: verification first).
 */
export async function runAcceptance(
  executor: CommandExecutor,
  options: AcceptanceOptions,
): Promise<AcceptanceResult> {
  const tailLines = options.tailLines ?? 60;
  const deadline = Date.now() + options.totalTimeoutS * 1_000;
  const results: AcceptanceCommandResult[] = [];

  for (const command of options.commands) {
    // Commands can carry secrets too (e.g. an inline token), so only the redacted form leaves.
    const shown = redact(command);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      results.push({
        command: shown,
        exitCode: null,
        timedOut: true,
        oomKilled: false,
        durationMs: 0,
        outputTail: "",
      });
      break;
    }
    const tail: string[] = [];
    const exec = await executor.exec(command, {
      cwd: options.cwd,
      timeoutMs: Math.min(options.commandTimeoutS * 1_000, remainingMs),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
      onLine: (stream, raw) => {
        const line = redact(raw);
        tail.push(line);
        if (tail.length > tailLines) tail.shift();
        options.onLine?.(shown, stream, line);
      },
    });
    const result: AcceptanceCommandResult = {
      command: shown,
      exitCode: exec.exitCode,
      timedOut: exec.timedOut,
      oomKilled: exec.oomKilled ?? false,
      durationMs: exec.durationMs,
      outputTail: tail.join("\n"),
    };
    results.push(result);
    if (exec.aborted || exec.exitCode !== 0) break;
  }

  const failed = results.find((r) => r.exitCode !== 0);
  const passed = failed === undefined && results.length === options.commands.length;
  return { passed, results, feedback: failed ? describeFailure(failed) : null };
}

function describeFailure(result: AcceptanceCommandResult): string {
  const how = result.oomKilled
    ? "ran out of memory (raise budgets.mem_mb or use less memory)"
    : result.timedOut
      ? "timed out"
      : result.exitCode === null
        ? "was stopped"
        : `exited with code ${result.exitCode}`;
  const output = result.outputTail ? `\nLast output:\n${result.outputTail}` : "\n(no output)";
  return `Acceptance command \`${result.command}\` ${how}. Fix the cause and keep every acceptance command passing.${output}`;
}

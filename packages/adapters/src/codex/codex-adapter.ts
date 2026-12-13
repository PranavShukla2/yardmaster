import {
  classifyByPatterns,
  type FailureKind,
  type TaskRun,
  type WorkerAdapter,
  type WorkerEvent,
  type WorkerHealth,
} from "../adapter.js";
import { runCli, runQuick, workerEnv } from "../cli-process.js";
import { CodexEventRenderer } from "./codex-events.js";

/** Options for the Codex adapter. The runners are injectable so tests need no real CLI. */
export interface CodexAdapterOptions {
  /** The worker's config entry (WorkerConfig); only `model` is read. */
  worker?: { model?: string | undefined };
  /** The binary to run. Default "codex", found on PATH. */
  command?: string;
  runCli?: typeof runCli;
  runQuick?: typeof runQuick;
}

const SIGN_IN_HINT = "run `codex` once and choose Sign in with ChatGPT";

/**
 * Drives the Codex CLI through `codex exec` (verified against codex-cli 0.177.4; see the
 * adapters README for why each flag is there). Uses the user's own ChatGPT login; never an API
 * key, which `workerEnv` keeps out of the CLI's environment.
 */
export class CodexAdapter implements WorkerAdapter {
  readonly id = "codex";
  readonly #model: string | undefined;
  readonly #command: string;
  readonly #runCli: typeof runCli;
  readonly #runQuick: typeof runQuick;

  constructor(options: CodexAdapterOptions = {}) {
    this.#model = options.worker?.model;
    this.#command = options.command ?? "codex";
    this.#runCli = options.runCli ?? runCli;
    this.#runQuick = options.runQuick ?? runQuick;
  }

  /** The `codex exec` arguments for one run in `cwd`. The prompt goes on stdin, never here. */
  args(cwd: string): string[] {
    return [
      "exec",
      // Writes confined to the worktree (CLAUDE.md §2.7). workspace-write also allows /tmp and
      // $TMPDIR by default, so a worktree's siblings there would be writable; exclude both.
      "--sandbox",
      "workspace-write",
      // `codex exec` 0.177.4 has no dedicated flags for these three; `-c` is the only
      // per-invocation way that leaves the user's config.toml untouched.
      "-c",
      "sandbox_workspace_write.exclude_slash_tmp=true",
      "-c",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      // Nobody is there to approve: a command the sandbox blocks fails back to the model.
      "-c",
      'approval_policy="never"',
      "--ephemeral",
      "--json",
      "--color",
      "never",
      ...(this.#model ? ["-m", this.#model] : []),
      "-C",
      cwd,
      "-",
    ];
  }

  async detect(): Promise<WorkerHealth> {
    const env = codexEnv();
    const version = await this.#runQuick(this.#command, ["--version"], { env });
    if (version.code !== 0) {
      return {
        installed: false,
        version: null,
        authenticated: false,
        hint:
          version.code === 127
            ? "Codex CLI not found on PATH; install it with `npm install -g @openai/codex`."
            : `\`codex --version\` failed (exit ${version.code}); reinstall the Codex CLI.`,
      };
    }
    const installed = /(\d+\.\d+\.\d+[^\s]*)/.exec(version.stdout)?.[1] ?? null;
    // Codex prints its login status on stderr; read both in case that changes.
    const status = await this.#runQuick(this.#command, ["login", "status"], { env });
    const said = `${status.stdout}\n${status.stderr}`;
    const health = { installed: true, version: installed };
    if (/not logged in/i.test(said)) {
      return { ...health, authenticated: false, hint: `Codex is not logged in; ${SIGN_IN_HINT}.` };
    }
    if (status.code === 0 && /logged in using chatgpt/i.test(said)) {
      return { ...health, authenticated: true };
    }
    // Other logins (API key, access token, Bedrock) aren't the verified ChatGPT path, and an
    // API key bills per token, which Yardmaster must never do on the user's behalf.
    if (status.code === 0 && /logged in/i.test(said)) {
      return {
        ...health,
        authenticated: false,
        hint: `Codex is logged in without ChatGPT (e.g. an API key, billed per token); run \`codex logout\`, then ${SIGN_IN_HINT}.`,
      };
    }
    return {
      ...health,
      authenticated: "unknown",
      hint: `\`codex login status\` gave an unexpected answer (exit ${status.code}); run it yourself to check.`,
    };
  }

  async *run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent> {
    const renderer = new CodexEventRenderer();
    const events = this.#runCli(
      {
        command: this.#command,
        args: this.args(task.cwd),
        cwd: task.cwd,
        stdin: task.prompt,
        env: codexEnv(),
        timeoutMs: task.timeoutS * 1000,
      },
      signal,
    );
    for await (const event of events) {
      if (event.type === "exit") {
        // Codex exits non-zero on a failed turn today; don't report success if that ever changes.
        yield event.code === 0 && renderer.failed ? { ...event, code: 1 } : event;
        return;
      }
      if (event.stream === "stderr") {
        yield event;
        continue;
      }
      for (const line of renderer.render(event.line)) yield { type: "log", stream: "stdout", line };
    }
  }

  classifyFailure(output: string, exitCode: number | null): FailureKind {
    // Quota and crash strings come from the 0.177.4 binary, not recorded runs (fixtures/README.md).
    return classifyByPatterns(output, exitCode, {
      quota:
        /hit your usage limit|usage limit reached|reached your usage limit|out of credits|quota exceeded|too many requests|last status: 429/i,
      auth: /not logged in|could not be refreshed|sign in again/i,
      crash: /panicked|internal error: entered unreachable code/i,
    });
  }
}

/** The worker env, plus CODEX_HOME when the user keeps their Codex login somewhere custom. */
function codexEnv(): Record<string, string> {
  const home = process.env["CODEX_HOME"];
  return workerEnv(home ? { CODEX_HOME: home } : {});
}

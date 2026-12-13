import { homedir } from "node:os";
import { join } from "node:path";
import {
  classifyByPatterns,
  type FailureKind,
  type TaskRun,
  type WorkerAdapter,
  type WorkerEvent,
  type WorkerHealth,
} from "../adapter.js";
import { type CliInvocation, runCli, runQuick, workerEnv } from "../cli-process.js";
import { renderOpenCodeLine } from "./events.js";

/** The agent Yardmaster defines for each run through the session-only config. */
export const OPENCODE_AGENT = "yardmaster";

/** A free OpenCode model known to work (2026-12-13); `opencode models opencode` lists today's. */
export const EXAMPLE_FREE_MODEL = "opencode/deepseek-v4.1-flash-free";

/** The part of a worker's config this adapter reads (structurally a core `WorkerConfig`). */
export interface OpenCodeWorker {
  model?: string | undefined;
}

/** Seams for tests: how the CLI is run. Default: the real process runners. */
export interface OpenCodeAdapterDeps {
  runner?: typeof runCli;
  quick?: typeof runQuick;
}

/**
 * The OpenCode config for one run, passed as OPENCODE_CONFIG_CONTENT so the user's own config
 * files are never touched. OpenCode has no OS sandbox, so its permission rules are the
 * confinement: the `yardmaster` agent may read, search and edit files, nothing else. The shell
 * is denied because path rules don't see redirections (`printf x > ../f` escapes them, see
 * fixtures/README.md); Yardmaster runs the acceptance commands itself. `external_directory`
 * denies every path outside the worktree, including OpenCode's tool-output dir, which it
 * otherwise re-allows after user rules unless that exact pattern is denied.
 */
export function openCodeSessionConfig(dataHome: string): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    agent: {
      [OPENCODE_AGENT]: {
        mode: "primary",
        description: "Yardmaster worker: edits files inside the task worktree only.",
        permission: {
          "*": "deny",
          read: { "*": "allow", "*.env": "deny", "*.env.*": "deny", "*.env.example": "allow" },
          edit: "allow",
          glob: "allow",
          grep: "allow",
          todowrite: "allow",
          // Covered by "*" already; explicit so a project config can't re-allow them by key.
          bash: "deny",
          task: "deny",
          webfetch: "deny",
          websearch: "deny",
          skill: "deny",
          question: "deny",
          doom_loop: "deny",
          external_directory: {
            "*": "deny",
            [join(dataHome, "opencode", "tool-output", "*")]: "deny",
          },
        },
      },
    },
  };
}

/** The exact `opencode run` call for one attempt. The prompt goes on stdin, never through a shell. */
export function openCodeInvocation(task: TaskRun, model: string): CliInvocation {
  const base = workerEnv();
  const dataHome = base["XDG_DATA_HOME"] ?? join(base["HOME"] ?? homedir(), ".local", "share");
  return {
    command: "opencode",
    args: [
      "run",
      "--pure",
      "--agent",
      OPENCODE_AGENT,
      "--model",
      model,
      "--format",
      "json",
      "--print-logs",
      "--log-level",
      "ERROR",
    ],
    cwd: task.cwd,
    stdin: task.prompt,
    env: {
      ...base,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(openCodeSessionConfig(dataHome)),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      // Keeps the user's personal ~/.claude/CLAUDE.md out of a third-party model's context.
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
    },
    timeoutMs: task.timeoutS * 1000,
  };
}

const MODEL_HINT = `set "model" for the "opencode" worker in yardmaster.config.json, e.g. "${EXAMPLE_FREE_MODEL}" (free; \`opencode models opencode\` lists the current free models, ids ending in -free)`;

/** Drives OpenCode (`opencode run`) headless, confined to the task's worktree. */
export class OpenCodeAdapter implements WorkerAdapter {
  readonly id = "opencode";
  readonly #model: string | undefined;
  readonly #runner: typeof runCli;
  readonly #quick: typeof runQuick;

  constructor(worker: OpenCodeWorker, deps: OpenCodeAdapterDeps = {}) {
    this.#model = worker.model;
    this.#runner = deps.runner ?? runCli;
    this.#quick = deps.quick ?? runQuick;
  }

  async detect(): Promise<WorkerHealth> {
    const probe = await this.#quick("opencode", ["--version"]);
    if (probe.code !== 0) {
      return {
        installed: false,
        version: null,
        authenticated: "unknown",
        hint: "Install OpenCode (https://opencode.ai/docs) and make sure `opencode` is on PATH.",
      };
    }
    const version = /\d+\.\d+\.\d+\S*/.exec(probe.stdout)?.[0] ?? null;
    const model = this.#model;
    if (!model)
      return {
        installed: true,
        version,
        authenticated: "unknown",
        hint: `To use it, ${MODEL_HINT}.`,
      };

    // `opencode models <provider>` only lists providers OpenCode can use: free ones, or ones the
    // user logged in to. It reads nothing Yardmaster sees beyond model ids.
    const provider = model.split("/", 1)[0] ?? model;
    const listing = await this.#quick("opencode", ["models", provider, "--pure"]);
    if (listing.code !== 0) {
      return {
        installed: true,
        version,
        authenticated: false,
        hint: `OpenCode can't use provider "${provider}" (not logged in, or no such provider). Use a free model such as "${EXAMPLE_FREE_MODEL}", or log in yourself with \`opencode auth login\`; Yardmaster never handles credentials.`,
      };
    }
    const models = listing.stdout.split("\n").map((line) => line.trim());
    if (!models.includes(model)) {
      const free = models.filter((id) => id.endsWith("-free"));
      return {
        installed: true,
        version,
        authenticated: true,
        hint: `OpenCode doesn't offer "${model}".${free.length ? ` Free models now: ${free.join(", ")}.` : ""}`,
      };
    }
    const isFree = provider === "opencode" && model.endsWith("-free");
    return {
      installed: true,
      version,
      authenticated: true,
      ...(isFree
        ? {}
        : {
            hint: `"${model}" isn't one of OpenCode's free models; its provider may bill per token.`,
          }),
    };
  }

  async *run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent> {
    if (!this.#model) {
      yield {
        type: "log",
        stream: "stderr",
        line: `[yardmaster] OpenCode needs a model: ${MODEL_HINT}.`,
      };
      yield { type: "exit", code: 2, signal: null };
      return;
    }
    for await (const event of this.#runner(openCodeInvocation(task, this.#model), signal)) {
      if (event.type === "log" && event.stream === "stdout") {
        for (const line of renderOpenCodeLine(event.line)) yield { ...event, line };
      } else {
        yield event;
      }
    }
  }

  /**
   * Patterns come from OpenCode 1.19.6's source (session/retry.ts, provider/error.ts,
   * ProviderAuthError wrapping the AI SDK's "API key is missing"): free-tier and Go usage
   * limits, provider quota and rate limits, and provider auth failures. None was recorded live.
   */
  classifyFailure(output: string, exitCode: number | null): FailureKind {
    return classifyByPatterns(output, exitCode, {
      quota:
        /FreeUsageLimitError|GoUsageLimitError|Free limit reached|usage limit reached|insufficient_quota|Quota exceeded|too[ _]many[ _]requests|rate[ _-]?limit|\b429\b/i,
      auth: /ProviderAuthError|API key is missing|Unauthorized|authentication token may be missing|Failed to initialize provider|opencode auth login|\b401\b/i,
    });
  }
}

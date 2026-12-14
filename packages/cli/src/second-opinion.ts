import { execFile } from "node:child_process";
import { redact } from "@yardmaster/core";

/** The file the worker writes its review into; the task's acceptance command checks it. */
export const REVIEW_FILE = "SECOND_OPINION.md";

/** How much of a PR's diff goes into the spec: enough for a typical PR, small enough for a free model. */
export const MAX_DIFF_CHARS = 60_000;

/** One `gh` call's result. */
export interface GhResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `gh` with `args` (no shell), feeding `stdin` when given. */
export type GhRunner = (args: string[], stdin?: string) => Promise<GhResult>;

/** The real `gh`, spawned without a shell in `cwd`. Diffs can be large, so output may be too. */
export function ghIn(cwd: string): GhRunner {
  return (args, stdin) =>
    new Promise((done) => {
      const child = execFile(
        "gh",
        args,
        { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
          done({ code, stdout, stderr: stderr || (error?.message ?? "") });
        },
      );
      child.stdin?.end(stdin ?? "");
    });
}

/** What a second-opinion run talks to; injectable for tests. */
export interface SecondOpinionDeps {
  gh: GhRunner;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** Progress and errors. The comment itself goes to `out`. */
  err: (line: string) => void;
  out: (line: string) => void;
}

/** One `yardmaster second-opinion` invocation. */
export interface SecondOpinionOptions {
  pr: number;
  worker: string;
  monitorUrl: string;
  post: boolean;
  /** The task's per-attempt timeout (budgets.timeout_s). */
  timeoutS: number;
  pollMs?: number;
}

/** A failure with a message that says what to do next. */
export class SecondOpinionError extends Error {
  override readonly name = "SecondOpinionError";
}

/** The PR fields the review spec uses, as `gh pr view --json` returns them. */
export interface PrInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

interface TaskView {
  id: string;
  status: string;
  worker: string;
  result_summary: string | null;
}

interface WorkerView {
  id: string;
  kind: "claude" | "cli";
  enabled: boolean;
  model: string | null;
}

/** Zero-width space, spelled out so it stays visible in the source. */
export const ZWSP = String.fromCharCode(0x200b);

const TERMINAL = new Set(["accepted", "failed", "cap_exceeded", "cancelled"]);

/** Cuts `diff` to `max` characters at a line boundary; `truncated` says whether it did. */
export function truncateDiff(
  diff: string,
  max = MAX_DIFF_CHARS,
): { text: string; truncated: boolean } {
  if (diff.length <= max) return { text: diff, truncated: false };
  const cut = diff.lastIndexOf("\n", max);
  return { text: diff.slice(0, cut > 0 ? cut : max), truncated: true };
}

/** The task spec: the PR's title, description and diff, and how to write the review. */
export function buildReviewSpec(pr: PrInfo, diff: string): string {
  const { text, truncated } = truncateDiff(diff);
  return [
    `Review pull request #${pr.number} ("${pr.title}", ${pr.headRefName} into ${pr.baseRefName}) and write your review to ${REVIEW_FILE} in the repository root. Create no other files and change nothing else.`,
    "The working tree is the repository without this PR's changes; the PR's diff is below. Read any file you need for context.",
    [
      `In ${REVIEW_FILE}, list concrete findings, most serious first, under these headings:`,
      "- Correctness bugs",
      "- Missing or weak tests",
      "- Security problems",
      "Give each finding as `path:line`, what is wrong, and why it matters. Skip style nits.",
      'If a heading has nothing, write "No issues found." under it. Do not invent problems to fill space; an honest "no issues found" is a useful answer.',
    ].join("\n"),
    `PR description:\n${pr.body.trim() || "(none)"}`,
    truncated
      ? `The diff below is cut to its first ${text.length} of ${diff.length} characters; say in your review that you only saw part of it.`
      : "",
    `\`\`\`diff\n${text}\n\`\`\``,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The content of `path` as added by `diff` (a unified git diff), or null when the diff doesn't
 * touch it. Added and context lines are kept; removed lines are dropped.
 */
export function fileFromDiff(diff: string, path: string): string | null {
  let inFile = false;
  let inHunk = false;
  let found = false;
  const lines: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inFile = line === `diff --git a/${path} b/${path}`;
      inHunk = false;
      found ||= inFile;
    } else if (inFile && line.startsWith("@@")) {
      inHunk = true;
    } else if (inFile && inHunk && (line.startsWith("+") || line.startsWith(" "))) {
      lines.push(line.slice(1));
    }
  }
  return found ? lines.join("\n").trim() : null;
}

/**
 * Stops `@name` in model output from notifying GitHub users when posted, by putting a
 * zero-width space after the `@`. Code spans and fences are left alone; GitHub doesn't ping there.
 */
export function defuseMentions(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/(^|[^\w`])@(?=\w)/g, `$1@${ZWSP}`)))
    .join("");
}

/** The PR comment: a label saying who wrote it and that it isn't Claude's, then the review. */
export function formatComment(
  review: string,
  meta: { worker: string; model: string | null; taskId: string; truncated: boolean },
): string {
  const model = meta.model ? ` (\`${meta.model}\`)` : " (its default model)";
  const header = [
    `> **Second opinion from \`${meta.worker}\`${model} via [Yardmaster](https://github.com/PranavShukla2/yardmaster)**, task \`${meta.taskId}\`.`,
    "> Not a Claude review. A cheaper model wrote this and can be wrong; verify before acting.",
    meta.truncated
      ? `> The diff was cut to ${MAX_DIFF_CHARS} characters, so it saw only part of it.`
      : "",
  ].filter(Boolean);
  return redact(`${header.join("\n")}\n\n${defuseMentions(review)}\n`);
}

/**
 * Asks a non-Claude worker for a review of PR `pr` through the running monitor, then prints the
 * comment or (with `post`) posts it with `gh pr comment`. The task is always cancelled at the
 * end, so nothing it wrote is merged. Returns the process exit code.
 */
export async function runSecondOpinion(
  options: SecondOpinionOptions,
  deps: SecondOpinionDeps,
): Promise<number> {
  try {
    await secondOpinion(options, deps);
    return 0;
  } catch (error) {
    if (!(error instanceof SecondOpinionError)) throw error;
    deps.err(error.message);
    return 1;
  }
}

async function secondOpinion(options: SecondOpinionOptions, deps: SecondOpinionDeps) {
  const base = options.monitorUrl.replace(/\/+$/, "");
  const api = async <T>(path: string, body?: unknown, as: "json" | "text" = "json") => {
    let response: Response;
    try {
      response = await deps.fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new SecondOpinionError(
        `Can't reach the Yardmaster monitor at ${base} (${(error as Error).message}). Start it with \`yardmaster up\`, or pass --monitor.`,
      );
    }
    if (!response.ok) {
      throw new SecondOpinionError(
        `The monitor refused ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`,
      );
    }
    return (as === "json" ? response.json() : response.text()) as Promise<T>;
  };
  const gh = async (args: string[], stdin?: string) => {
    const result = await deps.gh(args, stdin);
    if (result.code !== 0) {
      throw new SecondOpinionError(
        `\`gh ${args.slice(0, 2).join(" ")}\` failed (exit ${result.code}): ${result.stderr.trim() || "no output"}. Check \`gh auth status\` and that PR #${options.pr} exists in this repo.`,
      );
    }
    return result.stdout;
  };

  const workers = await api<WorkerView[]>("/api/workers");
  const worker = workers.find((w) => w.id === options.worker);
  if (!worker || !worker.enabled) {
    throw new SecondOpinionError(
      `Worker "${options.worker}" isn't an enabled worker on this monitor. Add it to yardmaster.config.json, or pick one of: ${
        workers
          .filter((w) => w.enabled && w.kind === "cli")
          .map((w) => w.id)
          .join(", ") || "(none)"
      }.`,
    );
  }
  if (worker.kind !== "cli") {
    throw new SecondOpinionError(
      `"${worker.id}" is a Claude route. A second opinion has to come from a non-Claude worker such as opencode.`,
    );
  }

  const pr = JSON.parse(
    await gh([
      "pr",
      "view",
      String(options.pr),
      "--json",
      "number,title,body,url,baseRefName,headRefName",
    ]),
  ) as PrInfo;
  const diff = await gh(["pr", "diff", String(options.pr), "--color", "never"]);
  if (diff.trim() === "") throw new SecondOpinionError(`PR #${options.pr} has an empty diff.`);
  const truncated = truncateDiff(diff).truncated;

  const task = await api<TaskView>("/api/tasks", {
    title: `Second opinion on PR #${pr.number}: ${pr.title}`.slice(0, 200),
    // The worker is a third-party model: don't hand it anything that looks like a secret.
    spec: redact(buildReviewSpec(pr, diff)),
    acceptance_commands: [`test -s ${REVIEW_FILE}`],
    worker: worker.id,
    // Pinned: no fallback, so the review is never silently written by another (Claude) worker.
    fallback_chain: [],
    budgets: { timeout_s: options.timeoutS, max_retries: 1 },
  });
  deps.err(`Task ${task.id}: ${worker.id} is reviewing PR #${pr.number}…`);

  const seen = { status: task.status };
  try {
    await waitForReview(task.id, worker.id, seen, options, deps, api);
    const review = fileFromDiff(
      await api<string>(`/api/tasks/${task.id}/diff`, undefined, "text"),
      REVIEW_FILE,
    );
    if (!review) {
      throw new SecondOpinionError(
        `Task ${task.id} passed but its diff has no ${REVIEW_FILE}. See its logs in the dashboard.`,
      );
    }
    const comment = formatComment(review, {
      worker: worker.id,
      model: worker.model,
      taskId: task.id,
      truncated,
    });
    if (options.post) {
      await gh(["pr", "comment", String(pr.number), "--body-file", "-"], comment);
      deps.err(`Posted the second opinion on ${pr.url}.`);
    } else {
      deps.out(comment);
    }
  } finally {
    if (!TERMINAL.has(seen.status)) await cancel(task.id, deps, api);
  }
}

/**
 * Cancels the task; the review is the output, its branch must never be merged. A cancel that
 * lands while the monitor is starting an attempt can come back still "running", so it retries.
 */
async function cancel(
  id: string,
  deps: SecondOpinionDeps,
  api: <T>(path: string, body?: unknown) => Promise<T>,
): Promise<void> {
  let problem = "it is still running";
  for (let i = 0; i < 3; i++) {
    try {
      await api(`/api/tasks/${id}/cancel`, {});
    } catch (error) {
      problem = (error as Error).message;
    }
    // Re-read either way: a 409 can mean it ended on its own in the meantime.
    const now = await api<{ task: TaskView }>(`/api/tasks/${id}`).catch(() => null);
    if (now && TERMINAL.has(now.task.status)) return;
    await deps.sleep(500);
  }
  deps.err(`Couldn't cancel task ${id} (${problem}); cancel it from the dashboard.`);
}

/** Polls the task until it waits for review; `seen.status` tracks its last known status. */
async function waitForReview(
  id: string,
  workerId: string,
  seen: { status: string },
  options: SecondOpinionOptions,
  deps: SecondOpinionDeps,
  api: <T>(path: string, body?: unknown) => Promise<T>,
): Promise<void> {
  // Two attempts plus time in the queue.
  const deadline = Date.now() + (options.timeoutS * 2 + 300) * 1000;
  for (;;) {
    const { task } = await api<{ task: TaskView }>(`/api/tasks/${id}`);
    if (task.status !== seen.status) deps.err(`Task ${id}: ${task.status}`);
    seen.status = task.status;
    if (task.status === "needs_review") return;
    if (TERMINAL.has(task.status)) {
      throw new SecondOpinionError(
        `Task ${id} ended "${task.status}" without a review: ${task.result_summary ?? "no summary"}. See its logs in the dashboard.`,
      );
    }
    if (task.worker !== workerId) {
      throw new SecondOpinionError(
        `Task ${id} moved from "${workerId}" to "${task.worker}" after a failed attempt; a second opinion must come from "${workerId}", so it was cancelled.`,
      );
    }
    if (Date.now() > deadline) {
      throw new SecondOpinionError(`Task ${id} took too long (still "${task.status}"); cancelled.`);
    }
    await deps.sleep(options.pollMs ?? 3_000);
  }
}

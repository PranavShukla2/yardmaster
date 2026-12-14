import { redact } from "@yardmaster/core";

/** The file the worker writes its review into; the task's acceptance command checks it. */
export const REVIEW_FILE = "SECOND_OPINION.md";

/** How much of a PR's diff goes into the spec: enough for a typical PR, small enough for a free model. */
export const MAX_DIFF_CHARS = 60_000;

/** The PR fields the review spec uses, as `gh pr view --json` returns them. */
export interface PrInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

/** Zero-width space, spelled out so it stays visible in the source. */
export const ZWSP = String.fromCharCode(0x200b);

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

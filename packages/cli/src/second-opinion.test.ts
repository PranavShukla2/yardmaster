import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAdapter, type FakeScript } from "@yardmaster/adapters";
import { parseConfig } from "@yardmaster/core";
import { type RunningMonitor, startMonitor } from "@yardmaster/monitor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildReviewSpec,
  defuseMentions,
  fileFromDiff,
  formatComment,
  type GhRunner,
  MAX_DIFF_CHARS,
  REVIEW_FILE,
  runSecondOpinion,
  truncateDiff,
  ZWSP,
} from "./second-opinion.js";

const pr = {
  number: 7,
  title: "Add greeting",
  body: "Says hello.",
  url: "https://github.com/o/r/pull/7",
  baseRefName: "main",
  headRefName: "feat/7-greeting",
};
const prDiff = [
  "diff --git a/greeting.txt b/greeting.txt",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/greeting.txt",
  "@@ -0,0 +1 @@",
  "+hello",
  "",
].join("\n");

describe("second-opinion helpers", () => {
  it("cuts long diffs at a line boundary and says so in the spec", () => {
    expect(truncateDiff("a\nb\n", 10)).toEqual({ text: "a\nb\n", truncated: false });
    expect(truncateDiff("aaaa\nbbbb\ncccc\n", 12)).toEqual({ text: "aaaa\nbbbb", truncated: true });

    const spec = buildReviewSpec(pr, prDiff);
    expect(spec).toContain('pull request #7 ("Add greeting", feat/7-greeting into main)');
    expect(spec).toContain(REVIEW_FILE);
    expect(spec).toContain("Says hello.");
    expect(spec).toContain("+hello");
    expect(spec).toMatch(/No issues found/);
    expect(spec).not.toMatch(/cut to/);
    const huge = `${prDiff}${"+x\n".repeat(MAX_DIFF_CHARS)}`;
    expect(buildReviewSpec(pr, huge)).toMatch(/cut to its first \d+ of \d+ characters/);
    expect(buildReviewSpec(pr, huge).length).toBeLessThan(MAX_DIFF_CHARS + 2_000);
  });

  it("reads one file's added content out of a diff", () => {
    const diff = [
      "diff --git a/other.md b/other.md",
      "@@ -0,0 +1 @@",
      "+not this",
      `diff --git a/${REVIEW_FILE} b/${REVIEW_FILE}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${REVIEW_FILE}`,
      "@@ -0,0 +1,3 @@",
      "+## Correctness bugs",
      "+",
      "+No issues found.",
      "\\ No newline at end of file",
    ].join("\n");
    expect(fileFromDiff(diff, REVIEW_FILE)).toBe("## Correctness bugs\n\nNo issues found.");
    expect(fileFromDiff(diff, "missing.md")).toBeNull();
  });

  it("labels the comment, redacts secrets and defuses mentions outside code", () => {
    const comment = formatComment(
      "See @alice and `@types/node`.\nkey sk-ant-abcdefghijklmnop leaked",
      { worker: "opencode", model: "opencode/m-free", taskId: "t1", truncated: true },
    );
    expect(comment).toMatch(/^> \*\*Second opinion from `opencode` \(`opencode\/m-free`\)/);
    expect(comment).toContain("task `t1`");
    expect(comment).toContain("Not a Claude review");
    expect(comment).toContain(`cut to ${MAX_DIFF_CHARS} characters`);
    expect(comment).toContain(`@${ZWSP}alice`);
    expect(comment).toContain("`@types/node`");
    expect(comment).not.toContain("sk-ant-");
    expect(defuseMentions("mail a@b.c")).toBe("mail a@b.c");
    expect(
      formatComment("ok", { worker: "w", model: null, taskId: "t", truncated: false }),
    ).toMatch(/its default model/);
  });
});

let repo: string;
let monitor: RunningMonitor | undefined;
let out: string[];
let err: string[];
let ghCalls: Array<{ args: string[]; stdin: string | undefined }>;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-second-opinion-")));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  out = [];
  err = [];
  ghCalls = [];
});
afterEach(async () => {
  await monitor?.close();
  monitor = undefined;
  rmSync(repo, { recursive: true, force: true });
});

const fakeGh: GhRunner = async (args, stdin) => {
  ghCalls.push({ args, stdin });
  if (args[1] === "view") return { code: 0, stdout: JSON.stringify(pr), stderr: "" };
  if (args[1] === "diff") return { code: 0, stdout: prDiff, stderr: "" };
  if (args[1] === "comment") return { code: 0, stdout: "", stderr: "" };
  return { code: 1, stdout: "", stderr: "unexpected" };
};

async function startWith(script: FakeScript) {
  monitor = await startMonitor({
    config: parseConfig({
      version: 1,
      workers: [
        { id: "opencode", model: "opencode/m-free", tiers: ["fast", "standard"] },
        { id: "claude-opus", tiers: ["deep"] },
      ],
    }),
    repoDir: repo,
    dbPath: join(repo, ".yardmaster", "yardmaster.db"),
    adapters: new Map([["opencode", new FakeAdapter({ id: "opencode", script })]]),
    port: 0,
    log: () => undefined,
  });
  return monitor.url;
}

const run = (monitorUrl: string, extra: { post?: boolean; worker?: string } = {}) =>
  runSecondOpinion(
    {
      pr: 7,
      worker: extra.worker ?? "opencode",
      monitorUrl,
      post: extra.post ?? false,
      timeoutS: 60,
      pollMs: 50,
    },
    {
      gh: fakeGh,
      fetch,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    },
  );

const tasks = async (url: string) =>
  (await (await fetch(`${url}/api/tasks`)).json()) as Array<{
    status: string;
    worker: string;
    spec: string;
  }>;

// Real git and an in-process monitor with the fake worker: seconds each.
describe("runSecondOpinion", { timeout: 30_000 }, () => {
  it("prints the worker's review and cancels the task so nothing merges", async () => {
    const url = await startWith({
      files: { [REVIEW_FILE]: "## Correctness bugs\n\nNo issues found.\n" },
    });
    expect(await run(url)).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^> \*\*Second opinion from `opencode` \(`opencode\/m-free`\)/);
    expect(out[0]).toContain("No issues found.");
    const [task] = await tasks(url);
    expect(task).toMatchObject({ status: "cancelled", worker: "opencode" });
    expect(task?.spec).toContain("+hello");
    expect(ghCalls.map((c) => c.args[1])).toEqual(["view", "diff"]);
    expect(git("branch", "--list", "yardmaster-integration")).toBe("");
  });

  it("posts the comment through gh's stdin with --post", async () => {
    const url = await startWith({ files: { [REVIEW_FILE]: "Looks fine.\n" } });
    expect(await run(url, { post: true })).toBe(0);
    expect(out).toEqual([]);
    const comment = ghCalls.at(-1);
    expect(comment?.args).toEqual(["pr", "comment", "7", "--body-file", "-"]);
    expect(comment?.stdin).toContain("Looks fine.");
    expect(err.at(-1)).toBe(`Posted the second opinion on ${pr.url}.`);
  });

  it("gives up instead of letting another worker write the review", async () => {
    const url = await startWith({ files: {} });
    expect(await run(url)).toBe(1);
    expect(err.at(-1)).toMatch(/moved from "opencode" to "claude-opus"|ended "failed"/);
    const [task] = await tasks(url);
    expect(["cancelled", "failed"]).toContain(task?.status);
    expect(out).toEqual([]);
  });

  it("refuses Claude routes and explains an unreachable monitor", async () => {
    const url = await startWith({});
    expect(await run(url, { worker: "claude-opus" })).toBe(1);
    expect(err.at(-1)).toMatch(/Claude route/);
    expect(await run(url, { worker: "codex" })).toBe(1);
    expect(err.at(-1)).toMatch(/pick one of: opencode/);
    expect(await tasks(url)).toEqual([]);
    expect(await run("http://127.0.0.1:9")).toBe(1);
    expect(err.at(-1)).toMatch(/Can't reach the Yardmaster monitor/);
  });
});

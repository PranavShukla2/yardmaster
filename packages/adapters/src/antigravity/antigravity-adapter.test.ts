import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskRun, WorkerEvent } from "../adapter.js";
import {
  AGY_HOME_WRITE_DENY,
  AGY_SESSION_SETTINGS,
  AntigravityAdapter,
  agyDenyDirs,
  agySessionSettings,
  antigravityArgs,
  exhaustedQuota,
  promptMessage,
  TASK_TMP_DIR,
} from "./antigravity-adapter.js";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** Stands in for agy: prints a fixture to stdout, an optional file to stderr, and exits. */
const REPLAY = `
const fs = require("node:fs");
const [stdout, stderr, code] = process.argv.slice(1);
process.stdout.write(fs.readFileSync(stdout));
if (stderr !== "-") process.stderr.write(fs.readFileSync(stderr));
process.exitCode = Number(code);
`;

/** Stands in for agy: echoes its argv, cwd and stdin as one line. */
const ECHO = `
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () =>
  console.log("ECHO " + JSON.stringify({
    argv: process.argv.slice(1),
    cwd: process.cwd(),
    stdin,
    tmp: process.env.TMPDIR,
    ignore: require("node:fs").readFileSync(process.env.TMPDIR + "/.gitignore", "utf8"),
  })),
);
`;

/** Stands in for agy's read-only subcommands, in the state named by its first argument. */
const FAKE_AGY = `
const [state, usageFile, ...args] = process.argv.slice(1);
const usage = require("node:fs").readFileSync(usageFile, "utf8");
if (args[0] === "--version") console.log("1.5.30");
else if (args[0] === "login") process.exitCode = state === "signed-out" ? 1 : 0;
else if (args[0] === "usage")
  console.log(state === "exhausted" ? usage.replace(/"remaining_fraction":\\s*[\\d.]+/, '"remaining_fraction": 0') : usage);
`;

const node = process.execPath;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ym-agy-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function task(overrides: Partial<TaskRun> = {}): TaskRun {
  return { taskId: "t1", cwd: dir, prompt: "Add a README.", timeoutS: 600, ...overrides };
}

async function collect(events: AsyncIterable<WorkerEvent>): Promise<WorkerEvent[]> {
  const all: WorkerEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

function replay(stdout: string, stderr = "-", code = 0): AntigravityAdapter {
  return new AntigravityAdapter(
    {},
    { command: [node, "-e", REPLAY, stdout, stderr, String(code)] },
  );
}

async function jsonl(lines: unknown[]): Promise<string> {
  const path = join(dir, `${Math.random().toString(36).slice(2)}.jsonl`);
  await writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

describe("antigravityArgs", () => {
  it("runs headless stream-json in the sandbox with session-only settings", () => {
    expect(antigravityArgs({ timeoutS: 600 })).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--mode",
      "accept-edits",
      "--sandbox",
      "--settings",
      '{"toolPermission":"proceed-in-sandbox"}',
      "--disable-slash-commands",
      "--print-timeout",
      "600s",
    ]);
    expect(AGY_SESSION_SETTINGS).toEqual({ toolPermission: "proceed-in-sandbox" });
  });

  it("passes the worker's model, and never auto-approves everything", () => {
    const args = antigravityArgs({ timeoutS: 60 }, "gemini-4-hydrogen-low");
    expect(args.slice(-2)).toEqual(["--model", "gemini-4-hydrogen-low"]);
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  it("adds a write_file deny rule per directory to the session settings", () => {
    const args = antigravityArgs({ timeoutS: 60 }, undefined, ["/private/tmp", "/h/.cache"]);
    expect(args[args.indexOf("--settings") + 1]).toBe(
      '{"toolPermission":"proceed-in-sandbox","permissions":{"deny":["write_file(/private/tmp)","write_file(/h/.cache)"]}}',
    );
  });
});

describe("agyDenyDirs", () => {
  // macOS-style symlinks, so the test doesn't depend on the machine it runs on.
  const links: Record<string, string> = {
    "/tmp": "/private/tmp",
    "/var/folders/xy/T": "/private/var/folders/xy/T",
  };
  const real = (p: string) => links[p] ?? p;
  const home = "/Users/me";
  const homeDirs = AGY_HOME_WRITE_DENY.map((p) => `${home}/${p}`);

  it("denies /tmp, Yardmaster's TMPDIR, tool caches and agy's memory, in both forms", () => {
    const worktree = "/Users/me/repo/.yardmaster/worktrees/t1";
    expect(agyDenyDirs({ worktree, home, tmpDir: "/var/folders/xy/T/", real })).toEqual([
      "/tmp",
      "/private/tmp",
      "/var/folders/xy/T",
      "/private/var/folders/xy/T",
      ...homeDirs,
    ]);
    expect(homeDirs).toEqual(
      expect.arrayContaining([
        "/Users/me/.cache",
        "/Users/me/Library/Caches",
        "/Users/me/.gemini/antigravity-cli/knowledge",
        "/Users/me/.gemini/antigravity-cli/memory",
      ]),
    );
  });

  it("leaves out a directory that holds the worktree, however it is spelled", () => {
    // agy applies deny rules to its own file edits even inside the workspace.
    expect(agyDenyDirs({ worktree: "/tmp/repo/wt", home, real })).toEqual(homeDirs);
    expect(agyDenyDirs({ worktree: "/private/tmp/repo/wt", home, real })).toEqual(homeDirs);
    const inTmpDir = agyDenyDirs({
      worktree: "/var/folders/xy/T/wt",
      home,
      tmpDir: "/var/folders/xy/T",
      real,
    });
    expect(inTmpDir).toEqual(["/tmp", "/private/tmp", ...homeDirs]);
  });

  it("matches whole path segments only", () => {
    expect(agyDenyDirs({ worktree: "/tmpfoo/wt", home, real })).toContain("/private/tmp");
    expect(agyDenyDirs({ worktree: "/Users/me/.cache-not/wt", home, real })).toContain(
      "/Users/me/.cache",
    );
  });

  it("builds plain sandbox settings when nothing is denied", () => {
    expect(agySessionSettings([])).toEqual(AGY_SESSION_SETTINGS);
  });
});

describe("AntigravityAdapter.run", () => {
  it("sends the prompt as a stream-json message on stdin, not in argv", async () => {
    // "--" so node doesn't read the agy flags as its own options.
    const adapter = new AntigravityAdapter(
      { model: "gemini-4-hydrogen-low" },
      { command: [node, "-e", ECHO, "--"] },
    );
    const prompt = "/help $(rm -rf ~) `id`";
    const events = await collect(adapter.run(task({ prompt }), new AbortController().signal));
    const echo = events.find((e) => e.type === "log" && e.line.startsWith("ECHO "));
    const seen = JSON.parse(echo?.type === "log" ? echo.line.slice(5) : "{}");
    const deny = agyDenyDirs({ worktree: dir, home: homedir(), tmpDir: tmpdir() });
    expect(seen.argv).toEqual(antigravityArgs(task(), "gemini-4-hydrogen-low", deny));
    expect(seen.argv.join(" ")).not.toContain("rm -rf");
    expect(seen.cwd).toBe(await realpath(dir));
    expect(seen.stdin).toBe(promptMessage(prompt));
    expect(JSON.parse(seen.stdin)).toEqual({ event: "user", message: { content: prompt } });
  });

  it("gives agy a self-ignoring TMPDIR in the worktree and removes it afterwards", async () => {
    const adapter = new AntigravityAdapter({}, { command: [node, "-e", ECHO, "--"] });
    const events = await collect(adapter.run(task(), new AbortController().signal));
    const echo = events.find((e) => e.type === "log" && e.line.startsWith("ECHO "));
    const seen = JSON.parse(echo?.type === "log" ? echo.line.slice(5) : "{}");
    expect(seen.tmp).toBe(join(dir, TASK_TMP_DIR));
    expect(seen.ignore).toBe("*\n");
    expect(existsSync(join(dir, ".yardmaster"))).toBe(false);

    // A .yardmaster/ folder that holds anything else is kept.
    await mkdir(join(dir, ".yardmaster"));
    await writeFile(join(dir, ".yardmaster", "keep.txt"), "x");
    await collect(adapter.run(task(), new AbortController().signal));
    expect(existsSync(join(dir, TASK_TMP_DIR))).toBe(false);
    expect(existsSync(join(dir, ".yardmaster", "keep.txt"))).toBe(true);
    await rm(join(dir, ".yardmaster"), { recursive: true });
  });

  it("renders a recorded SUCCESS run and exits 0", async () => {
    const events = await collect(
      replay(fixture("success.stream.jsonl")).run(task(), new AbortController().signal),
    );
    expect(events).toContainEqual({ type: "log", stream: "stdout", line: "DONE" });
    expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
  });

  it("keeps a SUCCESS with denied actions at exit 0 and shows the denial", async () => {
    const events = await collect(
      replay(fixture("sandboxed-run.stream.jsonl"), fixture("sandboxed-run.stderr.txt")).run(
        task(),
        new AbortController().signal,
      ),
    );
    const lines = events.flatMap((e) => (e.type === "log" ? [e.line] : []));
    expect(lines).toContain("agy: denied write_file (Edit): headless mode can't ask for approval");
    expect(lines).toContainEqual(expect.stringMatching(/^jetski: no output produced/));
    expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
  });

  it("renders a confined run: temp dirs, caches and memory refused, tests pass", async () => {
    const events = await collect(
      replay(fixture("confined-run.stream.jsonl")).run(task(), new AbortController().signal),
    );
    const lines = events.flatMap((e) => (e.type === "log" ? [e.line] : []));
    for (const refused of ["realtmp=1", "cache=1", "libcaches=1", "memory=1"]) {
      expect(lines).toContain(`  | ${refused}`);
    }
    expect(lines).toContain("  | wt=0");
    expect(lines).toContain("  | ℹ pass 1");
    expect(events.at(-1)).toEqual({ type: "exit", code: 0, signal: null });
  });

  it("renders a denied /tmp: the shell write fails, and so does an edit under it", async () => {
    const events = await collect(
      replay(fixture("tmp-denied.stream.jsonl")).run(task(), new AbortController().signal),
    );
    const lines = events.flatMap((e) => (e.type === "log" ? [e.line] : []));
    expect(lines).toContain("  | zsh:1: operation not permitted: /tmp/outside.txt");
    expect(lines).toContain("  | wt=0");
    expect(lines).toContainEqual(expect.stringMatching(/Matches user-configured deny rule/));
  });

  it("fails a run that agy exits 0 on without a SUCCESS result", async () => {
    const error = await jsonl([{ event: "result", result: { status: "ERROR", error: "boom" } }]);
    const errored = await collect(replay(error).run(task(), new AbortController().signal));
    expect(errored).toContainEqual({
      type: "log",
      stream: "stderr",
      line: "agy exited 0 without a SUCCESS result (status: ERROR).",
    });
    expect(errored.at(-1)).toEqual({ type: "exit", code: 1, signal: null });

    const silent = await collect(replay(await jsonl([])).run(task(), new AbortController().signal));
    expect(silent.at(-1)).toEqual({ type: "exit", code: 1, signal: null });
  });

  it("keeps agy's own non-zero exit code", async () => {
    const events = await collect(
      replay(await jsonl([]), "-", 2).run(task(), new AbortController().signal),
    );
    expect(events.at(-1)).toEqual({ type: "exit", code: 2, signal: null });
  });
});

describe("AntigravityAdapter.detect", () => {
  const fake = (state: string) =>
    new AntigravityAdapter({}, { command: [node, "-e", FAKE_AGY, state, fixture("usage.json")] });

  it("reports version and sign-in, without a hint when all is well", async () => {
    expect(await fake("signed-in").detect()).toEqual({
      installed: true,
      version: "1.5.30",
      authenticated: true,
    });
  });

  it("tells a signed-out user how to sign in", async () => {
    expect(await fake("signed-out").detect()).toMatchObject({
      installed: true,
      authenticated: false,
      hint: expect.stringMatching(/sign in with your Google account/),
    });
  });

  it("names the limit that ran out", async () => {
    expect((await fake("exhausted").detect()).hint).toMatch(
      /^agy quota used up: Weekly Limit Remaining is 0% until 2026-12-20T09:29:14Z$/,
    );
  });

  it("says how to install agy when it's missing", async () => {
    const missing = new AntigravityAdapter({}, { command: ["yardmaster-no-such-agy"] });
    expect(await missing.detect()).toMatchObject({
      installed: false,
      version: null,
      hint: expect.stringMatching(/install the Antigravity CLI/),
    });
  });
});

describe("exhaustedQuota", () => {
  it("is null while every bucket has quota left, or the output is unreadable", async () => {
    expect(exhaustedQuota(await readFile(fixture("usage.json"), "utf8"))).toBeNull();
    expect(exhaustedQuota("not json")).toBeNull();
    expect(exhaustedQuota("null")).toBeNull();
  });
});

describe("AntigravityAdapter.classifyFailure", () => {
  const adapter = new AntigravityAdapter();

  it.each([
    ["Quota limit reached", "quota"],
    ["agy: error: RESOURCE_EXHAUSTED", "quota"],
    ["HTTP 429 Too Many Requests", "quota"],
    ["Error: authentication required. Run 'agy' to log in.", "auth"],
    ["not signed in; run 'agy login' to sign in", "auth"],
    ["panic: runtime error: index out of range\ngoroutine 1 [running]:", "crash"],
    ["agy exited 0 without a SUCCESS result (status: ERROR).", "unknown"],
  ] as const)("classifies %j as %s", (output, kind) => {
    expect(adapter.classifyFailure(output, 1)).toBe(kind);
  });

  it("treats a killed run as a timeout", () => {
    expect(adapter.classifyFailure("", null)).toBe("timeout");
  });
});

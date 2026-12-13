import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostExecutor } from "./executor.js";
import { checkIntegration, IntegrationError, mergeIntoIntegration } from "./integration.js";
import { makeTestRepo } from "./test-repo.js";

let repo: ReturnType<typeof makeTestRepo>;
beforeEach(() => {
  repo = makeTestRepo();
});
afterEach(() => repo.cleanup());

/** Commits `files` on a new branch off main, leaving main checked out. */
function branchWith(branch: string, files: Record<string, string>) {
  repo.run("switch", "-q", "-c", branch, "main");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo.dir, name), text);
  repo.run("add", "--all");
  repo.run("commit", "-q", "-m", `work on ${branch}`);
  repo.run("switch", "-q", "main");
}

const merge = (taskBranch: string) =>
  mergeIntoIntegration({
    repoDir: repo.dir,
    integrationBranch: "yardmaster-integration",
    taskBranch,
    message: `Accept ${taskBranch}`,
  });
const show = (rev: string) => repo.run("show", rev).toString();

// Real git and child processes: seconds each, more on a loaded machine.
describe("mergeIntoIntegration", { timeout: 30_000 }, () => {
  it("creates the integration branch from HEAD and merges with both parents", async () => {
    branchWith("yardmaster/t_1", { "a.txt": "a\n" });
    const result = await merge("yardmaster/t_1");
    expect(result).toEqual({ merged: true, commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(repo.run("rev-parse", "yardmaster-integration").trim()).toBe(
      result.merged ? result.commit : "",
    );
    expect(
      repo.run("log", "-1", "--format=%P%n%an%n%s", "yardmaster-integration").split("\n"),
    ).toEqual([
      `${repo.run("rev-parse", "main").trim()} ${repo.run("rev-parse", "yardmaster/t_1").trim()}`,
      "Yardmaster",
      "Accept yardmaster/t_1",
      "",
    ]);
    expect(show("yardmaster-integration:a.txt")).toBe("a\n");
  });

  it("stacks accepted tasks and leaves the user's checkout alone", async () => {
    branchWith("yardmaster/t_1", { "a.txt": "a\n" });
    branchWith("yardmaster/t_2", { "b.txt": "b\n" });
    writeFileSync(join(repo.dir, "dirty.txt"), "uncommitted\n");
    await merge("yardmaster/t_1");
    await merge("yardmaster/t_2");
    expect(show("yardmaster-integration:a.txt")).toBe("a\n");
    expect(show("yardmaster-integration:b.txt")).toBe("b\n");
    expect(repo.run("branch", "--show-current").trim()).toBe("main");
    expect(repo.run("status", "--porcelain")).toBe("?? dirty.txt\n");
  });

  it("reports conflicts and changes nothing", async () => {
    branchWith("yardmaster/t_1", { "README.md": "one\n" });
    branchWith("yardmaster/t_2", { "README.md": "two\n", "c.txt": "c\n" });
    await merge("yardmaster/t_1");
    const before = repo.run("rev-parse", "yardmaster-integration");
    expect(await merge("yardmaster/t_2")).toEqual({ merged: false, conflicts: ["README.md"] });
    expect(repo.run("rev-parse", "yardmaster-integration")).toBe(before);
  });

  it("refuses when the integration branch is checked out", async () => {
    branchWith("yardmaster/t_1", { "a.txt": "a\n" });
    repo.run("branch", "yardmaster-integration", "main");
    repo.run("switch", "-q", "yardmaster-integration");
    await expect(merge("yardmaster/t_1")).rejects.toThrow(IntegrationError);
    await expect(merge("yardmaster/t_1")).rejects.toThrow(/checked out in a worktree/);
  });

  it("rejects an invalid integration branch name", async () => {
    branchWith("yardmaster/t_1", { "a.txt": "a\n" });
    await expect(
      mergeIntoIntegration({
        repoDir: repo.dir,
        integrationBranch: "bad..name",
        taskBranch: "yardmaster/t_1",
        message: "m",
      }),
    ).rejects.toThrow(/not a valid branch name/);
  });
});

// Real git and child processes: seconds each, more on a loaded machine.
describe("checkIntegration", { timeout: 30_000 }, () => {
  const check = (commit: string, commands: string[]) =>
    checkIntegration({
      repoDir: repo.dir,
      scratchRoot: join(repo.dir, ".yardmaster", "worktrees"),
      commit,
      commands,
      executor: new HostExecutor(),
      timeoutS: 30,
    });

  it("runs acceptance on the merged commit and cleans up its checkout", async () => {
    branchWith("yardmaster/t_1", { "a.txt": "a\n" });
    branchWith("yardmaster/t_2", { "b.txt": "b\n" });
    await merge("yardmaster/t_1");
    const result = await merge("yardmaster/t_2");
    const commit = result.merged ? result.commit : "";
    expect((await check(commit, ["test -f a.txt", "test -f b.txt"])).passed).toBe(true);
    const broken = await check(commit, ["test -f c.txt"]);
    expect(broken.passed).toBe(false);
    expect(broken.feedback).toMatch(/test -f c.txt/);
    expect(repo.run("worktree", "list")).not.toMatch(/_integration/);
    expect(repo.run("branch", "--list")).not.toMatch(/_integration/);
  });
});

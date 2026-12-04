import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTestRepo } from "./test-repo.js";
import { branchFor, WorktreeManager } from "./worktree-manager.js";

let repo: ReturnType<typeof makeTestRepo>;
let manager: WorktreeManager;

beforeEach(() => {
  repo = makeTestRepo();
  manager = new WorktreeManager({ repoDir: repo.dir });
});
afterEach(() => repo.cleanup());

describe("WorktreeManager", () => {
  it("creates a worktree on yardmaster/<id> with the base files", async () => {
    const wt = await manager.create("t_1");
    expect(wt).toEqual({
      taskId: "t_1",
      path: join(repo.dir, ".yardmaster/worktrees/t_1"),
      branch: "yardmaster/t_1",
    });
    expect(readFileSync(join(wt.path, "README.md"), "utf8")).toBe("hello\n");
    expect(repo.run("-C", wt.path, "branch", "--show-current").trim()).toBe("yardmaster/t_1");
  });

  it("is idempotent", async () => {
    const first = await manager.create("t_1");
    expect(await manager.create("t_1")).toEqual(first);
    expect(await manager.list()).toHaveLength(1);
  });

  it("keeps worktrees out of the main repo's git status", async () => {
    await manager.create("t_1");
    await manager.create("t_2");
    expect(repo.run("status", "--porcelain")).toBe("");
    const exclude = readFileSync(join(repo.dir, ".git/info/exclude"), "utf8");
    expect(exclude.match(/^\/\.yardmaster\/worktrees\/$/gm)).toHaveLength(1);
  });

  it("refuses unsafe task ids before touching git", async () => {
    for (const id of ["../x", "a/b", "-b", ""]) {
      await expect(manager.create(id)).rejects.toThrow();
    }
    expect(await manager.list()).toEqual([]);
  });

  it("lists only its own task worktrees", async () => {
    await manager.create("t_1");
    repo.run(
      "worktree",
      "add",
      "-q",
      "-b",
      "other",
      join(repo.dir, "..", `${repo.dir.split("/").at(-1)}-other`),
    );
    expect((await manager.list()).map((w) => w.taskId)).toEqual(["t_1"]);
    repo.run(
      "worktree",
      "remove",
      "--force",
      join(repo.dir, "..", `${repo.dir.split("/").at(-1)}-other`),
    );
  });

  it("removes a dirty worktree but keeps the branch by default", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "dirty.txt"), "x");
    await manager.remove("t_1");
    expect(existsSync(wt.path)).toBe(false);
    expect(repo.run("branch", "--list", branchFor("t_1")).trim()).toBe("yardmaster/t_1");
  });

  it("re-creates a retry on the existing branch with its commits", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "work.txt"), "attempt 1\n");
    repo.run("-C", wt.path, "add", "work.txt");
    repo.run("-C", wt.path, "commit", "-q", "-m", "attempt 1");
    await manager.remove("t_1");
    const again = await manager.create("t_1");
    expect(readFileSync(join(again.path, "work.txt"), "utf8")).toBe("attempt 1\n");
  });

  it("deletes the branch on request and tolerates repeated removal", async () => {
    await manager.create("t_1");
    await manager.remove("t_1", { deleteBranch: true });
    await manager.remove("t_1", { deleteBranch: true });
    expect(repo.run("branch", "--list", "yardmaster/*").trim()).toBe("");
  });

  it("creates from a given base ref", async () => {
    repo.run("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo.dir, "feature.txt"), "f\n");
    repo.run("add", "feature.txt");
    repo.run("commit", "-q", "-m", "feature");
    repo.run("checkout", "-q", "main");
    const wt = await manager.create("t_1", "feature");
    expect(existsSync(join(wt.path, "feature.txt"))).toBe(true);
  });
});

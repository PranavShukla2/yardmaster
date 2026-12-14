import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

describe("commitAll and diffStats", () => {
  it("returns null and reports an empty diff when the worker changed nothing", async () => {
    await manager.create("t_1");
    expect(await manager.commitAll("t_1", "no-op")).toBeNull();
    expect(await manager.diffStats("t_1", "main")).toEqual({
      files_changed: 0,
      insertions: 0,
      deletions: 0,
    });
  });

  it("commits new, modified, deleted and binary files and counts them", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "README.md"), "hello\nworld\n");
    writeFileSync(join(wt.path, "new.ts"), "a\nb\nc\n");
    writeFileSync(join(wt.path, "logo.bin"), Buffer.from([0, 1, 2, 0, 255]));
    const sha = await manager.commitAll("t_1", "yardmaster: attempt 1");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(repo.run("-C", wt.path, "status", "--porcelain")).toBe("");
    expect(repo.run("log", "-1", "--format=%an|%s", "yardmaster/t_1").trim()).toBe(
      "Yardmaster|yardmaster: attempt 1",
    );
    expect(await manager.diffStats("t_1", "main")).toEqual({
      files_changed: 3,
      insertions: 4,
      deletions: 0,
    });

    repo.run("-C", wt.path, "rm", "-q", "new.ts");
    await manager.commitAll("t_1", "yardmaster: attempt 2");
    expect(await manager.diffStats("t_1", "main")).toEqual({
      files_changed: 2,
      insertions: 1,
      deletions: 0,
    });
  });

  it("skips repo hooks, so a failing hook can't block the snapshot", async () => {
    writeFileSync(join(repo.dir, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "x.txt"), "x\n");
    expect(await manager.commitAll("t_1", "snapshot")).not.toBeNull();
  });

  it("measures only the branch's own changes when main moves on", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "task.txt"), "t\n");
    await manager.commitAll("t_1", "task");
    writeFileSync(join(repo.dir, "main-only.txt"), "m\nm\n");
    repo.run("add", "main-only.txt");
    repo.run("commit", "-q", "-m", "main moves");
    expect(await manager.diffStats("t_1", "main")).toEqual({
      files_changed: 1,
      insertions: 1,
      deletions: 0,
    });
  });
});

describe("diff", () => {
  it("returns the branch's changes as a redacted unified diff", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(
      join(wt.path, "config.ts"),
      `export const key = "sk-ant-api03-${"x".repeat(40)}";\n`,
    );
    await manager.commitAll("t_1", "add config");
    const patch = await manager.diff("t_1", "main");
    expect(patch).toContain("+++ b/config.ts");
    expect(patch).toContain("[REDACTED]");
    expect(patch).not.toContain("sk-ant-api03-");
  });
});

describe("discard", () => {
  it("deletes files the task added and restores ones it changed or deleted", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "keep.ts"), "kept\n");
    writeFileSync(join(wt.path, ".noop"), "");
    writeFileSync(join(wt.path, "README.md"), "changed\n");
    await manager.commitAll("t_1", "attempt 1");

    const sha = await manager.discard("t_1", [".noop", "README.md"], "main");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(wt.path, ".noop"))).toBe(false);
    expect(readFileSync(join(wt.path, "README.md"), "utf8")).toBe("hello\n");
    expect(repo.run("-C", wt.path, "status", "--porcelain")).toBe("");
    expect(await manager.diffStats("t_1", "main")).toEqual({
      files_changed: 1,
      insertions: 1,
      deletions: 0,
    });
    expect(repo.run("log", "-1", "--format=%s", "yardmaster/t_1").trim()).toBe(
      "yardmaster: discard .noop, README.md (reviewer)",
    );
  });

  it("removes a whole folder the task added, and restores a file it deleted", async () => {
    const wt = await manager.create("t_1");
    repo.run("-C", wt.path, "rm", "-q", "README.md");
    mkdirSync(join(wt.path, "tmp/deep"), { recursive: true });
    writeFileSync(join(wt.path, "tmp/deep/x"), "x\n");
    await manager.commitAll("t_1", "attempt 1");

    await manager.discard("t_1", ["tmp", "README.md"], "main");
    expect(existsSync(join(wt.path, "tmp"))).toBe(false);
    expect(readFileSync(join(wt.path, "README.md"), "utf8")).toBe("hello\n");
  });

  it("treats paths literally, so a glob only matches a file of that name", async () => {
    const wt = await manager.create("t_1");
    writeFileSync(join(wt.path, "a.ts"), "a\n");
    writeFileSync(join(wt.path, "*.ts"), "star\n");
    await manager.commitAll("t_1", "attempt 1");
    await manager.discard("t_1", ["*.ts"], "main");
    expect(existsSync(join(wt.path, "*.ts"))).toBe(false);
    expect(existsSync(join(wt.path, "a.ts"))).toBe(true);
  });

  it("returns null when the paths are already as they were", async () => {
    await manager.create("t_1");
    expect(await manager.discard("t_1", ["README.md", "never-existed.txt"], "main")).toBeNull();
  });

  it("refuses paths outside the worktree or inside .git before touching git", async () => {
    const wt = await manager.create("t_1");
    await expect(manager.discard("t_1", ["../outside"], "main")).rejects.toThrow();
    await expect(manager.discard("t_1", ["/etc/hosts"], "main")).rejects.toThrow();
    await expect(manager.discard("t_1", [".git/config"], "main")).rejects.toThrow();
    expect(existsSync(join(wt.path, "README.md"))).toBe(true);
  });
});

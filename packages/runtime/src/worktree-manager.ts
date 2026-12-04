import { appendFile, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TaskIdSchema } from "@yardmaster/core";
import { git, gitSucceeds } from "./git.js";

/** A task's isolated checkout. */
export interface Worktree {
  taskId: string;
  path: string;
  branch: string;
}

/** The branch a task's work lives on. */
export function branchFor(taskId: string): string {
  return `yardmaster/${TaskIdSchema.parse(taskId)}`;
}

/**
 * Creates and removes one git worktree per task, each on its own `yardmaster/<id>` branch.
 * By default worktrees live in `<repo>/.yardmaster/worktrees`, which is added to the repo's
 * local `.git/info/exclude` so they never show up in `git status`.
 */
export class WorktreeManager {
  readonly repoDir: string;
  readonly root: string;

  constructor(options: { repoDir: string; root?: string }) {
    this.repoDir = resolve(options.repoDir);
    this.root = resolve(options.root ?? join(this.repoDir, ".yardmaster", "worktrees"));
  }

  /** Where a task's worktree lives. The id is validated, so the path can't escape the root. */
  pathFor(taskId: string): string {
    return join(this.root, TaskIdSchema.parse(taskId));
  }

  /**
   * Creates the task's worktree from `baseRef`, or returns it if it already exists. A branch
   * left from an earlier attempt is checked out again with its commits.
   */
  async create(taskId: string, baseRef = "HEAD"): Promise<Worktree> {
    const path = this.pathFor(taskId);
    const branch = branchFor(taskId);
    const existing = (await this.list()).find((w) => w.taskId === taskId);
    if (existing) return existing;

    await mkdir(this.root, { recursive: true });
    await this.#excludeRootFromRepo();
    if (
      await gitSucceeds(this.repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
    ) {
      await git(this.repoDir, ["worktree", "add", path, branch]);
    } else {
      await git(this.repoDir, ["worktree", "add", "-b", branch, path, baseRef]);
    }
    return { taskId, path: await realpath(path), branch };
  }

  /** Removes the worktree (even with uncommitted changes) and optionally its branch. */
  async remove(taskId: string, options: { deleteBranch?: boolean } = {}): Promise<void> {
    const existing = (await this.list()).find((w) => w.taskId === taskId);
    if (existing) await git(this.repoDir, ["worktree", "remove", "--force", existing.path]);
    await git(this.repoDir, ["worktree", "prune"]);
    const branch = branchFor(taskId);
    if (
      options.deleteBranch &&
      (await gitSucceeds(this.repoDir, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]))
    ) {
      await git(this.repoDir, ["branch", "-D", branch]);
    }
  }

  /** Task worktrees under this manager's root, as git reports them. */
  async list(): Promise<Worktree[]> {
    const out = await git(this.repoDir, ["worktree", "list", "--porcelain"]);
    const root = await realpath(this.root).catch(() => this.root);
    const result: Worktree[] = [];
    for (const block of out.split("\n\n")) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const branch = /^branch refs\/heads\/(yardmaster\/.+)$/m.exec(block)?.[1];
      if (!path || !branch || dirname(path) !== root) continue;
      result.push({ taskId: branch.slice("yardmaster/".length), path, branch });
    }
    return result;
  }

  async #excludeRootFromRepo(): Promise<void> {
    const rel = relative(this.repoDir, this.root);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return;
    const entry = `/${rel.split(sep).join("/")}/`;
    const excludePath = resolve(
      this.repoDir,
      (await git(this.repoDir, ["rev-parse", "--git-path", "info/exclude"])).trim(),
    );
    const current = await readFile(excludePath, "utf8").catch(() => "");
    if (current.split("\n").includes(entry)) return;
    await mkdir(dirname(excludePath), { recursive: true });
    const prefix = current === "" || current.endsWith("\n") ? "" : "\n";
    await appendFile(excludePath, `${prefix}# Yardmaster task worktrees\n${entry}\n`);
  }
}

import { appendFile, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type DiffStats, RepoPathSchema, redact, TaskIdSchema } from "@yardmaster/core";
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

  /**
   * Commits everything the worker changed (including new files) on the task branch and
   * returns the commit sha, or null when nothing changed. Repo hooks and signing are skipped:
   * this is Yardmaster's snapshot of untrusted output, and acceptance commands check it next.
   */
  async commitAll(taskId: string, message: string): Promise<string | null> {
    const path = this.pathFor(taskId);
    await git(path, ["add", "--all"]);
    if (await gitSucceeds(path, ["diff", "--cached", "--quiet"])) return null;
    await git(path, [
      "-c",
      "user.name=Yardmaster",
      "-c",
      "user.email=yardmaster@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "--quiet",
      "--message",
      message,
    ]);
    return (await git(path, ["rev-parse", "HEAD"])).trim();
  }

  /**
   * Puts `paths` back as they were where the task branch left `baseRef`: a file or folder the
   * task added is deleted, one it changed or deleted is restored. Then commits the result, so
   * the task's diff no longer shows them. Workers may have no way to delete files (#120), so a
   * reviewer discards strays here instead. Returns the commit sha, or null when nothing changed.
   */
  async discard(
    taskId: string,
    paths: readonly string[],
    baseRef = "HEAD",
  ): Promise<string | null> {
    const safe = paths.map((p) => RepoPathSchema.parse(p));
    const path = this.pathFor(taskId);
    const base = (await git(this.repoDir, ["merge-base", baseRef, branchFor(taskId)])).trim();
    for (const p of safe) {
      // Literal pathspecs: a name like ":(glob)*" or "*.ts" means only itself.
      if (await gitSucceeds(path, ["cat-file", "-e", `${base}:${p}`])) {
        await git(path, ["--literal-pathspecs", "checkout", base, "--", p]);
      } else {
        await git(path, [
          "--literal-pathspecs",
          "rm",
          "-r",
          "-q",
          "-f",
          "--ignore-unmatch",
          "--",
          p,
        ]);
      }
    }
    return this.commitAll(taskId, `yardmaster: discard ${safe.join(", ")} (reviewer)`);
  }

  /** Size of the task branch's committed changes since it left `baseRef`. */
  async diffStats(taskId: string, baseRef = "HEAD"): Promise<DiffStats> {
    const out = await git(this.repoDir, ["diff", "--numstat", `${baseRef}...${branchFor(taskId)}`]);
    const stats: DiffStats = { files_changed: 0, insertions: 0, deletions: 0 };
    for (const line of out.split("\n")) {
      const [added, deleted] = line.split("\t");
      if (added === undefined || deleted === undefined) continue;
      stats.files_changed += 1;
      // Binary files report "-" for both counts: they count as a changed file with no lines.
      stats.insertions += added === "-" ? 0 : Number(added);
      stats.deletions += deleted === "-" ? 0 : Number(deleted);
    }
    return stats;
  }

  /**
   * The task branch's committed changes since it left `baseRef`, as a unified diff. Redacted,
   * since a worker may have written a secret into the code.
   */
  async diff(taskId: string, baseRef = "HEAD"): Promise<string> {
    return redact(await git(this.repoDir, ["diff", `${baseRef}...${branchFor(taskId)}`]));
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

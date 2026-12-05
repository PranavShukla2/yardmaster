import { GitError, git, gitSucceeds } from "./git.js";

/** What merging a task branch into the integration branch did. */
export type IntegrationResult =
  | { merged: true; commit: string }
  | { merged: false; conflicts: string[] };

/** Thrown when the integration branch can't be updated safely; the message says what to do. */
export class IntegrationError extends Error {
  override readonly name = "IntegrationError";
}

/** Options for mergeIntoIntegration. */
export interface MergeOptions {
  repoDir: string;
  /** e.g. "yardmaster-integration". Created from `baseRef` the first time. */
  integrationBranch: string;
  /** e.g. "yardmaster/t_abc". */
  taskBranch: string;
  baseRef?: string;
  message: string;
}

const COMMITTER = [
  "-c",
  "user.name=Yardmaster",
  "-c",
  "user.email=yardmaster@localhost",
  "-c",
  "commit.gpgsign=false",
];

/**
 * Merges a task branch into the integration branch without a checkout: `git merge-tree`
 * computes the result, `commit-tree` records it with both parents, and `update-ref` moves the
 * branch only if nobody moved it meanwhile. Nobody's working tree is touched, so the user can
 * keep working in the repo. A conflict changes nothing and returns the conflicted paths.
 */
export async function mergeIntoIntegration(options: MergeOptions): Promise<IntegrationResult> {
  const { repoDir, integrationBranch, taskBranch, message } = options;
  const ref = `refs/heads/${integrationBranch}`;
  if (!(await gitSucceeds(repoDir, ["check-ref-format", ref]))) {
    throw new IntegrationError(`"${integrationBranch}" is not a valid branch name.`);
  }
  if (await isCheckedOut(repoDir, ref)) {
    throw new IntegrationError(
      `The integration branch "${integrationBranch}" is checked out in a worktree, and merging would leave that checkout stale. Switch it to another branch, then accept again.`,
    );
  }
  if (!(await gitSucceeds(repoDir, ["rev-parse", "--verify", "--quiet", ref]))) {
    const base = await revParse(repoDir, `${options.baseRef ?? "HEAD"}^{commit}`);
    // An empty old value means "only if the branch still doesn't exist".
    await git(repoDir, ["update-ref", ref, base, ""]);
  }
  const current = await revParse(repoDir, ref);
  const task = await revParse(repoDir, `refs/heads/${taskBranch}`);

  let tree: string;
  try {
    tree = firstLine(
      await git(repoDir, [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        current,
        task,
      ]),
    );
  } catch (error) {
    // Exit 1 means conflicts: stdout is the tree, then one conflicted path per line.
    if (error instanceof GitError && error.exitCode === 1 && error.stdout) {
      const [, ...paths] = error.stdout.split("\n").filter(Boolean);
      return { merged: false, conflicts: paths };
    }
    throw error;
  }
  const commit = firstLine(
    await git(repoDir, [
      ...COMMITTER,
      "commit-tree",
      tree,
      "-p",
      current,
      "-p",
      task,
      "-m",
      message,
    ]),
  );
  try {
    await git(repoDir, ["update-ref", "-m", `yardmaster: ${message}`, ref, commit, current]);
  } catch (error) {
    if (error instanceof GitError) {
      throw new IntegrationError(
        `"${integrationBranch}" moved while merging ${taskBranch}; accept the task again.`,
      );
    }
    throw error;
  }
  return { merged: true, commit };
}

async function isCheckedOut(repoDir: string, ref: string): Promise<boolean> {
  const out = await git(repoDir, ["worktree", "list", "--porcelain"]);
  return out.split("\n").includes(`branch ${ref}`);
}

async function revParse(repoDir: string, rev: string): Promise<string> {
  return firstLine(await git(repoDir, ["rev-parse", "--verify", "--quiet", rev]));
}

const firstLine = (s: string) => s.split("\n")[0]?.trim() ?? "";

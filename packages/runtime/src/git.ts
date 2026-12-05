import { execFile } from "node:child_process";

/** Thrown when a git command exits non-zero. Carries the exit code and stderr. */
export class GitError extends Error {
  override readonly name = "GitError";
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    cwd: string,
    /** What git printed before failing; some commands (e.g. merge-tree) report results here. */
    readonly stdout = "",
  ) {
    super(
      `git ${args.join(" ")} failed in ${cwd} (exit ${exitCode}): ${stderr.trim() || "no output"}`,
    );
  }
}

/**
 * Runs git with an argument array, never a shell string, so task ids and paths can't inject
 * commands. Prompts are disabled so a missing credential fails fast instead of hanging.
 */
export function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === "number" ? error.code : null;
          reject(new GitError(args, code, stderr, cwd, stdout));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/** Like git(), but returns false instead of throwing when git exits non-zero. */
export async function gitSucceeds(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

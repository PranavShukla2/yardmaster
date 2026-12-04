import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Creates a throwaway git repo with one commit. Test-only helper; call `cleanup` after. */
export function makeTestRepo(): {
  dir: string;
  run: (...args: string[]) => string;
  cleanup: () => void;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yardmaster-repo-")));
  const run = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  run("init", "-q", "-b", "main");
  run("config", "user.name", "Test");
  run("config", "user.email", "test@example.invalid");
  run("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "hello\n");
  run("add", "README.md");
  run("commit", "-q", "-m", "init");
  return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

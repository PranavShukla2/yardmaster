# Dogfooding: what happened when Yardmaster ran real work

This page records what happened when Yardmaster ran real tasks on real worker CLIs, including
what went wrong. It's kept honest on purpose: the point of a verification-gated orchestrator is
that models get things wrong, and this is the evidence.

Everything here was run on macOS (arm64) with the CLI versions in the
[feature table](../README.md#feature-status), on free plans or free models. No API keys were
used.

## Real tasks through `yardmaster up`

All three were run by OpenCode 1.19.6 on the free `opencode/deepseek-v4.1-flash-free` model, in
a small scratch repo: `math.js` with an `add` function, and a `test.mjs` acceptance check.

| # | Date | Task | Outcome |
| --- | --- | --- | --- |
| 1 | 2026-12-13 | Add `subtract` (loose spec) | Correct code, plus two stray files it couldn't delete. Rejected, then cancelled. Led to #120. |
| 2 | 2026-12-13 | Add `multiply`, spec says "edit math.js only" | Clean one-file diff in 14 s. Accepted and merged. |
| 3 | 2026-12-14 | Add `subtract` (loose spec), after the #120 fixes | Correct code plus an unasked `.gitignore` edit. Rejected with `discard`; the retry was clean. |

### What the model got wrong

- **Run 1: stray files, then a loop.**
  - The model wrote a correct `subtract` within seconds. Then it created an empty `.noop` file
    and spent about four minutes trying to delete it, creating `.noop.tmp` along the way.
  - Yardmaster's OpenCode worker has no shell (see below) and OpenCode has no delete tool, so it
    couldn't. It said so honestly in its final message.
  - Acceptance passed, because the test only checks `subtract`. The diff still had three files,
    so it went to review rather than being accepted.
  - Rejecting it with "remove the two files" just looped: the model added a `run-delete.mjs`
    and rewrote `.gitignore`, and the task was cancelled.
- **Run 3: an edit nobody asked for.** Alongside the correct `subtract`, the model edited
  `.gitignore`: it added `node_modules/` and removed the `yardmaster.config.json` line. The
  acceptance check couldn't catch that; review did.

The lesson matches the design: passing tests isn't enough, and the review step earns its place.
Run 2 shows that a tight spec ("edit math.js only; don't create other files") helps a cheap model
a lot.

### What changed because of it (#120)

- `reject_task` takes a `discard` list. Yardmaster puts those paths back as they were before the
  task, in its own commit, before the retry. Removing strays is now a review action, so the worker
  stays confined. In run 3, discarding `.gitignore` gave a clean one-file diff on the retry.
- The worker prompt now says not to create scratch, temporary or backup files, and to say so if
  it made one it can't remove. Run 3 made no stray files, though it still edited `.gitignore`.

### What Yardmaster itself got wrong

- **Merge conflicts between tasks.** Accepting run 3 failed with a conflict on `math.js`: run 2's
  `multiply` was already merged into the integration branch, and every task starts from the
  repo's `HEAD`, not from the integration branch. Yardmaster refused cleanly and kept the task in
  review, but two accepted tasks that touch the same file will conflict until one is rebuilt.

## Keeping workers inside their worktree

Each adapter was checked against a real run that tried to write outside the worktree. Two of
the three CLIs let it through at first.

- **OpenCode.** Its permission rules are the only fence (it has no OS sandbox). With the shell
  allowed, `printf x > ../outside.txt` wrote outside the worktree even with
  `external_directory: deny`, because OpenCode's path checks don't see shell redirections
  (recorded in `bash-allowed-escape.jsonl`). The Yardmaster worker therefore has no shell.
  Yardmaster runs the acceptance commands itself, so the worker doesn't need one. The cost is
  run 1 above: it can't delete files.
- **Codex.** Its `workspace-write` sandbox also allows `/tmp` and `$TMPDIR` by default. With the
  scratch worktree under `/tmp`, Codex wrote `../outside.txt`. The adapter now excludes both,
  and the recorded run shows the outside write blocked.
- **Antigravity (`agy`).** Its sandbox let commands write to `/tmp`, `$TMPDIR` and tool caches
  (#106). The adapter now passes session-only deny rules for those folders and gives each run
  its own `TMPDIR` inside the worktree. A denied write doesn't fail the run, so a task that
  depends on one fails at acceptance instead.

Codex and `agy` have run real prompts through their adapters, but not yet a task through
`yardmaster up`.

## Second opinions on PRs

`yardmaster second-opinion <pr>` has a free non-Claude worker review a pull request, through the
monitor like any other task (#93). Run it from a clone of the repo with `gh` logged in and
`yardmaster up` running:

```sh
node packages/cli/dist/main.js second-opinion 121                    # print the comment
node packages/cli/dist/main.js second-opinion 121 --post             # post it with gh pr comment
# options: --worker <id> (default opencode)  --monitor <url>  --timeout <s> (default 900)
```

- It reads the PR with `gh pr view` and `gh pr diff`, and delegates a task whose spec holds the
  title, description and diff (redacted, and cut at 60,000 characters with a note saying so).
- The task is pinned to that one worker with no fallback. Claude routes are refused, and if the
  runner escalates the task to another worker after a failed attempt, the command cancels it, so
  a review is never written by a different model than its label says.
- The worker writes `SECOND_OPINION.md`, checked by `test -s SECOND_OPINION.md`. The command reads
  it back from the task's diff, then cancels the task: nothing is merged.
- The comment starts with the worker, its model and the task id, and says it isn't a Claude
  review. It's redacted, and `@mentions` outside code are defused so posting never pings anyone.

Tested with the fake worker against a real monitor (pass, `--post`, escalation, refusals), and
one real dry run without `--post` (2026-12-14): OpenCode 1.19.6 on the free
`opencode/deepseek-v4.1-flash-free` model reviewed PR #121 (a README quickstart and status-table
refresh) in about ten minutes and wrote a 41-line review. Nothing was posted.

- **What it got right.** All three findings hold up against the code. The quickstart's starter
  config routes the example task to `claude-sonnet`, so the task waits for Claude Code and
  `submit_task`, a step the quickstart doesn't mention. An OpenCode worker appended after
  `claude-sonnet` with the same tiers is never picked, because routing takes the first match in
  config order. And the status banner in `docs/mcp-server.md` still says "only against the fake
  worker", which the PR's own README row contradicts. It said "No issues found." for tests and
  security, which is fair for a docs PR.
- **What to watch.** Some of its `file:line` references are a few lines off. The PR was already
  merged, so the worktree held the PR's changes, although the spec says it doesn't; reviews of
  open PRs don't have that mismatch.

## Getting the workers at all

- **Gemini CLI** no longer accepts personal Google logins, so it was dropped. Its replacement is
  Google's **Antigravity CLI** (`agy`), whose terms explicitly allow running it headless as a
  tool of another harness ([docs/compliance.md](compliance.md)).
- **Billing.** Every worker uses an account login or a free model, never an API key, and
  Yardmaster removes provider API keys from every worker's environment.

## Building Yardmaster with Claude Code

Yardmaster is built by Claude Code (Opus plans, writes and reviews; Sonnet and Opus subagents
take parallel work), under the rules in [CLAUDE.md](../CLAUDE.md). Mistakes it made that review
or CI caught:

- **PR descriptions that claimed too much.** For example, one said a diff parser handled renames,
  and another cited an escaping test that didn't exist. They were checked against the code and
  corrected before or after the PR was opened.
- **A commit that skipped the check.** A lint error got committed because a shell command chain
  hid the failing exit code. It was caught before the push and folded into the commit.
- **Oversized PRs.** Subagent branches that went over the ~400-line limit were split into
  separate PRs before merging.

## Not yet tried

- Posting a second opinion to a real PR with `--post` (only dry runs so far, see above).
- Driving Yardmaster from a live Claude Code session through the MCP server. The tools are
  tested through the monitor, but not with Claude Code calling them.
- The Claude Code hand-off (ADR 0006) with a real subagent, rather than a simulated one.

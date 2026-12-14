# Using Yardmaster from Claude Code (MCP server)

Yardmaster gives Claude Code seven MCP tools for delegating work to other AI coding CLIs and
reviewing the results. The MCP server holds no state of its own. Every tool call is a request to
the **monitor daemon**, which owns the task queue and runs the tasks
([ADR 0004](adr/0004-tasks-run-in-the-monitor.md)). Delegated work therefore keeps running after
you close Claude Code.

> **Status: 🧪 experimental.** The tools and the monitor are tested end to end, but only against
> the built-in fake worker. The Codex, OpenCode and Antigravity (`agy`) adapters exist but
> are experimental.
> See the feature table in the [README](../README.md).

## Register the server

Build the workspace first. The server runs from `packages/mcp-server/dist/main.js`.

```sh
pnpm install
pnpm build
```

Then add the server to Claude Code. Checked against Claude Code 2.1.291 with
`claude mcp add --help`.

```sh
# Just for you, in this project (the default "local" scope):
claude mcp add yardmaster -- node "$PWD/packages/mcp-server/dist/main.js"

# Shared with everyone who clones the repo (writes .mcp.json):
claude mcp add --scope project yardmaster -- node "$PWD/packages/mcp-server/dist/main.js"
```

The server talks to the monitor at `http://127.0.0.1:4317`, which matches the config's default
`monitor.port`. If your monitor runs elsewhere, pass its address:

```sh
claude mcp add yardmaster -e YARDMASTER_MONITOR_URL=http://127.0.0.1:5000 \
  -- node "$PWD/packages/mcp-server/dist/main.js"
```

Check it with `claude mcp list`, or run `/mcp` inside a session.

## Quick setup with `yardmaster init`

From your repository, run:

```sh
node /path/to/yardmaster/packages/cli/dist/main.js init
```

It writes a starter `yardmaster.config.json` that routes standard work to Claude Sonnet and deep
work to Claude Opus, so it works with only Claude Code installed. Then it asks before each of
these steps (`--yes` accepts all of them):

- add `.yardmaster/` to `.gitignore`;
- run the `claude mcp add` command above for you;
- add the dashboard's Claude Code hooks to `.claude/settings.local.json`.

Without a terminal attached, it skips those steps and prints how to do each one by hand.
`yardmaster doctor` then checks the result.

## Start the monitor

The tools need the monitor running. Start it from your repository; it reads
`yardmaster.config.json` there and keeps running until Ctrl-C:

```sh
node /path/to/yardmaster/packages/cli/dist/main.js up
# options: --config <path>  --repo <dir>  --db <path>  --concurrency <n>
```

Tasks keep their state in `.yardmaster/yardmaster.db` inside the repo. `yardmaster init` offers to
add `.yardmaster/` to your `.gitignore`.

## Tools

| Tool | What it does |
| --- | --- |
| `list_workers` | Lists configured workers. CLI workers show install and login health; Claude routes show their subagent model. Each shows the tiers it serves. |
| `delegate_task` | Creates a task from a title, spec, acceptance commands and optional `tier`, `labels`, `worker`, `fallback_chain` and `budgets`. Replies with the task id, tier, worker and why that tier was chosen. |
| `task_status` | Without an id, lists unfinished tasks. With one, shows status, tier, retries used, branch, diff size, feedback, history and the next step. For a task waiting for Claude Code, also the worktree and the subagent prompt. |
| `task_diff` | The task's diff against its base, with secrets redacted. Cut at 60,000 characters. |
| `accept_task` | Merges a task waiting for review into the integration branch (`integration_branch`, default `yardmaster-integration`). No working tree is touched. On a conflict nothing is merged. Afterwards Yardmaster re-runs acceptance on the integration branch, using `integration_commands` if set or else the task's own commands; `task_status` shows the result. |
| `submit_task` | Hands back a task that was waiting for Claude Code once your subagent has finished in its worktree. Yardmaster commits it and runs the acceptance commands. |
| `reject_task` | Sends feedback to the worker. Yardmaster then retries, escalates to a higher tier, or fails the task when no retries are left. Optional `discard`: paths to put back as they were before the task (new files deleted, changed ones restored) before the retry, for stray files a worker can't delete itself. |

### How a task is routed

Yardmaster picks a tier in this order: the `tier` you pass, then `tier_policy.rules` from the
config, then built-in label heuristics (`ui`, `design`, `architecture`, … go deep; `docs`,
`typo`, … go fast), then the default tier. It then picks the first enabled worker for that tier
([ADR 0003](adr/0003-tier-routing.md)).

### Claude routes

`claude-sonnet` and `claude-opus` are worker ids like any other, but Yardmaster never runs them.
Claude subscription access goes only through Claude Code itself
([CLAUDE.md §2](../CLAUDE.md#2-non-negotiable-rules-compliance--safety)). A Claude-routed task is
handed to Claude Code instead ([ADR 0006](adr/0006-claude-code-hand-off.md)). This happens
whether you delegated it to that route directly, or it escalated or fell back there.

1. The monitor queues the task, creates its worktree, and parks it as **waiting for Claude Code**.
2. `task_status` gives the model, the worktree, and the full prompt, including any feedback from
   earlier attempts.
3. Claude Code runs its own subagent with that model, working only in that worktree.
4. `submit_task` hands the work back. Yardmaster commits it and runs the acceptance commands,
   exactly as it does for a CLI worker. Then you review, accept or reject as usual.

## A worked example

This is an illustration of the intended flow, not a recording; the tool replies match the
current implementation. Assume a config with `gemini` (fast, standard), `opencode` (standard)
and `claude-opus` (deep).

> **You:** Have a cheaper model fix the broken links in docs/, and verify with the link checker.

Claude calls `delegate_task`:

```json
{
  "title": "Fix broken links in docs/",
  "spec": "Several links in docs/*.md point to moved files. Update them.",
  "acceptance_commands": ["pnpm lint:links"],
  "labels": ["docs"]
}
```

```text
Delegated as task t_0miyq2k3a1b2c3d4e to "gemini" (tier fast, chosen by heuristic; falls back to opencode, claude-opus).
It runs in its own worktree and is verified with: pnpm lint:links.
Check on it with task_status("t_0miyq2k3a1b2c3d4e").
```

Later, `task_status` shows `needs_review`. Claude reads the change with `task_diff`, spots a link
that now points to the wrong section, and calls `reject_task`:

```text
Rejected t_0miyq2k3a1b2c3d4e. It retries on "gemini" with your feedback (retry 1 of 2 on the fast tier).
```

The next attempt passes review, and `accept_task` merges it:

```text
Accepted t_0miyq2k3a1b2c3d4e. Merged into "yardmaster-integration" as 4f2a9c1d7e3b.
```

You review `yardmaster-integration` and merge it into your own branch when you're happy with it.

> **You:** Now redesign the settings page.

The `ui` label routes this to the deep tier. In this config that tier is `claude-opus`:

```text
Queued as task t_0miyq9z1fdeadbeef for a Claude Code subagent with model "opus" (tier deep, chosen by heuristic). Yardmaster never runs Claude itself.
In a moment task_status("t_0miyq9z1fdeadbeef") shows its worktree and the subagent's prompt. Run the subagent there, then call submit_task("t_0miyq9z1fdeadbeef"); it is verified with: pnpm test.
```

`task_status` ends with the hand-off. The prompt is abridged here:

```text
Next: this task is waiting for you. Run a Claude Code subagent with model "opus" on the prompt below; it must work only in /repo/.yardmaster/worktrees/t_0miyq9z1fdeadbeef. When it's done, call submit_task("t_0miyq9z1fdeadbeef").
--- subagent prompt ---
Task t_0miyq9z1fdeadbeef: Redesign the settings page
…
```

Claude runs an Opus subagent with that prompt, then calls `submit_task`. Once acceptance passes,
the task is ready for review like any other.

## Troubleshooting

- **"Can't reach the Yardmaster monitor at …"**: the monitor isn't running, or it is listening
  somewhere else. Start it with `yardmaster up`, or set `YARDMASTER_MONITOR_URL`.
- **"No enabled worker serves the … tier or above"**: add a worker for that tier to `workers` in
  `yardmaster.config.json`, or pass a lower `tier`.
- **`accept_task` reports a conflict**: another accepted task changed the same lines. Rejecting
  won't fix it, because a retry keeps the task's original base (#125). Merge the task branch into
  the integration branch by hand, or cancel the task, merge the integration branch into your main
  branch, and delegate it again.
- **`submit_task` says the task isn't waiting for Claude Code**: it isn't parked. Either it's
  already being verified, or it was never on a Claude route. Check `task_status`.
- **`accept_task` says the integration branch is checked out**: switch that checkout to another
  branch. Yardmaster won't move a branch under someone's working tree.

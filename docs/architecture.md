# Architecture

Yardmaster is a set of small TypeScript packages around one long-running process, the
**monitor**. Claude Code talks to it through an MCP server. Worker CLIs run under its control.
You watch everything in the dashboard. No part of Yardmaster is an LLM: all of its decisions
are plain code.

```
 Claude Code ──stdio──▶ mcp-server ──HTTP──▶ monitor ──spawns──▶ worker CLI (in a git worktree)
   │  (plans, reviews,                         │  ▲                       │
   │   runs Claude subagents)                  │  └── acceptance commands ┘
   └──HTTP hooks──────────────────────────────▶│
                                               ├── SQLite: tasks + transition history
 browser ◀──── REST + WebSocket ───────────────┘── dashboard (static files it serves)
```

## Packages

| Package | Role |
| --- | --- |
| `core` | The task model, the guarded state machine, config schema (zod), the SQLite store, the typed event bus, routing and redaction. No I/O beyond the store. |
| `adapters` | One adapter per worker CLI, plus a scriptable fake for tests. Each starts its CLI through `runCli`: no shell, a minimal environment, and the whole process group killed on abort. |
| `runtime` | Git worktrees per task, the host and Docker executors, acceptance commands, the task runner (attempt → verify → review), and merges into the integration branch. |
| `monitor` | The daemon: owns the queue and runs tasks (ADR 0004), enforces caps, keeps recent logs, and serves the REST API, the WebSocket event stream and the dashboard. |
| `mcp-server` | A thin client of the monitor that gives Claude Code its tools: `list_workers`, `delegate_task`, `task_status`, `task_diff`, `accept_task`, `reject_task`, `submit_task`. |
| `dashboard` | A Vite + React page for watching and managing tasks. It is not a chat interface. |
| `cli` | `yardmaster init`, `doctor` and `up`. |

## A task's life

1. **Delegate.** Claude Code calls `delegate_task` with a spec and acceptance commands. The
   monitor resolves the tier (from the user, then config policy, then heuristics; ADR 0003),
   picks a worker and a fallback chain, and stores the task as `queued`.
2. **Run.** The scheduler takes queued tasks, up to its concurrency limit. The runner creates
   a worktree on a `yardmaster/<id>` branch and runs the worker's adapter inside it, within
   time, retry and disk caps. Every output line is redacted before it is logged or streamed.
3. **Claude routes.** If the task is routed to `claude-opus` or `claude-sonnet`, Yardmaster
   never runs Claude itself. It parks the task with its worktree and prompt. Claude Code
   launches its own subagent there and hands the work back with `submit_task` (ADR 0006).
4. **Verify.** The runner commits the worker's changes and runs the acceptance commands. The
   task reaches `needs_review` only if they all pass. A failure, a quota error or a cap ends
   the attempt. What happens next depends on the failure: retry, move to the next worker, or
   escalate a tier.
5. **Review.** Claude Code reads `task_status` and `task_diff`. `reject_task` sends the task
   back to `queued` with feedback that goes into the next attempt's prompt.
   `accept_task` merges the branch into the integration branch without a checkout
   (`git merge-tree`, then a compare-and-swap on the ref).
6. **Re-check.** After each accept, the integration branch is verified again in a scratch
   worktree, because two tasks that each pass can still break each other.

The state machine (ADR 0002) is a lookup table, and illegal transitions throw:
`queued → running → verifying → needs_review → accepted`, plus `rejected`, `failed`,
`quota_exhausted`, `cap_exceeded` and `cancelled`.

## Where state lives

- `.yardmaster/yardmaster.db`: SQLite, with the tasks and every transition.
- `.yardmaster/worktrees/<task>`: one worktree per task, removed after an accept. Its branch
  stays.
- In memory only: the last 1000 log lines of each recently active task, and the latest
  integration check. A restart forgets them.
- `yardmaster.config.json`: workers, tiers, budgets, policy. It never holds secrets.

## Trust boundaries

- **Claude subscription.** It is used only through the official Claude Code client.
  Yardmaster never reads Claude credentials and never calls Anthropic's API with them.
  Claude-side work runs as Claude Code's own subagents.
- **Other providers.** Each runs only through its official CLI, logged in by the user.
  Adapters don't read credential files and don't pass provider API keys to the CLI, so work
  always uses the user's account login and is never billed per token by surprise. Each
  provider's terms, and how Yardmaster stays within them, are in
  [compliance.md](compliance.md).
- **Workers.** A worker may write only inside its worktree. Worker CLIs run on the host,
  because their logins can't safely enter a container (ADR 0007). Each CLI's own sandbox or
  permission config enforces the limit, and the dashboard shows "container isolation:
  unavailable". Acceptance commands, which run the worker's code, use Docker when
  `isolation.image` is set.
- **The monitor's API.** It listens on `127.0.0.1` only and accepts requests only from a
  loopback Host and Origin, which blocks other websites. The dashboard is served with a
  strict Content-Security-Policy.

## Decisions

| ADR | Decision |
| --- | --- |
| [0001](adr/0001-toolchain-biome-vitest-pnpm.md) | Biome, Vitest, pnpm |
| [0002](adr/0002-task-state-machine.md) | The task state machine |
| [0003](adr/0003-tier-routing.md) | Tier routing and escalation |
| [0004](adr/0004-tasks-run-in-the-monitor.md) | Tasks run in the monitor; the MCP server is a thin client |
| [0005](adr/0005-claude-code-http-hooks.md) | Claude Code HTTP hooks |
| [0006](adr/0006-claude-code-hand-off.md) | The Claude Code hand-off |
| [0007](adr/0007-worker-clis-run-on-the-host.md) | Worker CLIs run on the host, confined by their own sandboxes |

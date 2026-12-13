# Yardmaster

> A yardmaster decides which train goes on which track. Yardmaster decides which AI coding
> agent gets which task, then checks the work before anyone calls it done.

**Status: early development. Nothing here is usable yet.** See the feature table below for
what works today.

Yardmaster is a local-first, open-source orchestrator that lets **Claude Code act as the lead
engineer** and delegate work to other AI coding CLIs (Antigravity CLI, OpenCode, Codex, …):

- **Claude Code plans and reviews.** Other CLIs (and Claude Code's own subagents) do the work.
- **Verification-gated.** A task is never "done" because a model said so. Its acceptance
  commands (tests, typecheck, lint) must pass before Claude reviews the diff.
- **Isolated and capped.** Each task runs in its own git worktree, ideally in a Docker container
  with memory, CPU, disk and time limits.
- **Quota-aware.** When a worker runs out of quota, the task moves to the next worker in its
  fallback chain.
- **Tier routing.** Tasks are `fast`, `standard` or `deep`. You choose, a policy chooses, or
  plain-code heuristics do. Failed tasks escalate, so hard work ends up with an Opus subagent.
- **Watchable.** A monitor daemon (plain code, not an LLM) streams everything to a web
  dashboard.

## Feature status

✅ working · 🧪 experimental · 📋 planned

| Feature | Status |
| --- | --- |
| Monorepo, strict TypeScript, lint/test/CI gate | ✅ |
| Task model + config schema, guarded state machine, SQLite store, event bus (library only) | ✅ |
| Worktree manager, Docker runner with caps, acceptance runner, secret redaction (library only) | ✅ |
| Task runner: one attempt end-to-end, verified against the fake adapter | ✅ |
| Codex adapter (`codex exec`, writes confined to the worktree) | 🧪 (one real run through the adapter; not yet run by `yardmaster up`) |
| OpenCode adapter: free models, confined to the worktree by a session-only permission config (no shell) | 🧪 (checked live with OpenCode 1.19.6; not yet run through `yardmaster up`) |
| Antigravity adapter (`agy`, commands in agy's sandbox) | 🧪 (one real run through the adapter; not yet run by `yardmaster up`) |
| Quota detection + fallback chain | ✅ (tested with the fake adapter only) |
| Tier routing: tier + worker selection | ✅ |
| Tier escalation after failures (retries per tier, ADR 0003) | ✅ (fake adapter only) |
| Claude Code hand-off: Claude-routed tasks (delegated, escalated or fallen back) wait for a Claude Code subagent, then `submit_task` verifies them (ADR 0006) | 🧪 (tested end to end with a simulated subagent) |
| MCP server: `list_workers`, `delegate_task`, `task_status`, `task_diff`, `accept_task` (merges into an integration branch), `submit_task`, `reject_task` | 🧪 (with `yardmaster up`; the fake, Codex, OpenCode and Antigravity workers have adapters so far) |
| Monitor daemon (`yardmaster up`): task queue, REST API, WebSocket event stream | 🧪 (end-to-end tested with the fake worker) |
| Disk cap enforcement (worktree size sampled, task stopped as `cap_exceeded`) | 🧪 |
| Claude Code hooks → monitor (HTTP hooks; identity fields only) | 🧪 (not yet checked against a live session; `yardmaster init` installs them with consent) |
| Integration re-check: acceptance re-run on the integration branch after each accept | 🧪 |
| Live memory/CPU meters from `docker stats` | 📋 M4 (#65) |
| Web dashboard: live task board by status, served at the monitor's URL | 🧪 (served and loaded by `yardmaster up`; not yet tried in a browser) |
| Dashboard task detail (logs, diff, attempts), resource meters, worker health | 📋 M5 (#72, #73) |
| `yardmaster up` | 🧪 (run from source: `node packages/cli/dist/main.js up`) |
| `yardmaster doctor` (repo, config, Docker, workers, monitor) | 🧪 |
| `yardmaster init` (starter config; with consent: .gitignore, MCP registration, hooks) | 🧪 |

Verified CLI versions per adapter: Codex CLI 0.177.4, OpenCode 1.19.6 and Antigravity CLI
(`agy`) 1.5.30 (all 2026-12-13). The full list, with the exact flags each adapter passes, is in
[packages/adapters/README.md](packages/adapters/README.md). How adapters work, how each one
keeps writes inside the worktree, and how to add one: [docs/adapters.md](docs/adapters.md).

To connect Claude Code to Yardmaster and see a worked example, read [docs/mcp-server.md](docs/mcp-server.md).

## Compliance by design

- Claude is used **only through the official Claude Code client**. Yardmaster never reads,
  copies or forwards OAuth tokens or credentials, and never calls Anthropic's API with
  subscription credentials. Claude-side work runs as Claude Code's own subagents.
- An optional, off-by-default API-key mode (your `ANTHROPIC_API_KEY`, billed per token) will be
  clearly labelled.
- Every other provider is driven only through **its own official CLI**, logged in by you.

Details and sources, per provider: [docs/compliance.md](docs/compliance.md).

## Development

Requires Node 24.11+ (26 recommended) and pnpm 11 via corepack.

```sh
corepack enable pnpm
pnpm install
pnpm check   # lint + typecheck + test, must pass before every commit
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the branch, commit and PR workflow.

## Built with AI assistance

This project is openly built with AI coding assistants, mainly Claude Code. Commits carry a
`Co-Authored-By` trailer when an assistant helped write them. Every change still goes through
CI and review before it reaches `main`.

## License

[MIT](LICENSE)

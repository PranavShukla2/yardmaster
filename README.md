# Yardmaster

> A yardmaster decides which train goes on which track. Yardmaster decides which AI coding
> agent gets which task, then checks the work before anyone calls it done.

**Status: experimental (pre-0.1).** It runs end to end, and a real OpenCode task has gone from
delegation to merge, but expect rough edges. The feature table below says exactly what has been
tested and how.

Yardmaster is a local-first, open-source orchestrator that lets **Claude Code act as the lead
engineer** and delegate work to other AI coding CLIs (Antigravity CLI, OpenCode, Codex, …):

- **Claude Code plans and reviews.** Other CLIs (and Claude Code's own subagents) do the work.
- **Verification-gated.** A task is never "done" because a model said so. Its acceptance
  commands (tests, typecheck, lint) must pass before Claude reviews the diff.
- **Isolated and capped.** Each task runs in its own git worktree. The worker CLI is confined to
  that worktree by its own sandbox. Acceptance commands can run in a Docker container with
  memory, CPU and time limits, and the monitor enforces a disk cap.
- **Quota-aware.** When a worker runs out of quota, the task moves to the next worker in its
  fallback chain.
- **Tier routing.** Tasks are `fast`, `standard` or `deep`. You choose, a policy chooses, or
  plain-code heuristics do. Failed tasks escalate, so hard work ends up with an Opus subagent.
- **Watchable.** A monitor daemon (plain code, not an LLM) streams everything to a web
  dashboard.

![The dashboard: a real OpenCode task waiting for review, its page with output and diff, then accepted](docs/assets/dashboard-demo.gif)

*A real run: OpenCode on a free model added `multiply` to `math.js`. The acceptance check
passed, the task waited for review, and accepting it merged it. Captured from `yardmaster up`
on 2026-12-13.*

## Quickstart

You need Node 24.11+, git, and [Claude Code](https://claude.com/claude-code). Docker is optional.

**1. Build Yardmaster** (there's no npm package yet):

```sh
git clone https://github.com/PranavShukla2/yardmaster.git
cd yardmaster
corepack enable pnpm
pnpm install
pnpm build
```

**2. Set up your project.** In the git repo you want Claude Code to delegate work in:

```sh
node /path/to/yardmaster/packages/cli/dist/main.js init
```

`init` writes `yardmaster.config.json`. It then asks before each of the other steps:

- adding `.yardmaster/` to `.gitignore`;
- registering the MCP server with Claude Code;
- installing the dashboard's Claude Code hooks.

The starter config routes work to Claude Code's own Sonnet and Opus subagents, so it works
with only Claude Code installed.

**3. Add other workers (optional).** Install a CLI and log in to it yourself, with an account
login, never an API key. Then add it to `workers` in `yardmaster.config.json`, for example:

```json
{ "id": "opencode", "tiers": ["fast", "standard"], "model": "opencode/deepseek-v4.1-flash-free" }
```

The supported ids are `codex`, `opencode` and `antigravity`. See
[docs/adapters.md](docs/adapters.md) and what each provider's terms say in
[docs/compliance.md](docs/compliance.md).

**4. Check, then start the monitor:**

```sh
node /path/to/yardmaster/packages/cli/dist/main.js doctor
node /path/to/yardmaster/packages/cli/dist/main.js up
```

Open the dashboard at <http://127.0.0.1:4317/>.

**5. Delegate from Claude Code.** Ask it, for example: *"Use yardmaster to delegate: add a
`subtract` helper to math.js; acceptance: `node test.mjs`."*

- Claude Code calls `delegate_task`.
- A worker does the job in its own worktree, and the acceptance commands run.
- Claude Code reviews the diff with `task_diff`, then calls `accept_task` (merge into the
  `yardmaster-integration` branch) or `reject_task` (with feedback, for another attempt).

The full walkthrough is in [docs/mcp-server.md](docs/mcp-server.md).

To check on tasks from a terminal, without the dashboard:

```sh
node /path/to/yardmaster/packages/cli/dist/main.js status          # every task, by status
node /path/to/yardmaster/packages/cli/dist/main.js status <task-id> # feedback and latest output
```

Add `--json` for the monitor's raw answer.

## Feature status

✅ working · 🧪 experimental · 📋 planned

| Feature | Status |
| --- | --- |
| Monorepo, strict TypeScript, lint/test/CI gate | ✅ |
| Task model + config schema, guarded state machine, SQLite store, event bus | ✅ |
| Worktree manager, Docker runner with caps, acceptance runner, secret redaction | ✅ |
| Task runner: one attempt end-to-end | ✅ |
| OpenCode adapter: free models, confined to the worktree by a session-only permission config (no shell) | 🧪 (real tasks through `yardmaster up`: one delegated → reviewed → accepted → merged, and one rejected and cancelled; it can't delete files, #120) |
| Codex adapter (`codex exec`, writes confined to the worktree) | 🧪 (one real run through the adapter; not yet run by `yardmaster up`) |
| Antigravity adapter (`agy`, commands in agy's sandbox, temp dirs and caches denied) | 🧪 (real runs through the adapter; not yet run by `yardmaster up`) |
| Quota detection + fallback chain | ✅ (tested with the fake adapter only) |
| Tier routing: tier + worker selection | ✅ |
| Tier escalation after failures (retries per tier, ADR 0003) | ✅ (fake adapter only) |
| Claude Code hand-off: Claude-routed tasks wait for a Claude Code subagent, then `submit_task` verifies them (ADR 0006) | 🧪 (tested end to end with a simulated subagent, not a live Claude Code session) |
| MCP server: `list_workers`, `delegate_task`, `task_status`, `task_diff`, `accept_task`, `submit_task`, `reject_task` | 🧪 (tested through the monitor; not yet driven from a live Claude Code session) |
| Monitor daemon (`yardmaster up`): task queue, REST API, WebSocket event stream | 🧪 (real OpenCode tasks and the fake worker) |
| Disk cap enforcement (worktree size sampled, task stopped as `cap_exceeded`) | 🧪 |
| Live memory/CPU meters from `docker stats` | 🧪 (only when acceptance commands run in Docker; not yet tried against a real Docker daemon) |
| Claude Code hooks → monitor (HTTP hooks; identity fields only) | 🧪 (not yet checked against a live session) |
| Integration re-check: acceptance re-run on the integration branch after each accept | 🧪 |
| Web dashboard: live board, task page (output, diff, history, feedback), resource meters, worker panel | 🧪 (checked in headless Chrome against real tasks) |
| `yardmaster up`, `doctor`, `init`, `status` | 🧪 (run from source; `init --yes` not yet tried on a real Claude Code setup; `status` tried against a monitor running the fake worker only) |
| npm package / one-line install | 📋 |
| Optional API-key mode (`ANTHROPIC_API_KEY`, billed per token, off by default) | 📋 |

Verified CLI versions per adapter: Codex CLI 0.177.4, OpenCode 1.19.6 and Antigravity CLI
(`agy`) 1.5.30 (all 2026-12-13). The full list, with the exact flags each adapter passes, is in
[packages/adapters/README.md](packages/adapters/README.md). How adapters work, how each one
keeps writes inside the worktree, and how to add one: [docs/adapters.md](docs/adapters.md).

How the pieces fit: [docs/architecture.md](docs/architecture.md). Decisions are recorded in
[docs/adr/](docs/adr/).
What happened when it ran real work, including what the models got wrong:
[docs/dogfooding.md](docs/dogfooding.md).

## Compliance by design

- Claude is used **only through the official Claude Code client**. Yardmaster never reads,
  copies or forwards OAuth tokens or credentials, and never calls Anthropic's API with
  subscription credentials. Claude-side work runs as Claude Code's own subagents.
- Every other provider is driven only through **its own official CLI**, logged in by you.
  Provider API keys are kept out of every worker's environment, so nothing switches to
  per-token billing behind your back.
- An optional, off-by-default API-key mode (your `ANTHROPIC_API_KEY`, billed per token) is
  planned and will be clearly labelled.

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

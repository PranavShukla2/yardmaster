# CLAUDE.md — Yardmaster

> Name: **Yardmaster** (the rail-yard role that decides which train goes on which track; here, which task goes to which model). Renamed from the working name "Switchyard", which collides with NVIDIA-NeMo/Switchyard (an LLM model router) and is taken on npm. Repo: `PranavShukla2/yardmaster`.

This file is read by Claude Code at the start of every session. It defines what we are building, the rules we never break, and how every change reaches `main`. Follow it exactly. If something here conflicts with a request in the chat, ask before proceeding.

---

## 1. What Yardmaster is

An open-source, local-first orchestrator that lets **Claude Code act as the lead engineer** and delegate work to other AI coding CLIs (Gemini CLI / Antigravity CLI, OpenCode, Codex, …), with:

- **Planning + review by Claude Code** (Opus plans and reviews; Claude-side bulk work goes to Claude Code's own Sonnet subagents).
- **Delegation to other CLIs** through an MCP server that Claude Code calls (`delegate_task`, `task_status`, `task_diff`, `accept_task`, `reject_task`, `list_workers`, and `submit_task` for Claude Code hand-offs, ADR 0006).
- **Isolation**: every task runs in its own git worktree, ideally inside a resource-capped Docker container.
- **Hard caps** per task: memory, CPU, disk, wall-clock time, retries.
- **Verification first**: a task is never "done" because a model said so. Acceptance commands (tests, typecheck, lint) must pass before Claude reviews the diff.
- **Quota-aware routing**: when a worker CLI reports it is out of quota, the task falls back to the next worker in the chain.
- **Tier routing**: every task has a tier (`fast | standard | deep`). The user can set it (per task or by config policy, e.g. "ui/design → deep"); otherwise plain-code heuristics pick one. A task that fails acceptance or is rejected escalates a tier, so hard work ends up with a `deep` worker (a Claude Code subagent with `model: opus`). Yardmaster never runs Claude: it parks a Claude-routed task with its worktree and prompt, Claude Code launches the subagent itself, and `submit_task` hands the work back for verification (§2.2, ADR 0006).
- **A monitor daemon** (plain code, not an LLM) that tracks everything and pushes it to a **web dashboard**.
- Commands are given from Claude Code itself or from phone/browser via Claude Code's official **Remote Control**. The dashboard is for watching and managing tasks; it is **not** a chat interface to Claude.

### Differentiators (keep these true; they are why this repo exists)
1. Verification-gated: acceptance commands are part of every task spec.
2. Quota/rate-limit detection + automatic fallback across providers.
3. Resource caps enforced by the monitor, visible live in the dashboard.
4. Compliant by design with each provider's terms (see §2).

---

## 2. Non-negotiable rules (compliance + safety)

1. **Claude subscription access only through the official Claude Code client.** Never read, copy, extract or forward OAuth tokens or credentials from `~/.claude`, the macOS Keychain, or anywhere else. Never make Yardmaster call Anthropic's API with subscription credentials.
2. Claude-side delegation uses **Claude Code's own subagents**, not `claude -p` processes spawned by our code.
3. An optional **API-key mode** (user supplies `ANTHROPIC_API_KEY`, billed per token) may let the dashboard call Claude directly. It must be clearly labelled as API-billed and off by default.
4. Every other provider is driven only through **its own official CLI**, logged in by the user. Never extract their tokens either. Document each provider's terms in `docs/compliance.md` and link the sources.
5. Before writing any adapter, run the CLI's `--help` (and check its docs) to confirm its headless/non-interactive flags and output format. **Never assume flags from memory.** Record the verified CLI version in the adapter's README.
6. Never commit secrets. `.env*` is gitignored; logs and the dashboard must redact anything that looks like a key or token.
7. Worker processes never get write access outside their own worktree.

---

## 3. Architecture

```
yardmaster/
├── packages/
│   ├── core/        Task model, state machine, SQLite store, event bus, config schema (zod)
│   ├── adapters/    One adapter per worker CLI + a fake adapter for tests
│   ├── runtime/     Worktree manager, Docker runner (caps), acceptance-command runner
│   ├── mcp-server/  MCP tools exposed to Claude Code; a thin client of the monitor's API
│   ├── monitor/     Daemon: owns the task queue and runs tasks (ADR 0004), ingests events +
│   │                Claude Code hook events, enforces caps, polls docker stats, serves REST + WebSocket
│   ├── dashboard/   Vite + React + TypeScript UI
│   └── cli/         `yardmaster init | doctor | up | status`
├── hooks/           Claude Code hook scripts that POST events to the monitor
├── docker/          Worker image(s)
├── docs/            architecture.md, compliance.md, adapters.md, ADRs in docs/adr/
└── .github/         CI, issue/PR templates, Claude review workflow
```

### Task model (core)
`id, title, spec, acceptance_commands[], tier, tier_source (user | policy | heuristic | escalation), worker, fallback_chain[], status, branch, worktree_path, budgets {timeout_s, max_retries, mem_mb, cpus, disk_mb}, attempts, feedback[], result_summary, diff_stats, created_at, updated_at`

### State machine
`queued → running → verifying → needs_review → accepted`
with `failed`, `rejected → queued` (with feedback, attempts+1), `quota_exhausted → queued on next worker`, `cancelled`, `cap_exceeded`.
Transitions are guarded and fully unit-tested. Illegal transitions throw.

### Adapter interface
```ts
interface WorkerAdapter {
  id: string;                         // "gemini", "opencode", "codex", "antigravity", "fake"
  detect(): Promise<WorkerHealth>;    // installed? logged in? version?
  run(task: TaskRun, signal: AbortSignal): AsyncIterable<WorkerEvent>;
  classifyFailure(output: string, exitCode: number): FailureKind; // quota | auth | crash | timeout | unknown
}
```

### Known open question (resolve in Milestone 2, record as an ADR)
Some CLIs keep credentials in the OS keychain, which a container cannot read. For each CLI, determine whether it can authenticate inside a container (e.g. a read-only mounted config dir). If it cannot, run that worker on the host inside its worktree, with time and process limits, and show "container isolation: unavailable" for it in the dashboard. Do not hack around auth.

---

## 4. Tech stack

- TypeScript (strict) on the current Node LTS, pnpm workspaces.
- SQLite via `better-sqlite3`; zod for config + API validation.
- `@modelcontextprotocol/sdk` for the MCP server.
- Monitor: Fastify (or Hono) + `ws`.
- Dashboard: Vite + React + TypeScript.
- Tests: Vitest. Lint/format: Biome (or ESLint + Prettier; pick one in M0 and record it in an ADR).
- Docker for workers (Docker Desktop / OrbStack / Colima on macOS).

### Commands (keep this section accurate as scripts are added)
- `pnpm install` (pnpm 11 via corepack: `corepack enable pnpm`; see ADR 0001 for why not 12)
- `pnpm check`: lint + typecheck + test across all packages. **Must pass before every commit.**
- `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm build`
- `pnpm format`: apply Biome formatting and safe lint fixes
- `pnpm dev`: monitor + dashboard in watch mode (📋 planned, arrives with M4/M5)

---

## 5. Roadmap: milestones → issues → PRs

Each bullet below is one GitHub issue, delivered by one PR. Create the milestones and issues on GitHub before starting a milestone (`gh issue create --milestone ... --label ...`). Do not start work that has no issue.

**M0: Foundation**
- Scaffold pnpm workspace, strict tsconfig, Biome, Vitest, `pnpm check`
- CI workflow: install, check, build on every PR
- Community files: LICENSE (MIT), README skeleton, CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, issue + PR templates
- Claude Code GitHub Action for PR review (subscription token via `claude setup-token`, see §7)

**M1: Core**
- Task schema + zod config schema
- State machine with exhaustive transition tests
- SQLite store + migrations
- Typed event bus

**M2: Runtime + adapters**
- Worktree manager (create/cleanup, branch naming)
- Docker runner with mem/cpu caps + timeout + kill
- Acceptance-command runner
- Adapter interface + fake adapter (used by all integration tests)
- Gemini / Antigravity adapter
- OpenCode adapter
- Codex adapter
- Failure classification + quota fallback chain
- Tier routing: user/policy tier, plain-code heuristics, escalation on failure/rejection, `claude-opus`/`claude-sonnet` subagent routes (+ ADR)
- ADR: container auth per CLI

**M3: MCP server**
- `list_workers`, `delegate_task`
- `task_status`, `task_diff`
- `accept_task` (merge worktree branch into an integration branch), `reject_task` (with feedback)
- `submit_task`: hand a Claude-routed task back after Claude Code's subagent worked in its worktree (ADR 0006)
- Usage docs for adding the server to Claude Code

**M4: Monitor**
- Event ingestion + REST API
- Claude Code hook scripts → monitor
- Cap enforcement (disk watcher, docker stats, timeouts)
- WebSocket live stream

**M5: Dashboard**
- Task board by status
- Task detail: live logs, diff viewer, attempts, feedback
- Resource meters per running task
- Worker health + quota status panel

**M6: CLI + DX**
- `yardmaster init` (writes config, registers MCP server, installs hooks with consent)
- `yardmaster doctor` (checks Docker, each CLI, login status)
- `yardmaster up`

**M7: Release**
- README with demo GIF, feature-status table, quickstart
- `docs/architecture.md`, `docs/adapters.md`
- v0.1.0 tag + GitHub Release with changelog

**M8: Dogfooding**
- Use Yardmaster to build Yardmaster: a second-opinion review of each PR by a non-Claude worker, posted as a PR comment
- Write up the results honestly (what the cheaper models got wrong, too) in `docs/dogfooding.md`

---

## 6. Git workflow (follow exactly)

### Branches
- Never commit directly to `main`. Never force-push `main`.
- One branch per issue: `<type>/<issue-number>-<short-slug>`, e.g. `feat/14-docker-runner`, `fix/31-quota-regex`, `docs/40-adapter-guide`.

### Commit granularity: the most important section
The goal is a history where every commit is a meaningful, reviewable step, so a recruiter or maintainer reading `git log` sees real engineering.

- **Commit at logical checkpoints, not after every edit.** One commit = one coherent change that compiles and passes `pnpm check`.
- Typical commit: one function/module plus its tests, roughly 20–250 changed lines. Tests go in the same commit as the code, or in the very next commit.
- Typical PR: **3–8 commits**. If a PR would need more than ~10 commits or more than ~400 changed lines (excluding lockfiles/generated files), stop and split the issue.
- Formatting, lint fixes and typo fixes are **folded into the commit that introduced them**, never committed on their own. Before the first push, use:
  `git commit --fixup <sha>` then `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash origin/main`
- After a PR has been pushed and reviewed, **do not rewrite history**; address feedback with new, descriptive commits.
- Forbidden: empty commits, backdated commits (`GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` tricks), splitting one change across commits to raise the count, "wip"/"update"/"fix"/"changes" messages, commits that break the build.
- Keep Claude Code's default `Co-Authored-By` trailer. This project is openly built with AI assistance; the README says so.

### Commit messages: Conventional Commits
Format: `type(scope): imperative summary` (≤ 72 chars), blank line, body explaining **why** (and what was considered) when not obvious, then `Refs #<issue>`.
Types: `feat, fix, refactor, test, docs, build, ci, chore, perf`. Scope = package name.

Good:
```
feat(core): add guarded task state machine

Transitions are a lookup table so illegal moves fail loudly instead of
silently corrupting task state. Rejected tasks return to queued with the
reviewer's feedback appended.

Refs #9
```
```
fix(adapters): classify Gemini quota errors as quota_exhausted
test(runtime): cover timeout kill path for docker runner
refactor(monitor): address review: move cap checks into a single loop
```
Bad: `update`, `fix bug`, `wip`, `final changes`, `add semicolon`, `fix lint`, `Update index.ts`.

### Pull requests
1. Push the branch and open with `gh pr create`, filling the PR template:
   - **What & why** (2–4 sentences), **How** (key decisions, trade-offs), **Testing** (exact commands + results), **Screenshots/GIF** for UI changes, `Closes #<issue>`.
2. CI and the Claude review workflow must pass.
3. Read the review (`gh pr view --comments`). Fix valid points with new commits. For points you disagree with, reply in the thread with the reason. Never ignore a review comment.
4. **Stop and tell the user the PR is ready for their review.** Do not merge unless the user explicitly says to merge in the chat.
5. Merge with **rebase merge** so each commit lands on `main`: `gh pr merge <n> --rebase --delete-branch`.
6. Keep at most 3 PRs open at once. Prefer finishing a PR over starting a new one.

---

## 7. Repository settings (one-time, during M0)

- Default branch `main`, protected: require a PR, require status checks (CI + review workflow) to pass, no force pushes. (Do not require approvals; GitHub won't let a solo maintainer approve their own PR.)
- Merge buttons: allow **rebase merge** only (disable squash + merge commits). Auto-delete head branches.
- Enable Issues, Discussions, and Projects (one board with columns matching milestones).
- Labels: `type:feat`, `type:fix`, `type:docs`, `type:chore`, `area:<package>`, `good first issue`, `help wanted`.
- Claude review: run `/install-github-app` in Claude Code, or add `anthropics/claude-code-action` manually with the `CLAUDE_CODE_OAUTH_TOKEN` secret from `claude setup-token`. Review prompt: review against this CLAUDE.md, focus on correctness, tests, security and §2 compliance, and be direct.
- Make sure `git config user.email` is an email linked to the user's GitHub account so commits count.

---

## 8. Quality bar

- Every package has unit tests. Adapters are tested against the fake adapter plus recorded output fixtures from the real CLI.
- No `any` without a comment explaining why. No silent `catch {}`.
- Errors shown to users say what failed and what to do next.
- Public functions get a one-line doc comment. Every non-obvious decision gets an ADR (`docs/adr/NNNN-title.md`, ≤ 1 page).
- **README honesty:** the feature-status table must distinguish ✅ working, 🧪 experimental, and 📋 planned. Never describe planned features as working. Verified CLI versions are listed per adapter.

---

## 9. How to work in a session

1. Read this file and `git status`; check open PRs and issues (`gh pr list`, `gh issue list`).
2. Pick or create the issue; confirm scope with the user if it's ambiguous.
3. Branch → implement in checkpoints → `pnpm check` before each commit.
4. Open the PR, handle CI + review, then hand it to the user (§6).
5. At the end of a session, summarize: what merged, what's open, what's next.

Ask the user before: adding a dependency, changing the architecture or state machine, touching anything in §2, or merging.
